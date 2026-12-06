/**
 * OpenCLI ChatGPT Web Provider for pi (Reading B)
 *
 * Runbook:
 * - Requires opencli 1.8.6+, browser bridge, Chrome logged into chatgpt.com
 * - Preflight: opencli doctor && opencli chatgpt status
 * - Rollback: delete this file, restart pi
 * - Debug: OPENCLI_CHATGPT_DEBUG=1 pi --provider chatgpt-web ...
 *
 * Branch mode (fresh conversations only): a new chat automatically carries the tail of
 * the most recent prior ChatGPT thread (gateway registry) as a reference preamble —
 * emulated branch, since OpenCLI 2.0.3 has no native branch. Chain: thread N -> N+1 -> ...
 * OPENCLI_CHATGPT_BRANCH_FROM=<convId|URL> overrides the source; OPENCLI_CHATGPT_BRANCH_TAIL=<n>
 * messages (default 6); OPENCLI_CHATGPT_BRANCH_BUDGET=<chars> (default 12000);
 * OPENCLI_CHATGPT_BRANCH_OFF=1 disables auto-branching.
 *
 * B1 (default): chat-only, no pi tools. `-f chatgpt-bridge`, PI_CHATGPT_BRIDGE=1, Traycer A2A child, or agent-message envelope for B2.
 * Delivery: ask --wait false, then poll detail --wait false for incremental text deltas.
 */

import { execFileSync, spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import {
	type AssistantMessage,
	type AssistantMessageEventStream,
	type Context,
	createAssistantMessageEventStream,
	type Model,
	type SimpleStreamOptions,
	type TextContent,
	type ToolCall,
	type ToolResultMessage,
	type UserMessage,
} from "@earendil-works/pi-ai/compat";
import type { OAuthCredentials, OAuthLoginCallbacks } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { GatewayBusyError } from "./chatgpt-gateway/busy";
import {
	acquireGatewayLease,
	getCachedGatewayIdentity,
	getCurrentPiTurnId,
	isLocalLeaseHeld,
	isLocalLeaseHeldForTurn,
	notifyGatewayConversationId,
	refreshGatewaySessionIdentity,
	releaseGatewayLease,
	setCurrentPiTurnId,
} from "./chatgpt-gateway/lease";
import { loadRegistry } from "./chatgpt-gateway/registry";

const OPENCLI_BIN = (() => {
	try {
		return execFileSync("which", ["opencli"], { encoding: "utf8" }).trim();
	} catch {
		return "opencli";
	}
})();
const PROVIDER_ID = "chatgpt-web";
const ENTRY_TYPE = "opencli-conversation";
const ASK_OPENCLI_TIMEOUT_S = 120;
const ASK_TIMEOUT_MS = (ASK_OPENCLI_TIMEOUT_S + 30) * 1_000;
const TURN_DEADLINE_MS = 240_000;
const POLL_INTERVAL_MS = 1_500;
const STABLE_POLLS_REQUIRED = 2;
const STUCK_GENERATING_STABLE_POLLS = 4;
const MIN_TEXT_AGE_MS = 2_000;
const FALLBACK_RESERVE_MS = 15_000;
const FALLBACK_ELAPSED_MS = 45_000;
const FALLBACK_MIN_POLLS = 15;
const INCOMPLETE_FENCE_STALL_MS = 45_000;
const INCOMPLETE_FENCE_FAST_FAIL_MAX_LEN = 16;
const CHUNK_SIZE = 8_192;
const INJECT_TRUNCATE_BYTES = 32 * 1024;
const B1_FENCE_NOTICE =
	"chatgpt-web is chat-only (B1): tool blocks in model replies are not executed. Use --chatgpt-bridge for bridged tools.";
const BOOTSTRAP_PROMPT_DELIMITER = "------";
const BOOTSTRAP_PROMPT_LABEL = "User's prompt:";
const WORKSPACE_DIRECTORIES_HEADER = "# Workspace Directories";
const TRAYCER_AGENT_MESSAGE_MARKER = "[traycer:agent-message]";
const TRAYCER_PI_AGENT_MESSAGE_PREFIX = "Agent message from ";
const TRAYCER_REPLY_EXPECTED_MARKER = "A reply is expected";
const TRAYCER_PI_REPLY_EXPECTED_PREFIX = "Reply expected with responseId=";
const TRAYCER_NO_REPLY_MARKER = "No reply is required";
const TRAYCER_NO_REPLY_ALT = /No reply required/i;
const TRAYCER_SEND_MESSAGE_TOOL = "traycer_send_message";
const TRAYCER_AGENT_ID_REGEX = /\(agent ([0-9a-f-]{36})\)/i;
const TRAYCER_RESPONSE_ID_REGEX = /responseId=(?:"([^"]+)"|'([^']+)')/i;
const OVERFLOW_PATTERN = /context length|too long|maximum context|token limit/i;
const OPENCLI_TIMEOUT_PATTERN = /timed out after|TIMEOUT|exit code 75/i;

const TOOL_FENCE_REGEX = /```tool\s*\n([\s\S]*?)\n```/;
const TOOL_BARE_HEADER_REGEX = /(?:^|\n)tool\s*\n/;

type ParsedToolFence = {
	fullMatch: string;
	jsonBody: string;
	before: string;
	after: string;
};

type ParsedFencePayload =
	| { ok: true; name: string; arguments: Record<string, unknown>; normalizedJson: string }
	| { ok: false; reason: string };

function extractBalancedJsonObject(text: string, openBraceIndex: number): string | undefined {
	if (text[openBraceIndex] !== "{") {
		return undefined;
	}
	let depth = 0;
	for (let i = openBraceIndex; i < text.length; i += 1) {
		const char = text[i];
		if (char === "{") {
			depth += 1;
		} else if (char === "}") {
			depth -= 1;
			if (depth === 0) {
				return text.slice(openBraceIndex, i + 1);
			}
		}
	}
	return undefined;
}

function findBareToolFence(text: string): ParsedToolFence | undefined {
	const headerMatch = text.match(TOOL_BARE_HEADER_REGEX);
	if (!headerMatch || headerMatch.index === undefined) {
		return undefined;
	}
	const headerStart = headerMatch.index + (headerMatch[0].startsWith("\n") ? 1 : 0);
	const jsonStart = headerStart + headerMatch[0].replace(/^\n/, "").length;
	const jsonBody = extractBalancedJsonObject(text, jsonStart);
	if (!jsonBody) {
		return undefined;
	}
	const fullMatch = text.slice(headerStart, jsonStart + jsonBody.length);
	return {
		fullMatch,
		jsonBody: jsonBody.trim(),
		before: text.slice(0, headerStart).trimEnd(),
		after: text.slice(jsonStart + jsonBody.length).trimStart(),
	};
}

function findFirstToolFence(text: string): ParsedToolFence | undefined {
	const match = text.match(TOOL_FENCE_REGEX);
	if (match && match.index !== undefined) {
		return {
			fullMatch: match[0],
			jsonBody: match[1].trim(),
			before: text.slice(0, match.index).trimEnd(),
			after: text.slice(match.index + match[0].length).trimStart(),
		};
	}
	return findBareToolFence(text);
}

function looksLikeIncompleteToolBlock(text: string): boolean {
	const trimmed = text.trim();
	if (!trimmed) {
		return false;
	}
	if (trimmed.includes("```tool") && !findFirstToolFence(text)) {
		return true;
	}
	if (/^tool\s*$/i.test(trimmed)) {
		return true;
	}
	if (TOOL_BARE_HEADER_REGEX.test(text)) {
		const bare = findBareToolFence(text);
		if (!bare) {
			return true;
		}
	}
	if (/^tool\b/i.test(trimmed) && !findFirstToolFence(text)) {
		return true;
	}
	return false;
}

function rejectIncompleteFenceAttempt(
	text: string,
	context: string,
	resumeEligible = false,
): void {
	if (STALL_RESUME_ENABLED && resumeEligible) {
		// Route through the typed stall error so the recovery loop in
		// pollAssistantTextWithStallRecovery can nudge a regeneration instead of
		// failing the whole turn. The attempt budget is enforced there. Only the
		// poll-loop sites pass resumeEligible=true: they always run inside the
		// recovery wrapper while the flag is enabled.
		throw new IncompleteFenceStallError(text, 0, context);
	}
	logTurnOutcome("incomplete-fence-died");
	rejectIncompleteToolFence(text, context);
}

function rejectIncompleteToolFence(text: string, context: string): void {
	if (!looksLikeIncompleteToolBlock(text)) {
		return;
	}
	debugLog(
		`${context}: rejecting incomplete tool fence textLen=${text.length} preview=${text.slice(0, 80)}`,
	);
	throw new Error("adapter_failure: incomplete tool fence generation");
}

class IncompleteFenceStallError extends Error {
	readonly stalledText: string;
	readonly stallMs: number;
	readonly context: string;

	constructor(stalledText: string, stallMs: number, context: string) {
		super(`incomplete_fence_stall:${context}`);
		this.name = "IncompleteFenceStallError";
		this.stalledText = stalledText;
		this.stallMs = stallMs;
		this.context = context;
	}
}

function throwIncompleteFenceExhaustion(context: string, stallMs?: number): never {
	logTurnOutcome("exhaustion-error");
	debugLog(`incomplete fence stall exhausted ${context} stallMs=${stallMs ?? "n/a"}`);
	throw new Error("adapter_failure: incomplete tool fence generation");
}

type IncompleteFenceStallTracker = {
	sinceMs?: number;
	lastLen?: number;
};

function resetIncompleteFenceStall(tracker: IncompleteFenceStallTracker): void {
	tracker.sinceMs = undefined;
	tracker.lastLen = undefined;
}

function enforceIncompleteFenceStall(
	text: string,
	tracker: IncompleteFenceStallTracker,
	context: string,
): void {
	if (!looksLikeIncompleteToolBlock(text)) {
		resetIncompleteFenceStall(tracker);
		return;
	}
	const len = text.length;
	if (tracker.sinceMs === undefined || tracker.lastLen !== len) {
		tracker.sinceMs = Date.now();
		tracker.lastLen = len;
		return;
	}
	const stallMs = Date.now() - tracker.sinceMs;
	if (stallMs >= INCOMPLETE_FENCE_STALL_MS) {
		throw new IncompleteFenceStallError(text, stallMs, context);
	}
}

function toolBlockStartIndex(rawText: string): number {
	const fenced = rawText.indexOf("```tool");
	if (fenced !== -1) {
		return fenced;
	}
	const bare = rawText.match(TOOL_BARE_HEADER_REGEX);
	if (bare && bare.index !== undefined) {
		return bare.index + (bare[0].startsWith("\n") ? 1 : 0);
	}
	return -1;
}

function displayProseFromRaw(rawText: string): string {
	const toolStart = toolBlockStartIndex(rawText);
	let prose = rawText;
	if (toolStart === -1) {
		prose = rawText;
	} else {
		const complete = findFirstToolFence(rawText);
		if (complete) {
			const parts = [complete.before, complete.after].filter(Boolean);
			prose = parts.join("\n\n").trimEnd();
		} else {
			prose = rawText.slice(0, toolStart).trimEnd();
		}
	}
	return stripChatGPTInlineArtifacts(prose);
}

function toStreamDisplayText(rawAssistantText: string): string {
	if (!isBridgeMode()) {
		return rawAssistantText;
	}
	return displayProseFromRaw(rawAssistantText);
}

function fenceHash(normalizedJson: string): string {
	return createHash("sha256").update(normalizedJson).digest("hex").slice(0, 16);
}

function parseFencePayload(jsonBody: string): ParsedFencePayload {
	try {
		const parsed = JSON.parse(jsonBody) as unknown;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			return { ok: false, reason: "tool fence JSON must be an object" };
		}
		const record = parsed as Record<string, unknown>;
		if (typeof record.name !== "string" || !record.name.trim()) {
			return { ok: false, reason: "tool fence missing name" };
		}
		const args = record.arguments;
		if (args !== undefined && (typeof args !== "object" || args === null || Array.isArray(args))) {
			return { ok: false, reason: "tool fence arguments must be an object" };
		}
		const normalizedJson = JSON.stringify({
			name: record.name,
			arguments: (args as Record<string, unknown> | undefined) ?? {},
		});
		return {
			ok: true,
			name: record.name,
			arguments: (args as Record<string, unknown> | undefined) ?? {},
			normalizedJson,
		};
	} catch {
		return { ok: false, reason: "tool fence JSON is invalid" };
	}
}

function isKnownToolName(name: string): boolean {
	if (!extensionApi) {
		return false;
	}
	return extensionApi.getAllTools().some((tool) => tool.name === name);
}

function tryExtractFenceName(jsonBody: string): string | undefined {
	try {
		const parsed = JSON.parse(jsonBody) as unknown;
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
			const name = (parsed as Record<string, unknown>).name;
			if (typeof name === "string" && name.trim()) {
				return name;
			}
		}
	} catch {
		// ignore partial JSON
	}
	return undefined;
}

function formatParseErrorInject(reason: string, attemptedName?: string): string {
	if (attemptedName) {
		return `[Tool result: ${attemptedName}]\nERROR: unknown tool "${attemptedName}"`;
	}
	return `[Tool result: parse_error]\n${reason}`;
}

const ABSOLUTE_PATH_REGEX = /(?:^|[\s"'(])(\/[^\s"'()]+|~\/[^\s"'()]+)/g;

function extractAbsolutePaths(text: string): string[] {
	const paths: string[] = [];
	for (const match of text.matchAll(ABSOLUTE_PATH_REGEX)) {
		const path = match[1];
		if (path) {
			paths.push(path);
		}
	}
	return paths;
}

type TraycerAgentMessageEnvelope = {
	expectsReply: boolean;
	senderAgentId?: string;
	responseId?: string;
};

function traycerEnvelopeDeclinesReply(text: string): boolean {
	return text.includes(TRAYCER_NO_REPLY_MARKER) || TRAYCER_NO_REPLY_ALT.test(text);
}

function isTraycerGuiAgentEnvelope(text: string): boolean {
	return text.includes(TRAYCER_AGENT_MESSAGE_MARKER);
}

function isTraycerPiChildAgentEnvelope(text: string): boolean {
	return (
		text.startsWith(TRAYCER_PI_AGENT_MESSAGE_PREFIX) ||
		text.includes(`\n${TRAYCER_PI_AGENT_MESSAGE_PREFIX}`)
	);
}

function traycerEnvelopeExpectsReply(text: string): boolean {
	return (
		text.includes(TRAYCER_REPLY_EXPECTED_MARKER) ||
		text.includes(TRAYCER_PI_REPLY_EXPECTED_PREFIX)
	);
}

function parseTraycerAgentMessageEnvelope(rawUserMessage: string): TraycerAgentMessageEnvelope {
	const text = rawUserMessage;
	if (!isTraycerGuiAgentEnvelope(text) && !isTraycerPiChildAgentEnvelope(text)) {
		return { expectsReply: false };
	}
	if (traycerEnvelopeDeclinesReply(text)) {
		return { expectsReply: false };
	}
	if (!traycerEnvelopeExpectsReply(text)) {
		return { expectsReply: false };
	}

	const senderMatch = text.match(TRAYCER_AGENT_ID_REGEX);
	const responseMatch = text.match(TRAYCER_RESPONSE_ID_REGEX);

	return {
		expectsReply: true,
		senderAgentId: senderMatch?.[1],
		responseId: responseMatch?.[1] ?? responseMatch?.[2],
	};
}

function traycerReplyToolAvailable(): boolean {
	return isKnownToolName(TRAYCER_SEND_MESSAGE_TOOL);
}

function userMessageExpectsTraycerReplyTool(rawUserMessage: string): boolean {
	if (!traycerReplyToolAvailable()) {
		return false;
	}
	return parseTraycerAgentMessageEnvelope(rawUserMessage).expectsReply;
}

function buildTraycerReplyBrief(): string {
	return [
		"When an agent message says a reply is expected (\"Reply expected with responseId=\" on pi harness turns, or \"A reply is expected\" on GUI envelopes), do not answer in plain prose.",
		"Your first reply must be only the tool line plus JSON calling traycer_send_message.",
		"Compose the reply yourself and put it in the message argument. Include responseId from the envelope when instructed.",
	].join("\n");
}

function formatTraycerReplyGuardInject(
	envelope: TraycerAgentMessageEnvelope,
	attempt: number,
	userPrompt: string,
): string {
	if (attempt >= 2 && envelope.senderAgentId) {
		const args: Record<string, unknown> = {
			toAgentId: envelope.senderAgentId,
			message: "<your composed reply to the instruction below>",
		};
		if (envelope.responseId) {
			args.responseId = envelope.responseId;
		}
		const template = `tool\n${JSON.stringify({ name: TRAYCER_SEND_MESSAGE_TOOL, arguments: args })}`;
		return formatParseErrorInject(
			`Parent expects a traycer_send_message tool call, not prose. Reply with ONLY these two lines and nothing else:\n${template}`,
		);
	}
	const instructionHint = userPrompt.trim()
		? " Address the instruction under User's prompt: via the tool message argument."
		: "";
	return formatParseErrorInject(
		`Do not reply in plain prose when the agent-message envelope expects a reply.${instructionHint} Reply with only the tool line plus JSON calling traycer_send_message.`,
	);
}

function shouldRejectProseWithoutTraycerReplyTool(
	expectsTraycerReply: boolean | undefined,
	prose: string,
): boolean {
	if (!expectsTraycerReply) {
		return false;
	}
	if (looksLikeIncompleteToolBlock(prose)) {
		return false;
	}
	return prose.trim().length > 0;
}

function userPromptExpectsFileToolAction(userText: string): boolean {
	const paths = extractAbsolutePaths(userText);
	if (paths.length === 0) {
		return false;
	}
	const lower = userText.toLowerCase();
	return /\bread\b|\bfile\b|\bcontents\b|\bedit\b|\bcreate\b|\bbash\b|\bappend\b/.test(lower);
}

function proseLooksLikeBareShellCommand(prose: string): boolean {
	const trimmed = prose.trim();
	if (!trimmed) {
		return false;
	}
	return /^(bash|sh)\s+-lc\s/m.test(trimmed) || /\bbash\s+-lc\s/.test(trimmed);
}

function stripQuotedLiterals(text: string): string {
	return text
		.replace(/'[^']*'/g, " ")
		.replace(/"[^"]*"/g, " ")
		.replace(/`[^`]*`/g, " ");
}

function lineLooksLikePlanStepImperative(line: string): boolean {
	const trimmed = line.trim();
	return /^\d+[.)]\s+(run|bash|read|edit|append|write|create|check|verify|use|execute|open|apply|then)\b/i.test(
		trimmed,
	);
}

function proseLooksLikeFileStateClaim(
	prose: string,
	options?: { planContext?: boolean },
): boolean {
	const trimmed = prose.trim();
	if (!trimmed) {
		return false;
	}
	const textForExistence = options?.planContext ? stripQuotedLiterals(trimmed) : trimmed;
	if (
		/does not exist|doesn't exist|file contains|contents are|\bENOENT\b|ERROR:/i.test(
			textForExistence,
		)
	) {
		return true;
	}
	if (options?.planContext) {
		const assertionText = trimmed
			.split("\n")
			.map((line) => line.trim())
			.filter(Boolean)
			.filter((line) => !lineLooksLikePlanStepImperative(line))
			.map((line) => stripQuotedLiterals(line))
			.join("\n");
		if (!assertionText.trim()) {
			return false;
		}
		if (
			/\b(appended|edited|updated|wrote|written|created|replaced|modified)\b/i.test(
				assertionText,
			) &&
			/\b(file|contents|path|marker|result)\b/i.test(assertionText)
		) {
			return true;
		}
		return false;
	}
	if (
		/\b(appended|edited|updated|wrote|written|created|replaced|modified)\b/i.test(trimmed) &&
		/\b(file|contents|path|marker|result)\b/i.test(trimmed)
	) {
		return true;
	}
	return false;
}

function proseLooksLikePlanOutline(prose: string): boolean {
	const trimmed = prose.trim();
	if (!trimmed) {
		return false;
	}
	if (looksLikeIncompleteToolBlock(trimmed)) {
		return false;
	}
	const lines = trimmed
		.split("\n")
		.map((line) => line.trim())
		.filter(Boolean);
	if (lines.length < 2) {
		return false;
	}
	const numbered = lines.filter((line) => /^\d+[.)]\s+/.test(line)).length;
	if (numbered < 2) {
		return false;
	}
	if (proseLooksLikeFileStateClaim(trimmed, { planContext: true })) {
		return false;
	}
	if (proseLooksLikeBareShellCommand(trimmed)) {
		return false;
	}
	return true;
}

function looksLikeGiveUpProse(prose: string): boolean {
	const trimmed = prose.trim();
	if (!trimmed) {
		return false;
	}
	return (
		/unable to (verify|complete|proceed|finish)/i.test(trimmed) ||
		/cannot verify/i.test(trimmed) ||
		/can't verify/i.test(trimmed) ||
		/I (?:was|am) unable/i.test(trimmed)
	);
}

function looksLikeInjectParrot(prose: string): boolean {
	const trimmed = prose.trim();
	if (!trimmed) {
		return false;
	}
	return (
		/echo the complete tool result value verbatim/i.test(trimmed) ||
		/do not truncate or abbreviate/i.test(trimmed) ||
		/reply with your final answer in plain text only/i.test(trimmed) ||
		/the requested tools have already been run/i.test(trimmed) ||
		/continue using tools to complete the user/i.test(trimmed) ||
		/do not quote (?:system )?correction messages/i.test(trimmed)
	);
}

function proseLooksLikeFabricatedFileAnswer(prose: string, userText: string): boolean {
	const paths = extractAbsolutePaths(userText);
	if (paths.length === 0) {
		return false;
	}
	const mentionsPath = paths.some((path) => {
		if (prose.includes(path)) {
			return true;
		}
		const base = path.split("/").pop();
		return base ? prose.includes(base) : false;
	});
	if (!mentionsPath) {
		return false;
	}
	return /does not exist|doesn't exist|not found|cannot read|can't read|unable to read|no such file|cannot access|could not read|couldn't read/i.test(
		prose,
	);
}

function shouldRejectProseWithoutTool(userText: string, prose: string): boolean {
	if (looksLikeIncompleteToolBlock(prose)) {
		return false;
	}
	if (!userPromptExpectsFileToolAction(userText)) {
		return false;
	}
	if (proseLooksLikePlanOutline(prose)) {
		return false;
	}
	if (proseLooksLikeFabricatedFileAnswer(prose, userText)) {
		return true;
	}
	if (proseLooksLikeBareShellCommand(prose)) {
		return true;
	}
	// Was `return prose.trim().length > 0`, which rejected every prose reply -- including
	// "Done." and correct post-read answers. Only the two specific signals above reject.
	return false;
}

function formatFabricationGuardInject(userText: string, attempt: number): string {
	const paths = extractAbsolutePaths(userText);
	const path = paths[0];
	if (attempt >= 2 && path && userPromptExpectsFileToolAction(userText)) {
		const template = `tool\n${JSON.stringify({ name: "read", arguments: { path } })}`;
		return formatParseErrorInject(
			`Stop asserting file state. Reply with ONLY these two lines and nothing else:\n${template}`,
		);
	}
	return formatParseErrorInject(
		"Do not guess file contents or existence. Reply with only the tool line plus JSON (read/edit/bash as needed), then continue after the tool result.",
	);
}

function formatIncompleteFenceStallResumeInject(userText: string, attempt: number): string {
	const paths = extractAbsolutePaths(userText);
	const path = paths[0];
	if (attempt >= 2 && path && userPromptExpectsFileToolAction(userText)) {
		const template = `tool\n${JSON.stringify({ name: "read", arguments: { path } })}`;
		return formatParseErrorInject(
			`Tool fence generation stopped mid-stream. Reply with ONLY these two lines and nothing else:\n${template}`,
		);
	}
	return formatParseErrorInject(
		"Tool fence generation stopped mid-stream. Output a complete tool fence from scratch (tool line plus full JSON). Do not continue the partial fence.",
	);
}

type StableTextGuardState = {
	parseMicroLoopUsed?: boolean;
	fabricationGuardAttempts?: number;
	traycerReplyGuardAttempts?: number;
	expectsTraycerReply?: boolean;
	traycerEnvelope?: TraycerAgentMessageEnvelope;
	bridgeMode?: boolean;
	planContinuationAttempts?: number;
	incompleteFenceResumeAttempts?: number;
	echoVerificationAttempts?: number;
	toolErrorRetryUsed?: boolean;
	finalAnswerNudgeUsed?: boolean;
	taskContinueNudgeUsed?: boolean;
	userText?: string;
	expectedToolResultBody?: string;
	toolResultBodies?: string[];
	allowProseOnly?: boolean;
};

const MAX_FABRICATION_GUARD_ATTEMPTS = 2;
const MAX_TRAYCER_REPLY_GUARD_ATTEMPTS = 2;
const MAX_PLAN_CONTINUATION_ATTEMPTS = 2;
const MAX_INCOMPLETE_FENCE_RESUME_ATTEMPTS = 2;
// OpenCLI 2.0.3 era: ChatGPT web truncates tool fences mid-generation at a
// meaningful rate. Re-enable the stall-resume loop (nudge + regenerate, capped)
// so truncated fences are recovered instead of killing the turn.
const STALL_RESUME_ENABLED = true;
const MAX_ECHO_VERIFICATION_ATTEMPTS = 1;
const MAX_TOOL_ERROR_RETRY_ATTEMPTS = 1;

type TurnMetrics = {
	fabricationGuardAttempts: number;
	planContinuationAttempts: number;
	incompleteFenceResumeAttempts: number;
	echoVerificationAttempts: number;
	fenceViaGuardAttempt: number;
};

let turnMetrics: TurnMetrics = {
	fabricationGuardAttempts: 0,
	planContinuationAttempts: 0,
	incompleteFenceResumeAttempts: 0,
	echoVerificationAttempts: 0,
	fenceViaGuardAttempt: 0,
};

function resetTurnMetrics(): void {
	turnMetrics = {
		fabricationGuardAttempts: 0,
		planContinuationAttempts: 0,
		incompleteFenceResumeAttempts: 0,
		echoVerificationAttempts: 0,
		fenceViaGuardAttempt: 0,
	};
	resetStreamEventMarkers();
}

let streamEventFirstText = false;
let streamEventFirstTool = false;

function resetStreamEventMarkers(): void {
	streamEventFirstText = false;
	streamEventFirstTool = false;
}

function logFirstStreamEvent(kind: "text_delta" | "toolcall"): void {
	if (kind === "text_delta") {
		if (streamEventFirstText) {
			return;
		}
		streamEventFirstText = true;
	} else if (streamEventFirstTool) {
		return;
	} else {
		streamEventFirstTool = true;
	}
	debugLog(`stream event ts=${Date.now()} kind=${kind}`);
}

function logTurnOutcome(classification: string): void {
	debugLog(`turn outcome: ${classification}`);
}

function logTurnOutcomeFromMetrics(taskSucceeded: boolean): void {
	const suffix = taskSucceeded ? "" : "-task-failed";
	if (turnMetrics.echoVerificationAttempts > 0) {
		logTurnOutcome(`echo-loop-converted${suffix}`);
		return;
	}
	if (turnMetrics.incompleteFenceResumeAttempts > 0) {
		logTurnOutcome(`stall-resume-converted${suffix}`);
		return;
	}
	if (turnMetrics.fenceViaGuardAttempt === 2) {
		logTurnOutcome(`guard-converted-2${suffix}`);
		return;
	}
	if (turnMetrics.fenceViaGuardAttempt === 1) {
		logTurnOutcome(`guard-converted-1${suffix}`);
		return;
	}
	if (turnMetrics.planContinuationAttempts > 0) {
		logTurnOutcome(`plan-continuation-converted${suffix}`);
		return;
	}
	logTurnOutcome(`direct-fence${suffix}`);
}

function logTurnOutcomeSuccess(): void {
	logTurnOutcomeFromMetrics(true);
}

function looksLikeToolFailureResult(body: string): boolean {
	const normalized = body.trim();
	if (!normalized) {
		return false;
	}
	return (
		/^ERROR:/i.test(normalized) ||
		/\bENOENT\b/i.test(normalized) ||
		/no such file or directory/i.test(normalized) ||
		/command failed/i.test(normalized)
	);
}

function formatToolErrorRetryInject(): string {
	return formatParseErrorInject(
		"The last tool returned an error. Use the appropriate tools to complete the task before replying with a final answer.",
	);
}

function formatFinalAnswerNudgeInject(): string {
	return formatParseErrorInject(
		"The requested tools have already been run. Reply with your final answer in plain text only (no tool calls).",
	);
}

function formatTaskContinueInject(): string {
	return formatParseErrorInject(
		"Continue using tools to complete the user's request in a sensible order. Do not quote correction messages. When all steps are done, reply with the final answer only.",
	);
}

function formatPlanContinuationInject(): string {
	return formatParseErrorInject(
		"Plan acknowledged. Proceed with step 1 now: reply with only the tool line plus JSON for that step (one tool per reply). Do not repeat the plan.",
	);
}

function stripChatGPTInlineArtifacts(text: string): string {
	return String(text || "")
		.replace(/\uE200[^\uE201]*\uE201/g, "")
		.trim();
}

function normalizeEchoText(text: string): string {
	return stripChatGPTInlineArtifacts(text).replace(/\s+/g, " ");
}

function looksLikeToolConfirmationOnly(body: string): boolean {
	const trimmed = body.trim();
	if (!trimmed || looksLikeToolFailureResult(trimmed)) {
		return false;
	}
	return (
		/^Successfully (replaced|edited|updated|wrote|created)/i.test(trimmed) ||
		/^Edit (completed|successful)/i.test(trimmed) ||
		/^File (written|updated|created)/i.test(trimmed) ||
		/^Replaced text in/i.test(trimmed) ||
		(/^.{0,240}$/s.test(trimmed) &&
			!trimmed.includes("\n") &&
			/success|complete|done|replaced/i.test(trimmed))
	);
}

function collectSubstantiveToolResultBodies(bodies: string[]): string[] {
	return bodies.filter(
		(body) =>
			body.trim() &&
			!looksLikeToolConfirmationOnly(body) &&
			!looksLikeToolFailureResult(body),
	);
}

function echoVerificationAgainstToolResults(
	displayProse: string,
	toolBodies: string[],
): "pass" | "prefix" | "absent" {
	const normalizedProse = normalizeEchoText(displayProse);
	if (!toolBodies.length) {
		return "pass";
	}
	const substantive = collectSubstantiveToolResultBodies(toolBodies);
	const targets = substantive.length ? substantive : toolBodies;
	for (const body of targets) {
		const check = echoVerificationCheck(normalizedProse, normalizeEchoText(body));
		if (check === "pass") {
			return "pass";
		}
	}
	const lastBody = toolBodies[toolBodies.length - 1] ?? "";
	if (looksLikeToolConfirmationOnly(lastBody) && normalizedProse.length > 0) {
		debugLog("echo verification: skip confirmation-only last tool result (multi-step final answer)");
		return "pass";
	}
	return echoVerificationCheck(normalizedProse, normalizeEchoText(lastBody));
}

function echoVerificationCheck(
	normalizedProse: string,
	normalizedToolValue: string,
): "pass" | "prefix" | "absent" {
	if (!normalizedToolValue) {
		return "pass";
	}
	if (normalizedProse.includes(normalizedToolValue)) {
		return "pass";
	}
	if (
		normalizedProse.length > 0 &&
		normalizedToolValue.startsWith(normalizedProse) &&
		normalizedProse !== normalizedToolValue
	) {
		return "prefix";
	}
	if (normalizedProse.length > 0) {
		return "absent";
	}
	return "pass";
}

function formatEchoVerificationInject(): string {
	return formatParseErrorInject(
		"Echo the complete tool result value verbatim. Do not truncate or abbreviate.",
	);
}

async function finishProseAfterEchoVerification(
	displayProse: string,
	conversationIdForTurn: string,
	signal: AbortSignal | undefined,
	pollBudgetMs: number,
	stream: AssistantMessageEventStream,
	output: AssistantMessage,
	contentIndex: number,
	guards: StableTextGuardState,
	turnStart: number,
): Promise<void> {
	const toolBody = guards.expectedToolResultBody;
	if (!toolBody || !guards.allowProseOnly) {
		const userText = guards.userText ?? "";
		if (
			!guards.allowProseOnly &&
			userText &&
			userPromptExpectsFileToolAction(userText) &&
			proseLooksLikePlanOutline(displayProse)
		) {
			logTurnOutcome("plan-only-incomplete");
			throw new Error("adapter_failure: plan-only response without tool execution");
		}
		finishProseOnly(stream, output, contentIndex, displayProse);
		logTurnOutcomeSuccess();
		return;
	}

	if (looksLikeToolFailureResult(toolBody)) {
		if (!guards.toolErrorRetryUsed) {
			debugLog(`tool error retry attempt 1/${MAX_TOOL_ERROR_RETRY_ATTEMPTS} preview=${toolBody.slice(0, 80)}`);
			const retryRaw = await injectAndPoll(
				conversationIdForTurn,
				formatToolErrorRetryInject(),
				signal,
				pollBudgetMs,
				stream,
				output,
				guards,
				turnStart,
			);
			await processStableAssistantText(
				retryRaw,
				conversationIdForTurn,
				signal,
				pollBudgetMs,
				stream,
				output,
				{
					...guards,
					toolErrorRetryUsed: true,
				},
				turnStart,
			);
			return;
		}
		debugLog(`tool error retry exhausted preview=${toolBody.slice(0, 80)}`);
		logTurnOutcomeFromMetrics(false);
		throw new Error("adapter_failure: tool error result shipped as final answer");
	}

	if (looksLikeGiveUpProse(displayProse) || looksLikeInjectParrot(displayProse)) {
		const reason = looksLikeInjectParrot(displayProse) ? "inject parrot" : "give-up prose";
		if (!guards.taskContinueNudgeUsed) {
			debugLog(`task continue nudge: ${reason} preview=${displayProse.slice(0, 80)}`);
			const retryRaw = await injectAndPoll(
				conversationIdForTurn,
				formatTaskContinueInject(),
				signal,
				pollBudgetMs,
				stream,
				output,
				guards,
				turnStart,
			);
			await processStableAssistantText(
				retryRaw,
				conversationIdForTurn,
				signal,
				pollBudgetMs,
				stream,
				output,
				{
					...guards,
					taskContinueNudgeUsed: true,
				},
				turnStart,
			);
			return;
		}
		debugLog(`task continue nudge exhausted after ${reason}`);
		logTurnOutcomeFromMetrics(false);
		throw new Error(`adapter_failure: ${reason} after task continue nudge`);
	}

	// Echo verification removed: it required the prose to contain the entire tool result
	// verbatim, and compared against the untruncated body the model was never shown.
	// Unsatisfiable for any real file read. Pi already shows full tool output to the user.
	finishProseOnly(stream, output, contentIndex, displayProse);
	logTurnOutcomeSuccess();
}

function emitToolCallAndFinish(
	stream: AssistantMessageEventStream,
	output: AssistantMessage,
	name: string,
	args: Record<string, unknown>,
): void {
	const toolCall: ToolCall = {
		type: "toolCall",
		id: randomUUID(),
		name,
		arguments: args,
	};
	const contentIndex = output.content.length;
	output.content.push(toolCall);
	logFirstStreamEvent("toolcall");
	stream.push({ type: "toolcall_start", contentIndex, partial: output });
	stream.push({ type: "toolcall_end", contentIndex, toolCall, partial: output });
	output.stopReason = "toolUse";
	if (turnMetrics.fabricationGuardAttempts > 0) {
		turnMetrics.fenceViaGuardAttempt = turnMetrics.fabricationGuardAttempts;
	}
	if (name === TRAYCER_SEND_MESSAGE_TOOL) {
		logTurnOutcome("reply-tool-fence-emitted");
	}
	if (turnMetrics.planContinuationAttempts > 0) {
		logTurnOutcome("plan-continuation-converted");
	}
	debugLog(
		`emit ToolCall name=${name} id=${toolCall.id} piTurnInFlight=${piTurnInFlight} (turn lock held)`,
	);
	stream.push({ type: "done", reason: "toolUse", message: output });
	stream.end();
}

function emitDisplaySuffix(
	stream: AssistantMessageEventStream,
	output: AssistantMessage,
	contentIndex: number,
	rawAssistantText: string,
	lastEmittedDisplayText: string,
): string {
	const displayText = toStreamDisplayText(rawAssistantText);
	return emitTextSuffix(stream, output, contentIndex, displayText, lastEmittedDisplayText);
}

function finishProseWithParseFailure(
	stream: AssistantMessageEventStream,
	output: AssistantMessage,
	contentIndex: number,
	displayProse: string,
	reason: string,
): void {
	const errProse = displayProse
		? `${displayProse}\n\n[Tool parse error: ${reason}]`
		: `[Tool parse error: ${reason}]`;
	finishProseOnly(stream, output, contentIndex, errProse);
}

async function askOnConversation(
	conversationIdForAsk: string,
	text: string,
	signal: AbortSignal | undefined,
): Promise<void> {
	const askArgs = [
		"chatgpt",
		"ask",
		text,
		"-f",
		"json",
		"--wait",
		"false",
		"--timeout",
		String(ASK_OPENCLI_TIMEOUT_S),
		"--window",
		"background",
		"--trace",
		"retain-on-failure",
		"--conversation",
		conversationIdForAsk,
	];
	const askResult = await spawnOpenCli(askArgs, { signal, timeout: ASK_TIMEOUT_MS });
	if (signal?.aborted) {
		throw new Error("aborted");
	}
	if (askResult.killed) {
		throw new Error("timeout");
	}
	if (askResult.code !== 0) {
		debugLog(
			`inject ask failed code=${askResult.code} stderr=${askResult.stderr.slice(0, 300)}`,
		);
		throw mapExecFailure(askResult);
	}
	const askRows = parseJsonRows<OpenCliAskRow>(askResult.stdout);
	const askRow = askRows[0];
	if (!askRow?.conversationId) {
		throw new Error("adapter_failure: missing conversationId on inject ask");
	}
	persistConversationId(askRow.conversationId);
}

function getUserTexts(rows: OpenCliMessageRow[]): string[] {
	return rows
		.filter((row) => row.Role === "User")
		.map((row) => String(row.Text ?? "").trim())
		.filter(Boolean);
}

async function waitForInjectOnThread(
	conversationIdForRead: string,
	injectText: string,
	signal: AbortSignal | undefined,
	timeoutMs = 30_000,
): Promise<void> {
	const injectMarker = injectText.slice(0, 48);
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (signal?.aborted) {
			throw new Error("aborted");
		}
		const result = await spawnOpenCli(
			[
				"chatgpt",
				"detail",
				conversationIdForRead,
				"-f",
				"json",
				"--markdown",
				"true",
				"--wait",
				"false",
				"--window",
				"background",
			],
			{ signal, timeout: 15_000 },
		);
		if (result.code === 0 && !result.killed) {
			const userTexts = getUserTexts(parseJsonRows<OpenCliMessageRow>(result.stdout));
			if (userTexts.some((text) => text.includes(injectMarker) || text.includes("[Tool result: parse_error]"))) {
				debugLog(`inject visible on thread userMsgCount=${userTexts.length}`);
				return;
			}
		}
		await sleep(750, signal);
	}
	debugLog(`inject visibility wait timed out marker=${injectMarker.slice(0, 40)}`);
}

async function injectAndPoll(
	conversationIdForTurn: string,
	injectText: string,
	signal: AbortSignal | undefined,
	deadlineMs: number,
	stream: AssistantMessageEventStream,
	output: AssistantMessage,
	guards: StableTextGuardState,
	turnStart: number,
): Promise<string> {
	debugLog(
		`micro-loop inject chars=${injectText.length} preview=${injectText.slice(0, 80)} piTurnInFlight=${piTurnInFlight}`,
	);
	const preInjectBaseline = await readAssistantBaseline(conversationIdForTurn, signal);
	await askOnConversation(conversationIdForTurn, injectText, signal);
	await waitForInjectOnThread(conversationIdForTurn, injectText, signal);
	return pollAssistantTextWithStallRecovery(
		conversationIdForTurn,
		preInjectBaseline,
		signal,
		turnStart,
		stream,
		output,
		guards,
	);
}

async function processStableAssistantText(
	rawFinalText: string,
	conversationIdForTurn: string,
	signal: AbortSignal | undefined,
	pollBudgetMs: number,
	stream: AssistantMessageEventStream,
	output: AssistantMessage,
	guards: StableTextGuardState = {},
	turnStart: number,
): Promise<void> {
	if (!rawFinalText.trim()) {
		throw new Error("adapter_failure: empty assistant response");
	}

	const bridgeMode = guards.bridgeMode ?? isBridgeMode();
	const displayProse = bridgeMode ? displayProseFromRaw(rawFinalText) : rawFinalText;
	const contentIndex = resolveTextContentIndex(output, stream);

	if (!bridgeMode) {
		const fence = findFirstToolFence(rawFinalText);
		let prose = displayProse;
		if (fence) {
			const stripped = displayProseFromRaw(rawFinalText);
			prose = stripped ? `${stripped}\n\n${B1_FENCE_NOTICE}` : B1_FENCE_NOTICE;
			debugLog("B1 fence detected: appended chat-only notice, no inject");
		}
		finishProseOnly(stream, output, contentIndex, prose);
		return;
	}

	const fence = findFirstToolFence(rawFinalText);
	if (!fence) {
		if (looksLikeIncompleteToolBlock(rawFinalText)) {
			rejectIncompleteFenceAttempt(rawFinalText, "processStableAssistantText incomplete fence attempt");
		}
		const userText = guards.userText ?? "";
		const replyAttempts = guards.traycerReplyGuardAttempts ?? 0;
		if (
			!guards.allowProseOnly &&
			shouldRejectProseWithoutTraycerReplyTool(guards.expectsTraycerReply, displayProse)
		) {
			if (replyAttempts >= MAX_TRAYCER_REPLY_GUARD_ATTEMPTS) {
				debugLog(
					`traycer reply guard exhausted after ${replyAttempts} nudges preview=${displayProse.slice(0, 80)}`,
				);
				logTurnOutcome("reply-tool-guard-exhaustion");
				throw new Error("adapter_failure: model refused traycer_send_message fence after reply guard");
			}
			debugLog(
				`traycer reply guard attempt ${replyAttempts + 1}/${MAX_TRAYCER_REPLY_GUARD_ATTEMPTS} prose-only parent reply rejected preview=${displayProse.slice(0, 80)}`,
			);
			const injectText = formatTraycerReplyGuardInject(
				guards.traycerEnvelope ?? { expectsReply: true },
				replyAttempts + 1,
				userText,
			);
			const retryRaw = await injectAndPoll(
				conversationIdForTurn,
				injectText,
				signal,
				pollBudgetMs,
				stream,
				output,
				guards,
				turnStart,
			);
			await processStableAssistantText(
				retryRaw,
				conversationIdForTurn,
				signal,
				pollBudgetMs,
				stream,
				output,
				{
					...guards,
					traycerReplyGuardAttempts: replyAttempts + 1,
				},
				turnStart,
			);
			return;
		}
		const guardAttempts = guards.fabricationGuardAttempts ?? 0;
		if (
			!guards.allowProseOnly &&
			userText &&
			shouldRejectProseWithoutTool(userText, displayProse)
		) {
			if (guardAttempts >= MAX_FABRICATION_GUARD_ATTEMPTS) {
				debugLog(
					`fabrication guard exhausted after ${guardAttempts} nudges preview=${displayProse.slice(0, 80)}`,
				);
				logTurnOutcome("exhaustion-error");
				throw new Error("adapter_failure: model refused tool fence after fabrication guard");
			}
			turnMetrics.fabricationGuardAttempts = guardAttempts + 1;
			debugLog(
				`fabrication guard attempt ${guardAttempts + 1}/${MAX_FABRICATION_GUARD_ATTEMPTS} prose-only file answer rejected preview=${displayProse.slice(0, 80)}`,
			);
			const injectText = formatFabricationGuardInject(userText, guardAttempts + 1);
			const retryRaw = await injectAndPoll(
				conversationIdForTurn,
				injectText,
				signal,
				pollBudgetMs,
				stream,
				output,
				guards,
				turnStart,
			);
			await processStableAssistantText(
				retryRaw,
				conversationIdForTurn,
				signal,
				pollBudgetMs,
				stream,
				output,
				{
					...guards,
					fabricationGuardAttempts: guardAttempts + 1,
				},
				turnStart,
			);
			return;
		}
		if (
			!guards.allowProseOnly &&
			userText &&
			userPromptExpectsFileToolAction(userText) &&
			proseLooksLikePlanOutline(displayProse)
		) {
			const planAttempts = guards.planContinuationAttempts ?? 0;
			if (planAttempts >= MAX_PLAN_CONTINUATION_ATTEMPTS) {
				debugLog(
					`plan continuation exhausted after ${planAttempts} injects preview=${displayProse.slice(0, 80)}`,
				);
				logTurnOutcome("plan-only-incomplete");
				throw new Error("adapter_failure: plan-only response without tool execution");
			}
			turnMetrics.planContinuationAttempts = planAttempts + 1;
			debugLog(
				`plan continuation inject attempt ${planAttempts + 1}/${MAX_PLAN_CONTINUATION_ATTEMPTS} preview=${displayProse.slice(0, 80)}`,
			);
			const retryRaw = await injectAndPoll(
				conversationIdForTurn,
				formatPlanContinuationInject(),
				signal,
				pollBudgetMs,
				stream,
				output,
				guards,
				turnStart,
			);
			await processStableAssistantText(
				retryRaw,
				conversationIdForTurn,
				signal,
				pollBudgetMs,
				stream,
				output,
				{
					...guards,
					planContinuationAttempts: planAttempts + 1,
				},
				turnStart,
			);
			return;
		}
		await finishProseAfterEchoVerification(
			displayProse,
			conversationIdForTurn,
			signal,
			pollBudgetMs,
			stream,
			output,
			contentIndex,
			guards,
			turnStart,
		);
		return;
	}

	const parsed = parseFencePayload(fence.jsonBody);
	if (!parsed.ok) {
		if (!guards.parseMicroLoopUsed) {
			const injectText = formatParseErrorInject(parsed.reason);
			const retryRaw = await injectAndPoll(
				conversationIdForTurn,
				injectText,
				signal,
				pollBudgetMs,
				stream,
				output,
				guards,
				turnStart,
			);
			await processStableAssistantText(
				retryRaw,
				conversationIdForTurn,
				signal,
				pollBudgetMs,
				stream,
				output,
				{
					...guards,
					parseMicroLoopUsed: true,
				},
				turnStart,
			);
			return;
		}
		debugLog(`fence parse error after micro-loop: ${parsed.reason}`);
		finishProseWithParseFailure(stream, output, contentIndex, displayProse, parsed.reason);
		return;
	}

	if (!isKnownToolName(parsed.name)) {
		if (!guards.parseMicroLoopUsed) {
			const injectText = formatParseErrorInject(`unknown tool "${parsed.name}"`, parsed.name);
			const retryRaw = await injectAndPoll(
				conversationIdForTurn,
				injectText,
				signal,
				pollBudgetMs,
				stream,
				output,
				guards,
				turnStart,
			);
			await processStableAssistantText(
				retryRaw,
				conversationIdForTurn,
				signal,
				pollBudgetMs,
				stream,
				output,
				{
					...guards,
					parseMicroLoopUsed: true,
				},
				turnStart,
			);
			return;
		}
		debugLog(`fence unknown tool after micro-loop: ${parsed.name}`);
		finishProseWithParseFailure(
			stream,
			output,
			contentIndex,
			displayProse,
			`unknown tool "${parsed.name}"`,
		);
		return;
	}

	const hash = fenceHash(parsed.normalizedJson);
	// Dedup disabled: the Set clears on agent_start (once per user prompt), not per LLM
	// call, so read-edit-read was impossible -- the verifying re-read was suppressed.
	if (false as boolean) {
		debugLog(`fence already consumed hash=${hash}`);
		if (!displayProse.trim()) {
			if (!guards.finalAnswerNudgeUsed) {
				debugLog("consumed fence with empty prose: nudging for final answer");
				const retryRaw = await injectAndPoll(
					conversationIdForTurn,
					formatFinalAnswerNudgeInject(),
					signal,
					pollBudgetMs,
					stream,
					output,
					guards,
					turnStart,
				);
				await processStableAssistantText(
					retryRaw,
					conversationIdForTurn,
					signal,
					pollBudgetMs,
					stream,
					output,
					{
						...guards,
						finalAnswerNudgeUsed: true,
					},
					turnStart,
				);
				return;
			}
			debugLog("final answer nudge exhausted after consumed fence");
			logTurnOutcomeFromMetrics(false);
			throw new Error("adapter_failure: empty final answer after consumed duplicate fence");
		}
		debugLog(`fence already consumed hash=${hash}, prose-only done`);
		await finishProseAfterEchoVerification(
			displayProse,
			conversationIdForTurn,
			signal,
			pollBudgetMs,
			stream,
			output,
			contentIndex,
			guards,
			turnStart,
		);
		return;
	}
	consumedFenceHashes.add(hash);

	if (displayProse) {
		finalizeText(stream, output, contentIndex, displayProse);
	} else if (output.content[contentIndex]?.type === "text") {
		const block = output.content[contentIndex];
		if (block.type === "text") {
			block.text = "";
		}
		stream.push({ type: "text_end", contentIndex, content: "", partial: output });
	}

	emitToolCallAndFinish(stream, output, parsed.name, parsed.arguments);
}

function resolveTextContentIndex(
	output: AssistantMessage,
	stream: AssistantMessageEventStream,
): number {
	if (output.content.length > 0 && output.content[output.content.length - 1]?.type === "text") {
		return output.content.length - 1;
	}
	return ensureTextBlock(output, stream);
}

function finishProseOnly(
	stream: AssistantMessageEventStream,
	output: AssistantMessage,
	contentIndex: number,
	displayProse: string,
): void {
	finalizeText(stream, output, contentIndex, displayProse);
	output.stopReason = "stop";
	stream.push({ type: "done", reason: "stop", message: output });
	releaseTurnLockIfHeld();
	stream.end();
}

type OutboundKind = "bootstrap" | "user" | "inject";

type OpenCliStatusRow = {
	Status?: string;
	Login?: string;
	Url?: string;
};

type OpenCliAskRow = {
	conversationId?: string;
	conversationUrl?: string;
	tool?: string;
	response?: string;
};

type OpenCliMessageRow = {
	Index?: number;
	Role?: string;
	Text?: string;
	Generating?: boolean;
	StableSeconds?: number;
};

type SpawnResult = {
	stdout: string;
	stderr: string;
	code: number;
	killed: boolean;
	spawnError?: string;
};

let extensionApi: ExtensionAPI | undefined;
let conversationId: string | undefined;
let chatOnlyNotified = false;
let bridgeModeNotified = false;
let piTurnInFlight = false;
const consumedFenceHashes = new Set<string>();

export function isChatGptPiTurnInFlight(): boolean {
	return piTurnInFlight;
}

function debugLog(message: string): void {
	if (process.env.OPENCLI_CHATGPT_DEBUG === "1") {
		console.error(`[opencli-chatgpt] ${message}`);
	}
}

function logOpenCliExtractionStderr(stderr: string): void {
	for (const line of stderr.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed) {
			continue;
		}
		if (trimmed.includes("extraction: prepare")) {
			debugLog(trimmed);
			continue;
		}
		if (line.includes("extraction: source=api")) {
			const withForeground = /foreground=/.test(trimmed)
				? trimmed
				: `${trimmed} foreground=false`;
			debugLog(withForeground);
			continue;
		}
		if (trimmed.includes("model: active=")) {
			debugLog(trimmed);
		}
	}
}

function logContinuityReuse(existingId: string | undefined): void {
	if (existingId) {
		debugLog(`continuity: conversationId=${existingId} reused=true`);
	} else {
		debugLog("continuity: conversationId= reused=false");
	}
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) {
			reject(new Error("aborted"));
			return;
		}
		const timer = setTimeout(resolve, ms);
		if (signal) {
			signal.addEventListener(
				"abort",
				() => {
					clearTimeout(timer);
					reject(new Error("aborted"));
				},
				{ once: true },
			);
		}
	});
}

function isChatGptWebModel(model: Model<any> | undefined): boolean {
	return model?.provider === PROVIDER_ID;
}

function isTraycerPiA2AChildEnv(): boolean {
	return Boolean(
		process.env.TRAYCER_PI_A2A_URL &&
			process.env.TRAYCER_PI_A2A_TOKEN &&
			process.env.TRAYCER_PI_A2A_SESSION,
	);
}

function isTraycerA2ASession(): boolean {
	return isKnownToolName(TRAYCER_SEND_MESSAGE_TOOL) || isTraycerPiA2AChildEnv();
}

function userMessageHasTraycerAgentEnvelope(rawUserMessage: string): boolean {
	return isTraycerGuiAgentEnvelope(rawUserMessage) || isTraycerPiChildAgentEnvelope(rawUserMessage);
}

function isBridgeMode(): boolean {
	if (extensionApi?.getFlag("chatgpt-bridge") === true) {
		return true;
	}
	if (process.env.PI_CHATGPT_BRIDGE === "1") {
		return true;
	}
	if (isTraycerA2ASession()) {
		return true;
	}
	return false;
}

function isBridgeModeForUserMessage(rawUserMessage: string): boolean {
	if (isBridgeMode()) {
		return true;
	}
	return userMessageHasTraycerAgentEnvelope(rawUserMessage);
}

function ensureBridgeToolsForTurn(rawUserMessage: string): boolean {
	const bridgeMode = isBridgeModeForUserMessage(rawUserMessage);
	if (bridgeMode) {
		restoreDefaultTools();
	}
	return bridgeMode;
}

function truncateUtf8(text: string, maxBytes: number): string {
	const buf = Buffer.from(text, "utf8");
	if (buf.length <= maxBytes) {
		return text;
	}
	let end = maxBytes;
	while (end > 0 && (buf[end] & 0xc0) === 0x80) {
		end -= 1;
	}
	return buf.subarray(0, end).toString("utf8");
}

function extractToolResultText(message: ToolResultMessage): string {
	const { content } = message;
	if (typeof content === "string") {
		return content;
	}
	return content
		.filter((block): block is TextContent => block.type === "text")
		.map((block) => block.text)
		.join("\n")
		.trim();
}

function isTraycerPiChildEnvelopeLine(line: string): boolean {
	const trimmed = line.trim();
	return (
		trimmed.startsWith(TRAYCER_PI_AGENT_MESSAGE_PREFIX) ||
		trimmed.startsWith(TRAYCER_PI_REPLY_EXPECTED_PREFIX) ||
		trimmed.startsWith(TRAYCER_AGENT_MESSAGE_MARKER)
	);
}

function splitPiInjectedUserMessage(raw: string): {
	context: string;
	prompt: string;
	hasInjectedContext: boolean;
} {
	const text = raw.trim();
	if (!text) {
		return { context: "", prompt: "", hasInjectedContext: false };
	}

	const contextParts: string[] = [];
	let remainder = text;

	if (remainder.startsWith(WORKSPACE_DIRECTORIES_HEADER)) {
		const agentIdx = remainder.indexOf(`\n${TRAYCER_AGENT_MESSAGE_MARKER}`);
		const piAgentIdx = remainder.indexOf(`\n${TRAYCER_PI_AGENT_MESSAGE_PREFIX}`);
		const skillsIdx = remainder.indexOf("\n<selected_skills>");
		let cut = -1;
		if (agentIdx >= 0) {
			cut = agentIdx;
		} else if (piAgentIdx >= 0) {
			cut = piAgentIdx;
		} else if (skillsIdx >= 0) {
			cut = skillsIdx;
		} else {
			const lines = remainder.split("\n");
			let contentStart = lines.length;
			for (let i = 0; i < lines.length; i += 1) {
				const trimmed = lines[i].trim();
				if (
					i > 0 &&
					trimmed !== "" &&
					!trimmed.startsWith("- ") &&
					!trimmed.startsWith("Your primary working directory")
				) {
					contentStart = i;
					break;
				}
			}
			if (contentStart < lines.length) {
				contextParts.push(lines.slice(0, contentStart).join("\n").trimEnd());
				remainder = lines.slice(contentStart).join("\n").trim();
			} else {
				return { context: remainder, prompt: "", hasInjectedContext: true };
			}
		}
		if (cut >= 0) {
			contextParts.push(remainder.slice(0, cut).trimEnd());
			remainder = remainder.slice(cut).trimStart();
		}
	}

	if (remainder.includes(TRAYCER_AGENT_MESSAGE_MARKER)) {
		const lines = remainder.split("\n");
		const envelopeLines: string[] = [];
		let idx = 0;
		while (idx < lines.length && lines[idx].trim().startsWith(TRAYCER_AGENT_MESSAGE_MARKER)) {
			envelopeLines.push(lines[idx]);
			idx += 1;
		}
		while (idx < lines.length && lines[idx].trim() === "") {
			idx += 1;
		}
		if (envelopeLines.length > 0) {
			contextParts.push(envelopeLines.join("\n"));
			remainder = lines.slice(idx).join("\n").trim();
		}
	}

	if (remainder.startsWith(TRAYCER_PI_AGENT_MESSAGE_PREFIX)) {
		const lines = remainder.split("\n");
		const envelopeLines: string[] = [];
		let idx = 0;
		while (idx < lines.length && isTraycerPiChildEnvelopeLine(lines[idx] ?? "")) {
			envelopeLines.push(lines[idx]);
			idx += 1;
		}
		while (idx < lines.length && lines[idx].trim() === "") {
			idx += 1;
		}
		if (envelopeLines.length > 0) {
			contextParts.push(envelopeLines.join("\n"));
			remainder = lines.slice(idx).join("\n").trim();
		}
	}

	if (remainder.startsWith("<selected_skills>")) {
		const end = remainder.indexOf("</selected_skills>");
		if (end >= 0) {
			contextParts.push(remainder.slice(0, end + "</selected_skills>".length).trimEnd());
			remainder = remainder.slice(end + "</selected_skills>".length).trim();
		}
	}

	const context = contextParts.filter(Boolean).join("\n\n");
	return {
		context,
		prompt: remainder,
		hasInjectedContext: context.length > 0,
	};
}

function composeDelimitedAsk(brief: string | undefined, rawUserMessage: string): string {
	const { context, prompt } = splitPiInjectedUserMessage(rawUserMessage);
	const sections: string[] = [];
	if (brief) {
		sections.push(brief);
	}
	if (context) {
		sections.push("", context);
	}
	sections.push("", BOOTSTRAP_PROMPT_DELIMITER, "", BOOTSTRAP_PROMPT_LABEL, "", prompt);
	return sections.join("\n").trimStart();
}

function composeDelimitedUserAsk(rawUserMessage: string): string {
	const { hasInjectedContext } = splitPiInjectedUserMessage(rawUserMessage);
	if (!hasInjectedContext) {
		return rawUserMessage;
	}
	const brief = userMessageExpectsTraycerReplyTool(rawUserMessage)
		? buildTraycerReplyBrief()
		: undefined;
	return composeDelimitedAsk(brief, rawUserMessage);
}

function getUserPromptForGuards(rawUserMessage: string): string {
	if (rawUserMessage.includes(BOOTSTRAP_PROMPT_LABEL)) {
		const labelIdx = rawUserMessage.indexOf(BOOTSTRAP_PROMPT_LABEL);
		return rawUserMessage.slice(labelIdx + BOOTSTRAP_PROMPT_LABEL.length).trim();
	}
	const split = splitPiInjectedUserMessage(rawUserMessage);
	return split.hasInjectedContext ? split.prompt : rawUserMessage;
}

function formatToolResult(message: ToolResultMessage): string {
	const name = message.toolName ?? "unknown";
	let body = extractToolResultText(message);
	if (message.isError) {
		body = `ERROR: ${body}`;
	}
	body = truncateUtf8(body, INJECT_TRUNCATE_BYTES);
	return `[Tool result: ${name}]\n${body}`;
}

function getLatestUserMessage(context: Context): string {
	for (let i = context.messages.length - 1; i >= 0; i -= 1) {
		const message = context.messages[i];
		if (message.role === "user") {
			return extractTextFromUserMessage(message);
		}
	}
	return "";
}

function resolveOutboundMessage(
	context: Context,
	opts: { isFirstChatGptAsk: boolean },
): { kind: OutboundKind; text: string } {
	const tail = context.messages.at(-1);
	if (tail?.role === "toolResult") {
		return { kind: "inject", text: formatToolResult(tail) };
	}

	const userText = getLatestUserMessage(context);
	if (opts.isFirstChatGptAsk) {
		const bridgeMode = isBridgeModeForUserMessage(userText);
		const briefParts = [bridgeMode ? buildStartupBrief() : buildB1FenceTeachingBrief()];
		if (userMessageExpectsTraycerReplyTool(userText)) {
			briefParts.push(buildTraycerReplyBrief());
		}
		const brief = briefParts.join("\n\n");
		return { kind: "bootstrap", text: composeDelimitedAsk(brief, userText) };
	}
	return { kind: "user", text: composeDelimitedUserAsk(userText) };
}

function buildB1FenceTeachingBrief(): string {
	return [
		"You are running on Pi through ChatGPT web in chat-only mode (B1). Tool fences in your replies are shown to the user but not executed.",
		"",
		"To request a file read or edit, start your reply with a line containing only: tool",
		'Then on the next line emit JSON: {"name": "<tool>", "arguments": {<json object>}}',
		"(Code fences may be stripped by ChatGPT. The tool line plus JSON line is the required shape.)",
		"",
		"Example:",
		"  tool",
		'  {"name": "read", "arguments": {"path": "/path/to/file.txt"}}',
		"",
		"Rules:",
		"- When the user names a file path, your first reply must be only the tool line plus JSON (read/edit/bash as appropriate). Do not guess file existence or contents.",
		"- Emit at most one tool fence per reply.",
	].join("\n");
}

function extractTextFromUserMessage(message: UserMessage): string {
	const { content } = message;
	if (typeof content === "string") {
		return content;
	}
	return content
		.filter((block): block is { type: "text"; text: string } => block.type === "text")
		.map((block) => block.text)
		.join("\n")
		.trim();
}

function restoreConversationIdFromBranch(ctx: ExtensionContext): string | undefined {
	let latest: string | undefined;
	for (const entry of ctx.sessionManager.getBranch()) {
		if (entry.type === "custom" && entry.customType === ENTRY_TYPE) {
			const data = entry.data as { conversationId?: string } | undefined;
			if (data?.conversationId) {
				latest = data.conversationId;
			}
		}
	}
	return latest;
}

function persistConversationId(id: string): void {
	if (!extensionApi) {
		return;
	}
	if (conversationId === id) {
		return;
	}
	conversationId = id;
	extensionApi.appendEntry(ENTRY_TYPE, { conversationId: id });
	try {
		const markerPath = path.join(homedir(), ".pi", "agent", "chatgpt-gateway", "last-conversation.json");
		writeFileSync(markerPath, JSON.stringify({ conversationId: id, updatedAt: new Date().toISOString() }), "utf8");
	} catch (error) {
		debugLog(`last-conversation marker write failed: ${String(error).slice(0, 80)}`);
	}
	debugLog(`persist conversationId=${id}`);
	notifyGatewayConversationId(id, debugLog);
}

function applyChatOnlyTools(): void {
	if (!extensionApi) {
		return;
	}
	extensionApi.setActiveTools([]);
}

function restoreDefaultTools(): void {
	if (!extensionApi) {
		return;
	}
	const names = extensionApi.getAllTools().map((tool) => tool.name);
	extensionApi.setActiveTools(names);
}

function syncToolGating(model: Model<any> | undefined, ctx: ExtensionContext): void {
	if (!isChatGptWebModel(model)) {
		restoreDefaultTools();
		return;
	}
	if (isBridgeMode()) {
		restoreDefaultTools();
		const reason = extensionApi?.getFlag("chatgpt-bridge")
			? "flag"
			: process.env.PI_CHATGPT_BRIDGE === "1"
				? "env"
				: isTraycerPiA2AChildEnv()
					? "traycer-a2a-env"
					: "traycer-a2a-tool";
		debugLog(`tool gating: B2 bridge (${reason})`);
		if (!bridgeModeNotified && ctx.hasUI) {
			ctx.ui.notify("chatgpt-web bridge mode (B2). Tools enabled.", "info");
			bridgeModeNotified = true;
		}
		return;
	}
	applyChatOnlyTools();
	debugLog("tool gating: B1 chat-only");
	if (!chatOnlyNotified && ctx.hasUI) {
		ctx.ui.notify("chatgpt-web is chat-only (B1). Core tools disabled.", "info");
		chatOnlyNotified = true;
	}
}

function releaseTurnLockIfHeld(): void {
	releaseGatewayLease(debugLog);
}

function isInjectContinuation(context: Context): boolean {
	return context.messages.at(-1)?.role === "toolResult";
}

function buildStartupBrief(): string {
	const tools = extensionApi?.getAllTools() ?? [];
	const catalog =
		tools.length > 0
			? tools
					.map((tool) => {
						const line = tool.description.split("\n")[0]?.trim() || tool.description;
						return `- ${tool.name}: ${line}`;
					})
					.join("\n")
			: "- (no tools registered)";

	return [
		"You are a coding agent running on Pi through the ChatGPT web bridge.",
		"",
		"Available tools:",
		catalog,
		"",
		"To call a tool, start your reply with a line containing only: tool",
		"Then on the next line emit JSON: {\"name\": \"<tool>\", \"arguments\": {<json object>}}",
		"(Code fences may be stripped by ChatGPT. The tool line plus JSON line is the required shape.)",
		"",
		"Example (read a file, then echo the tool result verbatim):",
		"  User: Read /path/to/file.txt",
		"  Assistant (first reply — tool only, no prose):",
		"  tool",
		"  {\"name\": \"read\", \"arguments\": {\"path\": \"/path/to/file.txt\"}}",
		"  User: [Tool result: read]",
		"  file-contents-here",
		"  Assistant (after tool result — echo the EXACT value):",
		"  file-contents-here",
		"",
		"Rules:",
		"- Emit at most one ```tool block per assistant reply.",
		"- When the user names a file path, your first reply must be only the tool line plus JSON (read/edit/bash as appropriate). Do not state file existence or contents until after the tool runs.",
		"- When the user asks for multiple actions, first reply with a numbered plan only (no tool calls, no file-state claims). Then execute one tool call per subsequent reply and wait for the tool result before the next step.",
		"- Never simulate command output (no fake `cat:` lines or stderr-style messages).",
		"- Never claim file contents or command output you did not receive in a [Tool result: …] message.",
		"- After a tool runs, echo the tool result value verbatim and completely in your final reply.",
		"- When the user asks for multiple actions, run one tool call at a time in a sensible order (create files before reading them).",
		"- Do not stop with refusal or \"unable to verify\" prose while required steps remain. Use tools to finish, then answer.",
		"- Never repeat or quote system correction messages back to the user.",
		"- Tools run immediately without confirmation.",
		"- After each tool runs, a user message [Tool result: <name>] with the output will appear on this thread.",
		"- Pi shows full tool output. Injected thread messages may clip large results.",
		"- Reply conversationally when not calling a tool. Use tools when action beats guessing.",
		"- When an agent message says a reply is expected (Reply expected with responseId= on pi turns), reply via traycer_send_message (tool line plus JSON), not plain prose. Include responseId from the envelope when instructed.",
	].join("\n");
}

async function withGatewayLease<T>(
	context: Context,
	signal: AbortSignal | undefined,
	fn: () => Promise<T>,
): Promise<T> {
	if (signal?.aborted) {
		throw new Error("aborted");
	}

	const identity = getCachedGatewayIdentity();
	if (!identity) {
		debugLog("gateway_error: sessionKey unavailable (getSessionFile() null)");
		throw new Error("gateway_error: sessionKey unavailable (getSessionFile() null)");
	}

	const piTurnId = getCurrentPiTurnId();
	if (!piTurnId) {
		debugLog("gateway_error: piTurnId unavailable (agent_start not fired)");
		throw new Error("gateway_error: piTurnId unavailable (agent_start not fired)");
	}

	if (isInjectContinuation(context) && isLocalLeaseHeldForTurn()) {
		debugLog(`gateway: lease_reentrant piTurnId=${piTurnId}`);
		return fn();
	}

	if (isLocalLeaseHeld()) {
		const busy = new GatewayBusyError(identity.piSessionId, process.pid, 0, identity.sessionKey);
		debugLog(busy.message);
		throw busy;
	}

	try {
		acquireGatewayLease({
			identity,
			piTurnId,
			conversationId: conversationId ?? null,
			log: debugLog,
		});
		return await fn();
	} catch (error) {
		if (!(error instanceof GatewayBusyError)) {
			releaseTurnLockIfHeld();
		}
		if (error instanceof GatewayBusyError) {
			debugLog(error.message);
		}
		throw error;
	}
}

function spawnOpenCli(
	args: string[],
	options?: { signal?: AbortSignal; timeout?: number },
): Promise<SpawnResult> {
	return new Promise((resolve) => {
		const proc = spawn(OPENCLI_BIN, args, {
			cwd: process.env.HOME,
			// opencli's npm update-check keeps the event loop alive ~10.4s per spawn when
			// registry.npmjs.org is unreachable. CI=1 skips it (dist/src/update-check.js:63).
			env: { ...process.env, CI: "1" },
			shell: false,
			stdio: ["ignore", "pipe", "pipe"],
		});

		let stdout = "";
		let stderr = "";
		let killed = false;
		let timeoutId: ReturnType<typeof setTimeout> | undefined;

		const killProcess = (): void => {
			if (!killed) {
				killed = true;
				proc.kill("SIGTERM");
				setTimeout(() => {
					if (!proc.killed) {
						proc.kill("SIGKILL");
					}
				}, 5_000);
			}
		};

		if (options?.signal) {
			if (options.signal.aborted) {
				killProcess();
			} else {
				options.signal.addEventListener("abort", killProcess, { once: true });
			}
		}

		const timeoutMs = options?.timeout ?? ASK_TIMEOUT_MS;
		if (timeoutMs > 0) {
			timeoutId = setTimeout(killProcess, timeoutMs);
		}

		proc.stdout?.on("data", (data) => {
			stdout += data.toString();
		});
		proc.stderr?.on("data", (data) => {
			stderr += data.toString();
		});

		proc.on("close", (code) => {
			if (timeoutId) {
				clearTimeout(timeoutId);
			}
			if (options?.signal) {
				options.signal.removeEventListener("abort", killProcess);
			}
			resolve({ stdout, stderr, code: code ?? 0, killed });
		});

		proc.on("error", (err) => {
			if (timeoutId) {
				clearTimeout(timeoutId);
			}
			resolve({ stdout, stderr, code: 1, killed, spawnError: err.message });
		});
	});
}

function parseJsonRows<T>(stdout: string): T[] {
	const trimmed = stdout.trim();
	if (!trimmed) {
		return [];
	}
	const parsed = JSON.parse(trimmed) as T[] | T;
	const rows = Array.isArray(parsed) ? parsed : [parsed];
	// OpenCLI 2.0.x wraps `-f json` output in a {ok, data} envelope while 1.8.6
	// emitted the bare array/object. Unwrap the envelope when present so both
	// shapes resolve to the underlying data rows.
	if (
		rows.length === 1 &&
		rows[0] &&
		typeof rows[0] === "object" &&
		!Array.isArray(rows[0]) &&
		"data" in rows[0] &&
		Array.isArray((rows[0] as { data?: unknown }).data)
	) {
		return (rows[0] as { data: T[] }).data;
	}
	return rows;
}

function getAssistantTexts(rows: OpenCliMessageRow[]): string[] {
	return rows
		.filter((row) => row.Role === "Assistant")
		.map((row) => String(row.Text ?? "").trim());
}

async function preflightStatus(signal?: AbortSignal): Promise<void> {
	const result = await spawnOpenCli(["chatgpt", "status", "-f", "json"], {
		signal,
		timeout: 15_000,
	});
	if (result.killed) {
		throw new Error("bridge_unavailable");
	}
	if (result.spawnError) {
		throw new Error("bridge_unavailable");
	}
	if (result.code !== 0) {
		const combined = `${result.stderr}\n${result.stdout}`.toLowerCase();
		if (combined.includes("bridge") || combined.includes("extension")) {
			throw new Error("bridge_unavailable");
		}
		throw new Error("adapter_failure");
	}
	const rows = parseJsonRows<OpenCliStatusRow>(result.stdout);
	const row = rows[0];
	if (!row || row.Status !== "Connected") {
		throw new Error("bridge_unavailable");
	}
	if (row.Login !== "Yes") {
		throw new Error("auth_required");
	}
}

async function ensureChatGPTModelPreference(signal?: AbortSignal): Promise<void> {
	const configured = process.env.OPENCLI_CHATGPT_MODEL?.trim().toLowerCase();
	if (!configured) {
		return;
	}
	const result = await spawnOpenCli(["chatgpt", "model", configured, "-f", "json"], {
		signal,
		timeout: 60_000,
	});
	if (result.code === 0) {
		const rows = parseJsonRows<{ Model?: string; Status?: string }>(result.stdout);
		debugLog(
			`model: selected=${configured} label=${rows[0]?.Model ?? "unknown"} status=${rows[0]?.Status ?? "unknown"} transport=opencli`,
		);
	} else {
		debugLog(
			`model: selected=${configured} transport=opencli status=failed code=${result.code}`,
		);
	}
}

function mapExecFailure(result: SpawnResult): Error {
	if (result.killed) {
		return new Error("timeout");
	}
	const combined = `${result.stderr}\n${result.stdout}`;
	if (OPENCLI_TIMEOUT_PATTERN.test(combined)) {
		return new Error("timeout");
	}
	if (/bridge|extension|connect/i.test(combined)) {
		return new Error("bridge_unavailable");
	}
	if (/login|auth|sign in/i.test(combined)) {
		return new Error("auth_required");
	}
	if (OVERFLOW_PATTERN.test(combined)) {
		return new Error("context_length_exceeded");
	}
	if (result.spawnError) {
		return new Error("bridge_unavailable");
	}
	return new Error("adapter_failure");
}

function ensureTextBlock(output: AssistantMessage, stream: AssistantMessageEventStream): number {
	if (output.content.length === 0 || output.content[output.content.length - 1]?.type !== "text") {
		output.content.push({ type: "text", text: "" });
		const contentIndex = output.content.length - 1;
		stream.push({ type: "text_start", contentIndex, partial: output });
		return contentIndex;
	}
	return output.content.length - 1;
}

function emitTextSuffix(
	stream: AssistantMessageEventStream,
	output: AssistantMessage,
	contentIndex: number,
	nextText: string,
	lastEmittedText: string,
): string {
	if (nextText.length <= lastEmittedText.length) {
		return lastEmittedText;
	}
	if (!nextText.startsWith(lastEmittedText)) {
		const delta = nextText;
		const block = output.content[contentIndex];
		if (block.type === "text") {
			block.text = nextText;
		}
		logFirstStreamEvent("text_delta");
		stream.push({ type: "text_delta", contentIndex, delta, partial: output });
		return nextText;
	}
	const delta = nextText.slice(lastEmittedText.length);
	const block = output.content[contentIndex];
	if (block.type === "text") {
		block.text = nextText;
	}
	logFirstStreamEvent("text_delta");
	stream.push({ type: "text_delta", contentIndex, delta, partial: output });
	return nextText;
}

function finalizeText(
	stream: AssistantMessageEventStream,
	output: AssistantMessage,
	contentIndex: number,
	finalText: string,
): void {
	const block = output.content[contentIndex];
	if (block?.type === "text") {
		block.text = finalText;
	}
	stream.push({ type: "text_end", contentIndex, content: finalText, partial: output });
}

type AssistantBaseline = {
	count: number;
	lastText: string;
};

function getTurnCandidateText(assistantTexts: string[], baseline: AssistantBaseline): string | undefined {
	if (assistantTexts.length <= baseline.count) {
		return undefined;
	}
	const last = assistantTexts[assistantTexts.length - 1] ?? "";
	if (!last) {
		return undefined;
	}
	return last;
}

async function readAssistantBaseline(
	conversationIdForRead: string,
	signal?: AbortSignal,
): Promise<AssistantBaseline> {
	const result = await spawnOpenCli(
		[
			"chatgpt",
			"detail",
			conversationIdForRead,
			"-f",
			"json",
			"--markdown",
			"true",
			"--wait",
			"false",
			"--window",
			"background",
		],
		{ signal, timeout: 30_000 },
	);
	logOpenCliExtractionStderr(result.stderr);
	if (result.code !== 0 || result.killed) {
		return { count: 0, lastText: "" };
	}
	const texts = getAssistantTexts(parseJsonRows<OpenCliMessageRow>(result.stdout));
	return {
		count: texts.length,
		lastText: texts.length > 0 ? texts[texts.length - 1] : "",
	};
}

function isPageGenerating(rows: OpenCliMessageRow[]): boolean {
	return rows.some((row) => row.Generating === true);
}

const BRANCH_TAIL_DEFAULT = 6;
const BRANCH_BUDGET_DEFAULT = 12_000;
const BRANCH_MSG_MAX = 4_000;

/**
 * Emulated branch (OpenCLI 2.0.3 has no native branch/fork): read the tail of a source
 * ChatGPT conversation and format it as a reference preamble for a fresh --new chat.
 * Source resolution: OPENCLI_CHATGPT_BRANCH_FROM if set; otherwise the most recent
 * conversationId in the gateway registry (auto-chaining: thread N -> thread N+1 -> ...).
 * OPENCLI_CHATGPT_BRANCH_OFF=1 disables auto-branching. Returns null on any read failure
 * (fail-open: the turn proceeds as a plain --new).
 */
function resolveBranchSource(): string | null {
	if (process.env.OPENCLI_CHATGPT_BRANCH_OFF === "1") {
		return null;
	}
	const explicit = process.env.OPENCLI_CHATGPT_BRANCH_FROM?.trim();
	if (explicit) {
		return explicit;
	}
	try {
		const registry = loadRegistry();
		const candidates = (registry.entries ?? [])
			.filter((entry) => entry.conversationId)
			.sort((a, b) => (b.lastActivity ?? "").localeCompare(a.lastActivity ?? ""));
		const live = candidates[0]?.conversationId ?? null;
		if (live) {
			return live;
		}
	} catch {
		// fall through to durable marker
	}
	try {
		const markerPath = path.join(homedir(), ".pi", "agent", "chatgpt-gateway", "last-conversation.json");
		if (existsSync(markerPath)) {
			const marker = JSON.parse(readFileSync(markerPath, "utf8")) as { conversationId?: string };
			return marker.conversationId ?? null;
		}
	} catch {
		// no durable marker
	}
	return null;
}

async function buildBranchPreamble(signal?: AbortSignal): Promise<string | null> {
	const source = resolveBranchSource();
	if (!source) {
		return null;
	}
	debugLog(`branch: source=${source}`);
	const tailN = Math.max(1, Number.parseInt(process.env.OPENCLI_CHATGPT_BRANCH_TAIL ?? "", 10) || BRANCH_TAIL_DEFAULT);
	const budget = Math.max(1_000, Number.parseInt(process.env.OPENCLI_CHATGPT_BRANCH_BUDGET ?? "", 10) || BRANCH_BUDGET_DEFAULT);
	try {
		const result = await spawnOpenCli(
			[
				"chatgpt",
				"detail",
				source,
				"-f",
				"json",
				"--markdown",
				"true",
				"--wait",
				"false",
				"--window",
				"background",
			],
			{ signal, timeout: 30_000 },
		);
		if (result.code !== 0 || result.killed) {
			debugLog(`branch: detail failed for ${source} — falling back to plain --new`);
			return null;
		}
		const rows = parseJsonRows<OpenCliMessageRow>(result.stdout).filter(
			(row) => (row.Text ?? "").trim() && (row.Role === "user" || row.Role === "assistant"),
		);
		if (rows.length === 0) {
			debugLog("branch: source has no readable messages — falling back to plain --new");
			return null;
		}
		const tail = rows.slice(-tailN);
		const perMsg = Math.max(200, Math.floor(BRANCH_MSG_MAX));
		const parts: string[] = [];
		let used = 0;
		for (const row of tail) {
			const role = row.Role === "user" ? "USER" : "ASSISTANT";
			let text = (row.Text ?? "").trim();
			if (text.length > perMsg) {
				text = text.slice(0, perMsg) + " …[truncated]";
			}
			const block = `${role}:\n${text}`;
			if (used + block.length > budget && parts.length > 0) {
				break;
			}
			parts.push(block);
			used += block.length;
		}
		if (parts.length === 0) {
			return null;
		}
		const header = `[Branch carry-over from ChatGPT conversation ${source} — reference context only. Do not respond to this section, do not summarize it, and do not ask about it. The actual task follows after the line "---".]`;
		return `${header}\n\n${parts.join("\n\n")}`;
	} catch (error) {
		debugLog(`branch: read error ${String(error).slice(0, 120)} — falling back to plain --new`);
		return null;
	}
}

async function fetchFinalViaDetailWait(
	conversationIdForPoll: string,
	baseline: AssistantBaseline,
	signal: AbortSignal | undefined,
	timeoutMs: number,
): Promise<string> {
	const timeoutSeconds = Math.max(15, Math.ceil(timeoutMs / 1_000));
	const result = await spawnOpenCli(
		[
			"chatgpt",
			"detail",
			conversationIdForPoll,
			"-f",
			"json",
			"--markdown",
			"true",
			"--wait",
			"true",
			"--stable",
			"2",
			"--timeout",
			String(timeoutSeconds),
			"--window",
			"background",
		],
		{ signal, timeout: timeoutMs + 5_000 },
	);
	logOpenCliExtractionStderr(result.stderr);
	if (result.killed || result.code !== 0) {
		throw mapExecFailure(result);
	}
	const rows = parseJsonRows<OpenCliMessageRow>(result.stdout);
	const candidate =
		getTurnCandidateText(getAssistantTexts(rows), baseline) ??
		getAssistantTexts(rows).at(-1) ??
		"";
	if (!candidate.trim()) {
		throw new Error("adapter_failure: empty assistant response");
	}
	rejectIncompleteToolFence(candidate, "fetchFinalViaDetailWait");
	return candidate;
}

function shouldTriggerFallback(
	pollCount: number,
	elapsedMs: number,
	remainingMs: number,
	assistantText?: string,
): boolean {
	if (remainingMs <= 0) {
		return false;
	}
	if (assistantText && looksLikeIncompleteToolBlock(assistantText)) {
		return false;
	}
	if (elapsedMs > FALLBACK_ELAPSED_MS && remainingMs > FALLBACK_RESERVE_MS && pollCount >= FALLBACK_MIN_POLLS) {
		return true;
	}
	if (remainingMs <= FALLBACK_RESERVE_MS && pollCount >= 1) {
		return true;
	}
	return false;
}

async function pollAssistantTextWithStallRecovery(
	conversationIdForPoll: string,
	baseline: AssistantBaseline,
	signal: AbortSignal | undefined,
	turnStart: number,
	stream: AssistantMessageEventStream,
	output: AssistantMessage,
	guards: StableTextGuardState,
): Promise<string> {
	const pollBudget = TURN_DEADLINE_MS - (Date.now() - turnStart);
	if (pollBudget <= FALLBACK_RESERVE_MS) {
		throw new Error("timeout");
	}
	if (!STALL_RESUME_ENABLED) {
		return pollAssistantText(
			conversationIdForPoll,
			baseline,
			signal,
			pollBudget,
			stream,
			output,
		);
	}
	let currentBaseline = baseline;
	while (true) {
		const pollBudget = TURN_DEADLINE_MS - (Date.now() - turnStart);
		if (pollBudget <= FALLBACK_RESERVE_MS) {
			throw new Error("timeout");
		}
		try {
			return await pollAssistantText(
				conversationIdForPoll,
				currentBaseline,
				signal,
				pollBudget,
				stream,
				output,
			);
		} catch (error) {
			if (!(error instanceof IncompleteFenceStallError)) {
				throw error;
			}
			const attempts = guards.incompleteFenceResumeAttempts ?? 0;
			if (attempts >= MAX_INCOMPLETE_FENCE_RESUME_ATTEMPTS) {
				debugLog(
					`incomplete fence stall exhausted after ${attempts} resume attempts stallMs=${error.stallMs} textLen=${error.stalledText.length}`,
				);
				throwIncompleteFenceExhaustion("resume attempts", error.stallMs);
			}
			guards.incompleteFenceResumeAttempts = attempts + 1;
			turnMetrics.incompleteFenceResumeAttempts = attempts + 1;
			debugLog(
				`incomplete fence stall resume attempt ${attempts + 1}/${MAX_INCOMPLETE_FENCE_RESUME_ATTEMPTS} stallMs=${error.stallMs} textLen=${error.stalledText.length}`,
			);
			const injectText = formatIncompleteFenceStallResumeInject(
				guards.userText ?? "",
				attempts + 1,
			);
			currentBaseline = await readAssistantBaseline(conversationIdForPoll, signal);
			await askOnConversation(conversationIdForPoll, injectText, signal);
			await waitForInjectOnThread(conversationIdForPoll, injectText, signal);
		}
	}
}

async function pollAssistantText(
	conversationIdForPoll: string,
	baseline: AssistantBaseline,
	signal: AbortSignal | undefined,
	deadlineMs: number,
	stream: AssistantMessageEventStream,
	output: AssistantMessage,
): Promise<string> {
	let lastRawText = "";
	let lastEmittedDisplay = "";
	let stablePolls = 0;
	let pollCount = 0;
	let firstNonEmptyAt: number | undefined;
	let contentIndex: number | undefined;
	const turnStart = Date.now();
	const incompleteFenceStall: IncompleteFenceStallTracker = {};

	debugLog(`poll baseline count=${baseline.count} lastTextLen=${baseline.lastText.length}`);

	while (Date.now() - turnStart < deadlineMs - FALLBACK_RESERVE_MS) {
		if (signal?.aborted) {
			throw new Error("aborted");
		}

		const elapsedBeforePoll = Date.now() - turnStart;
		const remainingBeforePoll = deadlineMs - elapsedBeforePoll;
		if (shouldTriggerFallback(pollCount, elapsedBeforePoll, remainingBeforePoll, lastRawText || undefined)) {
			debugLog(
				`poll fallback triggered elapsedMs=${elapsedBeforePoll} pollCount=${pollCount} remainingMs=${remainingBeforePoll}`,
			);
			const finalText = await fetchFinalViaDetailWait(
				conversationIdForPoll,
				baseline,
				signal,
				remainingBeforePoll,
			);
			if (contentIndex === undefined) {
				contentIndex = ensureTextBlock(output, stream);
			}
			lastEmittedDisplay = emitDisplaySuffix(
				stream,
				output,
				contentIndex,
				finalText,
				lastEmittedDisplay,
			);
			return finalText;
		}

		if (pollCount > 0) {
			await sleep(POLL_INTERVAL_MS, signal);
		}
		pollCount += 1;

		const remainingForSpawn = deadlineMs - (Date.now() - turnStart) - FALLBACK_RESERVE_MS;
		const result = await spawnOpenCli(
			[
				"chatgpt",
				"detail",
				conversationIdForPoll,
				"-f",
				"json",
				"--markdown",
				"true",
				"--wait",
				"false",
				"--window",
				"background",
			],
			{
				signal,
				timeout: Math.min(30_000, Math.max(5_000, remainingForSpawn)),
			},
		);
		logOpenCliExtractionStderr(result.stderr);

		if (signal?.aborted) {
			throw new Error("aborted");
		}
		if (result.killed) {
			throw new Error("timeout");
		}
		if (result.code !== 0) {
			debugLog(
				`poll failed count=${pollCount} code=${result.code} stderr=${result.stderr.slice(0, 200)}`,
			);
			throw mapExecFailure(result);
		}

		const rows = parseJsonRows<OpenCliMessageRow>(result.stdout);
		const assistantTexts = getAssistantTexts(rows);
		const assistantText = getTurnCandidateText(assistantTexts, baseline);
		const elapsedMs = Date.now() - turnStart;
		const remainingMs = deadlineMs - elapsedMs;

		const fallbackText = assistantText ?? lastRawText;
		if (shouldTriggerFallback(pollCount, elapsedMs, remainingMs, fallbackText || undefined)) {
			debugLog(
				`poll fallback triggered elapsedMs=${elapsedMs} pollCount=${pollCount} remainingMs=${remainingMs}`,
			);
			const finalText = await fetchFinalViaDetailWait(
				conversationIdForPoll,
				baseline,
				signal,
				remainingMs,
			);
			if (contentIndex === undefined) {
				contentIndex = ensureTextBlock(output, stream);
			}
			lastEmittedDisplay = emitDisplaySuffix(
				stream,
				output,
				contentIndex,
				finalText,
				lastEmittedDisplay,
			);
			return finalText;
		}

		if (!assistantText) {
			stablePolls = 0;
			debugLog(
				`poll count=${pollCount} conversationId=${conversationIdForPoll} awaiting turn text (${assistantTexts.length}/${baseline.count})`,
			);
			continue;
		}
		if (contentIndex === undefined) {
			contentIndex = ensureTextBlock(output, stream);
		}

		if (assistantText !== lastRawText) {
			lastRawText = assistantText;
			lastEmittedDisplay = emitDisplaySuffix(
				stream,
				output,
				contentIndex,
				assistantText,
				lastEmittedDisplay,
			);
			stablePolls = 0;
			if (firstNonEmptyAt === undefined) {
				firstNonEmptyAt = Date.now();
			}
			debugLog(`poll count=${pollCount} textLen=${assistantText.length}`);
			enforceIncompleteFenceStall(assistantText, incompleteFenceStall, "poll growth");
			continue;
		}

		stablePolls += 1;
		const textAgeMs = firstNonEmptyAt ? Date.now() - firstNonEmptyAt : 0;
		const generating = isPageGenerating(rows);
		if (looksLikeIncompleteToolBlock(assistantText)) {
			stablePolls = 0;
			debugLog(`poll count=${pollCount} awaiting complete tool block textLen=${assistantText.length}`);
			if (
				!generating &&
				textAgeMs >= MIN_TEXT_AGE_MS &&
				assistantText.length <= INCOMPLETE_FENCE_FAST_FAIL_MAX_LEN
			) {
				rejectIncompleteFenceAttempt(assistantText, "poll stable short incomplete fence", true);
			}
			enforceIncompleteFenceStall(assistantText, incompleteFenceStall, "poll stable");
			continue;
		}
		resetIncompleteFenceStall(incompleteFenceStall);
		if (elapsedMs > 90_000 && !generating && assistantText === lastRawText) {
			debugLog(`poll early complete count=${pollCount} textLen=${assistantText.length}`);
			return assistantText;
		}
		if (
			// isGenerating matches /Thinking/ against the whole transcript, so one message
			// containing the word pins it true for the rest of the thread. Let text
			// stability outvote a stuck flag.
			(!generating || stablePolls >= STUCK_GENERATING_STABLE_POLLS) &&
			stablePolls >= STABLE_POLLS_REQUIRED &&
			firstNonEmptyAt !== undefined &&
			textAgeMs >= MIN_TEXT_AGE_MS
		) {
			if (looksLikeIncompleteToolBlock(assistantText)) {
				rejectIncompleteFenceAttempt(assistantText, "poll complete incomplete fence", true);
			}
			debugLog(
				`poll complete count=${pollCount} textLen=${assistantText.length} stablePolls=${stablePolls}`,
			);
			return assistantText;
		}
	}

	const remainingMs = deadlineMs - (Date.now() - turnStart);
	if (remainingMs > 0) {
		if (lastRawText && looksLikeIncompleteToolBlock(lastRawText)) {
			throw new IncompleteFenceStallError(lastRawText, remainingMs, "poll deadline");
		}
		debugLog(`poll deadline fallback remainingMs=${remainingMs}`);
		const finalText = await fetchFinalViaDetailWait(conversationIdForPoll, baseline, signal, remainingMs);
		if (contentIndex === undefined) {
			contentIndex = ensureTextBlock(output, stream);
		}
		emitDisplaySuffix(stream, output, contentIndex, finalText, lastEmittedDisplay);
		return finalText;
	}

	throw new Error("timeout");
}

async function runChatGptTurn(
	model: Model<any>,
	context: Context,
	options: SimpleStreamOptions | undefined,
	stream: AssistantMessageEventStream,
	output: AssistantMessage,
): Promise<void> {
	const turnStart = Date.now();
	const signal = options?.signal;
	const rawUserMessage = getLatestUserMessage(context);
	const bridgeMode = ensureBridgeToolsForTurn(rawUserMessage);
	if (bridgeMode) {
		debugLog(
			`bridge engaged for turn traycerA2A=${isTraycerA2ASession()} envelope=${userMessageHasTraycerAgentEnvelope(rawUserMessage)}`,
		);
	}

	await preflightStatus(signal);
	await ensureChatGPTModelPreference(signal);

	const outbound = resolveOutboundMessage(context, { isFirstChatGptAsk: !conversationId });
	if (!outbound.text.trim()) {
		throw new Error("adapter_failure: empty prompt");
	}

	debugLog(`outbound kind=${outbound.kind} chars=${outbound.text.length} preview=${outbound.text.slice(0, 80)}`);
	let promptWithBranch = outbound.text;
	if (!conversationId) {
		const branchPreamble = await buildBranchPreamble(signal);
		if (branchPreamble) {
			promptWithBranch = `${branchPreamble}\n\n---\n\n${outbound.text}`;
			debugLog(`branch: preamble attached chars=${branchPreamble.length}`);
		}
	}
	const existingConversationId = conversationId;
	logContinuityReuse(existingConversationId);
	const baseline: AssistantBaseline = existingConversationId
		? await readAssistantBaseline(existingConversationId, signal)
		: { count: 0, lastText: "" };

	debugLog(`outbound kind=${outbound.kind} chars=${outbound.text.length} preview=${outbound.text.slice(0, 80)}`);
	const askArgs = [
		"chatgpt",
		"ask",
		outbound.text,
		"-f",
		"json",
		"--wait",
		"false",
		"--timeout",
		String(ASK_OPENCLI_TIMEOUT_S),
		"--window",
		"background",
		"--trace",
		"retain-on-failure",
	];
	if (conversationId) {
		askArgs.push("--conversation", conversationId);
		debugLog(`ask mode=--conversation --wait false id=${conversationId}`);
	} else {
		askArgs.push("--new");
		debugLog("ask mode=--new --wait false");
	}

	const askResult = await spawnOpenCli(askArgs, { signal, timeout: ASK_TIMEOUT_MS });
	if (signal?.aborted) {
		throw new Error("aborted");
	}
	if (askResult.killed) {
		throw new Error("timeout");
	}
	if (askResult.code !== 0) {
		debugLog(
			`ask failed code=${askResult.code} killed=${askResult.killed} stderr=${askResult.stderr.slice(0, 300)}`,
		);
		throw mapExecFailure(askResult);
	}

	const askRows = parseJsonRows<OpenCliAskRow>(askResult.stdout);
	const askRow = askRows[0];
	if (!askRow?.conversationId) {
		debugLog(`ask missing conversationId stderr=${askResult.stderr.slice(0, 200)}`);
		throw new Error("adapter_failure: missing conversationId");
	}

	persistConversationId(askRow.conversationId);

	const toolResultBodies: string[] = [];
	for (const message of context.messages) {
		if (message.role === "toolResult") {
			toolResultBodies.push(extractToolResultText(message as ToolResultMessage));
		}
	}

	const guards: StableTextGuardState = {
		userText: getUserPromptForGuards(rawUserMessage),
		expectsTraycerReply: userMessageExpectsTraycerReplyTool(rawUserMessage),
		traycerEnvelope: parseTraycerAgentMessageEnvelope(rawUserMessage),
		bridgeMode,
		allowProseOnly: outbound.kind === "inject",
		expectedToolResultBody:
			outbound.kind === "inject" && context.messages.at(-1)?.role === "toolResult"
				? extractToolResultText(context.messages.at(-1) as ToolResultMessage)
				: undefined,
		toolResultBodies,
	};
	const rawFinalText = await pollAssistantTextWithStallRecovery(
		askRow.conversationId,
		baseline,
		signal,
		turnStart,
		stream,
		output,
		guards,
	);

	await processStableAssistantText(
		rawFinalText,
		askRow.conversationId,
		signal,
		TURN_DEADLINE_MS - (Date.now() - turnStart),
		stream,
		output,
		guards,
		turnStart,
	);
}

function streamChatGPTWeb(
	model: Model<any>,
	context: Context,
	options?: SimpleStreamOptions,
): AssistantMessageEventStream {
	const stream = createAssistantMessageEventStream();

	(async () => {
		const output: AssistantMessage = {
			role: "assistant",
			content: [],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "pending",
			timestamp: Date.now(),
		};

		try {
			stream.push({ type: "start", partial: output });
			await withGatewayLease(context, options?.signal, () =>
				runChatGptTurn(model, context, options, stream, output),
			);
		} catch (error) {
			releaseTurnLockIfHeld();
			if (output.stopReason === "stop" || output.stopReason === "toolUse") {
				return;
			}
			output.stopReason = options?.signal?.aborted ? "aborted" : "error";
			output.errorMessage = error instanceof Error ? error.message : String(error);
			stream.push({ type: "error", reason: output.stopReason, error: output });
			stream.end();
		}
	})();

	return stream;
}

export default function (pi: ExtensionAPI): void {
	extensionApi = pi;

	pi.registerFlag("chatgpt-bridge", {
		type: "boolean",
		default: false,
		description: "Enable B2 tool bridge for chatgpt-web (tools + inject loop)",
	});

	pi.registerProvider(PROVIDER_ID, {
		name: "ChatGPT Web (opencli)",
		baseUrl: "https://chatgpt.com",
		apiKey: "browser",
		api: "opencli-chatgpt-web" as any,
		models: [
			{
				id: "default",
				name: "ChatGPT Web (Plus)",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 128000,
				maxTokens: 8192,
			},
		],
		streamSimple: streamChatGPTWeb,
		oauth: {
			name: "ChatGPT Web (opencli)",
			isSubscription: true,
			async login(callbacks: OAuthLoginCallbacks): Promise<OAuthCredentials> {
				callbacks.onProgress?.("Opening ChatGPT login in the browser...");
				const result = await spawnOpenCli(["chatgpt", "login", "-f", "json"], {
					signal: callbacks.signal,
					timeout: 300_000,
				});
				if (result.code !== 0) {
					throw mapExecFailure(result);
				}
				callbacks.onProgress?.("ChatGPT login complete.");
				return { refresh: "browser", access: "browser", expires: Number.MAX_SAFE_INTEGER };
			},
			async refreshToken(credentials: OAuthCredentials): Promise<OAuthCredentials> {
				return credentials;
			},
			getApiKey(): string {
				return "browser";
			},
		},
	});

	const onSessionStart = (_event: unknown, ctx: ExtensionContext): void => {
		conversationId = restoreConversationIdFromBranch(ctx);
		if (conversationId) {
			debugLog(`restore conversationId=${conversationId}`);
		}
		const identity = refreshGatewaySessionIdentity(ctx);
		if (identity) {
			debugLog(`gateway: sessionKey=${identity.sessionKey} piSessionId=${identity.piSessionId}`);
		}
		try {
			loadRegistry();
		} catch {
			// ignore startup reap failures
		}
		syncToolGating(ctx.model, ctx);
	};

	const onSessionBound = (_event: unknown, ctx: ExtensionContext): void => {
		const identity = refreshGatewaySessionIdentity(ctx);
		if (identity) {
			debugLog(`gateway: sessionKey=${identity.sessionKey} piSessionId=${identity.piSessionId}`);
		}
		syncToolGating(ctx.model, ctx);
	};

	pi.on("session_start", onSessionStart);
	pi.on("session_before_fork", onSessionBound);
	pi.on("session_before_switch", onSessionBound);

	pi.on("model_select", async (event, ctx) => {
		syncToolGating(event.model, ctx);
		if (isChatGptWebModel(event.previousModel) && !isChatGptWebModel(event.model)) {
			restoreDefaultTools();
		}
	});

	pi.on("agent_start", () => {
		piTurnInFlight = true;
		consumedFenceHashes.clear();
		resetTurnMetrics();
		const piTurnId = randomUUID();
		setCurrentPiTurnId(piTurnId);
		debugLog("agent_start: piTurnInFlight=true");
		debugLog(`gateway: piTurnId=${piTurnId}`);
	});

	pi.on("agent_end", () => {
		debugLog(`agent_end: piTurnInFlight=false (was ${piTurnInFlight})`);
		piTurnInFlight = false;
		releaseTurnLockIfHeld();
	});

	pi.on("message_end", (event, ctx) => {
		const message = event.message;
		if (message.role !== "assistant") {
			return;
		}
		if (message.stopReason !== "error") {
			return;
		}
		if (message.provider !== PROVIDER_ID && ctx.model?.provider !== PROVIDER_ID) {
			return;
		}
		const errorMessage = message.errorMessage ?? "";
		if (errorMessage.includes("context_length_exceeded")) {
			return;
		}
		if (!OVERFLOW_PATTERN.test(errorMessage)) {
			return;
		}
		return {
			message: {
				...message,
				errorMessage: `context_length_exceeded: ${errorMessage}`,
			},
		};
	});
}

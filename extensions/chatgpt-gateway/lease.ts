import { basename } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { GatewayBusyError } from "./busy";
import {
	findActiveEntry,
	getGatewayCap,
	loadRegistry,
	type RegistryEntry,
	removeEntry,
	touchEntry,
	updateEntryConversationId,
	upsertActiveEntry,
} from "./registry";

export type GatewaySessionIdentity = {
	sessionKey: string;
	piSessionId: string;
};

let cachedIdentity: GatewaySessionIdentity | undefined;
let currentPiTurnId: string | undefined;
let localLeaseHeld = false;
let localLeaseSessionKey: string | undefined;
let localLeasePiTurnId: string | undefined;
let heartbeatTimer: ReturnType<typeof setInterval> | undefined;

export function refreshGatewaySessionIdentity(ctx: ExtensionContext): GatewaySessionIdentity | undefined {
	const sessionFile = ctx.sessionManager.getSessionFile();
	if (!sessionFile) {
		cachedIdentity = undefined;
		return undefined;
	}
	const sessionName = ctx.sessionManager.getSessionName()?.trim();
	const piSessionId = sessionName && sessionName.length > 0 ? sessionName : basename(sessionFile);
	cachedIdentity = { sessionKey: sessionFile, piSessionId };
	return cachedIdentity;
}

export function getCachedGatewayIdentity(): GatewaySessionIdentity | undefined {
	return cachedIdentity;
}

export function setCurrentPiTurnId(piTurnId: string): void {
	currentPiTurnId = piTurnId;
}

export function getCurrentPiTurnId(): string | undefined {
	return currentPiTurnId;
}

export function isLocalLeaseHeldForTurn(): boolean {
	return (
		localLeaseHeld &&
		localLeaseSessionKey !== undefined &&
		localLeasePiTurnId !== undefined &&
		localLeasePiTurnId === currentPiTurnId
	);
}

export function isLocalLeaseHeld(): boolean {
	return localLeaseHeld;
}

function stopHeartbeat(): void {
	if (heartbeatTimer) {
		clearInterval(heartbeatTimer);
		heartbeatTimer = undefined;
	}
}

function startHeartbeat(sessionKey: string, piTurnId: string): void {
	stopHeartbeat();
	heartbeatTimer = setInterval(() => {
		try {
			touchEntry(sessionKey, piTurnId);
		} catch {
			// ignore heartbeat failures
		}
	}, 30_000);
}

export function acquireGatewayLease({
	identity,
	piTurnId,
	conversationId = null,
	isReentrant = false,
	log,
}: {
	identity: GatewaySessionIdentity;
	piTurnId: string;
	conversationId?: string | null;
	isReentrant?: boolean;
	log?: (message: string) => void;
}): void {
	if (isReentrant) {
		if (!isLocalLeaseHeldForTurn()) {
			throw new Error("gateway_error: reentrant acquire without local lease");
		}
		log?.(`gateway: lease_reentrant piTurnId=${piTurnId} sessionKey=${identity.sessionKey}`);
		return;
	}

	if (localLeaseHeld) {
		throw new GatewayBusyError(identity.piSessionId, process.pid, 0, identity.sessionKey);
	}

	const registry = loadRegistry();
	const cap = getGatewayCap();
	const active = findActiveEntry(registry);
	if (active) {
		const sameHolder =
			active.pid === process.pid &&
			active.sessionKey === identity.sessionKey &&
			active.piTurnId === piTurnId;
		if (!sameHolder) {
			throw new GatewayBusyError(active.piSessionId, active.pid, 1, active.sessionKey);
		}
	} else if (registry.entries.filter((e) => e.state === "active").length >= cap) {
		const blocker = registry.entries.find((e) => e.state === "active");
		if (blocker) {
			throw new GatewayBusyError(blocker.piSessionId, blocker.pid, 1, blocker.sessionKey);
		}
	}

	const now = new Date().toISOString();
	const entry: RegistryEntry = {
		sessionKey: identity.sessionKey,
		piSessionId: identity.piSessionId,
		pid: process.pid,
		piTurnId,
		conversationId,
		state: "active",
		since: now,
		lastActivity: now,
	};
	upsertActiveEntry(entry);
	localLeaseHeld = true;
	localLeaseSessionKey = identity.sessionKey;
	localLeasePiTurnId = piTurnId;
	startHeartbeat(identity.sessionKey, piTurnId);
	log?.(
		`gateway: lease_acquire sessionKey=${identity.sessionKey} piSessionId=${identity.piSessionId} piTurnId=${piTurnId}`,
	);
}

export function releaseGatewayLease(log?: (message: string) => void): void {
	stopHeartbeat();
	if (!localLeaseHeld || !localLeaseSessionKey || !localLeasePiTurnId) {
		localLeaseHeld = false;
		localLeaseSessionKey = undefined;
		localLeasePiTurnId = undefined;
		return;
	}
	const sessionKey = localLeaseSessionKey;
	const piTurnId = localLeasePiTurnId;
	localLeaseHeld = false;
	localLeaseSessionKey = undefined;
	localLeasePiTurnId = undefined;
	try {
		removeEntry(sessionKey, piTurnId);
		log?.(`gateway: lease_release sessionKey=${sessionKey} piTurnId=${piTurnId}`);
	} catch {
		// ignore release failures
	}
}

export function notifyGatewayConversationId(
	conversationId: string,
	log?: (message: string) => void,
): void {
	if (!localLeaseHeld || !localLeaseSessionKey || !localLeasePiTurnId) {
		return;
	}
	try {
		updateEntryConversationId(localLeaseSessionKey, localLeasePiTurnId, conversationId);
		log?.(`gateway: conversationId=${conversationId}`);
	} catch {
		// ignore
	}
}

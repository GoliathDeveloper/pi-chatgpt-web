import { closeSync, existsSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

export type RegistryEntry = {
	sessionKey: string;
	piSessionId: string;
	pid: number;
	piTurnId: string;
	conversationId: string | null;
	state: "active";
	since: string;
	lastActivity: string;
};

export type RegistryFile = {
	version: 1;
	entries: RegistryEntry[];
};

const GATEWAY_DIR = path.join(homedir(), ".pi", "agent", "chatgpt-gateway");
const REGISTRY_PATH = path.join(GATEWAY_DIR, "registry.json");
const LOCK_PATH = path.join(GATEWAY_DIR, "registry.lock");

export function getGatewayDir(): string {
	return GATEWAY_DIR;
}

export function getRegistryPath(): string {
	return REGISTRY_PATH;
}

function ensureGatewayDir(): void {
	if (!existsSync(GATEWAY_DIR)) {
		mkdirSync(GATEWAY_DIR, { recursive: true });
	}
}

function isProcessAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) {
		return false;
	}
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

export function getLeaseTtlMs(): number {
	const raw = process.env.CHATGPT_GATEWAY_LEASE_TTL_SEC;
	const sec = raw ? Number.parseInt(raw, 10) : 120;
	return Number.isFinite(sec) && sec > 0 ? sec * 1000 : 120_000;
}

export function getGatewayCap(): number {
	const raw = process.env.CHATGPT_GATEWAY_CAP;
	const cap = raw ? Number.parseInt(raw, 10) : 1;
	return Number.isFinite(cap) && cap > 0 ? cap : 1;
}

function sleepMs(ms: number): void {
	const end = Date.now() + ms;
	while (Date.now() < end) {
		// busy wait for short cross-process lock retries
	}
}

function acquireFileLock(timeoutMs = 5000): () => void {
	ensureGatewayDir();
	const start = Date.now();
	while (Date.now() - start < timeoutMs) {
		try {
			const fd = openSync(LOCK_PATH, "wx");
			writeFileSync(fd, String(process.pid));
			closeSync(fd);
			return () => {
				try {
					unlinkSync(LOCK_PATH);
				} catch {
					// ignore
				}
			};
		} catch {
			try {
				const holder = readFileSync(LOCK_PATH, "utf8").trim();
				const holderPid = Number.parseInt(holder, 10);
				if (!isProcessAlive(holderPid)) {
					try {
						unlinkSync(LOCK_PATH);
					} catch {
						// ignore
					}
					continue;
				}
			} catch {
				// ignore
			}
			sleepMs(25);
		}
	}
	throw new Error("gateway_error: registry lock timeout");
}

function readRegistryUnlocked(): RegistryFile {
	ensureGatewayDir();
	if (!existsSync(REGISTRY_PATH)) {
		return { version: 1, entries: [] };
	}
	try {
		const parsed = JSON.parse(readFileSync(REGISTRY_PATH, "utf8")) as RegistryFile;
		if (parsed?.version === 1 && Array.isArray(parsed.entries)) {
			return parsed;
		}
	} catch {
		// fall through
	}
	return { version: 1, entries: [] };
}

function writeRegistryUnlocked(data: RegistryFile): void {
	ensureGatewayDir();
	writeFileSync(REGISTRY_PATH, `${JSON.stringify(data, null, 2)}\n`, "utf8");
}

export function reapStaleEntries(entries: RegistryEntry[], now = Date.now()): RegistryEntry[] {
	const ttlMs = getLeaseTtlMs();
	return entries.filter((entry) => {
		if (!isProcessAlive(entry.pid)) {
			return false;
		}
		const last = Date.parse(entry.lastActivity);
		if (!Number.isFinite(last)) {
			return false;
		}
		return now - last <= ttlMs;
	});
}

export function withRegistryLock<T>(fn: () => T): T {
	const release = acquireFileLock();
	try {
		return fn();
	} finally {
		release();
	}
}

export function loadRegistry(): RegistryFile {
	return withRegistryLock(() => {
		const data = readRegistryUnlocked();
		data.entries = reapStaleEntries(data.entries);
		writeRegistryUnlocked(data);
		return data;
	});
}

export function saveRegistry(data: RegistryFile): void {
	withRegistryLock(() => {
		data.entries = reapStaleEntries(data.entries);
		writeRegistryUnlocked(data);
	});
}

export function findActiveEntry(data: RegistryFile): RegistryEntry | undefined {
	return data.entries.find((entry) => entry.state === "active");
}

export function upsertActiveEntry(entry: RegistryEntry): void {
	withRegistryLock(() => {
		const data = readRegistryUnlocked();
		data.entries = reapStaleEntries(data.entries).filter(
			(e) => !(e.sessionKey === entry.sessionKey && e.piTurnId === entry.piTurnId),
		);
		data.entries.push(entry);
		writeRegistryUnlocked(data);
	});
}

export function removeEntry(sessionKey: string, piTurnId: string): void {
	withRegistryLock(() => {
		const data = readRegistryUnlocked();
		data.entries = reapStaleEntries(data.entries).filter(
			(e) => !(e.sessionKey === sessionKey && e.piTurnId === piTurnId),
		);
		writeRegistryUnlocked(data);
	});
}

export function touchEntry(sessionKey: string, piTurnId: string): void {
	withRegistryLock(() => {
		const data = readRegistryUnlocked();
		const now = new Date().toISOString();
		let touched = false;
		for (const entry of data.entries) {
			if (entry.sessionKey === sessionKey && entry.piTurnId === piTurnId) {
				entry.lastActivity = now;
				touched = true;
			}
		}
		if (touched) {
			writeRegistryUnlocked(data);
		}
	});
}

export function updateEntryConversationId(
	sessionKey: string,
	piTurnId: string,
	conversationId: string,
): void {
	withRegistryLock(() => {
		const data = readRegistryUnlocked();
		for (const entry of data.entries) {
			if (entry.sessionKey === sessionKey && entry.piTurnId === piTurnId) {
				entry.conversationId = conversationId;
				entry.lastActivity = new Date().toISOString();
			}
		}
		writeRegistryUnlocked(data);
	});
}

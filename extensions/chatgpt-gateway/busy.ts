export class GatewayBusyError extends Error {
	readonly owner: string;
	readonly pid: number;
	readonly position: number;
	readonly sessionKey: string;

	constructor(owner: string, pid: number, position: number, sessionKey: string) {
		const message = formatGatewayBusy({ owner, pid, position, sessionKey });
		super(message);
		this.name = "GatewayBusyError";
		this.owner = owner;
		this.pid = pid;
		this.position = position;
		this.sessionKey = sessionKey;
	}
}

export function formatGatewayBusy({
	owner,
	pid,
	position,
	sessionKey,
}: {
	owner: string;
	pid: number;
	position: number;
	sessionKey: string;
}): string {
	return `gateway_busy: owner=${owner} pid=${pid} position=${position} sessionKey=${sessionKey}`;
}

import type { MobileActivity, MobileProject, MobileReply, MobileRequest, MobileSnapshot, MobileTask } from "../../../packages/protocol/mobile.js";

export interface MobileMain {
	session(): Pick<MobileSnapshot, "sessionId" | "running" | "turnId">;
	messages(): MobileSnapshot["messages"];
	prompt(sessionId: string, text: string): Promise<void>;
	stop(sessionId: string): void;
	details?(): Pick<MobileSnapshot, "sessions" | "approvals" | "activity">;
	decide?(sessionId: string, intentId: string, allow: boolean): boolean;
	activate?(targetId?: string): boolean;
	fork?(eventId: string): void;
}

export interface MobileDirectory {
	contains?(workspaceId: string): boolean;
	list(): Promise<{
		items: MobileProject[];
		mainPending?: number;
		overview?: (MobileActivity & { workspaceId: string; title: string })[];
		live?: (MobileTask & { workspaceId?: string })[];
	}>;
	request(workspaceId: string, request: MobileRequest): Promise<MobileReply>;
}

function mobileSnapshot(main: MobileMain, state: ReturnType<MobileMain["session"]>): MobileSnapshot {
	const messages = main.messages();
	const snapshot: MobileSnapshot = { ...state, messages: [], ...main.details?.() };
	// Count each encoded message once, including commas between array entries.
	let remaining = 192 * 1024 - Buffer.byteLength(JSON.stringify(snapshot));
	let start = messages.length;
	while (start > 0) {
		const bytes = Buffer.byteLength(JSON.stringify(messages[start - 1])) + (start < messages.length ? 1 : 0);
		if (bytes > remaining) break;
		remaining -= bytes;
		start--;
	}
	snapshot.messages = messages.slice(start);
	return snapshot;
}

/** Validate again in the process that owns the turn, after any gateway latency. */
export function handleMobile(main: MobileMain, request: MobileRequest, failed: () => void): MobileReply {
	const state = main.session();
	if (request.type === "snapshot") return { snapshot: mobileSnapshot(main, state) };
	if (request.sessionId !== state.sessionId) return { error: "stale" };
	switch (request.type) {
		case "prompt": {
			if (state.running) return { error: "busy" };
			if (typeof request.text !== "string" || !request.text.trim() || request.text.length > 4096 ||
				request.text.trimStart().startsWith("/")) return { error: "invalid" };
			void main.prompt(state.sessionId, request.text).catch(failed);
			return {};
		}
		case "stop":
			if (!state.running || !state.turnId || request.turnId !== state.turnId) return { error: "stale" };
			main.stop(state.sessionId);
			return {};
		case "decision": {
			if (!main.decide || !["allow", "deny"].includes(request.decision)) return { error: "invalid" };
			if (!state.running || !state.turnId || request.turnId !== state.turnId ||
				!main.decide(state.sessionId, request.intentId, request.decision === "allow")) return { error: "stale" };
			return {};
		}
		case "fork": {
			if (!main.fork || !request.eventId) return { error: "invalid" };
			if (state.running) return { error: "busy" };
			// Only allow a visible message in this session, never an arbitrary log entry.
			const visible = mobileSnapshot(main, state).messages;
			if (!visible.some(m => m.id === request.eventId && m.role === "user")) return { error: "stale" };
			main.fork(request.eventId);
			return {};
		}
		case "create":
		case "activate":
			if (!main.activate || (request.type === "activate" && !request.targetId)) return { error: "invalid" };
			return main.activate(request.type === "activate" ? request.targetId : undefined) ? {} : { error: "stale" };
		default: return { error: "invalid" };
	}
}

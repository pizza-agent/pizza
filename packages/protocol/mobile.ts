/** A live approval address. Tool arguments and chat never enter notifications. */
export type MobilePending = { sessionId: string; intentId: string };

/** Narrow commands shared by the local Main coordinator and workspace agents. */
export interface MobileApproval {
	id: string;
	risk: "safe" | "moderate" | "dangerous";
	category: string;
	tool: string;
	detail: string;
	desktopOnly: boolean;
}

/** A display-only projection. No tool payloads or file contents on the wire. */
export interface MobileActivity {
	id: string;
	sessionId: string;
	at: number;
	kind: "started" | "finished" | "failed" | "stopped" | "approved" | "denied" | "tool" | "toolFailed" | "file" | "branch";
	file?: string;
	added?: number;
	removed?: number;
}

/** A running conversation without messages, tool arguments or approval IDs. */
export interface MobileTask {
	id: string;
	title: string;
	pending: number;
}

export interface MobileProject {
	id: string;
	name: string;
	pending?: number;
	running?: number;
}

export interface MobileSnapshot {
	sessionId: string;
	running: boolean;
	turnId?: string;
	messages: { role: "user" | "assistant"; text: string; id?: string; at?: number }[];
	activity?: MobileActivity[];
	approvals?: MobileApproval[];
	sessions?: { id: string; title: string; running: boolean; pending: number }[];
}

export type MobileRequest =
	| { type: "snapshot" }
	| { type: "prompt"; sessionId: string; text: string }
	| { type: "stop"; sessionId: string; turnId: string }
	| { type: "decision"; sessionId: string; turnId: string; intentId: string; decision: "allow" | "deny" }
	| { type: "activate"; sessionId: string; targetId: string }
	| { type: "create"; sessionId: string }
	| { type: "fork"; sessionId: string; eventId: string };

export interface MobileReply {
	snapshot?: MobileSnapshot;
	error?: "stale" | "invalid" | "busy" | "failed";
}

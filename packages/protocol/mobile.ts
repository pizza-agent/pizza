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

export interface MobileSnapshot {
	sessionId: string;
	running: boolean;
	turnId?: string;
	messages: { role: "user" | "assistant"; text: string }[];
	approvals?: MobileApproval[];
	sessions?: { id: string; title: string; running: boolean; pending: number }[];
}

export type MobileRequest =
	| { type: "snapshot" }
	| { type: "prompt"; sessionId: string; text: string }
	| { type: "stop"; sessionId: string; turnId: string }
	| { type: "decision"; sessionId: string; turnId: string; intentId: string; decision: "allow" | "deny" }
	| { type: "activate"; sessionId: string; targetId: string }
	| { type: "create"; sessionId: string };

export interface MobileReply {
	snapshot?: MobileSnapshot;
	error?: "stale" | "invalid" | "busy" | "failed";
}

/** A command belongs to its workspace runtime, independent of an open UI. */
export type ProcessState = "running" | "stopping" | "stopped" | "failed" | "succeeded";

export interface ProcessInfo {
	id: string;
	command: string;
	origin: "agent" | "user";
	sessionId?: string;
	startedAt: number;
	endedAt?: number;
	state: ProcessState;
	pid?: number;
	exitCode?: number;
	interactive: boolean;
	foreground: boolean;
	notify: boolean;
	url?: string;
	preview?: string;
	cpu?: number;
	rssKB?: number;
}

export type ProcessRequest =
	| { op: "list"; metrics?: boolean }
	| { op: "start"; command: string; notify?: boolean }
	| { op: "read"; id: string; cursor?: number }
	| { op: "input"; id: string; text: string }
	| { op: "resize"; id: string; cols: number; rows: number }
	| { op: "notify"; id: string; enabled: boolean }
	| { op: "stop" | "restart" | "background" | "remove"; id: string }
	| { op: "clear" };

export interface ProcessOutput {
	text: string;
	cursor: number;
	truncated: boolean;
	done: boolean;
}
export type ProcessReply = { tasks: ProcessInfo[]; selectedId?: string } | ProcessOutput | { ok: true };

/** Durable lifecycle metadata. Command text, terminal input and output stay out of these events. */
export interface ProcessChange {
	id: string;
	state: ProcessState;
	foreground: boolean;
	active: number;
	exitCode?: number;
}

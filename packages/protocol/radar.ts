export interface RadarSpec {
	repo: string;
	workflow: string;
	branch: string;
	waitMinutes: number;
}

export interface RadarRule extends RadarSpec {
	id: string;
	revision: number;
	enabled: boolean;
	since: number;
}

export interface RadarRun {
	id: number;
	attempt: number;
	sha: string;
	at: number;
	result: "failure" | "success" | "pending" | "other";
}

export interface RadarIncident {
	id: string;
	ruleId: string;
	spec: RadarSpec;
	state: "observing" | "open" | "muted" | "resolved" | "superseded" | "cancelled" | "expired";
	first: number;
	due: number;
	last: RadarRun;
	failures: number;
	failureRunId?: number;
	failureKey?: string;
	failedJob?: number;
	failedStep?: number;
	previousRunId?: number;
	read: boolean;
	openedAt?: number;
	closedAt?: number;
}

export interface RadarPull {
	id: string;
	repo: string;
	number: number;
	sha: string;
	baseSha: string;
	base: string;
	branch: string;
	state: "open" | "draft" | "closed" | "merged";
	merge: "conflict" | "blocked" | "clear" | "unknown";
	ci: "waiting" | "pending" | "failed" | "passed" | "incomplete" | "neutral";
	total: number;
	pending: number;
	failed: number;
	failures: { name: string; job?: number }[];
	/** Identifies reruns without storing job output or commit messages. */
	attempt: string;
	links: { sessionId: string; at: number; source: "create" | "push" | "manual" }[];
	updated: number;
	until: number;
	stopped: boolean;
	read: boolean;
}

export interface RadarSnapshot {
	pulls: RadarPull[];
	autoTrack: boolean;
	pullHealth: Record<string, { checked?: number; error?: string }>;
	rules: RadarRule[];
	items: RadarIncident[];
	draft?: RadarSpec;
	owner: boolean;
	offline: boolean;
	health: Record<string, { checked?: number; next?: number; failures?: number; error?: string; run?: RadarRun }>;
}

export type RadarRequest =
	| { op: "list" }
	| { op: "suggest" }
	| { op: "readAll" }
	| { op: "autoTrack"; enabled: boolean }
	| { op: "trackPull"; url: string }
	| { op: "refreshPull" | "stopPull" | "readPull"; id: string }
	| { op: "check"; ruleId: string; revision: number }
	| { op: "preview"; spec: RadarSpec }
	| { op: "enable"; ticket: string }
	| { op: "updateDelay"; ticket: string; ruleId: string; revision: number }
	| { op: "pause" | "resume" | "delete"; ruleId: string; revision: number }
	| { op: "read" | "mute" | "unmute"; incidentId: string };

export interface RadarPreview {
	spec: RadarSpec;
	ticket: string;
	runs: number;
	failures: number;
	alerts: number;
	oldest?: number;
	truncated: boolean;
	expires: number;
	recent: RadarRun[];
	options: { waitMinutes: number; alerts: number; ticket: string }[];
}

export type RadarResponse = RadarSnapshot | RadarPreview | RadarSuggestions;

export const RADAR_WAIT_PRESETS = [1, 5, 15, 30];

export interface RadarSuggestions {
	repo?: string;
	branch?: string;
	workflows: string[];
}

/** Same field validation in the composer and the RPC boundary. */
export function radarFieldError(spec: RadarSpec): keyof RadarSpec | undefined {
	const { repo, workflow, branch, waitMinutes } = spec;
	if (typeof repo !== "string" || !/^[a-z0-9-]{1,39}\/[\w-][\w.-]{0,99}$/i.test(repo)) return "repo";
	if (typeof workflow !== "string" || !/^(?:[1-9]\d{0,18}|[\w-][\w.-]{0,100}\.ya?ml)$/.test(workflow)) return "workflow";
	if (typeof branch !== "string" || !/^[\w-][\w./-]{0,150}$/.test(branch)
		|| branch.includes("..") || branch.includes("//") || branch.endsWith("/")) return "branch";
	if (!Number.isInteger(waitMinutes) || waitMinutes < 1 || waitMinutes > 720) return "waitMinutes";
}

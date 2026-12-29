export type WatchSessionTarget =
	| { kind: "pinned"; sessionId: string; label?: string }
	| { kind: "new"; purpose: string };

export type WatchAction =
	| { kind: "notify" }
	| { kind: "agent"; prompt: string; sessionTarget: WatchSessionTarget };

export type CommandWatchCondition = "exit_nonzero" | "output_match" | "output_change";
export type HttpWatchCondition = "status_error" | "body_missing" | "body_change";

export type WatchSource =
	| {
		kind: "command";
		command: string;
		condition: CommandWatchCondition;
		pattern?: string;
		timeoutSeconds?: number;
	}
	| {
		kind: "http";
		url: string;
		method?: "GET" | "HEAD";
		condition: HttpWatchCondition;
		expectStatus?: number;
		pattern?: string;
		timeoutSeconds?: number;
	};

export interface WatchSpec {
	name: string;
	source: WatchSource;
	/** Polling interval in seconds (15..86400). */
	intervalSeconds: number;
	/** Persistence window in minutes before opening an alert (0..720). */
	waitMinutes: number;
	action: WatchAction;
}

export interface WatchRule extends WatchSpec {
	id: string;
	revision: number;
	enabled: boolean;
	since: number;
	/** Baseline fingerprint for change-detection watches. */
	baseline?: string;
}

export interface WatchProbeResult {
	at: number;
	triggered: boolean;
	durationMs: number;
	summary: string;
	snippet?: string;
	fingerprint: string;
	exitCode?: number;
	statusCode?: number;
}

export interface WatchDispatchRecord {
	at: number;
	sessionId?: string;
	error?: string;
}

export interface WatchIncident {
	id: string;
	watchId: string;
	watchName: string;
	source: WatchSource;
	state: "observing" | "open" | "muted" | "resolved" | "cancelled" | "expired";
	first: number;
	due: number;
	last: WatchProbeResult;
	triggers: number;
	read: boolean;
	openedAt?: number;
	closedAt?: number;
	dispatch?: WatchDispatchRecord;
}

export interface WatchPreview {
	spec: WatchSpec;
	ticket: string;
	expires: number;
	probe?: WatchProbeResult;
	error?: string;
}

export interface RadarSpec {
	repo: string;
	workflow: string;
	branch: string;
	waitMinutes: number;
	action?: WatchAction;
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
	dispatch?: WatchDispatchRecord;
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
	watches: WatchRule[];
	watchEvents: WatchIncident[];
	watchHealth: Record<string, { checked?: number; next?: number; failures?: number; error?: string; last?: WatchProbeResult }>;
	watchDraft?: WatchSpec;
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
	| { op: "read" | "mute" | "unmute"; incidentId: string }
	| { op: "testWatch"; spec: WatchSpec }
	| { op: "createWatch"; ticket: string }
	| { op: "updateWatch"; ticket: string; watchId: string; revision: number }
	| { op: "checkWatch" | "pauseWatch" | "resumeWatch" | "deleteWatch"; watchId: string; revision: number }
	| { op: "readWatchEvent" | "muteWatchEvent" | "unmuteWatchEvent" | "resolveWatchEvent"; incidentId: string };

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

export type RadarResponse = RadarSnapshot | RadarPreview | WatchPreview | RadarSuggestions;

export const RADAR_WAIT_PRESETS = [1, 5, 15, 30];
export const WATCH_INTERVAL_PRESETS = [30, 60, 300, 900];
export const WATCH_WAIT_PRESETS = [0, 1, 5, 15];

export interface RadarSuggestions {
	repo?: string;
	branch?: string;
	workflows: string[];
}

export function watchActionError(action?: WatchAction): string | undefined {
	if (!action || action.kind === "notify") return undefined;
	if (action.kind !== "agent") return "action";
	if (typeof action.prompt !== "string" || !action.prompt.trim() || action.prompt.length > 4000) return "actionPrompt";
	const target = action.sessionTarget;
	if (!target || (target.kind !== "pinned" && target.kind !== "new")) return "actionTarget";
	if (target.kind === "pinned" && (typeof target.sessionId !== "string" || !target.sessionId.trim())) return "actionTarget";
	if (target.kind === "new" && typeof target.purpose !== "string") return "actionTarget";
	return undefined;
}

export function watchFieldError(spec: WatchSpec): string | undefined {
	if (!spec || typeof spec !== "object") return "name";
	if (typeof spec.name !== "string" || !spec.name.trim() || spec.name.trim().length > 120) return "name";
	if (!Number.isInteger(spec.intervalSeconds) || spec.intervalSeconds < 15 || spec.intervalSeconds > 86400) return "intervalSeconds";
	if (!Number.isInteger(spec.waitMinutes) || spec.waitMinutes < 0 || spec.waitMinutes > 720) return "waitMinutes";
	const actionErr = watchActionError(spec.action);
	if (actionErr) return actionErr;
	const source = spec.source;
	if (!source || typeof source !== "object") return "source";
	if (source.kind === "command") {
		if (typeof source.command !== "string" || !source.command.trim() || source.command.length > 4000) return "command";
		if (!["exit_nonzero", "output_match", "output_change"].includes(source.condition)) return "condition";
		if (source.condition === "output_match" && (typeof source.pattern !== "string" || !source.pattern.trim() || source.pattern.length > 500)) return "pattern";
		if (source.timeoutSeconds !== undefined && (!Number.isInteger(source.timeoutSeconds) || source.timeoutSeconds < 1 || source.timeoutSeconds > 60)) return "timeoutSeconds";
		return undefined;
	}
	if (source.kind === "http") {
		if (typeof source.url !== "string" || !source.url.trim() || source.url.length > 2048) return "url";
		try {
			const parsed = new URL(source.url.trim());
			if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "url";
		} catch {
			return "url";
		}
		if (source.method !== undefined && source.method !== "GET" && source.method !== "HEAD") return "method";
		if (!["status_error", "body_missing", "body_change"].includes(source.condition)) return "condition";
		if (source.condition === "body_missing" && (typeof source.pattern !== "string" || !source.pattern.trim() || source.pattern.length > 500)) return "pattern";
		if (source.expectStatus !== undefined && (!Number.isInteger(source.expectStatus) || source.expectStatus < 100 || source.expectStatus > 599)) return "expectStatus";
		if (source.timeoutSeconds !== undefined && (!Number.isInteger(source.timeoutSeconds) || source.timeoutSeconds < 1 || source.timeoutSeconds > 30)) return "timeoutSeconds";
		return undefined;
	}
	return "source";
}

/** Same field validation in the composer and the RPC boundary. */
export function radarFieldError(spec: RadarSpec): keyof RadarSpec | undefined {
	const { repo, workflow, branch, waitMinutes, action } = spec;
	if (typeof repo !== "string" || !/^[a-z0-9-]{1,39}\/[\w-][\w.-]{0,99}$/i.test(repo)) return "repo";
	if (typeof workflow !== "string" || !/^(?:[1-9]\d{0,18}|[\w-][\w.-]{0,100}\.ya?ml)$/.test(workflow)) return "workflow";
	if (typeof branch !== "string" || !/^[\w-][\w./-]{0,150}$/.test(branch)
		|| branch.includes("..") || branch.includes("//") || branch.endsWith("/")) return "branch";
	if (!Number.isInteger(waitMinutes) || waitMinutes < 1 || waitMinutes > 720) return "waitMinutes";
	if (action && watchActionError(action)) return "action";
}

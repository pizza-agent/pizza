/**
 * Transport abstraction — detects Tauri vs browser and provides
 * a unified API for sending commands and receiving events.
 *
 * In Tauri: uses `invoke` + `listen` (Rust bridge to sidecar).
 * In browser: uses HTTP POST + SSE to the dev bridge plugin.
 */

import type {
	WorkspaceMeta,
	RpcSessionState,
	RpcHistoryTreeNode,
	RpcHistorySessionView,
	RpcForensicEvent,
	RpcContextMemory,
	ModelInfo,
	ModelTestResult,
} from "./types";

import { isTauri, samePath } from "./platform";

/**
 * Open an external URL in the system browser. In Tauri this routes through
 * the shell plugin, because the webview cannot navigate to external origins.
 * In a regular browser it falls back to `window.open`.
 */
export async function openExternal(url: string): Promise<void> {
	if (typeof window === "undefined") return;
	if (isTauri()) {
		const { open } = await import("@tauri-apps/plugin-shell");
		await open(url);
	} else {
		window.open(url, "_blank", "noopener,noreferrer");
	}
}

// --- Command sending ---

let tauriCorePromise: Promise<typeof import("@tauri-apps/api/core")> | null = null;
function getTauriCore(): Promise<typeof import("@tauri-apps/api/core")> {
	return (tauriCorePromise ??= import("@tauri-apps/api/core"));
}

let tauriEventPromise: Promise<typeof import("@tauri-apps/api/event")> | null = null;
function getTauriEvent(): Promise<typeof import("@tauri-apps/api/event")> {
	return (tauriEventPromise ??= import("@tauri-apps/api/event"));
}

/**
 * Invoke a Tauri command directly. Convenience wrapper around `@tauri-apps/api/core`
 * that no-ops in the browser. Use for non-RPC commands like revealing files
 * in the OS file manager.
 */
export async function invoke<T = unknown>(command: string, args?: Record<string, unknown>): Promise<T | null> {
	if (typeof window === "undefined") return null;
	if (!isTauri()) return null;
	try {
		const mod = await getTauriCore();
		return await mod.invoke<T>(command, args);
	} catch {
		return null;
	}
}

export async function sendCommandRaw(command: Record<string, unknown>, targetMain = false): Promise<string> {
	if (isTauri()) {
		const { invoke } = await getTauriCore();
		return invoke<string>("rpc_command", { command, targetMain });
	}
	await fetch("/rpc/command", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(command),
	});
	return (command.id as string) ?? Math.random().toString(36).slice(2);
}

export interface RpcResponse<T = unknown> {
	id?: string;
	type: "response";
	command: string;
	success: boolean;
	error?: string;
	data?: T;
}

/**
 * Workspace every rpc_command should be routed to (and whose responses are
 * accepted). Set by the app BEFORE initSidecar is invoked so responses that
 * come back from the PREVIOUS workspace during a switch are dropped instead
 * of being adopted by the new workspace's view (the Rust bridge routes by an
 * "active" pointer that only flips mid-init — see init_sidecar_via_gateway).
 */
let rpcWorkspace: string | null = null;
const workspaceListeners = new Set<() => void>();
export function subscribeRpcWorkspace(listener: () => void): () => void { workspaceListeners.add(listener); return () => { workspaceListeners.delete(listener); }; }
export function getRpcWorkspace(): string | null { return rpcWorkspace; }

/** Snapshot the expected source workspace for outgoing rpc commands. */
export function setRpcWorkspace(cwd: string | null): void {
	if (rpcWorkspace === cwd) return;
	rpcWorkspace = cwd;
	for (const listener of workspaceListeners) listener();
}

interface PendingTauriRpc {
	expectedCwd: string | null;
	commandType: string;
	resolve: (response: RpcResponse<unknown>) => void;
	reject: (error: Error) => void;
	timer: ReturnType<typeof setTimeout>;
}

const pendingTauriRpcs = new Map<string, PendingTauriRpc>();
let responseHubPromise: Promise<void> | null = null;

/**
 * Single shared `rpc_response` listener for all in-flight Tauri RPC calls.
 * Avoids registering and tearing down a Tauri IPC event listener on every
 * single command (reducing per-RPC overhead from 3 IPC round-trips to 1).
 */
function ensureResponseHub(): Promise<void> {
	if (responseHubPromise) return responseHubPromise;
	responseHubPromise = getTauriEvent()
		.then(({ listen }) =>
			listen<RpcResponse<unknown> & { _cwd?: string }>("rpc_response", (event) => {
				const payload = event.payload;
				const id = payload?.id;
				if (!id) return;
				const waiter = pendingTauriRpcs.get(id);
				if (!waiter) return;
				// Stale-source guard: a response from a workspace other than the
				// one active when this command was issued is dropped; the correct
				// response (or the timeout) resolves this promise instead.
				const responseCwd = payload._cwd;
				if (waiter.expectedCwd && responseCwd && !samePath(responseCwd, waiter.expectedCwd)) return;
				pendingTauriRpcs.delete(id);
				clearTimeout(waiter.timer);
				if (payload.success) {
					waiter.resolve(payload);
				} else {
					waiter.reject(new Error(payload.error ?? `Command "${waiter.commandType}" failed`));
				}
			}),
		)
		.then(() => undefined)
		.catch((err) => {
			// Registration failed (reload race) — allow a retry on the next call.
			responseHubPromise = null;
			throw err;
		});
	return responseHubPromise;
}

export async function sendCommandAwait<T = unknown>(
	command: Record<string, unknown>,
	timeoutMs = 15000,
	targetMain = false,
): Promise<RpcResponse<T>> {
	if (isTauri()) {
		await ensureResponseHub();
		// Generate the ID BEFORE sending so the hub can match the response
		// immediately, even if the sidecar responds before sendCommandRaw resolves.
		const id = (command.id as string) ?? crypto.randomUUID();
		command.id = id;
		const expectedCwd = targetMain ? null : rpcWorkspace;
		const commandType = String(command.type ?? "");
		return new Promise<RpcResponse<T>>((resolve, reject) => {
			const timer = setTimeout(() => {
				if (!pendingTauriRpcs.delete(id)) return;
				reject(new Error(`Command "${commandType}" timed out after ${timeoutMs}ms`));
			}, timeoutMs);
			pendingTauriRpcs.set(id, {
				expectedCwd,
				commandType,
				resolve: resolve as (response: RpcResponse<unknown>) => void,
				reject,
				timer,
			});
			sendCommandRaw(command, targetMain).catch((e) => {
				if (!pendingTauriRpcs.delete(id)) return;
				clearTimeout(timer);
				reject(e instanceof Error ? e : new Error(String(e)));
			});
		});
	}
	// The development bridge owns only one project process and cannot route
	// to the persistent assistant. Fail visibly instead of sending to that project.
	if (targetMain) throw new Error("Pet chat with main is available in the desktop app.");
	// Browser: generate id, register waiter BEFORE sending to avoid race
	const id = (command.id as string) ?? crypto.randomUUID();
	command.id = id;
	ensureSse();
	const promise = waitForResponse<T>(id, timeoutMs, String(command.type ?? ""));
	await sendCommandRaw(command);
	return promise;
}

/** Account credentials must only reach the local main process, even when
 * the active workspace is connected over SSH. The browser dev bridge replies
 * directly to the initiating request instead of broadcasting over SSE. */
export async function requestAccount(request: import("@tomsun28/pizza-protocol").AccountRequest) {
	type Snapshot = import("@tomsun28/pizza-protocol").AccountSnapshot;
	const command = { type: "account", request };
	const result: RpcResponse<Snapshot> = isTauri()
		? await sendCommandAwait<Snapshot>(command, 20_000, true)
		: await fetch("/rpc/command", {
			method: "POST", headers: { "Content-Type": "application/json" },
			body: JSON.stringify(command), signal: AbortSignal.timeout(20_000),
		}).then(response => response.json());
	if (!result.success || !result.data) throw new Error(result.error ?? "unavailable");
	return result.data;
}

// --- Event subscription ---

export type EventHandler = (event: Record<string, unknown>) => void;
export type ExitHandler = (code: number | null, cwd?: string) => void;

/**
 * Event hub (Tauri): a single rpc_event listener fans out to every
 * subscribeEvents consumer, tracks the contiguous per-workspace sequence
 * watermark, and dedupes by event_id. This exists so catchUpEvents() can
 * replay store events a window missed while its gateway channel was down
 * (gateway crash/restart) without double-applying events that already
 * arrived live.
 */
const eventHandlers = new Set<EventHandler>();
let hubStarted = false;

interface WsEventTrack {
	/** Highest sequence seen with no gaps below it. */
	contig: number;
	/** Sequences seen ahead of contig (a gap exists below them). */
	ahead: number[];
	ids: Set<string>;
	idsQueue: string[];
}
const eventTrack = new Map<string, WsEventTrack>();
const AHEAD_CAP = 500;
const IDS_CAP = 4000;

function trackOf(cwd: string): WsEventTrack {
	let t = eventTrack.get(cwd);
	if (!t) {
		t = { contig: 0, ahead: [], ids: new Set(), idsQueue: [] };
		eventTrack.set(cwd, t);
	}
	return t;
}

function ingestEventFrame(frame: Record<string, unknown>): void {
	const t = trackOf(typeof frame._cwd === "string" ? frame._cwd : "");
	const eventId = frame.event_id;
	if (typeof eventId === "string" && eventId.length > 0) {
		if (t.ids.has(eventId)) return; // duplicate (live + replay overlap)
		t.ids.add(eventId);
		t.idsQueue.push(eventId);
		if (t.idsQueue.length > IDS_CAP) {
			const evicted = t.idsQueue.splice(0, t.idsQueue.length - IDS_CAP);
			for (const e of evicted) t.ids.delete(e);
		}
	}
	const sequence = frame.sequence;
	if (typeof sequence === "number" && sequence > 0) {
		if (t.contig === 0 && t.ahead.length === 0) {
			// First event ever seen for this workspace: the log usually started
			// long before this window attached, so contiguity can only begin at
			// this sequence — everything before it is pre-attach history that the
			// history reload renders, not a gap to replay.
			t.contig = sequence;
		} else if (sequence === t.contig + 1) {
			t.contig = sequence;
			while (t.ahead.length > 0 && t.ahead[0] <= t.contig) t.ahead.shift();
			while (t.ahead.length > 0 && t.ahead[0] === t.contig + 1) {
				t.contig = t.ahead.shift()!;
			}
		} else if (sequence > t.contig + 1) {
			if (!t.ahead.includes(sequence)) {
				t.ahead.push(sequence);
				t.ahead.sort((a, b) => a - b);
				if (t.ahead.length > AHEAD_CAP) t.ahead.splice(0, t.ahead.length - AHEAD_CAP);
			}
		}
	}
	for (const handler of eventHandlers) {
		try {
			handler(frame);
		} catch {
			// A throwing consumer must not starve the others.
		}
	}
}

async function ensureEventHub(): Promise<void> {
	if (hubStarted) return;
	hubStarted = true;
	const { listen } = await import("@tauri-apps/api/event");
	await listen("rpc_event", (event) => {
		ingestEventFrame(event.payload as Record<string, unknown>);
	}).catch(() => {
		// Registration failed (reload race) — allow a retry on next subscribe.
		hubStarted = false;
	});
}

export async function subscribeEvents(handler: EventHandler): Promise<() => void> {
	if (isTauri()) {
		eventHandlers.add(handler);
		void ensureEventHub();
		return () => { eventHandlers.delete(handler); };
	}
	// Browser: SSE
	return subscribeSse(handler);
}

/**
 * Replay store events the window missed while its channel was down. Called
 * after a silent reconnect: the pooled agent kept emitting (and persisting)
 * events — turn completion, tool results, full message text — but the dead
 * channel never delivered them. Fetches everything after the contiguous
 * watermark and routes it through the same ingestion path as live events;
 * id-based dedupe makes the overlap with live delivery a no-op. Events are
 * sequence-ordered per workspace, so replaying the gap also heals the
 * watermark.
 */
export async function catchUpEvents(cwd?: string): Promise<void> {
	if (!isTauri()) return;
	const ws = cwd ?? rpcWorkspace;
	if (!ws) return;
	const t = trackOf(ws);
	// Never saw a live event for this workspace (fresh webview): there is no
	// watermark to catch up from, and replaying the whole log would duplicate
	// everything the history reload already renders. Nothing to heal.
	if (t.contig === 0) return;
	try {
		const r = await sendCommandAwait<{ events: Array<Record<string, unknown>> }>(
			{ type: "get_events", afterSequence: t.contig, limit: 2000 },
			30000,
		);
		const events = (r.data?.events ?? []).slice().sort((a, b) =>
			(typeof a.sequence === "number" ? a.sequence : 0) - (typeof b.sequence === "number" ? b.sequence : 0),
		);
		for (const event of events) {
			ingestEventFrame({ ...event, _cwd: ws });
		}
	} catch (e) {
		console.warn("[events] catch-up replay failed:", e);
	}
}

/** Subscribe to extension_ui_request frames emitted by the sidecar. */
export async function subscribeExtensionUi(
	handler: (request: Record<string, unknown> & { _cwd?: string }) => void,
): Promise<() => void> {
	if (isTauri()) {
		const { listen } = await import("@tauri-apps/api/event");
		const unlisten = await listen("extension_ui_request", (event) =>
			handler(event.payload as Record<string, unknown> & { _cwd?: string }),
		).catch(() => null);
		return () => { try { unlisten?.(); } catch { /* registry gone (reload) */ } };
	}
	// Browser mode: requests ride the same SSE stream as events.
	return subscribeSse((line) => {
		if (line?.type === "extension_ui_request") handler(line);
	});
}

/**
 * Subscribe to the core `pet_state` frames. Workspace windows receive them as
 * rpc_event; the floating pet window gets a dedicated `pet_state` event.
 */
export async function subscribePetState(
	handler: (frame: Record<string, unknown> & { _cwd?: string }) => void,
): Promise<() => void> {
	if (isTauri()) {
		const { listen } = await import("@tauri-apps/api/event");
		const pick = (payload: unknown) => {
			const frame = payload as Record<string, unknown> & { _cwd?: string };
			if (frame?.type === "pet_state") handler(frame);
		};
		const unlisteners = await Promise.all([
			listen("rpc_event", (event) => pick(event.payload)).catch(() => null),
			listen("pet_state", (event) => pick(event.payload)).catch(() => null),
		]);
		return () => unlisteners.forEach((fn) => { try { fn?.(); } catch { /* registry gone (reload) */ } });
	}
	return subscribeSse((line) => {
		if (line?.type === "pet_state") handler(line);
	});
}

/** Respond to an extension_ui_request (answers pending ctx.ui.* calls). */
export function respondExtensionUi(response: Record<string, unknown> & { id: string }): void {
	void sendCommandRaw({ ...response, type: "extension_ui_response" }).catch(() => {});
}

export async function subscribeSidecarExit(handler: ExitHandler): Promise<() => void> {
	if (isTauri()) {
		const { listen } = await import("@tauri-apps/api/event");
		const unlisten = await listen<{ code: number | null; cwd?: string }>("sidecar_exit", (event) => handler(event.payload.code, event.payload.cwd)).catch(() => null);
		return () => { try { unlisten?.(); } catch { /* registry gone (reload) */ } };
	}
	// Browser: no sidecar exit concept, but we can detect fetch errors
	return () => {};
}

// --- Init ---

/**
 * Hard ceiling for init_sidecar. The Rust side has its own watchdogs (70s for
 * the gateway-channel get_state), but if the invoke is wedged BELOW those
 * watchdogs (e.g. an unsettled Tauri IPC response), the boot UI would show
 * "starting…" forever. 90s > 70s so the more precise Rust error wins when
 * both would fire; this is the last-resort backstop that finally rejects and
 * lets App.tsx render the init-error screen with a retry button.
 */
const INIT_INVOKE_TIMEOUT_MS = 90_000;

export async function initSidecar(cwd?: string): Promise<Record<string, unknown> | null> {
	if (isTauri()) {
		const core = await import("@tauri-apps/api/core");
		let timer: ReturnType<typeof setTimeout> | undefined;
		const result = await Promise.race([
			core.invoke<string>("init_sidecar", { cwd: cwd ?? null }),
			new Promise<never>((_, reject) => {
				timer = setTimeout(
					() =>
						reject(
							new Error(
								"init_sidecar did not respond within 90s. The bridge or gateway is wedged. Click retry, or set PIZZA_DESKTOP_GATEWAY=0 and restart to use direct sidecar mode.",
							),
						),
					INIT_INVOKE_TIMEOUT_MS,
				);
			}),
		]).finally(() => clearTimeout(timer));
		let parsed = result;
		if (typeof parsed === "string") {
			parsed = JSON.parse(parsed);
		}
		const frame = parsed as unknown as Record<string, unknown> | null;
		// A gateway rpc error comes back as a { success:false, error } response
		// frame with no data. The old `?.data ?? parsed` fallback returned the
		// frame ITSELF as "state", so the UI treated the error as a valid
		// non-empty state and rendered a broken workspace instead of the error
		// screen. Surface it as a proper failure.
		if (frame && frame.success === false) {
			throw new Error(typeof frame.error === "string" ? frame.error : "init_sidecar failed");
		}
		const state = frame?.data ?? frame ?? null;
		return state as Record<string, unknown> | null;
	}
	// Browser: simple GET /rpc/init — bridge sends get_state and returns response
	try {
		const resp = await fetch("/rpc/init");
		if (!resp.ok) {
			console.error("[init] /rpc/init failed:", resp.status);
			return null;
		}
		const json = await resp.json();
		return json.data ?? null;
	} catch (e) {
		console.error("[init] fetch /rpc/init error:", e);
		return null;
	}
}

export interface MainAgentStatus {
	running: boolean;
	pid?: number | null;
	command?: string | null;
	lockPath: string;
}

export async function mainAgentStatus(): Promise<MainAgentStatus | null> {
	if (!isTauri()) return null;
	const core = await import("@tauri-apps/api/core");
	return await core.invoke<MainAgentStatus>("main_agent_status");
}

export async function stopMainAgent(): Promise<MainAgentStatus | null> {
	if (!isTauri()) return null;
	const core = await import("@tauri-apps/api/core");
	return await core.invoke<MainAgentStatus>("stop_main_agent");
}

export type GatewayTellStateName =
	| "delivering"
	| "delivered"
	| "queued"
	| "failed"
	| "replied"
	| "reply_timeout"
	| "cancelled";

export interface GatewayTell {
	messageId: string;
	from?: string;
	fromDisplayName?: string;
	to: string;
	toDisplayName?: string;
	preview: string;
	state: GatewayTellStateName;
	replyMessageId?: string;
	replyPreview?: string;
	durationMs?: number;
	error?: string;
	createdAt: number;
	updatedAt: number;
}

export async function listGatewayTells(): Promise<GatewayTell[]> {
	if (!isTauri()) return [];
	const core = await import("@tauri-apps/api/core");
	return (await core.invoke<GatewayTell[]>("list_gateway_tells")) ?? [];
}

export async function cancelGatewayTell(messageId: string): Promise<GatewayTell | null> {
	if (!isTauri()) return null;
	const core = await import("@tauri-apps/api/core");
	const res = await core.invoke<GatewayTell | null>("cancel_gateway_tell", { messageId });
	return res ?? null;
}

export async function getSessionState(timeoutMs = 5000): Promise<RpcSessionState | null> {
	const r = await sendCommandAwait<RpcSessionState>({ type: "get_state" }, timeoutMs);
	return r.data ?? null;
}

// --- New workspace (Tauri only) ---

export async function newWorkspace(): Promise<void> {
	if (!isTauri()) return;
	const core = await import("@tauri-apps/api/core");
	await core.invoke("new_workspace");
}

// --- List workspaces (Tauri only) ---

export async function listWorkspaces(): Promise<WorkspaceMeta[]> {
	if (!isTauri()) return [];
	const core = await import("@tauri-apps/api/core");
	const result = await core.invoke<WorkspaceMeta[]>("list_workspaces");
	return result;
}

export interface WorkspaceDirInspection {
	path: string;
	exists: boolean;
	isDir: boolean;
	readable: boolean;
	writable: boolean;
	isGitRepo: boolean;
	isWorktree?: boolean;
	mainWorktreePath?: string | null;
	gitBranch?: string | null;
	hasAgentsMd: boolean;
	hasReadme: boolean;
	hasPizzaDir: boolean;
	alreadyAdded: boolean;
	existingWorkspaceId?: string | null;
	existingDisplayName?: string | null;
	suggestedName: string;
}

export async function inspectWorkspaceDir(path: string): Promise<WorkspaceDirInspection> {
	if (!isTauri()) {
		throw new Error("Directory inspection is only available in the desktop app");
	}
	const core = await import("@tauri-apps/api/core");
	return await core.invoke<WorkspaceDirInspection>("inspect_workspace_dir", { path });
}

export interface CreateLocalWorkspaceDirInput {
	parentDir: string;
	name: string;
	initGit: boolean;
	createAgentsMd: boolean;
}

export async function createLocalWorkspaceDir(input: CreateLocalWorkspaceDirInput): Promise<string> {
	if (!isTauri()) {
		throw new Error("Creating local directories is only available in the desktop app");
	}
	const core = await import("@tauri-apps/api/core");
	return await core.invoke<string>("create_local_workspace_dir", {
		parentDir: input.parentDir,
		name: input.name,
		initGit: input.initGit,
		createAgentsMd: input.createAgentsMd,
	});
}

export interface CreateManagedSpaceResult {
	path: string;
	workspaceId: string;
	displayName?: string | null;
	managedSpace: boolean;
}

export async function createManagedSpace(displayName?: string | null): Promise<CreateManagedSpaceResult> {
	if (!isTauri()) {
		throw new Error("Creating built-in workspaces is only available in the desktop app");
	}
	const core = await import("@tauri-apps/api/core");
	return await core.invoke<CreateManagedSpaceResult>("create_managed_space", {
		displayName: displayName?.trim() || null,
	});
}

export interface ManagedSpaceFileSummary {
	isManagedSpace: boolean;
	exists: boolean;
	fileCount: number;
	truncated: boolean;
}

export async function inspectManagedSpaceFiles(cwd: string): Promise<ManagedSpaceFileSummary> {
	if (!isTauri()) {
		return { isManagedSpace: false, exists: false, fileCount: 0, truncated: false };
	}
	const core = await import("@tauri-apps/api/core");
	return await core.invoke<ManagedSpaceFileSummary>("inspect_managed_space_files", { cwd });
}

export async function setWorkspaceDisplayName(cwd: string, displayName: string | null): Promise<void> {
	if (!isTauri()) return;
	const core = await import("@tauri-apps/api/core");
	await core.invoke("set_workspace_display_name", {
		cwd,
		displayName,
	});
}

export interface CloneGitWorkspaceInput {
	cloneId: string;
	url: string;
	parentDir: string;
	dirName: string;
	branch?: string | null;
}

export async function cloneGitWorkspace(input: CloneGitWorkspaceInput): Promise<string> {
	if (!isTauri()) {
		throw new Error("Cloning Git repositories is only available in the desktop app");
	}
	const core = await import("@tauri-apps/api/core");
	return await core.invoke<string>("clone_git_workspace", {
		cloneId: input.cloneId,
		url: input.url,
		parentDir: input.parentDir,
		dirName: input.dirName,
		branch: input.branch?.trim() || null,
	});
}

export async function cancelGitClone(cloneId: string): Promise<void> {
	if (!isTauri()) return;
	const core = await import("@tauri-apps/api/core");
	await core.invoke("cancel_git_clone", { cloneId });
}

export interface RemoteWorkspaceInput {
	label: string;
	sshTarget: string;
	port?: number | null;
	identityFile?: string | null;
	password?: string | null;
	remotePath: string;
	pizzaCommand?: string | null;
	/** Push local provider credentials (API keys) to this host. */
	syncCredentials?: boolean;
}

/** Validate an SSH target and persist it as a desktop workspace. */
export async function addRemoteWorkspace(input: RemoteWorkspaceInput): Promise<WorkspaceMeta> {
	if (!isTauri()) {
		throw new Error("Remote workspaces are only available in the desktop app");
	}
	const core = await import("@tauri-apps/api/core");
	return await core.invoke<WorkspaceMeta>("add_remote_workspace", { input });
}

export interface RemoteSshInput {
	sshTarget: string;
	port?: number | null;
	identityFile?: string | null;
	password?: string | null;
}

export interface RemoteDirectoryEntry {
	name: string;
	path: string;
}

export interface RemoteDirectoryListing {
	currentPath: string;
	homePath: string;
	parentPath?: string | null;
	entries: RemoteDirectoryEntry[];
}

/** Authenticate to the target and list one level of directories. */
export async function browseRemoteDirectories(
	input: RemoteSshInput,
	path?: string | null,
): Promise<RemoteDirectoryListing> {
	const core = await import("@tauri-apps/api/core");
	return await core.invoke<RemoteDirectoryListing>("browse_remote_directories", {
		input,
		path: path ?? null,
	});
}

// --- History tree / event forensics (right dock) ---

export async function historyTreeList(query?: string): Promise<RpcHistoryTreeNode[]> {
	const r = await sendCommandAwait<{ action: "list"; nodes: RpcHistoryTreeNode[] }>({ type: "history_tree", action: "list", query });
	return r.data?.nodes ?? [];
}

export async function historyTreeView(sessionId: string, maxMessages?: number): Promise<RpcHistorySessionView | null> {
	const r = await sendCommandAwait<{ action: "view"; view: RpcHistorySessionView | null }>({ type: "history_tree", action: "view", sessionId, maxMessages });
	return r.data?.view ?? null;
}

export async function historyTreeSwitch(sessionId: string, reason?: string): Promise<{ session_id: string }> {
	const r = await sendCommandAwait<{ action: "switch"; session_id: string }>({ type: "history_tree", action: "switch", sessionId, reason });
	if (!r.success) throw new Error(r.error ?? "Failed to switch session");
	return { session_id: r.data?.session_id ?? sessionId };
}

export async function historyTreeJump(sessionId: string, reason?: string): Promise<{ session_id: string; reopened: boolean }> {
	const r = await sendCommandAwait<{ action: "jump"; session_id: string; reopened: boolean }>({ type: "history_tree", action: "jump", sessionId, reason });
	if (!r.success) throw new Error(r.error ?? "Failed to jump to session");
	return { session_id: r.data?.session_id ?? sessionId, reopened: r.data?.reopened ?? false };
}

export async function historyTreeFork(sessionId: string): Promise<{ session_id: string }> {
	const r = await sendCommandAwait<{ action: "fork"; session_id: string }>({ type: "history_tree", action: "fork", sessionId });
	if (!r.success) throw new Error(r.error ?? "Failed to fork session");
	return { session_id: r.data?.session_id ?? sessionId };
}

export async function historyTreeRename(sessionId: string, name: string): Promise<void> {
	await sendCommandAwait({ type: "history_tree", action: "rename", sessionId, name });
}

export async function getEvents(opts?: { eventTypes?: string[]; limit?: number; sessionScoped?: boolean }): Promise<RpcForensicEvent[]> {
	const r = await sendCommandAwait<{ events: RpcForensicEvent[] }>({ type: "get_events", ...opts }, 30000);
	return r.data?.events ?? [];
}

export async function getContextMemories(): Promise<RpcContextMemory[]> {
	const r = await sendCommandAwait<{ memories: RpcContextMemory[] }>({ type: "get_context_memories" }, 30000);
	return r.data?.memories ?? [];
}

/** Fork/rewind at a specific event id (used for "replay from here"). */
export async function rewindToEvent(targetEventId: string): Promise<void> {
	await sendCommandAwait({ type: "rewind", targetEventId });
}

export interface BashRunResult {
	backgroundId?: string;
	output: string;
	exitCode?: number;
	cancelled: boolean;
	truncated: boolean;
}

export async function runBash(command: string, runId?: string): Promise<BashRunResult> {
	const r = await sendCommandAwait<BashRunResult>({ type: "bash", command, runId }, 120000);
	if (!r.success) throw new Error(r.error ?? "Command failed");
	return r.data ?? { output: "", cancelled: false, truncated: false };
}

export async function abortBash(runId?: string): Promise<void> {
	try { await sendCommandAwait({ type: "abort_bash", runId }, 5000); } catch { /* ignore */ }
}

/** Keep the desktop preference on this machine even when an SSH project is open. */
export async function gitCommitCoAuthor(enabled?: boolean): Promise<boolean> {
	const command = enabled === undefined ? { type: "get_git_commit_co_author" } : { type: "set_git_commit_co_author", enabled };
	const result = await sendCommandAwait<{ enabled: boolean }>(command, 5000, isTauri());
	if (!result.success || typeof result.data?.enabled !== "boolean") throw new Error(result.error ?? "Git attribution unavailable");
	return result.data.enabled;
}

// --- Tool approval (safe mode) ---

/** Approve a pending tool call awaiting user approval. */
export async function approveToolCall(intentEventId: string): Promise<void> {
	try {
		await sendCommandAwait({ type: "approve", intentEventId }, 5000);
	} catch { /* ignore */ }
}

/** Reject (deny) a pending tool call awaiting user approval. */
export async function rejectToolCall(intentEventId: string): Promise<void> {
	try {
		await sendCommandAwait({ type: "reject", intentEventId }, 5000);
	} catch { /* ignore */ }
}

/** Toggle safe mode (master switch for requiring tool approval). */
export async function setSafeMode(enabled: boolean): Promise<boolean> {
	const r = await sendCommandAwait<{ safeMode: boolean }>({ type: "set_safe_mode", enabled }, 5000);
	return r.data?.safeMode ?? enabled;
}

export type ApprovalPolicy = "auto" | "on" | "off";

export interface ApprovalGates {
	writes?: boolean;
	edits?: boolean;
	shellModerate?: boolean;
	unknown?: boolean;
}

/** Set the session approval policy: "off" auto-runs everything, "auto" defers
 * to per-category gates, "on" gates every risky call. */
export async function setApprovalPolicy(policy: ApprovalPolicy): Promise<ApprovalPolicy> {
	const r = await sendCommandAwait<{ approvalPolicy: ApprovalPolicy }>({ type: "set_approval_policy", policy }, 5000);
	return r.data?.approvalPolicy ?? policy;
}

export async function getApprovalPolicy(): Promise<ApprovalPolicy> {
	const r = await sendCommandAwait<{ approvalPolicy: ApprovalPolicy }>({ type: "get_approval_policy" }, 5000);
	return r.data?.approvalPolicy ?? "off";
}

export async function getApprovalGates(): Promise<ApprovalGates> {
	const r = await sendCommandAwait<{ gates: ApprovalGates }>({ type: "get_approval_gates" }, 5000);
	return r.data?.gates ?? {};
}

export async function setApprovalGates(gates: ApprovalGates): Promise<ApprovalGates> {
	const r = await sendCommandAwait<{ gates: ApprovalGates }>({ type: "set_approval_gates", gates }, 5000);
	return r.data?.gates ?? gates;
}
export interface SkillInfo {
	command: string;
	name: string;
	description?: string;
	/** Disabled skills are listed too, so they can be re-enabled from the UI. */
	enabled: boolean;
	/** Skills shipped with Pizza (opt-in) rather than discovered on disk. */
	builtin: boolean;
	path: string;
	source: string;
}

/** Start a new conversation session (clears context for a fresh task). */
export async function newSession(): Promise<string | null> {
	const r = await sendCommandAwait<{ sessionId: string }>({ type: "new_session" }, 15000);
	if (!r.success) throw new Error(r.error ?? "Failed to create new session");
	return r.data?.sessionId ?? null;
}

/** A slash command invocable from the composer (extension / prompt template / skill). */
export interface SlashCommandInfo {
	/** Command name without the leading slash (skills use "skill:<name>"). */
	name: string;
	description?: string;
	source: "extension" | "prompt" | "skill";
	/** Hint for expected arguments (prompt templates). */
	argumentHint?: string;
}

/** List slash commands the agent will interpret when sent via prompt (extension, prompt, skill). */
export async function getCommands(): Promise<SlashCommandInfo[]> {
	try {
		const r = await sendCommandAwait<{ commands: SlashCommandInfo[] }>({ type: "get_commands" }, 10000);
		return r.data?.commands ?? [];
	} catch {
		return [];
	}
}

/** List known skills, enabled or not (enabled ones are invocable as slash commands). */
export async function getSkills(): Promise<SkillInfo[]> {
	try {
		const r = await sendCommandAwait<{ skills: SkillInfo[] }>({ type: "get_skills" }, 10000);
		return r.data?.skills ?? [];
	} catch {
		return [];
	}
}

/** Enable or disable a skill. Returns whether a reload is required for it to take effect. */
export async function setSkillEnabled(name: string, enabled: boolean): Promise<boolean> {
	const r = await sendCommandAwait<{ requiresReload: boolean }>(
		{ type: "set_skill_enabled", skillName: name, enabled },
		10000,
	);
	return r.data?.requiresReload ?? false;
}

/** Delete a non-built-in skill from disk (user/project skills only). */
export async function deleteSkill(name: string): Promise<void> {
	await sendCommandAwait({ type: "delete_skill", skillName: name }, 10000);
}

/**
 * Install a marketplace skill in place: the agent downloads the skill's
 * directory from its GitHub repo into the user skills dir. `source` is
 * `owner/repo`, `slug` the skill name from the skills.sh directory.
 */
export async function installSkill(source: string, slug: string): Promise<{ name: string; path: string }> {
	const r = await sendCommandAwait<{ name: string; path: string }>(
		{ type: "install_skill", source, slug },
		120000,
	);
	if (!r.data) throw new Error("Install failed");
	return r.data;
}

export type ExtensionKind = "builtin" | "user" | "project" | "cli" | "package";

export interface ExtensionInfo {
	id: string;
	name: string;
	description?: string;
	kind: ExtensionKind;
	enabled: boolean;
	canToggle: boolean;
	/** For package extensions: the package source — pass this (not `id`) to toggle/remove. */
	packageSource?: string;
	installable: boolean;
	installed: boolean;
	path: string;
	toolCount: number;
	commandCount: number;
	/** Dynamic built-in cli commands registered by this extension (e.g. `_desktop`). */
	builtinCommandCount: number;
	/** For package extensions: load errors attributed to this package (e.g. pi packages needing APIs pizza lacks). */
	loadError?: string;
}

export type ExtensionPermissionKind = "accessibility" | "screenRecording";

export interface ExtensionPermissionInfo {
	kind: ExtensionPermissionKind;
	label: string;
	description: string;
	granted: boolean;
	required: boolean;
}

export interface ExtensionPermissionState {
	extensionId: string;
	supported: boolean;
	installed: boolean;
	ready: boolean;
	helperPath?: string;
	message?: string;
	permissions: ExtensionPermissionInfo[];
}

/** List all extensions (built-in + user-installed), including disabled built-ins. */
export async function getExtensions(): Promise<ExtensionInfo[]> {
	try {
		const r = await sendCommandAwait<{ extensions: ExtensionInfo[] }>({ type: "get_extensions" }, 10000);
		return r.data?.extensions ?? [];
	} catch {
		return [];
	}
}

/** A menu item contributed by an extension (see get_extension_menus). */
export interface ExtensionMenuItemWire {
	id: string;
	label: string;
	description?: string;
	value?: string;
	/** Slash command steered into the session when picked (e.g. "/pet feed"). */
	command?: string;
	/** Desktop command invoked instead (Tauri command name, e.g. "toggle_pet_window"). */
	uiCommand?: string;
}

export interface ExtensionMenuWire {
	id: string;
	label: string;
	description?: string;
	/** Menu-specific payload for bespoke pages (e.g. the pet save + species). */
	data?: Record<string, unknown>;
	items: ExtensionMenuItemWire[];
}

/** Extension-contributed menus for app chrome (sidebar / menus). */
export async function getExtensionMenus(): Promise<ExtensionMenuWire[]> {
	try {
		const r = await sendCommandAwait<{ menus: ExtensionMenuWire[] }>({ type: "get_extension_menus" }, 10000);
		return r.data?.menus ?? [];
	} catch {
		return [];
	}
}

/**
 * Execute an extension menu item: `uiCommand` invokes a desktop command
 * (Tauri), `command` steers a slash command into the session where it
 * resolves to a registered extension command without interrupting a turn.
 */
export function runExtensionMenuItem(item: ExtensionMenuItemWire): void {
	if (item.uiCommand) {
		if (!isTauri()) return;
		void import("@tauri-apps/api/core")
			.then(({ invoke }) => invoke(item.uiCommand!))
			.catch(() => {});
		return;
	}
	if (item.command) {
		void sendCommandAwait({ type: "steer", message: item.command }).catch(() => {});
	}
}

/** A theme known to the agent (user dir, project dir, or extension-contributed), as returned by get_themes. */
export interface WebThemeInfo {
	name: string;
	label?: string;
	path?: string;
	source?: string;
	builtin: boolean;
	web?: {
		label?: string;
		mode: "light" | "dark";
		/** CSS custom-property overrides keyed without the "--" prefix. */
		tokens: Record<string, string>;
		/** Window/document title and app brand name shown while this theme is active. */
		title?: string;
		/** App icon (favicon, window icon, sidebar brand mark) as a data: URI. */
		icon?: string;
		/** Raw CSS injected only while this theme is active (background images, animations, ...). */
		css?: string;
		/** Background video as a data: URI — plays muted+looping behind app content. */
		video?: string;
		/** Desktop launch screen: CSS mounted only while it is visible, and a minimum display time. */
		splash?: { css?: string; minDurationMs?: number };
	};
}

/** List themes the agent resolved (user ~/.pizza/agent/themes, project .pizza/themes, extension themePaths). */
export async function listThemes(): Promise<WebThemeInfo[]> {
	try {
		const r = await sendCommandAwait<{ themes: WebThemeInfo[] }>({ type: "get_themes" }, 10000);
		return r.data?.themes ?? [];
	} catch {
		return [];
	}
}

/** Enable or disable an extension or installed plugin package. Returns whether a reload is required. */
export async function setExtensionEnabled(id: string, enabled: boolean): Promise<boolean> {
	const r = await sendCommandAwait<{ requiresReload: boolean }>(
		{ type: "set_extension_enabled", extensionId: id, enabled },
		5000,
	);
	return r.data?.requiresReload ?? true;
}

/** Install an extension's external dependency (e.g. the agent-browser CLI). Long-running. */
export async function installExtension(
	id: string,
): Promise<{ ok: boolean; message: string; installed: boolean }> {
	const r = await sendCommandAwait<{ ok: boolean; message: string; installed: boolean }>(
		{ type: "install_extension", extensionId: id },
		600000,
	);
	return { ok: r.data?.ok ?? false, message: r.data?.message ?? "", installed: r.data?.installed ?? false };
}

/** Remove an installed package (theme/skill/prompt pack) from settings; requires a session reload to unload its resources. */
export async function removePackage(
	source: string,
): Promise<{ removed: boolean; requiresReload: boolean; error?: string }> {
	try {
		const r = await sendCommandAwait<{ source: string; removed: boolean; requiresReload: boolean }>(
			{ type: "remove_package", source },
			15000,
		);
		return { removed: r.data?.removed ?? false, requiresReload: r.data?.requiresReload ?? true };
	} catch (e) {
		return { removed: false, requiresReload: false, error: e instanceof Error ? e.message : String(e) };
	}
}

/** Uninstall an extension's external dependency. */
export async function uninstallExtension(
	id: string,
): Promise<{ ok: boolean; message: string; installed: boolean }> {
	const r = await sendCommandAwait<{ ok: boolean; message: string; installed: boolean }>(
		{ type: "uninstall_extension", extensionId: id },
		120000,
	);
	return { ok: r.data?.ok ?? false, message: r.data?.message ?? "", installed: r.data?.installed ?? false };
}

export async function getExtensionPermissions(id: string): Promise<ExtensionPermissionState> {
	const r = await sendCommandAwait<ExtensionPermissionState>(
		{ type: "get_extension_permissions", extensionId: id },
		30000,
	);
	return r.data ?? {
		extensionId: id,
		supported: false,
		installed: false,
		ready: false,
		permissions: [],
	};
}

export async function recheckExtensionPermissions(id: string): Promise<ExtensionPermissionState> {
	const r = await sendCommandAwait<ExtensionPermissionState>(
		{ type: "recheck_extension_permissions", extensionId: id },
		30000,
	);
	return r.data ?? {
		extensionId: id,
		supported: false,
		installed: false,
		ready: false,
		permissions: [],
	};
}

export async function openExtensionPermissionSettings(
	id: string,
	permissionKind: ExtensionPermissionKind,
): Promise<{ ok: boolean; message: string }> {
	const r = await sendCommandAwait<{ ok: boolean; message: string }>(
		{ type: "open_extension_permission_settings", extensionId: id, permissionKind },
		8000,
	);
	return { ok: r.data?.ok ?? false, message: r.data?.message ?? "" };
}

// --- Skills.sh directory ---

export interface SkillsShSkill {
	id: string;
	source: string;
	slug: string;
	name: string;
	url: string;
	installUrl?: string;
	installs?: number;
}

const SKILLS_SH_CACHE_KEY = "pizza-skills-sh-cache";
/** The skills.sh directory changes slowly — cache it for a few days. */
const SKILLS_SH_TTL_MS = 3 * 24 * 60 * 60 * 1000;

let skillsShMemCache: { skills: SkillsShSkill[]; fetchedAt: number } | null = null;

function readSkillsShCache(): { skills: SkillsShSkill[]; fetchedAt: number } | null {
	if (skillsShMemCache) return skillsShMemCache;
	try {
		const raw = localStorage.getItem(SKILLS_SH_CACHE_KEY);
		if (!raw) return null;
		const parsed = JSON.parse(raw);
		if (Array.isArray(parsed?.skills) && typeof parsed.fetchedAt === "number") {
			skillsShMemCache = parsed;
			return parsed;
		}
	} catch {
		/* ignore */
	}
	return null;
}

function writeSkillsShCache(skills: SkillsShSkill[]): void {
	const entry = { skills, fetchedAt: Date.now() };
	skillsShMemCache = entry;
	try {
		localStorage.setItem(SKILLS_SH_CACHE_KEY, JSON.stringify(entry));
	} catch {
		/* quota — memory cache still works */
	}
}

/** Whatever is currently cached (fresh or stale), or null — for instant first paint. */
export function getCachedSkillsSh(): SkillsShSkill[] | null {
	return readSkillsShCache()?.skills ?? null;
}

/**
 * Fetch skill directory from skills.sh by scraping the HTML leaderboard.
 * The official API requires Vercel OIDC auth, but the HTML page contains
 * all skill links rendered server-side.
 */
export async function fetchSkillsSh(force = false): Promise<SkillsShSkill[]> {
	const cached = readSkillsShCache();
	if (!force && cached && Date.now() - cached.fetchedAt < SKILLS_SH_TTL_MS) {
		return cached.skills;
	}
	try {
		let html: string;
		if (isTauri()) {
			const core = await import("@tauri-apps/api/core");
			html = await core.invoke<string>("fetch_skills_sh");
		} else {
			const res = await fetch("https://www.skills.sh/", {
				headers: { Accept: "text/html" },
			});
			if (!res.ok) return cached?.skills ?? [];
			html = await res.text();
		}
		const seen = new Set<string>();
		const skills: SkillsShSkill[] = [];
		const linkRegex = /href="\/([a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+)"/g;
		let match: RegExpExecArray | null;
		while ((match = linkRegex.exec(html)) !== null) {
			const link = "/" + match[1];
			if (link.startsWith("/_next") || seen.has(link)) continue;
			seen.add(link);
			const parts = link.slice(1).split("/");
			const source = parts.slice(0, -1).join("/");
			const slug = parts[parts.length - 1];
			skills.push({
				id: `${source}/${slug}`,
				source,
				slug,
				name: slug,
				url: `https://www.skills.sh${link}`,
				installUrl: `https://github.com/${source}`,
			});
		}
		// An empty scrape almost always means the page markup changed or the
		// response was a shell — keep serving whatever we had rather than
		// rendering an empty directory.
		if (skills.length === 0) return cached?.skills ?? [];
		writeSkillsShCache(skills);
		return skills;
	} catch {
		return cached?.skills ?? [];
	}
}

// --- Pi package directory (pi.dev/packages) ---

export interface PiPackage {
	name: string;
	description?: string;
	author?: string;
	/** Monthly download count as rendered by pi.dev (e.g. "1.6M/mo"). */
	downloadsLabel?: string;
	downloads?: number;
	types: string[];
	/** pi.dev package detail page. */
	url: string;
	npmUrl?: string;
	repoUrl?: string;
}

const PI_PACKAGES_CACHE_KEY = "pizza-pi-packages-cache";
/** The pi.dev directory changes slowly — cache it for a few days. */
const PI_PACKAGES_TTL_MS = 3 * 24 * 60 * 60 * 1000;
/** How many directory pages to scrape (50 packages per page). */
const PI_PACKAGES_PAGES = 3;

let piPackagesMemCache: { packages: PiPackage[]; fetchedAt: number } | null = null;

function readPiPackagesCache(): { packages: PiPackage[]; fetchedAt: number } | null {
	if (piPackagesMemCache) return piPackagesMemCache;
	try {
		const raw = localStorage.getItem(PI_PACKAGES_CACHE_KEY);
		if (!raw) return null;
		const parsed = JSON.parse(raw);
		if (Array.isArray(parsed?.packages) && typeof parsed.fetchedAt === "number") {
			piPackagesMemCache = parsed;
			return parsed;
		}
	} catch {
		/* ignore */
	}
	return null;
}

function writePiPackagesCache(packages: PiPackage[]): void {
	const entry = { packages, fetchedAt: Date.now() };
	piPackagesMemCache = entry;
	try {
		localStorage.setItem(PI_PACKAGES_CACHE_KEY, JSON.stringify(entry));
	} catch {
		/* quota — memory cache still works */
	}
}

/** Whatever is currently cached (fresh or stale), or null — for instant first paint. */
export function getCachedPiPackages(): PiPackage[] | null {
	return readPiPackagesCache()?.packages ?? null;
}

function parsePiPackagesHtml(html: string, acc: Map<string, PiPackage>): void {
	const doc = new DOMParser().parseFromString(html, "text/html");
	for (const card of doc.querySelectorAll<HTMLElement>("article[data-package-card]")) {
		const name = card.dataset.packageName;
		if (!name || acc.has(name)) continue;
		const description = card.querySelector(".packages-desc")?.textContent?.trim() || undefined;
		const meta = card.querySelectorAll(".packages-meta span");
		const author = meta[0]?.textContent?.trim() || undefined;
		const downloadsLabel = meta[1]?.textContent?.trim() || undefined;
		const downloads = Number(card.dataset.packageDownloads) || undefined;
		const types = (card.dataset.packageTypes ?? "").split(/\s+/).filter(Boolean);
		const link = card.querySelector<HTMLAnchorElement>("a[data-package-link]")?.getAttribute("href") ?? "";
		const links = Array.from(card.querySelectorAll<HTMLAnchorElement>(".packages-links a"))
			.map((a) => a.getAttribute("href") ?? "")
			.filter(Boolean);
		const npmUrl = links.find((l) => l.includes("npmjs.com/package/"));
		const repoUrl = links.find((l) => l.startsWith("https://github.com/") && !l.includes("package-report"));
		acc.set(name, {
			name,
			description,
			author,
			downloadsLabel,
			downloads,
			types,
			url: `https://pi.dev${link.split("?")[0]}`,
			npmUrl,
			repoUrl,
		});
	}
}

/**
 * Fetch the extension directory from https://pi.dev/packages.
 * The catalog is server-rendered HTML (no public JSON API), so we scrape the
 * package cards' data attributes. Pages are fetched sorted by downloads.
 */
export async function fetchPiPackages(force = false): Promise<PiPackage[]> {
	const cached = readPiPackagesCache();
	if (!force && cached && Date.now() - cached.fetchedAt < PI_PACKAGES_TTL_MS) {
		return cached.packages;
	}
	try {
		const query = "type=extension&sort=downloads";
		const fetchPage = async (page: number): Promise<string> => {
			const q = `${query}&page=${page}`;
			if (isTauri()) {
				const core = await import("@tauri-apps/api/core");
				return core.invoke<string>("fetch_pi_packages", { query: q });
			}
			const res = await fetch(`https://pi.dev/packages?${q}`, {
				headers: { Accept: "text/html" },
			});
			if (!res.ok) throw new Error(`pi.dev returned status ${res.status}`);
			return res.text();
		};
		const pages = await Promise.all(
			Array.from({ length: PI_PACKAGES_PAGES }, (_, i) => fetchPage(i + 1)),
		);
		const acc = new Map<string, PiPackage>();
		for (const html of pages) parsePiPackagesHtml(html, acc);
		const packages = Array.from(acc.values());
		// An empty scrape almost always means the page markup changed — keep
		// serving whatever we had rather than rendering an empty directory.
		if (packages.length === 0) return cached?.packages ?? [];
		writePiPackagesCache(packages);
		return packages;
	} catch {
		return cached?.packages ?? [];
	}
}

/**
 * Install a plugin package (npm/git/local source, e.g. "npm:pi-mcp-adapter")
 * through the agent's package manager. Requires a session reload before its
 * resources activate.
 */
export async function installPluginPackage(
	source: string,
): Promise<{ installed: boolean; requiresReload: boolean; error?: string }> {
	try {
		const r = await sendCommandAwait<{ installed: boolean; requiresReload: boolean }>(
			{ type: "install_package", source },
			300000,
		);
		return { installed: r.data?.installed ?? false, requiresReload: r.data?.requiresReload ?? true };
	} catch (e) {
		return { installed: false, requiresReload: false, error: e instanceof Error ? e.message : String(e) };
	}
}

// --- Delete workspace (Tauri only) ---

export async function deleteWorkspace(
	workspaceId: string,
	options?: { deleteManagedDir?: boolean },
): Promise<void> {
	if (!isTauri()) return;
	const core = await import("@tauri-apps/api/core");
	await core.invoke("delete_workspace", {
		workspaceId,
		deleteManagedDir: options?.deleteManagedDir ?? false,
	});
}

// --- Reveal workspace in file manager (Tauri only) ---

export async function revealWorkspace(cwd: string): Promise<void> {
	if (!isTauri()) return;
	const core = await import("@tauri-apps/api/core");
	await core.invoke("reveal_workspace", { cwd });
}

// --- File explorer (Tauri only) ---

export interface DirEntry {
	name: string;
	path: string;
	is_dir: boolean;
	size: number;
}

export async function listDir(cwd: string, subPath?: string): Promise<DirEntry[]> {
	if (!isTauri()) return [];
	const core = await import("@tauri-apps/api/core");
	return core.invoke<DirEntry[]>("list_dir", { cwd, subPath: subPath ?? null });
}

export interface FileSearchEntry {
	/** Basename of the file. */
	name: string;
	/** Path relative to the workspace root (e.g. "src/components/Terminal.tsx"). */
	path: string;
	is_dir: boolean;
}

/**
 * Recursively search files under the workspace (Tauri only). Returns files at
 * all depths (skipping node_modules / target / dist / …), ordered shallowest
 * first. When `query` is given, only files whose relative path contains it
 * (case-insensitive) are returned. Capped at `limit` (default 1000).
 */
export async function searchFiles(
	cwd: string,
	query?: string | null,
	limit?: number,
): Promise<FileSearchEntry[]> {
	if (!isTauri()) return [];
	const core = await import("@tauri-apps/api/core");
	return core.invoke<FileSearchEntry[]>("search_files", {
		cwd,
		query: query ?? null,
		limit: limit ?? null,
	});
}

export async function readFileContent(cwd: string, filePath: string): Promise<string> {
	if (!isTauri()) return "";
	const core = await import("@tauri-apps/api/core");
	return core.invoke<string>("read_file", { cwd, filePath });
}

export interface FilePreviewData {
	kind: "text" | "image" | "audio" | "video" | "binary" | "too_large";
	mimeType: string;
	size: number;
	text?: string;
	dataUrl?: string;
}

export async function readFilePreview(cwd: string, filePath: string): Promise<FilePreviewData> {
	if (!isTauri()) {
		return { kind: "text", mimeType: "text/plain", size: 0, text: "" };
	}
	const core = await import("@tauri-apps/api/core");
	try {
		return await core.invoke<FilePreviewData>("read_file_preview", { cwd, filePath });
	} catch (err) {
		// Graceful fallback when talking to an older remote server without read_file_preview.
		const msg = err instanceof Error ? err.message : String(err);
		if (msg.includes("Unknown remote filesystem method")) {
			const text = await readFileContent(cwd, filePath);
			return { kind: "text", mimeType: "text/plain", size: text.length, text };
		}
		throw err;
	}
}

export async function openInEditor(cwd: string, filePath: string): Promise<void> {
	if (!isTauri()) return;
	const core = await import("@tauri-apps/api/core");
	await core.invoke("open_in_editor", { cwd, filePath });
}

export async function revealPath(cwd: string, subPath: string): Promise<void> {
	if (!isTauri()) return;
	const core = await import("@tauri-apps/api/core");
	await core.invoke("reveal_path", { cwd, subPath });
}

// --- Git status / diff (right dock Git tab, Tauri only) ---

export interface GitStatusEntry {
	/** Two-char porcelain status code, e.g. " M", "M ", "A ", "??". */
	xy: string;
	/** File path relative to the repo root. */
	path: string;
	/** Original path for renames/copies, if any. */
	orig_path?: string | null;
	/** Added lines vs HEAD; null for untracked or binary files. */
	additions?: number | null;
	/** Removed lines vs HEAD; null for untracked or binary files. */
	deletions?: number | null;
}

/** Which diff `gitDiff` should return for a path. */
export type GitDiffMode = "staged" | "worktree" | "untracked";

export interface GitStatusSummary {
	is_repo: boolean;
	branch: string;
	head: string;
	head_subject: string;
	upstream: string;
	ahead: number;
	behind: number;
	entries: GitStatusEntry[];
	untracked: number;
	staged: number;
	unstaged: number;
}

export async function gitStatus(cwd: string): Promise<GitStatusSummary> {
	if (!isTauri()) {
		return {
			is_repo: false, branch: "", head: "", head_subject: "", upstream: "",
			ahead: 0, behind: 0, entries: [], untracked: 0, staged: 0, unstaged: 0,
		};
	}
	const core = await import("@tauri-apps/api/core");
	return core.invoke<GitStatusSummary>("git_status", { cwd });
}

export async function gitDiff(cwd: string, path: string, mode: GitDiffMode): Promise<string> {
	if (!isTauri()) return "";
	const core = await import("@tauri-apps/api/core");
	return core.invoke<string>("git_diff", { cwd, path, mode });
}

export interface GitBranchEntry {
	/** Branch name (without remotes/ prefix). */
	name: string;
	/** True if this is the current branch (HEAD). */
	is_current: boolean;
	/** True if this is a remote-tracking branch. */
	is_remote: boolean;
	/** Upstream tracking ref, if any. */
	upstream?: string | null;
}

/** List all git branches (local + remote) in the repo at `cwd`. Empty if not a repo. */
export async function gitBranches(cwd: string): Promise<GitBranchEntry[]> {
	if (!isTauri()) return [];
	const core = await import("@tauri-apps/api/core");
	return core.invoke<GitBranchEntry[]>("git_branches", { cwd });
}

export interface GitWorktreeItem {
	path: string;
	head: string;
	branch?: string | null;
	detached: boolean;
	bare: boolean;
	prunable?: boolean;
	exists?: boolean;
	isMain: boolean;
	managed: boolean;
	dirtyCount: number;
	ahead: number;
	behind: number;
	inSidebar: boolean;
}

export interface GitWorktreeStatus {
	path: string;
	repoRoot: string;
	repoId: string;
	isMain: boolean;
	managed: boolean;
	branch?: string | null;
	baseRef?: string | null;
	dirtyCount: number;
	staged: number;
	unstaged: number;
	untracked: number;
	aheadOfBase: number;
	unpushedCount: number;
	mergedIntoBase: boolean | null;
	safeToRemove: boolean;
	reasons: string[];
}

export interface CreateWorktreeRequest {
	repoCwd: string;
	branch?: string;
	baseRef?: string;
	slug?: string;
	targetDir?: string;
	displayName?: string;
	runSetup?: boolean;
}

export interface CreateWorktreeResponse {
	path: string;
	workspaceId: string;
	repoRoot: string;
	repoId: string;
	branch: string;
	baseRef: string;
	managed: boolean;
	copiedFiles: string[];
	setupRan: boolean;
	setupOk: boolean;
	setupOutput?: string | null;
}

export interface RemoveWorktreeRequest {
	worktreeCwd: string;
	baseRef?: string | null;
	deleteBranch?: boolean;
	force?: boolean;
	removeFiles?: boolean;
}

export interface RemoveWorktreeResponse {
	path: string;
	repoRoot: string;
	branch?: string | null;
	branchDeleted: boolean;
	worktreeRemoved: boolean;
	workspaceDataRemoved: boolean;
}

export async function gitWorktreeList(cwd: string): Promise<GitWorktreeItem[]> {
	if (!isTauri()) return [];
	const core = await import("@tauri-apps/api/core");
	return core.invoke<GitWorktreeItem[]>("git_worktree_list", { cwd });
}

export async function gitWorktreeStatus(cwd: string, baseRef?: string): Promise<GitWorktreeStatus> {
	const core = await import("@tauri-apps/api/core");
	return core.invoke<GitWorktreeStatus>("git_worktree_status", { cwd, baseRef: baseRef ?? null });
}

export async function gitWorktreeCreate(request: CreateWorktreeRequest): Promise<CreateWorktreeResponse> {
	const core = await import("@tauri-apps/api/core");
	return core.invoke<CreateWorktreeResponse>("git_worktree_create", { request });
}

export async function gitWorktreeRemove(request: RemoveWorktreeRequest): Promise<RemoveWorktreeResponse> {
	const core = await import("@tauri-apps/api/core");
	return core.invoke<RemoveWorktreeResponse>("git_worktree_remove", { request });
}


/**
 * One entry from `git log` for the Git tab's read-only history view.
 */
export interface GitLogEntry {
	/** Full commit hash. */
	hash: string;
	/** Abbreviated hash (e.g. `4af2abd`). */
	short: string;
	/** Author name. */
	author: string;
	/** Author date in strict ISO 8601. */
	date: string;
	/** Commit subject (first line of the message). */
	subject: string;
	/** Refs at this commit, comma-joined (e.g. `HEAD -> main, tag: v1.0`). */
	refs: string;
}

/**
 * Recent commits in the repo at `cwd`. Read-only. Empty if not a git repo
 * (no error) so the UI can hide the section.
 */
export async function gitLog(cwd: string, limit?: number): Promise<GitLogEntry[]> {
	if (!isTauri()) return [];
	const core = await import("@tauri-apps/api/core");
	return core.invoke<GitLogEntry[]>("git_log", { cwd, limit });
}

/**
 * Unified diff a commit introduced (read-only). For inspecting a commit from
 * the Git tab's history view.
 */
export async function gitShow(cwd: string, hash: string): Promise<string> {
	if (!isTauri()) return "";
	const core = await import("@tauri-apps/api/core");
	return core.invoke<string>("git_show", { cwd, hash });
}

// --- Provider management (Tauri only) ---

export interface ProviderInfo {
	id: string;
	/** Human-readable display name (from pi-ai built-ins); falls back to id. */
	name?: string;
	has_api_key: boolean;
	auth_type: string | null;
	is_custom?: boolean;
	protocol?: "openai" | "anthropic" | null;
	model_count?: number;
	/** Custom providers only: current base URL / model ids, so the edit form
	 *  can modify the existing configuration instead of only the API key. */
	base_url?: string | null;
	models?: string[] | null;
}

export interface CustomProviderInput {
	id: string;
	name?: string;
	protocol: "openai" | "anthropic";
	base_url: string;
	/** Empty when editing an existing provider — the stored key is kept. */
	api_key: string;
	models: Array<{ id: string; name?: string }>;
}

export interface CustomProviderTestResult {
	ok: boolean;
	protocol: "openai" | "anthropic";
	model: string;
	message: string;
	response?: string | null;
	status?: number | null;
	duration_ms: number;
}

export async function listProviders(): Promise<ProviderInfo[]> {
	if (!isTauri()) {
		const resp = await fetch("/rpc/providers");
		if (!resp.ok) return [];
		return resp.json();
	}
	const core = await import("@tauri-apps/api/core");
	return core.invoke<ProviderInfo[]>("list_providers");
}

/**
 * Live model registry contents from the sidecar, grouped by consumers via
 * `model.provider`. Goes through the regular RPC command channel, so it works
 * identically in Tauri and browser deployments. Returns an empty list when the
 * sidecar hasn't reported ready yet.
 */
export async function getAvailableModels(): Promise<{ models: ModelInfo[]; total: number }> {
	const r = await sendCommandAwait<{ models: ModelInfo[]; total: number }>(
		{ type: "get_available_models" },
		30000,
	);
	return r.data ?? { models: [], total: 0 };
}

/**
 * One-shot connectivity test for a single model. Runs on the sidecar through
 * the real auth/compat pipeline, so OAuth refresh, per-credential baseUrl and
 * compat fixes all apply. Transport-level failures (sidecar gone, timeout)
 * reject; provider-level failures come back as `{ ok: false, error }`.
 */
export async function testModel(provider: string, modelId: string): Promise<ModelTestResult> {
	const r = await sendCommandAwait<ModelTestResult>(
		{ type: "test_model", provider, modelId },
		60000,
	);
	if (!r.data) throw new Error("test_model returned no data");
	return r.data;
}

/** Auth login option kinds surfaced to the GUI. */
export interface AuthLoginOption {
	id: string;
	name: string;
	kind: "account" | "apiKey";
}

/** One JSONL line from `pizza auth login --mode jsonl`. */
export type AuthLoginEvent =
	| { type: "prompt"; prompt: { type: string; message: string; placeholder?: string; options?: { id: string; label: string }[] } }
	| { type: "event"; event: { type: string; url?: string; userCode?: string; verificationUri?: string; message?: string; instructions?: string } }
	| { type: "done"; ok: boolean; error?: string };

async function readJsonResponse<T>(resp: Response, fallback: string): Promise<T> {
	const data = await resp.json().catch(() => ({}));
	if (!resp.ok) {
		const message = typeof (data as { error?: unknown }).error === "string"
			? (data as { error: string }).error
			: fallback;
		throw new Error(message);
	}
	return data as T;
}

export async function listAuthLoginOptions(): Promise<AuthLoginOption[]> {
	if (!isTauri()) {
		const resp = await fetch("/rpc/auth-options");
		return readJsonResponse<AuthLoginOption[]>(resp, "Failed to list login options");
	}
	const core = await import("@tauri-apps/api/core");
	return core.invoke<AuthLoginOption[]>("list_auth_options");
}

function isLoginInProgressError(error: unknown): boolean {
	const message = error instanceof Error ? error.message : String(error);
	return /already in progress/i.test(message);
}

let loginChain = Promise.resolve();
function enqueueLogin<T>(fn: () => Promise<T>): Promise<T> {
	const run = loginChain.then(fn, fn);
	loginChain = run.then(
		() => undefined,
		() => undefined,
	);
	return run;
}

async function startOauthLogin(provider: string): Promise<void> {
	if (!isTauri()) {
		const resp = await fetch("/rpc/auth-login", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ provider }),
		});
		await readJsonResponse(resp, "Failed to start login");
		return;
	}
	const core = await import("@tauri-apps/api/core");
	await core.invoke("oauth_login", { provider });
}

export async function oauthLogin(provider: string): Promise<void> {
	return enqueueLogin(async () => {
		try {
			await startOauthLogin(provider);
		} catch (error) {
			// React StrictMode remounts the login dialog in dev and can start twice.
			if (!isLoginInProgressError(error)) throw error;
			await cancelOauthLogin();
			await startOauthLogin(provider);
		}
	});
}

export async function oauthLoginAnswer(answer: string): Promise<void> {
	if (!isTauri()) {
		const resp = await fetch("/rpc/auth-login-answer", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ answer }),
		});
		await readJsonResponse(resp, "Failed to submit login answer");
		return;
	}
	const core = await import("@tauri-apps/api/core");
	await core.invoke("oauth_login_answer", { answer });
}

async function cancelOauthLogin(): Promise<void> {
	if (!isTauri()) {
		const resp = await fetch("/rpc/auth-login-cancel", { method: "POST" });
		await readJsonResponse(resp, "Failed to cancel login");
		return;
	}
	const core = await import("@tauri-apps/api/core");
	await core.invoke("oauth_login_cancel");
}

export async function oauthLoginCancel(): Promise<void> {
	return enqueueLogin(() => cancelOauthLogin());
}

/** Subscribe to JSONL login events emitted by the Rust bridge or web dev bridge. */
export function onAuthLoginEvent(handler: (event: AuthLoginEvent) => void): () => void {
	let disposed = false;
	if (!isTauri()) {
		const source = new EventSource("/rpc/auth-login-events");
		source.onmessage = (ev) => {
			if (disposed) return;
			try {
				handler(JSON.parse(ev.data) as AuthLoginEvent);
			} catch {
				// Ignore malformed login events.
			}
		};
		return () => {
			disposed = true;
			source.close();
		};
	}
	let unlisten: (() => void) | undefined;
	import("@tauri-apps/api/event").then(({ listen }) =>
		listen<AuthLoginEvent>("auth_login_event", (e) => {
			if (!disposed) handler(e.payload);
		}),
	).then((fn) => {
		if (disposed) fn();
		else unlisten = fn;
	});
	return () => {
		disposed = true;
		unlisten?.();
	};
}

export async function setProviderApiKey(provider: string, apiKey: string): Promise<void> {
	if (!isTauri()) {
		await fetch("/rpc/providers", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ provider, apiKey }),
		});
		return;
	}
	const core = await import("@tauri-apps/api/core");
	await core.invoke("set_provider_api_key", { provider, apiKey });
}

export async function removeProviderApiKey(provider: string): Promise<void> {
	if (!isTauri()) {
		await fetch("/rpc/providers", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ provider, remove: true }),
		});
		return;
	}
	const core = await import("@tauri-apps/api/core");
	await core.invoke("remove_provider_api_key", { provider });
}

export async function saveCustomProvider(input: CustomProviderInput): Promise<void> {
	if (!isTauri()) {
		const resp = await fetch("/rpc/custom-provider", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(input),
		});
		if (!resp.ok) {
			const body = await resp.json().catch(() => ({}));
			throw new Error(body.error ?? "Failed to save custom provider");
		}
		return;
	}
	const core = await import("@tauri-apps/api/core");
	await core.invoke("save_custom_provider", { input });
}

export async function testCustomProvider(input: CustomProviderInput): Promise<CustomProviderTestResult> {
	if (!isTauri()) {
		const resp = await fetch("/rpc/custom-provider/test", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(input),
		});
		if (!resp.ok) {
			const body = await resp.json().catch(() => ({}));
			throw new Error(body.error ?? "Failed to test custom provider");
		}
		return resp.json();
	}
	const core = await import("@tauri-apps/api/core");
	return core.invoke<CustomProviderTestResult>("test_custom_provider", { input });
}

export async function removeCustomProvider(provider: string): Promise<void> {
	if (!isTauri()) {
		const resp = await fetch("/rpc/custom-provider", {
			method: "DELETE",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ provider }),
		});
		if (!resp.ok) {
			const body = await resp.json().catch(() => ({}));
			throw new Error(body.error ?? "Failed to remove custom provider");
		}
		return;
	}
	const core = await import("@tauri-apps/api/core");
	await core.invoke("remove_custom_provider", { provider });
}

/**
 * Restart the sidecar for the given workspace so it picks up newly-configured
 * API keys. The facade caches its model registry on startup, so after writing
 * a new key to ~/.pizza/agent/auth.json the sidecar must be respawned for the
 * model list to refresh. No-op outside Tauri (web/preview builds don't have
 * a sidecar to restart).
 */
export async function restartSidecar(cwd: string): Promise<string> {
	if (!isTauri()) return "";
	// Tauri 2's `core.invoke` is generic; declaring `<string>` makes the
	// Rust command's `Result<String, String>` Ok variant flow through as
	// a real `string` instead of `void`. Without this the caller gets
	// `unknown` and `JSON.parse(undefined)` blows up.
	const core = await import("@tauri-apps/api/core");
	return await core.invoke<string>("restart_sidecar", { cwd });
}


// --- Scheduled tasks ----------------------------------------------------------

export async function listScheduledTasks(
	scope: "main" | "workspace",
	workspaceId?: string,
): Promise<import("./types.js").ScheduledTaskSummary[]> {
	const r = await sendCommandAwait<{ tasks: import("./types.js").ScheduledTaskSummary[] }>(
		{ type: "schedule_list", scope, workspaceId },
		10000,
	);
	return r.data?.tasks ?? [];
}

export interface DoctorScanCategory {
	category: string;
	count: number;
	bytes: number;
	cleanable: boolean;
	note: string;
	samples: string[];
}

export interface DoctorScanResult {
	pizzaHome: string;
	categories: DoctorScanCategory[];
	totalBytes: number;
	cleanableBytes: number;
}

export async function scanDoctor(): Promise<DoctorScanResult> {
	const r = await sendCommandAwait<DoctorScanResult>({ type: "doctor_scan" }, 20000);
	if (!r.data) throw new Error(r.error ?? "doctor scan failed");
	return r.data;
}

export async function cleanDoctor(): Promise<number> {
	const r = await sendCommandAwait<{ removed: number }>({ type: "doctor_clean" }, 20000);
	if (!r.data) throw new Error(r.error ?? "doctor clean failed");
	return r.data.removed;
}

export async function createScheduledTask(
	task: import("./types.js").ScheduledTaskCreateInput,
): Promise<import("./types.js").ScheduledTaskSummary> {
	const r = await sendCommandAwait<{ task: import("./types.js").ScheduledTaskSummary }>(
		{ type: "schedule_create", task },
		10000,
	);
	if (!r.data?.task) throw new Error("schedule_create returned no task");
	return r.data.task;
}

export async function updateScheduledTask(
	taskId: string,
	patch: import("./types.js").ScheduledTaskPatch,
	scope: "main" | "workspace",
	workspaceId?: string,
): Promise<import("./types.js").ScheduledTaskSummary> {
	const r = await sendCommandAwait<{ task: import("./types.js").ScheduledTaskSummary }>(
		{ type: "schedule_update", taskId, patch, scope, workspaceId },
		10000,
	);
	if (!r.data?.task) throw new Error("schedule_update returned no task");
	return r.data.task;
}

export async function deleteScheduledTask(
	taskId: string,
	scope: "main" | "workspace",
	workspaceId?: string,
): Promise<void> {
	await sendCommandAwait(
		{ type: "schedule_delete", taskId, scope, workspaceId },
		5000,
	);
}

export async function runScheduledTaskNow(
	taskId: string,
	scope: "main" | "workspace",
	workspaceId?: string,
): Promise<void> {
	await sendCommandAwait(
		{ type: "schedule_run_now", taskId, scope, workspaceId },
		5000,
	);
}

export async function reloadScheduledTasks(): Promise<number> {
	const r = await sendCommandAwait<{ reloaded: number }>(
		{ type: "schedule_reload" },
		5000,
	);
	return r.data?.reloaded ?? 0;
}



// --- Scheduler policy (per-scope defaults) -----------------------------

export async function getSchedulerPolicy(): Promise<import("./types.js").SchedulerPolicy> {
	const r = await sendCommandAwait<{ policy: import("./types.js").SchedulerPolicy }>(
		{ type: "get_scheduler_policy" },
		5000,
	);
	return r.data?.policy ?? { concurrency: "skip", timeoutMinutes: 0, defaultSessionTarget: { kind: "pinned" } };
}

export async function setSchedulerPolicy(policy: import("./types.js").SchedulerPolicy): Promise<import("./types.js").SchedulerPolicy> {
	const r = await sendCommandAwait<{ policy: import("./types.js").SchedulerPolicy }>(
		{ type: "set_scheduler_policy", policy },
		5000,
	);
	return r.data?.policy ?? policy;
}

// --- Network (proxy for channel adapters) -----------------------------------

export interface NetworkSettings {
	/** "auto" (env/OS detection), "off" (direct), or an explicit proxy URL. */
	proxy?: string;
}

export async function getNetwork(): Promise<NetworkSettings> {
	const r = await sendCommandAwait<{ network: NetworkSettings }>({ type: "get_network" }, 5000);
	return r.data?.network ?? {};
}

export async function setNetwork(network: NetworkSettings): Promise<NetworkSettings> {
	const r = await sendCommandAwait<{ network: NetworkSettings }>(
		{ type: "set_network", network },
		5000,
	);
	return r.data?.network ?? network;
}
export async function getScheduledTaskHistory(
	taskId: string,
	scope: "main" | "workspace",
	workspaceId?: string,
	limit = 50,
): Promise<import("./types.js").ScheduledTaskRun[]> {
	const r = await sendCommandAwait<{ runs: import("./types.js").ScheduledTaskRun[] }>(
		{ type: "schedule_history", taskId, scope, workspaceId, limit },
		5000,
	);
	return r.data?.runs ?? [];
}

// --- SSE implementation for browser mode ---

let sseSource: EventSource | null = null;
const sseHandlers = new Set<EventHandler>();
const responseWaiters = new Map<string, { command: string; resolve: (r: RpcResponse) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();

function ensureSse() {
	if (sseSource) return;
	sseSource = new EventSource("/rpc/events");
	sseSource.onmessage = (ev) => {
		try {
			const line = JSON.parse(ev.data);
			if (line.type === "response") {
				// Try to match by id first
				if (line.id && responseWaiters.has(line.id)) {
					const waiter = responseWaiters.get(line.id)!;
					clearTimeout(waiter.timer);
					responseWaiters.delete(line.id);
					if (line.success) {
						waiter.resolve(line);
					} else {
						waiter.reject(new Error(line.error ?? "Command failed"));
					}
					return;
				}
				// Fallback: if no id match, resolve a waiter whose `command`
				// matches (pizza rpc may not echo back the id). Matching by
				// command avoids mis-attributing a response to a different
				// in-flight command when several are outstanding (e.g. two
				// overlapping get_state polls); FIFO across commands is wrong.
				const responseCommand = typeof line.command === "string" ? line.command : undefined;
				let fallback: [string, (typeof responseWaiters extends Map<string, infer V> ? V : never)] | undefined;
				for (const entry of responseWaiters.entries()) {
					if (responseCommand === undefined || entry[1].command === responseCommand) {
						fallback = entry;
						break;
					}
				}
				if (fallback) {
					const [waiterId, waiter] = fallback;
					responseWaiters.delete(waiterId);
					clearTimeout(waiter.timer);
					if (line.success) {
						waiter.resolve(line);
					} else {
						waiter.reject(new Error(line.error ?? "Command failed"));
					}
					return;
				}
			}
			// Forward to all handlers (events + unmatched responses)
			for (const h of sseHandlers) {
				h(line);
			}
		} catch {
			// ignore non-JSON
		}
	};
	sseSource.onerror = () => {
		// Will auto-reconnect
	};
}

function subscribeSse(handler: EventHandler): () => void {
	ensureSse();
	sseHandlers.add(handler);
	return () => {
		sseHandlers.delete(handler);
	};
}

function waitForResponse<T>(id: string, timeoutMs: number, command: string): Promise<RpcResponse<T>> {
	ensureSse();
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => {
			responseWaiters.delete(id);
			reject(new Error(`Command timed out after ${timeoutMs}ms`));
		}, timeoutMs);
		responseWaiters.set(id, { command, resolve: resolve as (r: RpcResponse) => void, reject, timer });
	});
}

// --- App update check (Tauri only) ---------------------------------------

/** Desktop update info from the Rust bridge (GitHub releases based). */
export interface AppUpdateInfo {
	currentVersion: string;
	latestVersion: string | null;
	updateAvailable: boolean;
	releaseUrl: string;
	downloadUrl: string | null;
	publishedAt: string | null;
	error: string | null;
}

/**
 * Check GitHub releases for a newer desktop app version. Returns null outside
 * Tauri or when the bridge command is unavailable.
 */
export async function checkAppUpdate(): Promise<AppUpdateInfo | null> {
	if (!isTauri()) return null;
	try {
		const core = await import("@tauri-apps/api/core");
		return await core.invoke<AppUpdateInfo>("check_app_update");
	} catch {
		return null;
	}
}

/** Progress of an in-app update, emitted as `app_update_progress`. */
export type AppUpdateProgress =
	| { phase: "downloading"; downloaded: number; total: number | null }
	| { phase: "waitingForAgents"; busy: number }
	| { phase: "installing" };

/**
 * Download, verify and install the latest release, then relaunch. Resolves
 * only on failure (rejects with the bridge error); success restarts the app.
 */
export async function installAppUpdate(): Promise<void> {
	const core = await import("@tauri-apps/api/core");
	await core.invoke("install_app_update");
}

/** Subscribe to in-app update progress events from the Rust bridge. */
export function onAppUpdateProgress(handler: (progress: AppUpdateProgress) => void): () => void {
	let disposed = false;
	let unlisten: (() => void) | undefined;
	import("@tauri-apps/api/event").then(({ listen }) =>
		listen<AppUpdateProgress>("app_update_progress", (e) => {
			if (!disposed) handler(e.payload);
		}),
	).then((fn) => {
		if (disposed) fn();
		else unlisten = fn;
	});
	return () => {
		disposed = true;
		unlisten?.();
	};
}

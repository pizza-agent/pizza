import { OpenWorkspaceContext } from "@/lib/open-workspace-context";
import { lazy, Suspense, useEffect, useMemo, useRef, useState, useCallback } from "react";
import { BrowserRouter, Navigate, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { PxlKitSurfaceProvider } from "@pxlkit/ui-kit";
import Layout from "@/components/Layout";
import AgentView from "@/views/AgentView";
const SettingsView = lazy(() => import("@/views/SettingsView"));
import { subscribeSidecarExit, subscribeEvents, initSidecar, catchUpEvents, sendCommandAwait, listWorkspaces, deleteWorkspace, restartSidecar, stopMainAgent, setRpcWorkspace, setWorkspaceDisplayName } from "@/lib/transport";
import { refreshCustomThemes } from "@/lib/theme";
import { BrandIcon } from "@/components/BrandIcon";
import { BootSplash } from "@/components/BootSplash";
import { CreateWorkspaceDialog, type CreateWorkspaceMode } from "@/components/CreateWorkspaceDialog";
import { ConfirmHost } from "@/components/ui";
import { alertDialog } from "@/lib/confirm";
import { PET_SETTINGS_PATH } from "@/lib/pet";
import type { RpcSessionState, WorkspaceMeta } from "@/lib/types";
import { isTauri, isMainChatCwd, isRemoteWorkspaceKey, MAIN_CHAT_CWD, pathBasename, samePath } from "@/lib/utils";
import { setWorkspacePaths } from "@/lib/workspace-paths";
import { chatSessionTransition } from "@/lib/session-events";
import { parseWorkspaceSelectDetail, WORKSPACE_SELECT_EVENT } from "@/lib/workspace-select";
import { useGatewayTells } from "@/lib/gateway-tells";

function isMainAgentConflictError(message: string): boolean {
	return message.includes("Another main agent instance is already running");
}

function AppInner() {
	const navigate = useNavigate();
	const location = useLocation();
	const { t } = useTranslation();
	const [state, setState] = useState<RpcSessionState | null>(null);
	const [sidecarReady, setSidecarReady] = useState(false);
	const [sidecarExitCode, setSidecarExitCode] = useState<number | null>(null);
	const [workspace, setWorkspace] = useState<string | null>(null);
	const [bootingWorkspace, setBootingWorkspace] = useState<string | null>(null);
	// Starts true: the mount effect kicks off the first workspace init right
	// away, and starting false would flash the empty app shell before it.
	const [waitingForWorkspace, setWaitingForWorkspace] = useState(true);
	const [workspaces, setWorkspaces] = useState<WorkspaceMeta[]>([]);
	const [streamingCwds, setStreamingCwds] = useState<Set<string>>(new Set());
	// Track active streaming turns per workspace (cwd -> Set<sessionId|threadId>)
	// so completing one session in a workspace never clears the sidebar pulse
	// while another session in the same workspace is still streaming.
	const streamingTurnsByCwdRef = useRef<Map<string, Set<string>>>(new Map());
	const [returnWorkspace, setReturnWorkspace] = useState<{ cwd: string; label: string } | null>(null);
	const { tells: gatewayTells, activeTells: activeGatewayTells } = useGatewayTells();
	const [recoveringMainAgent, setRecoveringMainAgent] = useState(false);
	const [createWorkspaceDialogOpen, setCreateWorkspaceDialogOpen] = useState(false);
	const [createWorkspaceMode, setCreateWorkspaceMode] = useState<CreateWorkspaceMode>("open");
	const [createWorkspaceRepoCwd, setCreateWorkspaceRepoCwd] = useState<string | null>(null);
	// Keep remote creation progress inside the dialog instead of replacing the
	// entire application with the boot splash.
	const [inlineWorkspaceInit, setInlineWorkspaceInit] = useState(false);
	// Sidecar exit events can arrive while a workspace switch is deliberately
	// replacing a remote tunnel. Reconnect logic must not run against the old
	// workspace during that window or it can steal the bridge's active pointer.
	const workspaceSwitchRef = useRef(false);
	const sidecarStartedRef = useRef(false);
	// Last workspace set as the expected rpc response source; used to restore
	// the snapshot when a workspace switch fails mid-flight.
	const lastRpcWorkspaceRef = useRef<string | null>(null);
	// Auto-restart bookkeeping: per-cwd restart count, reset to 0 when a
	// sidecar becomes ready. Capped at 3 attempts with exponential backoff
	// to avoid crash loops.
	const restartCountRef = useRef(0);
	const restartTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	// Monotonic generation for startWithWorkspace runs. When two switches
	// overlap (user click racing an auto-restart), only the NEWEST run may
	// commit its workspace — an older in-flight run finishing later would
	// otherwise overwrite the user's choice (observed as "jumps back to the
	// previous workspace").
	const initGenerationRef = useRef(0);
	// get_state responses are unordered across in-flight requests (the rpc
	// sidecar handles commands concurrently), so an older response landing
	// late could overwrite newer state — e.g. the COMPACTION_END refetch
	// updates the context pill, then a get_state issued before the
	// compaction lands afterwards and re-applies the pre-compaction size.
	// Latest-issuance-wins: every refetch takes a sequence number; a
	// response applies only when no newer fetch has already applied.
	const stateRequestSeqRef = useRef(0);
	const stateAppliedSeqRef = useRef(0);

	// Issue a get_state whose response applies only if no newer fetch has
	// already landed (see stateRequestSeqRef above). Reads sidecarReady via
	// a ref so call sites inside startWithWorkspace/reconnectWorkspace —
	// where the `sidecarReady` state hasn't flipped yet — still issue the
	// request, and so this callback's identity stays stable for deps.
	const sidecarReadyRef = useRef(false);
	sidecarReadyRef.current = sidecarReady;
	const fetchState = useCallback((timeoutMs?: number, force = false) => {
		if (!sidecarReadyRef.current && !force) return;
		const seq = ++stateRequestSeqRef.current;
		void sendCommandAwait<RpcSessionState>({ type: "get_state" }, timeoutMs)
			.then((r) => {
				if (seq <= stateAppliedSeqRef.current) return;
				stateAppliedSeqRef.current = seq;
				setState(r.data ?? null);
			})
			.catch(() => {});
	}, []);

	// Apply a state snapshot obtained out-of-band (init_sidecar payload,
	// restart_sidecar result). Considered newer than any in-flight get_state
	// — bumps the applied seq so those responses are dropped.
	const freshStateAppliedAtRef = useRef(0);
	const applyFreshState = useCallback((s: RpcSessionState | null) => {
		stateAppliedSeqRef.current = stateRequestSeqRef.current;
		freshStateAppliedAtRef.current = s ? Date.now() : 0;
		setState(s);
	}, []);

	// Bumped once per COMPLETED user-visible workspace switch. AgentView keys
	// its history (re)load on this epoch instead of waitingForWorkspace /
	// sidecarReady so silent reconnects never reload the conversation.
	const [switchEpoch, setSwitchEpoch] = useState(0);
	// A workspace whose project directory vanished (deleted repo, cleaned
	// /tmp, …). Switching into it can only fail; instead of the full-screen
	// initError (which hides the sidebar and every recovery path), keep the
	// UI on the current workspace and offer to remove the stale entry.
	const [staleCwd, setStaleCwd] = useState<string | null>(null);
	// Rate limit for silent gateway reconnects (channel drops can arrive in
	// bursts when the desktop re-attaches several workspaces).
	const lastReconnectAtRef = useRef(0);

	const refreshWorkspaces = useCallback(async () => {
		if (!isTauri()) return;
		try {
			const list = await listWorkspaces();
				setWorkspacePaths(list);
			// Filter out the Chat workspace (~/.pizza/main) — it's shown separately as Chat.
			setWorkspaces(list.filter((ws) => !isMainChatCwd(ws.cwd)));
		} catch (e) {
			console.error("[workspaces] list error:", e);
		}
	}, []);

	useEffect(() => {
		refreshWorkspaces();
	}, [refreshWorkspaces]);

	useEffect(() => {
		if (!isTauri()) return;
		let disposed = false;
		let unlisten: (() => void) | undefined;
		void import("@tauri-apps/api/event")
			.then(({ listen }) => listen<boolean>("open_pet_settings", e => navigate(e.payload ? "/settings?page=voice" : PET_SETTINGS_PATH)))
			.then((fn) => {
				if (disposed) fn();
				else unlisten = fn;
			});
		return () => {
			disposed = true;
			unlisten?.();
		};
	}, [navigate]);

	const [initError, setInitError] = useState<string | null>(null);
	const startWithWorkspace = useCallback(async (cwd?: string): Promise<string | null> => {
		const generation = ++initGenerationRef.current;
		// True while this run is still the newest switch. A newer switch
		// (user click, newer restart) must be able to supersede this one —
		// a stale run must not touch UI state after being superseded.
		const isCurrent = () => initGenerationRef.current === generation;
		workspaceSwitchRef.current = true;
		setWaitingForWorkspace(true);
		setBootingWorkspace(cwd ?? null);
		setInitError(null);
		// Snapshot the expected response source BEFORE initSidecar: the Rust
		// bridge flips its active-workspace pointer mid-init, so commands issued
		// in between (e.g. AgentView remounting on navigate("/")) can be routed
		// to the previous workspace. sendCommandAwait drops responses whose
		// `_cwd` tag doesn't match this snapshot, so a switch can never render
		// the old workspace's history/state under the new workspace.
		let expandedForRpc = cwd;
		if (cwd && cwd.startsWith("~") && isTauri()) {
			try {
				const { homeDir } = await import("@tauri-apps/api/path");
				const home = await homeDir();
				expandedForRpc = cwd.replace("~", home);
			} catch { /* keep ~ */ }
		}
		const previousRpcWorkspace = lastRpcWorkspaceRef.current;
		lastRpcWorkspaceRef.current = expandedForRpc ?? null;
		setRpcWorkspace(lastRpcWorkspaceRef.current);
		// Clear stale state from the previous workspace so the UI doesn't
		// briefly render the old workspace's session/streaming/model info
		// while the new sidecar's get_state response is in-flight (gateway
		// mode returns empty state for already-running workspaces).
		setState(null);
		try {
			const initialState = await initSidecar(cwd);
			if (!isCurrent()) return null; // superseded by a newer switch
			// Expand ~ to home directory so workspace state matches Rust side.
			let expandedCwd = cwd;
			if (cwd && cwd.startsWith("~") && isTauri()) {
				try {
					const { homeDir } = await import("@tauri-apps/api/path");
					const home = await homeDir();
					expandedCwd = cwd.replace("~", home);
				} catch { /* keep ~ */ }
			}
			if (expandedCwd) setWorkspace(expandedCwd);
			// If we got a non-empty state, it's a freshly spawned sidecar.
			// If empty, the sidecar was already running — state will arrive via rpc_response event.
			const hasState = initialState && Object.keys(initialState).length > 0;
			if (hasState) {
				applyFreshState(initialState as unknown as RpcSessionState);
			}
			setSidecarReady(true);
			void refreshCustomThemes().catch(() => {});
			// For already-running sidecar, request state explicitly.
			if (!hasState) {
				fetchState(undefined, true);
			}
			refreshWorkspaces();
			// Completed a user-visible switch → let AgentView (re)load history.
			setSwitchEpoch((e) => e + 1);
			// If this was a crash restart (not a first-ever attach), events may
			// have been emitted while the window was disconnected — replay the
			// gap. On a fresh webview the watermark is zeroed and the history
			// reload renders persisted state instead, so this is a no-op then.
			if (expandedCwd) void catchUpEvents(expandedCwd);
			return null;
		} catch (e) {
			if (!isCurrent()) return null; // superseded — leave state to the newer run
			// initSidecar failed — the bridge is still routing to the previous
			// workspace, so restore its snapshot as the expected response source.
			lastRpcWorkspaceRef.current = previousRpcWorkspace;
			setRpcWorkspace(previousRpcWorkspace);
			const msg = e instanceof Error ? e.message : String(e);
			console.error("[init] FAILED:", msg);
			if (msg.includes("does not exist")) {
				// Missing project directory: NOT a fatal init error — the
				// previous workspace is still healthy. Offer removing the
				// stale entry and stay where we are.
				setInitError(null);
				setStaleCwd(expandedForRpc ?? cwd ?? null);
				refreshWorkspaces();
			} else {
				setInitError(msg);
			}
			return msg;
		} finally {
			if (isCurrent()) {
				workspaceSwitchRef.current = false;
				setWaitingForWorkspace(false);
			}
		}
	}, [refreshWorkspaces, fetchState, applyFreshState]);

	/**
	 * Silently re-attach the current workspace after a gateway channel drop.
	 * The pooled agent is still alive server-side — only the channel died —
	 * so this must NOT flip sidecarReady / waitingForWorkspace / switchEpoch:
	 * doing so unmounts the conversation and reloads history, which the user
	 * sees as the app "flickering" and the session "re-initializing". Falls
	 * back to a full restart (with error surface) when re-attaching fails.
	 */
	const reconnectWorkspace = useCallback(async (cwd: string) => {
		lastReconnectAtRef.current = Date.now();
		try {
			const stateFrame = await initSidecar(cwd);
			if (stateFrame && Object.keys(stateFrame).length > 0) {
				applyFreshState(stateFrame as unknown as RpcSessionState);
			} else {
				fetchState(5000, true);
			}
			// Channel is healthy again — allow future silent reconnects.
			restartCountRef.current = 0;
			// Replay events the window missed while the channel was down (the
			// pooled agent kept emitting — turn completion included). Without
			// this, a turn that ended during the outage leaves streaming bubbles
			// spinning forever; id-based dedupe makes the overlap with live
			// delivery a no-op.
			void catchUpEvents(cwd);
		} catch (e) {
			console.warn("[sidecar] silent reconnect failed, falling back to full restart:", e);
			restartCountRef.current += 1;
			setSidecarReady(false);
			if (restartCountRef.current <= 3) {
				const delay = Math.min(1000 * Math.pow(2, restartCountRef.current - 1), 4000);
				if (restartTimerRef.current) clearTimeout(restartTimerRef.current);
				restartTimerRef.current = setTimeout(() => {
					restartTimerRef.current = null;
					setWorkspace((current) => {
						if (samePath(current, cwd)) void startWithWorkspace(cwd);
						return current;
					});
				}, delay);
			}
		}
	}, [startWithWorkspace, fetchState, applyFreshState])

	useEffect(() => {
		if (sidecarStartedRef.current) return;
		sidecarStartedRef.current = true;
		if (isTauri()) {
			// In Tauri: auto-start with Chat (persistent agent at ~/.pizza/main)
			startWithWorkspace("~/.pizza/main");
		} else {
			// Browser: auto-init with dev bridge
			startWithWorkspace();
		}
	}, [startWithWorkspace]);

	const handleNewWorkspace = useCallback(() => {
		if (!isTauri()) return;
		setCreateWorkspaceMode("open");
		setCreateWorkspaceRepoCwd(null);
		setCreateWorkspaceDialogOpen(true);
	}, []);

	const handleNewWorktree = useCallback((repoCwd: string) => {
		if (!isTauri()) return;
		setCreateWorkspaceMode("worktree");
		setCreateWorkspaceRepoCwd(repoCwd);
		setCreateWorkspaceDialogOpen(true);
	}, []);

	useEffect(() => {
		const onNewWorktree = (event: Event) => {
			const detail = (event as CustomEvent<{ repoCwd?: string }>).detail;
			if (detail?.repoCwd) handleNewWorktree(detail.repoCwd);
		};
		window.addEventListener("pizza:new-worktree", onNewWorktree);
		return () => window.removeEventListener("pizza:new-worktree", onNewWorktree);
	}, [handleNewWorktree]);

	const handleOpenLocalWorkspace = useCallback(async (cwd: string, displayName?: string | null) => {
		setInlineWorkspaceInit(true);
		try {
			navigate("/");
			const failure = await startWithWorkspace(cwd);
			if (failure) {
				setInitError(null);
				throw new Error(failure);
			}
			if (displayName !== undefined) {
				try {
					await setWorkspaceDisplayName(cwd, displayName);
				} catch (err) {
					console.warn("[workspace] failed to save display_name:", err);
				}
			}
			await refreshWorkspaces();
		} finally {
			setInlineWorkspaceInit(false);
		}
	}, [navigate, refreshWorkspaces, startWithWorkspace]);

	const handleSelectWorkspace = useCallback(async (cwd: string, options?: { keepReturn?: boolean }) => {
		const sameWorkspace = samePath(workspace, cwd) || (isMainChatCwd(workspace) && isMainChatCwd(cwd));
		if (!options?.keepReturn) setReturnWorkspace(null);
		if (sameWorkspace && sidecarReady) {
			if (window.location.pathname !== "/") navigate("/");
			return;
		}
		// Navigate back to agent page when selecting a workspace.
		navigate("/");
		// startWithWorkspace sets workspace AFTER initSidecar completes,
		// so get_messages goes to the correct sidecar.
		await startWithWorkspace(cwd);
	}, [workspace, sidecarReady, startWithWorkspace, navigate]);

	// Cross-component workspace switch requests (e.g. delegation cards/panel).
	// Supports main chat, canonical paths, display_name, and unique basenames,
	// and refreshes the sidebar list once if a freshly delegated workspace is
	// not cached yet.
	const workspacesRef = useRef<WorkspaceMeta[]>([]);
	useEffect(() => { workspacesRef.current = workspaces; }, [workspaces]);
	// Keep the sidebar in sync when a delegation targets a newly registered workspace.
	const tellTargetKey = useMemo(
		() => Array.from(new Set(gatewayTells.map((t) => t.to))).sort().join("\n"),
		[gatewayTells],
	);
	useEffect(() => {
		if (!tellTargetKey || !isTauri()) return;
		const missing = gatewayTells.some(
			(t) => !isMainChatCwd(t.to) && !workspacesRef.current.some((ws) => samePath(ws.cwd, t.to)),
		);
		if (missing) void refreshWorkspaces();
	}, [tellTargetKey, gatewayTells, refreshWorkspaces]);

	const effectiveStreamingCwds = useMemo(() => {
		if (activeGatewayTells.length === 0) return streamingCwds;
		const merged = new Set(streamingCwds);
		for (const tell of activeGatewayTells) {
			if (tell.state === "delivering" || tell.state === "delivered") {
				merged.add(tell.to);
			}
		}
		return merged;
	}, [streamingCwds, activeGatewayTells]);

	useEffect(() => {
		const resolveTarget = (raw: string, list: WorkspaceMeta[]): string | null => {
			if (isMainChatCwd(raw) || raw.trim().toLowerCase() === "main") return MAIN_CHAT_CWD;
			const byPath = list.find((ws) => samePath(ws.cwd, raw));
			if (byPath) return byPath.cwd;
			const lower = raw.trim().toLowerCase();
			const byDisplay = list.filter((ws) => ws.display_name?.trim().toLowerCase() === lower);
			if (byDisplay.length === 1) return byDisplay[0]!.cwd;
			const byBase = list.filter((ws) => pathBasename(ws.cwd).toLowerCase() === lower);
			if (byBase.length === 1) return byBase[0]!.cwd;
			return null;
		};
		const onSelect = (event: Event) => {
			const req = parseWorkspaceSelectDetail((event as CustomEvent).detail);
			if (!req) return;
			void (async () => {
				let target = resolveTarget(req.cwd, workspacesRef.current);
				if (!target && isTauri()) {
					try {
						const fresh = await listWorkspaces();
						setWorkspacePaths(fresh);
						const filtered = fresh.filter((ws) => !isMainChatCwd(ws.cwd));
						setWorkspaces(filtered);
						workspacesRef.current = filtered;
						target = resolveTarget(req.cwd, filtered);
					} catch { /* ignore */ }
				}
				if (!target && req.allowOpen) {
					target = req.cwd;
				}
				if (!target) return;
				const fromCwd = req.fromWorkspace;
				if (fromCwd && !samePath(fromCwd, target) && !(isMainChatCwd(fromCwd) && isMainChatCwd(target))) {
					const fromWs = workspacesRef.current.find((ws) => samePath(ws.cwd, fromCwd));
					const label = isMainChatCwd(fromCwd)
						? t("layout.agent")
						: (fromWs?.display_name?.trim() || pathBasename(fromCwd));
					setReturnWorkspace({ cwd: isMainChatCwd(fromCwd) ? MAIN_CHAT_CWD : fromCwd, label });
					await handleSelectWorkspace(target, { keepReturn: true });
				} else {
					await handleSelectWorkspace(target);
				}
			})();
		};
		window.addEventListener(WORKSPACE_SELECT_EVENT, onSelect);
		return () => window.removeEventListener(WORKSPACE_SELECT_EVENT, onSelect);
	}, [handleSelectWorkspace, t]);

	useEffect(() => {
		if (!isTauri()) return;
		let disposed = false;
		let unlisten: (() => void) | undefined;
		void import("@tauri-apps/api/event").then(({ listen }) => listen("open_main_agent", () => {
			localStorage.setItem("pizza:main-right-dock-open", "true");
			localStorage.setItem("pizza:main-right-dock-tab", JSON.stringify("agent"));
			window.dispatchEvent(new Event("pizza:open-agent-profile"));
			handleSelectWorkspace(MAIN_CHAT_CWD);
			navigate("/");
		})).then(fn => { if (disposed) fn(); else unlisten = fn; }).catch(() => {});
		return () => { disposed = true; unlisten?.(); };
	}, [handleSelectWorkspace, navigate]);

	const handleRemoteWorkspaceCreated = useCallback(async (created: WorkspaceMeta) => {
		setInlineWorkspaceInit(true);
		try {
			navigate("/");
			await refreshWorkspaces();
			const failure = await startWithWorkspace(created.cwd);
			if (failure) {
				// The dialog owns the error surface for this flow, so do not
				// replace the app behind it with the full-screen failure page.
				setInitError(null);
				throw new Error(failure);
			}
		} finally {
			setInlineWorkspaceInit(false);
		}
	}, [navigate, refreshWorkspaces, startWithWorkspace]);

	const handleRenameWorkspace = useCallback(async (ws: WorkspaceMeta, displayName: string | null) => {
		await setWorkspaceDisplayName(ws.cwd, displayName);
		await refreshWorkspaces();
	}, [refreshWorkspaces]);

	const handleDeleteWorkspace = useCallback((workspaceId: string, phase: "before" | "after" | "failed" = "after") => {
		const removed = workspaces.find(ws => ws.workspace_id === workspaceId);
		const active = removed && samePath(workspace, removed.cwd);
		if (phase === "before") {
			if (active) {
				workspaceSwitchRef.current = true;
				if (restartTimerRef.current) {
					clearTimeout(restartTimerRef.current);
					restartTimerRef.current = null;
				}
			}
			return;
		}
		if (phase === "failed") {
			if (active) workspaceSwitchRef.current = false;
			return;
		}
		setWorkspaces(prev => prev.filter(ws => ws.workspace_id !== workspaceId));
		if (active) void handleSelectWorkspace(MAIN_CHAT_CWD);
	}, [workspaces, workspace, handleSelectWorkspace]);

	const handleRecoverMainAgent = useCallback(async () => {
		setRecoveringMainAgent(true);
		try {
			await stopMainAgent();
			setInitError(null);
			await startWithWorkspace("~/.pizza/main");
		} catch (e) {
			const msg = e instanceof Error ? e.message : String(e);
			setInitError(msg);
		} finally {
			setRecoveringMainAgent(false);
		}
	}, [startWithWorkspace]);

	// Refresh the session state from the sidecar. Used after settings that
	// don't emit a dedicated event (e.g. toggling safe mode) so the root
	// state stays in sync for components that read from it.
	const refreshState = useCallback(() => {
		fetchState(5000);
	}, [fetchState]);

	useEffect(() => {
		if (!sidecarReady) return;
		let cancelled = false;
		const unlisteners: Array<() => void> = [];
		(async () => {
			const un1 = await subscribeSidecarExit((code, cwd) => {
				if (workspaceSwitchRef.current) return;
				// Only act if the exited sidecar was the active one.
				if (!cwd || samePath(cwd, workspace)) {
					if (code === null) {
						// Gateway channel drop (bridge emits code:null) — the
						// agent process is still alive in the gateway pool.
						// Re-attach silently; no UI reset, no history reload.
						// Rate-limited: drops can arrive in bursts.
						const since = Date.now() - lastReconnectAtRef.current;
						const delay = since < 2000 ? 2000 - since : 0;
						if (restartTimerRef.current) clearTimeout(restartTimerRef.current);
						restartTimerRef.current = setTimeout(() => {
							restartTimerRef.current = null;
							setWorkspace((current) => {
								if (samePath(current, cwd ?? workspace)) void reconnectWorkspace(current!);
								return current;
							});
						}, delay);
						return;
					}
					setSidecarExitCode(code);
					setSidecarReady(false);
					// Auto-restart with exponential backoff (max 3 attempts).
					// The count is reset to 0 whenever a sidecar becomes ready,
					// so a fresh crash after a healthy run still gets 3 retries.
					const cwdToRestart = workspace;
					if (cwdToRestart && restartCountRef.current < 3) {
						restartCountRef.current += 1;
						const attempt = restartCountRef.current;
						const delay = Math.min(1000 * Math.pow(2, attempt - 1), 4000);
						console.warn(`[sidecar] exited (code=${code}), auto-restart attempt ${attempt}/3 in ${delay}ms`);
						if (restartTimerRef.current) clearTimeout(restartTimerRef.current);
						restartTimerRef.current = setTimeout(() => {
							restartTimerRef.current = null;
							// Guard against the user having switched workspaces in the meantime.
							setWorkspace((current) => {
								if (samePath(current, cwdToRestart)) {
									void startWithWorkspace(cwdToRestart);
								}
								return current;
							});
						}, delay);
					} else if (cwdToRestart) {
						console.warn(`[sidecar] exited, giving up auto-restart after 3 attempts`);
					}
				}
			});
			if (cancelled) { un1(); return; }
			unlisteners.push(un1);
			const un2 = await subscribeEvents((event) => {
				const typed = event as { type: string; _cwd?: string; session_id?: string; thread_id?: string; payload?: unknown };
				// Track per-workspace streaming state for ALL workspaces
				// so the sidebar can show blinking indicators even for
				// non-active workspaces and across concurrent sessions.
				if (typed._cwd && (typed.type === "AGENT_TURN_START" || typed.type === "AGENT_TURN_COMPLETED")) {
					// Key by thread_id first so an in-turn _session_split (which changes
					// session_id on the same thread) never strands a stale turn key.
					const turnKey = typed.thread_id || typed.session_id || "__default";
					const map = streamingTurnsByCwdRef.current;
					let set = map.get(typed._cwd);
					if (typed.type === "AGENT_TURN_START") {
						if (!set) {
							set = new Set();
							map.set(typed._cwd, set);
						}
						set.add(turnKey);
					} else if (set) {
						set.delete(turnKey);
						if (set.size === 0) map.delete(typed._cwd);
					}
					setStreamingCwds(new Set(map.keys()));
				}
				// Only process state updates for the active workspace.
				if (typed._cwd && !samePath(typed._cwd, workspace)) return;
				// Structural events precede USER_MESSAGE and streaming events. Adopt
				// their identity now, and reject older in-flight state snapshots.
				if (["SESSION_CREATED", "SESSION_FORKED", "SESSION_JUMPED", "SESSION_BOUNDARY_INFERRED"].includes(typed.type)) {
					stateAppliedSeqRef.current = stateRequestSeqRef.current;
					setState((current) => {
						const next = chatSessionTransition(typed, current ?? {});
						if (!current || !next) return current;
						const nextIsStreaming = next.preserveHistory
							? current.isStreaming
							: Boolean(current.runningSessionIds?.includes(next.sessionId));
						return { ...current, sessionId: next.sessionId, threadId: next.threadId, isStreaming: nextIsStreaming };
					});
				}
				if (typed.type === "AGENT_TURN_START" || typed.type === "AGENT_TURN_COMPLETED") {
					const turnSessionId = typed.session_id;
					setState((current) => {
						if (!current) return current;
						const running = new Set(current.runningSessionIds ?? []);
						if (turnSessionId) {
							if (typed.type === "AGENT_TURN_START") running.add(turnSessionId);
							else running.delete(turnSessionId);
						}
						const matchesDisplayed = turnSessionId
							? turnSessionId === current.sessionId
							: (!typed.thread_id || typed.thread_id === current.threadId);
						return {
							...current,
							runningSessionIds: Array.from(running),
							isStreaming: matchesDisplayed
								? typed.type === "AGENT_TURN_START"
								: current.isStreaming,
						};
					});
				}
				// Refresh state on model/thinking changes, and when the agent
				// turn starts (isStreaming → true) or completes (isStreaming → false).
				// Skip intermediate AGENT_TURN_END/REQUESTED during multi-tool turns
				// to avoid flooding get_state requests that time out.
				if (
					typed.type === "MODEL_CHANGED" ||
					typed.type === "THINKING_LEVEL_CHANGED" ||
					typed.type === "AGENT_TURN_COMPLETED" ||
					typed.type === "AGENT_TURN_START" ||
					typed.type === "SESSION_CREATED" ||
					typed.type === "SESSION_FORKED" ||
					typed.type === "SESSION_JUMPED" ||
					typed.type === "SESSION_BOUNDARY_INFERRED" ||
					// Compaction rewrites the context — refetch so the context-usage
					// indicator reflects the post-compact size immediately instead
					// of waiting for the next turn boundary.
					typed.type === "COMPACTION_END"
				) {
					fetchState(5000);
				}
			});
			if (cancelled) { un2(); return; }
			unlisteners.push(un2);
		})();
		return () => {
			cancelled = true;
			unlisteners.forEach((fn) => fn());
		};
	}, [sidecarReady, workspace, startWithWorkspace, reconnectWorkspace, fetchState]);

	// Reset the auto-restart counter once a sidecar is healthy, and clean up
	// any pending restart timer on unmount.
	useEffect(() => {
		if (sidecarReady) {
			restartCountRef.current = 0;
		}
	}, [sidecarReady]);

	useEffect(() => {
		return () => {
			if (restartTimerRef.current) clearTimeout(restartTimerRef.current);
		};
	}, []);

	useEffect(() => {
		if (!sidecarReady) return;
		// Skip the immediate duplicate get_state when initSidecar/restartSidecar
		// just delivered a fresh snapshot in the last 500ms.
		if (Date.now() - freshStateAppliedAtRef.current >= 500) {
			fetchState();
		}
		// Delayed re-fetch: if the sidecar emitted MODEL_CHANGED before our
		// event listener registered (or started without a model), catch it.
		const timer = setTimeout(() => {
			if (Date.now() - freshStateAppliedAtRef.current >= 1500) {
				fetchState();
			}
		}, 800);
		return () => clearTimeout(timer);
	}, [sidecarReady, workspace, fetchState]);

	// Local workspaces share provider settings. Offer setup once on startup,
	// then respect Back even after navigation, state refreshes and reconnects.
	const checkedProviderSetup = useRef(false);
	useEffect(() => {
		if (checkedProviderSetup.current || !sidecarReady || !state || isRemoteWorkspaceKey(workspace)) return;
		checkedProviderSetup.current = true;
		if (state.model === undefined && location.pathname === "/") {
			navigate("/settings?setup=true", { replace: true });
		}
	}, [sidecarReady, state, workspace, location.pathname, navigate]);

	// A new model may also arrive asynchronously after the sidecar restarts.
	useEffect(() => {
		if (!state || state.model === undefined) return;
		if (!location.pathname.startsWith("/settings")) return;
		if (new URLSearchParams(location.search).get("setup") !== "true") return;
		navigate("/", { replace: true });
	}, [state, navigate, location.pathname, location.search]);

	// Stale-workspace dialog: directory missing → offer removal, keep UI.
	if (staleCwd) {
		const staleWs = workspaces.find((ws) => samePath(ws.cwd, staleCwd));
		const removeStale = async () => {
			if (staleWs) {
				try {
					await deleteWorkspace(staleWs.workspace_id);
				} catch (err) {
					console.error("[workspace] delete stale error:", err);
					void alertDialog({ title: t("common.error"), message: err instanceof Error ? err.message : String(err), danger: true });
				}
			}
			setStaleCwd(null);
			refreshWorkspaces();
		};
		const p = (
			<PxlKitSurfaceProvider surface="linear">
				<ConfirmHost />
				<div className="flex h-screen items-center justify-center bg-bg">
					<div className="flex max-w-lg flex-col items-center gap-4 px-6 text-center">
						<BrandIcon size={48} className="text-warning" />
						<p className="text-sm text-fg">{t("agent.staleWorkspaceTitle")}</p>
						<p className="max-w-md break-all text-sm leading-6 text-muted">{staleCwd}</p>
						<p className="text-xs text-muted">{t("agent.staleWorkspaceBody")}</p>
						<div className="mt-2 flex flex-wrap justify-center gap-3">
							<button
								type="button"
								onClick={() => void removeStale()}
								className="rounded-md border border-danger bg-danger/15 px-4 py-2 text-sm text-danger transition-colors hover:bg-danger/25"
							>
								{t("agent.staleWorkspaceRemove")}
							</button>
							<button
								type="button"
								onClick={() => setStaleCwd(null)}
								className="rounded-md border border-border bg-surface-2 px-4 py-2 text-sm text-fg transition-colors hover:bg-surface-2/80"
							>
								{t("common.cancel")}
							</button>
						</div>
					</div>
				</div>
			</PxlKitSurfaceProvider>
		);
		return p;
	}

	if (initError) {
		const mainAgentConflict = isMainAgentConflictError(initError);
		return (
			<PxlKitSurfaceProvider surface="linear">
				<div className="flex h-screen items-center justify-center bg-bg">
					<div className="flex max-w-lg flex-col items-center gap-4 px-6 text-center">
						<BrandIcon size={48} className="text-danger" />
						<p className="text-sm text-fg">
							{mainAgentConflict ? t("agent.mainConflictTitle") : t("agent.failedToStartWorkspace")}
						</p>
						{mainAgentConflict ? (
							<>
								<p className="max-w-md text-sm leading-6 text-muted">{t("agent.mainConflictBody")}</p>
								<details className="w-full text-left">
									<summary className="cursor-pointer text-xs text-muted">{t("agent.errorDetails")}</summary>
									<pre className="mt-2 max-h-36 overflow-auto whitespace-pre-wrap rounded-md border border-border bg-surface-2 p-3 text-xs text-muted">
										{initError}
									</pre>
								</details>
								<div className="mt-2 flex flex-wrap justify-center gap-3">
									<button
										type="button"
										disabled={recoveringMainAgent}
										onClick={handleRecoverMainAgent}
										className="rounded-md border border-accent bg-accent/15 px-4 py-2 text-sm text-accent transition-colors hover:bg-accent/25 disabled:cursor-not-allowed disabled:opacity-60"
									>
										{recoveringMainAgent ? t("agent.restartingMainAgent") : t("agent.stopOldAndRestart")}
									</button>
									<button
										type="button"
										disabled={recoveringMainAgent}
										onClick={() => {
											setInitError(null);
											startWithWorkspace("~/.pizza/main");
										}}
										className="rounded-md border border-border bg-surface-2 px-4 py-2 text-sm text-fg transition-colors hover:bg-surface-2/80 disabled:cursor-not-allowed disabled:opacity-60"
									>
										{t("agent.retryStart")}
									</button>
								</div>
							</>
						) : (
							<>
								<p className="text-xs text-muted">{initError}</p>
								<button
									type="button"
									onClick={() => {
										setInitError(null);
										startWithWorkspace("~/.pizza/main");
									}}
									className="mt-2 rounded-md border border-border bg-surface-2 px-4 py-2 text-sm text-fg transition-colors hover:bg-surface-2/80"
								>
									{t("common.backToAgent")}
								</button>
							</>
						)}
					</div>
				</div>
			</PxlKitSurfaceProvider>
		);
	}

	// Keep the app mounted while switching between running workspaces:
	// AgentView holds per-workspace conversation caches (itemsByWs etc.) in
	// refs — unmounting here would wipe them and lose the streaming/spinner
	// state of an in-flight turn, so the waiting screen only shows when there
	// is no live sidecar to show (first start / crashed sidecar). The splash
	// stays mounted across the switch so it can play its exit over the app.
	const booting = waitingForWorkspace && !sidecarReady && !inlineWorkspaceInit;
	const bootingMessage = isRemoteWorkspaceKey(bootingWorkspace)
		? t("remoteWorkspace.starting")
		: undefined;

	return (
		<PxlKitSurfaceProvider surface="linear">
			<ConfirmHost />
			<BootSplash active={booting} message={bootingMessage} />
			{!booting && <OpenWorkspaceContext.Provider value={handleOpenLocalWorkspace}><Routes>
					<Route
						element={
							<Layout
								state={state}
								sidecarReady={sidecarReady}
								sidecarExitCode={sidecarExitCode}
								workspace={workspace}
								pendingWorkspace={waitingForWorkspace ? bootingWorkspace : null}
								workspaces={workspaces}
								streamingCwds={effectiveStreamingCwds}
								onSelectWorkspace={handleSelectWorkspace}
								onNewWorkspace={handleNewWorkspace}
								onNewWorktree={handleNewWorktree}
								onRenameWorkspace={handleRenameWorkspace}
							onDeleteWorkspace={handleDeleteWorkspace}
							/>
						}
					>
						<Route
							index
							element={
								<AgentView
									state={state}
									sidecarReady={sidecarReady}
									sidecarExitCode={sidecarExitCode}
									workspace={workspace}
									workspaces={workspaces}
									waitingForWorkspace={waitingForWorkspace}
									switchEpoch={switchEpoch}
									onRefreshState={refreshState}
									returnWorkspace={returnWorkspace}
									onReturnWorkspace={() => {
										if (!returnWorkspace) return;
										const dest = returnWorkspace.cwd;
										setReturnWorkspace(null);
										void handleSelectWorkspace(dest);
									}}
									onDismissReturn={() => setReturnWorkspace(null)}
								/>
							}
						/>
						<Route path="/settings" element={
							<Suspense fallback={<div className="flex h-full items-center justify-center bg-bg text-xs text-muted">…</div>}>
							<SettingsView
								state={state}
								workspace={workspace ?? undefined}
								onRestartSidecar={async () => {
									if (!workspace) return;
									// restart_sidecar (Rust) returns the entire JSON-RPC
									// response envelope `{id, type, command, success,
									// data: {...}}` from the new sidecar's first
									// get_state. Unwrap the `.data` payload before
									// feeding it into `state`, otherwise state.model
									// stays undefined and the navigate-back useEffect
									// below never fires.
									const newStateJson = await restartSidecar(workspace);
									try {
										const parsed = JSON.parse(newStateJson);
										const data = parsed?.data ?? parsed;
										if (data && typeof data === "object" && Object.keys(data).length > 0) {
											applyFreshState(data as unknown as RpcSessionState);
										}
									} catch {
										// Best-effort: if parsing fails, the sidecar's
										// own MODEL_CHANGED event will still propagate a
										// fresh state via subscribeEvents → get_state.
									}
								}}
							/>
							</Suspense>
						} />
					<Route path="*" element={<Navigate to="/" replace />} />
					</Route>
			</Routes></OpenWorkspaceContext.Provider>}
			<CreateWorkspaceDialog
				open={createWorkspaceDialogOpen}
				initialMode={createWorkspaceMode}
				initialRepoCwd={createWorkspaceRepoCwd}
				workspaces={workspaces}
				onClose={() => setCreateWorkspaceDialogOpen(false)}
				onOpenLocalWorkspace={handleOpenLocalWorkspace}
				onRemoteWorkspaceCreated={handleRemoteWorkspaceCreated}
			/>
		</PxlKitSurfaceProvider>
	);
}

export default function App() {
	return (
		<BrowserRouter>
			<AppInner />
		</BrowserRouter>
	);
}

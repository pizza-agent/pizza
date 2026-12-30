import { NavLink, Outlet, useLocation } from "react-router-dom";
import { Settings as SettingsIcon, Plus, MoreHorizontal, Pin, FolderOpen, Trash2, PanelLeft, Server, Pencil, Search, X, GitBranch, GitFork, ChevronRight, ChevronDown } from "lucide-react";
import { useState, useRef, useEffect, useCallback, useMemo } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { ThemeToggle, Button, MoreMenu, type ContextMenuItem } from "./ui";
import { RemoveWorktreeDialog } from "./RemoveWorktreeDialog";
import { DeleteManagedSpaceDialog } from "./DeleteManagedSpaceDialog";
import { confirmDialog, alertDialog } from "@/lib/confirm";
import { PetFigure } from "./PetFigure";
import { usePet } from "@/lib/pet";
import WorkspacePane from "./WorkspacePane";
import { UpdateBanner } from "./UpdateBanner";
import { cn, isTauri, hasMacTrafficLights, isMainChatCwd, samePath, MAIN_CHAT_CWD, pathBasename } from "@/lib/utils";
import { deleteWorkspace, inspectManagedSpaceFiles, revealWorkspace, type ManagedSpaceFileSummary } from "@/lib/transport";
import { useCustomThemes, useThemeId } from "@/lib/theme";
import { clearComposerDraft } from "@/lib/composer-drafts";
import { Z } from "@/lib/z-index";
import type { RpcSessionState, WorkspaceMeta } from "@/lib/types";

const PINNED_KEY = "pizza:pinned-workspaces";
const COLLAPSED_KEY = "pizza:sidebar-collapsed";

function CustomizeIcon({ className }: { className?: string }) {
	return (
		<svg
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			strokeWidth="2"
			strokeLinecap="round"
			strokeLinejoin="round"
			aria-hidden="true"
			className={className}
		>
			<rect width="7" height="7" x="3" y="3" rx="1" />
			<rect width="7" height="7" x="3" y="14" rx="1" />
			<rect width="7" height="7" x="14" y="14" rx="1" />
			<path d="M14.5 6.5h6" />
			<path d="M17.5 3.5v6" />
		</svg>
	);
}

/** Context passed to routed views so their top header can clear the macOS traffic lights + toggle when the sidebar is collapsed. */
export type LayoutOutletContext = { sidebarCollapsed: boolean; isMainAgent?: boolean };

function getPinnedWorkspaces(): Set<string> {
	try {
		const raw = localStorage.getItem(PINNED_KEY);
		if (raw) return new Set(JSON.parse(raw) as string[]);
	} catch { /* ignore */ }
	return new Set();
}

function setPinnedWorkspaces(ids: Set<string>): void {
	try {
		localStorage.setItem(PINNED_KEY, JSON.stringify([...ids]));
	} catch { /* ignore */ }
}

function basename(path: string): string {
	return pathBasename(path);
}

function timeAgo(ts: number, t: TFunction): string {
	const diff = Date.now() - ts;
	const min = Math.floor(diff / 60000);
	if (min < 1) return t("layout.timeJustNow");
	if (min < 60) return t("layout.timeMinutesAgo", { count: min });
	const hr = Math.floor(min / 60);
	if (hr < 24) return t("layout.timeHoursAgo", { count: hr });
	const days = Math.floor(hr / 24);
	return t("layout.timeDaysAgo", { count: days });
}

function workspaceDisplayName(ws: WorkspaceMeta): string {
	const label = ws.display_name?.trim();
	if (ws.kind === "remote" && ws.remote) {
		const host = ws.remote.ssh_target;
		const hostOnly = host.includes("@") ? host.split("@").pop() : host;
		if (!label || label === host || label === hostOnly) {
			return basename(ws.remote.remote_path) || label || host;
		}
		return label;
	}
	return label || basename(ws.cwd);
}

const GENERIC_PARENT_DIRS = new Set([
	"apps",
	"packages",
	"services",
	"crates",
	"libs",
	"modules",
	"src",
	"projects",
	"workspaces",
]);

function disambiguatingParent(cwd: string): string {
	const parts = cwd.replace(/[\\/]+$/, "").split(/[\\/]/).filter(Boolean);
	if (parts.length <= 1) return "";
	const parent = parts[parts.length - 2] ?? "";
	if (!parent) return "";
	if (GENERIC_PARENT_DIRS.has(parent.toLowerCase()) && parts.length >= 3) {
		const grandParent = parts[parts.length - 3];
		if (grandParent) return `${grandParent}/${parent}`;
	}
	return parent;
}

function workspaceSubtitle(ws: WorkspaceMeta, t: TFunction, disambiguateLocal = false): string {
	if (ws.kind === "remote" && ws.remote) {
		return `${ws.remote.ssh_target}:${ws.remote.remote_path}`;
	}
	const recency = timeAgo(ws.last_accessed_at, t);
	if (disambiguateLocal) {
		const parent = disambiguatingParent(ws.cwd);
		if (parent) return `${parent} · ${recency}`;
	}
	return recency;
}

/** True when a `_cwd`-keyed streaming set contains `path` (separator-insensitive). */
function setHasPath(set: Set<string> | undefined, path: string): boolean {
	if (!set) return false;
	for (const p of set) if (samePath(p, path)) return true;
	return false;
}

export default function Layout({
	state,
	sidecarReady,
	sidecarExitCode,
	workspace,
	pendingWorkspace,
	workspaces,
	onSelectWorkspace,
	onNewWorkspace,
	onNewWorktree,
	onRenameWorkspace,
	onDeleteWorkspace,
	streamingCwds,
}: {
	state: RpcSessionState | null;
	sidecarReady: boolean;
	sidecarExitCode: number | null;
	workspace?: string | null;
	pendingWorkspace?: string | null;
	workspaces?: WorkspaceMeta[];
	onSelectWorkspace?: (cwd: string) => void;
	onNewWorkspace?: () => void;
	onNewWorktree?: (repoCwd: string) => void;
	onRenameWorkspace?: (ws: WorkspaceMeta, displayName: string | null) => Promise<void> | void;
	onDeleteWorkspace?: (workspaceId: string, phase?: "before" | "after" | "failed") => void;
	streamingCwds?: Set<string>;
}) {
	const { t } = useTranslation();
	// Settings takes over the whole window (Codex-style): the app sidebar and
	// docks are hidden and the settings view provides its own "back to app".
	const location = useLocation();
	const isSettingsRoute = location.pathname.startsWith("/settings");
	const agentPet = usePet(!isSettingsRoute);
	const isPluginsActive =
		location.pathname === "/settings" &&
		new URLSearchParams(location.search).get("page") === "plugins";
	const isGeneralSettingsActive = isSettingsRoute && !isPluginsActive;
	// macOS overlay title bar needs left padding so the collapse/expand
	// buttons clear the traffic lights; other platforms have a normal title
	// bar and need no reserved space. Evaluated once — platform never changes.
	const macPad = hasMacTrafficLights();
	// Re-render every 30s so the "x min ago" workspace timestamps stay fresh.
	const [, setClockTick] = useState(0);
	useEffect(() => {
		const id = setInterval(() => setClockTick((n) => n + 1), 30_000);
		return () => clearInterval(id);
	}, []);
	const online = sidecarReady && sidecarExitCode === null;
	const isMainChat = isMainChatCwd(workspace);
	const highlightedWorkspace = pendingWorkspace ?? workspace;
	// Keep the theme wordmark while the assistant character owns the single brand entry.
	const themeId = useThemeId();
	const brandTheme = useCustomThemes().find((ct) => ct.name === themeId);
	const brandTitle = brandTheme?.title ?? "Pizza";
	const agentMood = agentPet.activity?.mood ?? agentPet.pet?.mood ?? "idle";
	const agentBusy = Boolean(
		agentPet.activity?.busy ||
		(isMainChat && (state?.isStreaming || (state?.runningSessionIds?.length ?? 0) > 0)) ||
		(streamingCwds && [...streamingCwds].some(isMainChatCwd)),
	);
	const agentStatus = !online ? "offline" : ({
		thinking: "thinking", working: "working", speaking: "speaking", waiting: "waiting",
		celebrating: "completed", sad: "error",
	} as Partial<Record<typeof agentMood, string>>)[agentMood] ?? (agentBusy ? "working" : "idle");
	const [pinned, setPinned] = useState<Set<string>>(getPinnedWorkspaces);
	const [menuOpenId, setMenuOpenId] = useState<string | null>(null);
	const [renamingId, setRenamingId] = useState<string | null>(null);
	const [renameDraft, setRenameDraft] = useState("");
	const renameInputRef = useRef<HTMLInputElement | null>(null);
	const renameCancelledRef = useRef(false);
	const [searchOpen, setSearchOpen] = useState(false);
	const [searchQuery, setSearchQuery] = useState("");
	const searchInputRef = useRef<HTMLInputElement | null>(null);
	const [removingWorktree, setRemovingWorktree] = useState<WorkspaceMeta | null>(null);
	const [deletingManagedSpace, setDeletingManagedSpace] = useState<{
		workspace: WorkspaceMeta;
		summary: ManagedSpaceFileSummary;
	} | null>(null);
	const [collapsedRepos, setCollapsedRepos] = useState<Set<string>>(() => new Set());
	const toggleRepoCollapsed = useCallback((repoId: string) => {
		setCollapsedRepos((prev) => {
			const next = new Set(prev);
			if (next.has(repoId)) next.delete(repoId);
			else next.add(repoId);
			return next;
		});
	}, []);
	const [collapsed, setCollapsed] = useState<boolean>(() => {
		try { return localStorage.getItem(COLLAPSED_KEY) === "1"; } catch { return false; }
	});
	const [hovered, setHovered] = useState(false);
	const hoverTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

	const toggleCollapsed = useCallback(() => {
		setCollapsed((prev) => {
			const next = !prev;
			try { localStorage.setItem(COLLAPSED_KEY, next ? "1" : "0"); } catch { /* ignore */ }
			return next;
		});
	}, []);

	const clearHoverTimer = useCallback(() => {
		if (hoverTimerRef.current) { clearTimeout(hoverTimerRef.current); hoverTimerRef.current = null; }
	}, []);
	useEffect(() => clearHoverTimer, [clearHoverTimer]);

	const showSidebar = !collapsed || hovered;
	const floating = collapsed && hovered;

	const togglePin = useCallback((ws: WorkspaceMeta) => {
		setPinned((prev) => {
			const next = new Set(prev);
			if (next.has(ws.workspace_id)) {
				next.delete(ws.workspace_id);
			} else {
				next.add(ws.workspace_id);
			}
			setPinnedWorkspaces(next);
			return next;
		});
	}, []);

	const handleDelete = useCallback(async (ws: WorkspaceMeta) => {
		const name = workspaceDisplayName(ws);
		const stale = ws.dir_exists === false;

		let deleteManagedDir = false;
		if (ws.managed_space && !stale && isTauri()) {
			try {
				const summary = await inspectManagedSpaceFiles(ws.cwd);
				if (summary.isManagedSpace && summary.exists && summary.fileCount > 0) {
					setDeletingManagedSpace({ workspace: ws, summary });
					return;
				}
				deleteManagedDir = summary.isManagedSpace && summary.exists;
			} catch (e) {
				console.error("[workspace] inspect managed space failed:", e);
			}
		}

		const ok = await confirmDialog({
			title: t("common.delete"),
			message: stale
				? t("layout.deleteStaleWorkspaceConfirm", { name, cwd: ws.cwd })
				: deleteManagedDir
					? t("layout.deleteEmptyManagedSpaceConfirm", { name })
					: t("layout.deleteWorkspaceConfirm", { name }),
			confirmLabel: t("common.delete"),
			danger: true,
		});
		if (!ok) return;
		try {
			onDeleteWorkspace?.(ws.workspace_id, "before");
			await deleteWorkspace(ws.workspace_id, { deleteManagedDir });
			clearComposerDraft(ws.cwd);
			onDeleteWorkspace?.(ws.workspace_id);
		} catch (e) {
			onDeleteWorkspace?.(ws.workspace_id, "failed");
			console.error("[workspace] delete error:", e);
			void alertDialog({ title: t("common.error"), message: t("layout.deleteWorkspaceFailed", { error: e instanceof Error ? e.message : String(e) }), danger: true });
		}
	}, [onDeleteWorkspace, t]);

	const handleCleanupStale = useCallback(async (stale: WorkspaceMeta[]) => {
		const ok = await confirmDialog({
			title: t("layout.cleanupStaleTitle"),
			message: t("layout.cleanupStaleConfirm", { count: stale.length }),
			confirmLabel: t("layout.cleanupStaleAction"),
			danger: true,
		});
		if (!ok) return;
		let failed = 0;
		for (const ws of stale) {
			try {
				onDeleteWorkspace?.(ws.workspace_id, "before");
				await deleteWorkspace(ws.workspace_id);
				clearComposerDraft(ws.cwd);
				onDeleteWorkspace?.(ws.workspace_id);
			} catch (e) {
				failed++;
				onDeleteWorkspace?.(ws.workspace_id, "failed");
				console.error("[workspace] cleanup stale error:", e);
			}
		}
		if (failed) {
			void alertDialog({ title: t("common.error"), message: t("layout.cleanupStaleFailed", { count: failed }), danger: true });
		}
	}, [onDeleteWorkspace, t]);

	const workspaceTitle = useCallback((ws: WorkspaceMeta): string => {
		if (ws.kind === "remote" && ws.remote) {
			return `${ws.remote.ssh_target}:${ws.remote.remote_path}`;
		}
		return ws.cwd;
	}, []);

	const startRename = useCallback((ws: WorkspaceMeta) => {
		renameCancelledRef.current = false;
		setMenuOpenId(null);
		setRenamingId(ws.workspace_id);
		setRenameDraft(workspaceDisplayName(ws));
	}, []);

	useEffect(() => {
		if (!renamingId) return;
		const id = requestAnimationFrame(() => {
			renameInputRef.current?.focus();
			renameInputRef.current?.select();
		});
		return () => cancelAnimationFrame(id);
	}, [renamingId]);

	useEffect(() => {
		if (!searchOpen) return;
		const id = requestAnimationFrame(() => {
			searchInputRef.current?.focus();
		});
		return () => cancelAnimationFrame(id);
	}, [searchOpen]);

	const commitRename = useCallback(async (ws: WorkspaceMeta) => {
		if (renameCancelledRef.current) {
			renameCancelledRef.current = false;
			setRenamingId(null);
			return;
		}
		const trimmed = renameDraft.trim();
		const fallback = ws.kind === "remote" && ws.remote
			? basename(ws.remote.remote_path)
			: basename(ws.cwd);
		const currentLabel = workspaceDisplayName(ws);
		setRenamingId(null);
		if (!onRenameWorkspace) return;
		if (trimmed === currentLabel) return;
		const nextName = !trimmed || trimmed === fallback ? null : trimmed;
		try {
			await onRenameWorkspace(ws, nextName);
		} catch (e) {
			console.error("[workspace] rename error:", e);
			void alertDialog({
				title: t("common.error"),
				message: t("layout.renameWorkspaceFailed", { error: e instanceof Error ? e.message : String(e) }),
				danger: true,
			});
		}
	}, [onRenameWorkspace, renameDraft, t]);

	/** Menu entries for a workspace row — rendered by the shared MoreMenu
	 *  (viewport clamping, Escape and outside-click dismissal built in). */
	const workspaceMenuItems = useCallback((ws: WorkspaceMeta, isPinned: boolean): ContextMenuItem[] => {
		const isLinkedWorktree = Boolean(ws.is_worktree || ws.worktree);
		const repoRoot = ws.git_repo_root || ws.worktree?.repo_root || ws.cwd;
		return [
			{
				icon: Pin,
				label: isPinned ? t("layout.unpin") : t("layout.pinToTop"),
				onClick: () => togglePin(ws),
			},
			...(onNewWorktree && isTauri() && ws.kind !== "remote" && ws.is_git_repo && ws.dir_exists !== false
				? [{
					icon: GitFork,
					label: t("layout.newWorktree"),
					onClick: () => onNewWorktree(repoRoot),
				}]
				: []),
			...(onRenameWorkspace ? [{
				icon: Pencil,
				label: t("layout.rename"),
				onClick: () => startRename(ws),
			}] : []),
			{
				icon: FolderOpen,
				label: t("layout.revealInFiles"),
				disabled: ws.kind === "remote",
				hint: ws.kind === "remote" ? t("layout.remoteRevealUnavailable") : undefined,
				onClick: () => void revealWorkspace(ws.cwd),
			},
			{ divider: true },
			{
				icon: Trash2,
				label: isLinkedWorktree && ws.dir_exists !== false ? t("layout.removeWorktree") : t("common.delete"),
				danger: true,
				onClick: () => {
					if (isLinkedWorktree && isTauri() && ws.dir_exists !== false) {
						setRemovingWorktree(ws);
					} else {
						void handleDelete(ws);
					}
				},
			},
		];
	}, [t, togglePin, onNewWorktree, onRenameWorkspace, startRename, handleDelete]);

	const sortedWorkspaces = useMemo(
		() =>
			workspaces
				? [...workspaces].sort((a, b) => {
						const aPinned = pinned.has(a.workspace_id);
						const bPinned = pinned.has(b.workspace_id);
						if (aPinned !== bPinned) return aPinned ? -1 : 1;
						return b.last_accessed_at - a.last_accessed_at;
					})
				: [],
		[workspaces, pinned],
	);

	const duplicateWorkspaceNames = useMemo(() => {
		const counts = new Map<string, number>();
		for (const ws of sortedWorkspaces) {
			const key = workspaceDisplayName(ws).trim().toLowerCase();
			if (!key) continue;
			counts.set(key, (counts.get(key) ?? 0) + 1);
		}
		const dupes = new Set<string>();
		for (const [key, count] of counts) {
			if (count > 1) dupes.add(key);
		}
		return dupes;
	}, [sortedWorkspaces]);

	const filteredWorkspaces = useMemo(() => {
		const q = searchQuery.trim().toLowerCase();
		if (!q) return sortedWorkspaces;
		return sortedWorkspaces.filter((ws) => {
			const name = workspaceDisplayName(ws).toLowerCase();
			const branch = (ws.git_branch ?? ws.worktree?.branch ?? "").toLowerCase();
			const path = (
				ws.kind === "remote" && ws.remote
					? `${ws.remote.ssh_target}:${ws.remote.remote_path}`
					: ws.cwd
			).toLowerCase();
			return name.includes(q) || branch.includes(q) || path.includes(q);
		});
	}, [sortedWorkspaces, searchQuery]);

	// Group linked worktrees directly beneath their parent repository row
	// whenever both share the same `git_repo_id` (or `worktree.repo_id`).
	const workspaceTree = useMemo(() => {
		const mainByRepoId = new Map<string, WorkspaceMeta>();
		for (const ws of filteredWorkspaces) {
			const repoId = ws.git_repo_id || ws.worktree?.repo_id;
			if (!repoId) continue;
			const isLinked = Boolean(ws.is_worktree || ws.worktree);
			if (!isLinked) {
				mainByRepoId.set(repoId, ws);
			}
		}
		const childrenByParentId = new Map<string, WorkspaceMeta[]>();
		const attachedChildIds = new Set<string>();
		for (const ws of filteredWorkspaces) {
			const repoId = ws.git_repo_id || ws.worktree?.repo_id;
			const isLinked = Boolean(ws.is_worktree || ws.worktree);
			if (!repoId || !isLinked) continue;
			const parent = mainByRepoId.get(repoId);
			if (parent && parent.workspace_id !== ws.workspace_id) {
				const list = childrenByParentId.get(parent.workspace_id) ?? [];
				list.push(ws);
				childrenByParentId.set(parent.workspace_id, list);
				attachedChildIds.add(ws.workspace_id);
			}
		}
		return filteredWorkspaces
			.filter((ws) => !attachedChildIds.has(ws.workspace_id))
			.map((ws) => ({
				ws,
				children: childrenByParentId.get(ws.workspace_id) ?? [],
			}))
			.sort((a, b) => {
				const aPinned = pinned.has(a.ws.workspace_id) || a.children.some((c) => pinned.has(c.workspace_id));
				const bPinned = pinned.has(b.ws.workspace_id) || b.children.some((c) => pinned.has(c.workspace_id));
				if (aPinned !== bPinned) return aPinned ? -1 : 1;
				const aRecent = Math.max(a.ws.last_accessed_at, ...a.children.map((c) => c.last_accessed_at));
				const bRecent = Math.max(b.ws.last_accessed_at, ...b.children.map((c) => c.last_accessed_at));
				return bRecent - aRecent;
			});
	}, [filteredWorkspaces, pinned]);

	const renderWorkspaceRow = (ws: WorkspaceMeta, options?: { isChild?: boolean; childCount?: number; repoCollapsed?: boolean; onToggleChildren?: () => void }) => {
		const isChild = options?.isChild === true;
		const childCount = options?.childCount ?? 0;
		const isActive = samePath(highlightedWorkspace, ws.cwd);
		const isPinned = pinned.has(ws.workspace_id);
		const isMenuOpen = menuOpenId === ws.workspace_id;
		const isRenaming = renamingId === ws.workspace_id;
		const isLinkedWorktree = Boolean(ws.is_worktree || ws.worktree);
		const branchName = ws.git_branch || ws.worktree?.branch;
		const isWorkspaceStreaming =
			online && (isActive
				? Boolean(state?.isStreaming || (state?.runningSessionIds?.length ?? 0) > 0)
				: setHasPath(streamingCwds, ws.cwd));
		const displayLabel = isChild
			? (ws.display_name?.trim() || branchName || basename(ws.cwd))
			: workspaceDisplayName(ws);
		const repoRoot = ws.git_repo_root || ws.worktree?.repo_root || ws.cwd;

		return (
			<div key={ws.workspace_id} className="group relative">
				<div
					onClick={() => {
						if (isRenaming) return;
						if (ws.dir_exists === false) {
							void handleDelete(ws);
							return;
						}
						onSelectWorkspace?.(ws.cwd);
					}}
					className={cn(
						"flex w-full cursor-pointer items-center gap-1.5 rounded-lg px-2 py-1.5 text-left transition-colors",
						isChild ? "py-1" : "px-2.5",
						isActive
							? "bg-surface-2"
							: "hover:bg-surface-2/60",
						ws.dir_exists === false && "opacity-60",
					)}
					title={ws.dir_exists === false ? t("layout.staleWorkspaceTitle", { cwd: ws.cwd }) : workspaceTitle(ws)}
				>
					{childCount > 0 && options?.onToggleChildren && (
						<button
							type="button"
							onClick={(e) => {
								e.stopPropagation();
								options.onToggleChildren?.();
							}}
							className="-ml-1 flex h-4 w-4 shrink-0 items-center justify-center rounded text-muted transition-colors hover:bg-surface-2 hover:text-fg"
							title={t("layout.toggleWorktrees")}
							aria-label={t("layout.toggleWorktrees")}
						>
							{options.repoCollapsed ? (
								<ChevronRight className="h-3 w-3" />
							) : (
								<ChevronDown className="h-3 w-3" />
							)}
						</button>
					)}
					<div className="min-w-0 flex-1">
						{isRenaming ? (
							<input
								ref={renameInputRef}
								type="text"
								value={renameDraft}
								placeholder={
									ws.kind === "remote" && ws.remote
										? basename(ws.remote.remote_path) || t("layout.renamePlaceholder")
										: basename(ws.cwd) || t("layout.renamePlaceholder")
								}
								onClick={(event) => event.stopPropagation()}
								onChange={(event) => setRenameDraft(event.target.value)}
								onBlur={() => void commitRename(ws)}
								onKeyDown={(event) => {
									if (event.key === "Enter") {
										event.preventDefault();
										event.currentTarget.blur();
									} else if (event.key === "Escape") {
										event.preventDefault();
										renameCancelledRef.current = true;
										setRenamingId(null);
									}
								}}
								className="w-full rounded border border-accent bg-surface px-1.5 py-0.5 text-[13px] text-fg focus:outline-none"
							/>
						) : (
							<div
								onDoubleClick={(event) => {
									if (!onRenameWorkspace) return;
									event.stopPropagation();
									startRename(ws);
								}}
								className="flex min-w-0 items-center gap-1.5"
							>
								{isPinned && (
									<Pin className={cn("h-3 w-3 shrink-0", isActive ? "text-accent" : "text-muted")} />
								)}
								{ws.kind === "remote" && (
									<Server className={cn("h-3 w-3 shrink-0", isActive ? "text-accent" : "text-muted")} />
								)}
								{isChild ? (
									<GitBranch className={cn("h-3 w-3 shrink-0", isActive ? "text-accent" : "text-muted/80")} />
								) : isLinkedWorktree ? (
									<GitFork className={cn("h-3 w-3 shrink-0", isActive ? "text-accent" : "text-muted/80")} />
								) : null}
								<span
									className={cn(
										"truncate",
										isChild ? "font-mono text-[12px]" : "text-[13px]",
										isActive ? "font-medium text-fg" : "text-fg/90",
									)}
								>
									{displayLabel}
								</span>
								{!isChild && isLinkedWorktree && (
									<span className="shrink-0 rounded bg-surface-2 px-1 py-0.5 text-[9px] font-medium leading-none text-muted">
										{t("layout.worktreeBadge")}
									</span>
								)}
								{ws.dir_exists === false && (
									<span className="shrink-0 rounded bg-warning/10 px-1 py-0.5 text-[10px] font-medium leading-none text-warning">
										{t("layout.staleWorkspaceBadge")}
									</span>
								)}
							</div>
						)}
						{!isChild && (
							<div className="truncate text-[11px] text-muted">
								{isLinkedWorktree && branchName
									? `${branchName} · ${timeAgo(ws.last_accessed_at, t)}`
									: workspaceSubtitle(
										ws,
										t,
										!ws.managed_space && duplicateWorkspaceNames.has(workspaceDisplayName(ws).trim().toLowerCase()),
									)}
							</div>
						)}
					</div>
					{isWorkspaceStreaming && (
						<span aria-hidden="true" className="h-1.5 w-1.5 shrink-0 rounded-full bg-accent animate-pulse motion-reduce:animate-none" />
					)}
					{!isChild && onNewWorktree && isTauri() && ws.kind !== "remote" && ws.is_git_repo && ws.dir_exists !== false && (
						<button
							type="button"
							onClick={(e) => {
								e.stopPropagation();
								onNewWorktree(repoRoot);
							}}
							title={t("layout.newWorktree")}
							aria-label={t("layout.newWorktree")}
							className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-muted opacity-0 transition-opacity hover:bg-surface-2 hover:text-fg group-hover:opacity-100"
						>
							<Plus className="h-3 w-3" />
						</button>
					)}
					<MoreMenu
						title={t("layout.moreActions")}
						icon={<MoreHorizontal className="h-3.5 w-3.5" />}
						triggerClassName={cn(
							"flex h-5 w-5 shrink-0 items-center justify-center rounded text-muted transition-opacity hover:bg-surface-2 hover:text-fg group-hover:opacity-100",
							isMenuOpen ? "opacity-100" : "opacity-0",
						)}
						open={isMenuOpen}
						onOpenChange={(open) => setMenuOpenId(open ? ws.workspace_id : null)}
						items={workspaceMenuItems(ws, isPinned)}
					/>
				</div>
			</div>
		);
	};

	return (
		<div className="relative flex h-full bg-bg">
			{/* Expand button — shown only while collapsed, sits in the title bar just right of the macOS traffic lights */}
			{!isSettingsRoute && !showSidebar && (
				<button
					onClick={toggleCollapsed}
					className={cn(
						"fixed top-[6px] flex h-8 w-8 items-center justify-center rounded-lg text-muted/50 transition-colors hover:bg-surface-2 hover:text-muted active:bg-surface-2",
						Z.chrome,
						macPad ? "left-[76px]" : "left-2",
					)}
					title={t("layout.showSidebar")}
				>
					<PanelLeft className="h-4 w-4" />
				</button>
			)}

			{/* Left-edge hover strip: reveals the sidebar as a floating overlay while
			    collapsed — but only after the cursor dwells on the edge (~1s), so a
			    passing swipe does not pop the menu open. */}
			{!isSettingsRoute && collapsed && (
				<div
					className={cn("fixed inset-y-0 left-0 w-2", Z.overlay)}
					onMouseEnter={() => {
						clearHoverTimer();
						hoverTimerRef.current = setTimeout(() => setHovered(true), 500);
					}}
					onMouseLeave={() => clearHoverTimer()}
				/>
			)}
			<aside
				onMouseEnter={() => { clearHoverTimer(); if (collapsed) setHovered(true); }}
				onMouseLeave={() => { if (collapsed) { clearHoverTimer(); hoverTimerRef.current = setTimeout(() => setHovered(false), 150); } }}
				className={cn(
					"flex w-64 flex-col border-r border-border bg-surface transition-all duration-150",
					floating ? cn("absolute inset-y-0 left-0 shadow-2xl", Z.chrome) : "",
					!showSidebar ? "pointer-events-none w-0 -translate-x-full overflow-hidden opacity-0" : "",
					isSettingsRoute && "hidden",
				)}
			>
				{/* Top bar — aligns with the macOS traffic lights; holds the collapse button */}
				<div
					data-tauri-drag-region="deep"
					className={cn("flex h-11 shrink-0 items-center pr-2", macPad ? "pl-[76px]" : "pl-2")}
				>
					<button
						data-no-drag
						data-tauri-drag-region="false"
						onClick={toggleCollapsed}
						className="flex h-8 w-8 items-center justify-center rounded-lg text-muted/50 transition-colors hover:bg-surface-2 hover:text-muted active:bg-surface-2"
						title={t("layout.hideSidebar")}
					>
						<PanelLeft className="h-4 w-4" />
					</button>
				</div>
				{/* Brand and global assistant share one compact home entry. */}
				<div className="px-3 pb-2.5 pt-1">
					<button
						type="button"
						onClick={() => onSelectWorkspace?.(MAIN_CHAT_CWD)}
						aria-label={t("layout.openAgent", { name: brandTitle })}
						aria-current={isMainChat ? "page" : undefined}
						className={cn(
							"flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left transition-colors focus-visible:outline-2 focus-visible:outline-accent",
							isMainChat ? "bg-surface-2" : "hover:bg-surface-2/60",
						)}
						title={t("layout.agentTitle")}
					>
						<PetFigure mood={agentMood} size={28} halo={false} />
						<div className="min-w-0 flex-1 leading-tight">
							<div className="truncate text-[14px] font-semibold tracking-tight text-fg">{brandTitle}</div>
							<div className="mt-0.5 truncate text-[11px] text-muted">
								{agentBusy ? t("layout.statusRunning") : t("layout.agentGlobalSubtitle")}
							</div>
						</div>
						{(!online || agentStatus === "error" || agentBusy) && (
							<span
								aria-hidden="true"
								className={cn(
									"h-1.5 w-1.5 shrink-0 rounded-full",
									!online
										? "bg-muted"
										: agentStatus === "error"
											? "bg-danger"
											: agentMood === "waiting"
												? "bg-warning"
												: "bg-accent animate-pulse motion-reduce:animate-none",
								)}
							/>
						)}
					</button>
				</div>

				{/* Workspaces section */}
				<div className="scrollbar-hide flex-1 overflow-y-auto px-3 py-1.5">
					<div className="mb-1 flex items-center justify-between px-2">
						<span className="text-[11px] font-medium text-muted">
							{t("layout.workspaces")}
						</span>
						<div className="flex items-center gap-0.5">
							{(sortedWorkspaces.length > 4 || searchOpen) && (
								<button
									type="button"
									onClick={() => {
										setSearchOpen((prev) => {
											if (prev) setSearchQuery("");
											return !prev;
										});
									}}
									className={cn(
										"flex h-6 w-6 items-center justify-center rounded-md transition-colors",
										searchOpen || searchQuery.trim()
											? "bg-surface-2 text-fg"
											: "text-muted hover:bg-surface-2/70 hover:text-fg",
									)}
									title={t("layout.filterWorkspaces")}
									aria-label={t("layout.filterWorkspaces")}
								>
									<Search className="h-3.5 w-3.5" />
								</button>
							)}
							{isTauri() && (
								<button
									type="button"
									onClick={() => onNewWorkspace?.()}
									className="flex h-6 w-6 items-center justify-center rounded-md text-muted transition-colors hover:bg-surface-2/70 hover:text-fg"
									title={t("layout.newWorkspaceTitle")}
									aria-label={t("layout.newWorkspaceTitle")}
								>
									<Plus className="h-3.5 w-3.5" />
								</button>
							)}
						</div>
					</div>

					{searchOpen && (
						<div className="relative mb-1.5 px-1">
							<Search className="pointer-events-none absolute left-3 top-1/2 h-3 w-3 -translate-y-1/2 text-muted" />
							<input
								ref={searchInputRef}
								type="text"
								value={searchQuery}
								onChange={(event) => setSearchQuery(event.target.value)}
								onKeyDown={(event) => {
									if (event.key === "Escape") {
										event.preventDefault();
										setSearchQuery("");
										setSearchOpen(false);
									}
								}}
								placeholder={t("layout.filterWorkspacesPlaceholder")}
								className="h-7 w-full rounded-md border border-border bg-bg/60 pl-7 pr-6 text-xs text-fg placeholder:text-muted focus:border-accent focus:outline-none"
							/>
							{searchQuery && (
								<button
									type="button"
									onClick={() => {
										setSearchQuery("");
										searchInputRef.current?.focus();
									}}
									className="absolute right-2 top-1/2 flex h-4 w-4 -translate-y-1/2 items-center justify-center rounded text-muted hover:text-fg"
									title={t("layout.clearFilter")}
									aria-label={t("layout.clearFilter")}
								>
									<X className="h-3 w-3" />
								</button>
							)}
						</div>
					)}

					{workspaceTree.length > 0 ? (
						<div className="space-y-0.5">
							{workspaceTree.map(({ ws, children }) => {
								const repoKey = ws.git_repo_id || ws.workspace_id;
								const isRepoCollapsed = collapsedRepos.has(repoKey);
								return (
									<div key={ws.workspace_id}>
										{renderWorkspaceRow(ws, {
											childCount: children.length,
											repoCollapsed: isRepoCollapsed,
											onToggleChildren: children.length > 0 ? () => toggleRepoCollapsed(repoKey) : undefined,
										})}
										{children.length > 0 && !isRepoCollapsed && (
											<div className="ml-3.5 mt-0.5 space-y-0.5 border-l border-border/70 pl-2">
												{children.map((child) => renderWorkspaceRow(child, { isChild: true }))}
											</div>
										)}
									</div>
								);
							})}
						</div>
					) : sortedWorkspaces.length > 0 ? (
						<div className="px-2 py-4 text-center">
							<p className="text-xs text-muted">{t("layout.noMatchingWorkspaces")}</p>
						</div>
					) : (
						<div className="px-2 py-4 text-center">
							<p className="text-xs text-muted">{t("layout.noWorkspaces")}</p>
							{isTauri() && (
								<Button
									tone="neutral"
									variant="soft"
									size="sm"
									iconLeft={<Plus className="h-3.5 w-3.5" />}
									onClick={() => onNewWorkspace?.()}
									className="mt-2"
								>
									{t("createWorkspace.title")}
								</Button>
							)}
						</div>
					)}
					{(() => {
						if (searchQuery.trim()) return null;
						const stale = sortedWorkspaces.filter((ws) => ws.dir_exists === false);
						if (stale.length < 2) return null;
						return (
							<button
								type="button"
								onClick={() => void handleCleanupStale(stale)}
								className="mt-1 flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[11px] text-muted transition-colors hover:bg-surface-2/60 hover:text-warning"
							>
								<Trash2 className="h-3 w-3 shrink-0" />
								{t("layout.cleanupStaleAction")} ({stale.length})
							</button>
						);
					})()}
				</div>

				{/* Unified single-row footer: Customize + (offline notice only when abnormal) + Settings & Theme */}
				<div className="border-t border-border px-3 py-2">
					<div className="flex items-center justify-between gap-2">
						<div className="flex min-w-0 items-center gap-1.5">
							<NavLink
								to="/settings?page=plugins"
								className={cn(
									"inline-flex min-w-0 items-center gap-1.5 rounded-lg px-2 py-1.5 text-xs transition-colors",
									isPluginsActive
										? "bg-surface-2 font-medium text-fg"
										: "text-muted hover:bg-surface-2/60 hover:text-fg",
								)}
								title={t("layout.plugins")}
							>
								<CustomizeIcon className={cn("h-4 w-4 shrink-0", isPluginsActive ? "text-accent" : "text-muted")} />
								<span className="truncate">{t("layout.plugins")}</span>
							</NavLink>
							{!online && (
								<span
									className={cn(
										"inline-flex shrink-0 items-center gap-1.5 rounded-md px-1.5 py-0.5 text-[11px]",
										sidecarExitCode !== null ? "bg-danger/10 text-danger" : "text-muted",
									)}
								>
									<span
										aria-hidden="true"
										className={cn(
											"h-1.5 w-1.5 shrink-0 rounded-full",
											sidecarExitCode !== null ? "bg-danger" : "bg-warning animate-pulse",
										)}
									/>
									<span>
										{sidecarExitCode !== null ? t("layout.statusOffline") : t("layout.statusConnecting")}
									</span>
								</span>
							)}
						</div>
						<div className="flex shrink-0 items-center gap-0.5">
							<NavLink
								to="/settings"
								className={cn(
									"flex h-7 w-7 items-center justify-center rounded-md transition-colors",
									isGeneralSettingsActive ? "bg-surface-2 text-accent" : "text-muted hover:bg-surface-2/60 hover:text-fg",
								)}
								title={t("common.settings")}
							>
								<SettingsIcon className="h-4 w-4" />
							</NavLink>
							<ThemeToggle />
						</div>
					</div>
				</div>
			</aside>

			<main className={cn("flex min-w-0 flex-1 flex-col overflow-hidden", collapsed && "[--window-controls-width:120px]")}>
				<UpdateBanner />
				<div className="min-h-0 flex-1">
				{isSettingsRoute ? (
					/* Full-bleed settings: no right/bottom docks, top bar clears the
					   traffic lights itself (sidebarCollapsed=true in the context). */
					<Outlet context={{ sidebarCollapsed: true } satisfies LayoutOutletContext} />
				) : (
					<WorkspacePane
						workspace={workspace}
						processWorkspaceId={state?.processWorkspaceId}
						ptyPort={state?.ptyPort}
						isMain={state?.isMainAgent === true && isMainChat}
						running={Boolean(state?.isStreaming || (state?.runningSessionIds?.length ?? 0) > 0)}
						hasBackgroundStreaming={Boolean(
							state?.runningSessionIds?.some((sid) => sid !== state.sessionId),
						)}
						connected={online}
					>
						<Outlet context={{ sidebarCollapsed: collapsed, isMainAgent: state?.isMainAgent === true && isMainChat } satisfies LayoutOutletContext} />
					</WorkspacePane>
				)}
				</div>
			</main>
			<RemoveWorktreeDialog
				workspace={removingWorktree}
				onClose={() => setRemovingWorktree(null)}
				onRemoved={(removed) => {
					clearComposerDraft(removed.cwd);
					onDeleteWorkspace?.(removed.workspace_id, "after");
				}}
			/>
			<DeleteManagedSpaceDialog
				target={deletingManagedSpace}
				onClose={() => setDeletingManagedSpace(null)}
				onDeleted={(removed, phase) => {
					if (phase === "after") {
						clearComposerDraft(removed.cwd);
						onDeleteWorkspace?.(removed.workspace_id, "after");
					} else if (phase) {
						onDeleteWorkspace?.(removed.workspace_id, phase);
					}
				}}
			/>
		</div>
	);
}

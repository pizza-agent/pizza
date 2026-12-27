import { forwardRef, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import {
	GitBranch,
	GitCommitHorizontal,
	GitFork,
	Plus,
	ArrowUp,
	ArrowDown,
	RefreshCw,
	X,
	Copy,
	ExternalLink,
	WrapText,
	ChevronDown,
	ChevronRight,
	FilePen,
	FilePlus,
	FileMinus,
	FileQuestion,
	FileSymlink,
	Check,
	Cloud,
	Search,
	CornerDownLeft,
	AtSign,
	Maximize2,
	Minimize2,
	Sparkles,
} from "lucide-react";
import {
	gitStatus,
	gitDiff,
	gitLog,
	gitShow,
	gitBranches,
	gitWorktreeList,
	openInEditor,
	subscribeEvents,
	type GitStatusSummary,
	type GitStatusEntry,
	type GitDiffMode,
	type GitLogEntry,
	type GitBranchEntry,
	type GitWorktreeItem,
} from "@/lib/transport";
import { requestWorkspaceSelect } from "@/lib/workspace-select";
import { isRemoteWorkspaceKey, samePath } from "@/lib/utils";
import { Button, EmptyState, ErrorBanner, Spinner, IconButton } from "@/components/ui";
import { DiffViewer } from "@/components/DiffViewer";
import { ResizeHandle } from "@/components/ResizeHandle";
import { usePersistedState } from "@/lib/usePersistedState";
import { cn } from "@/lib/utils";
import { Z } from "@/lib/z-index";
import { prefillComposer } from "@/lib/composer-prefill";
import { resolveWorkspaceExecutionPath } from "@/lib/workspace-paths";
import {
	clearWorkspaceFileDragData,
	referenceWorkspaceFileInChat,
	setWorkspaceFileDragData,
} from "@/lib/workspace-file-drag";

/** Bounds for the draggable status-list / diff split, in px. */
const DIFF_MIN = 140;
const DIFF_MAX = 900;

/** How many recent commits to fetch for the history section. */
const COMMIT_LIMIT = 100;

/**
 * The currently-inspected item in the diff pane. The Git tab is read-only, so
 * the diff pane shows either a working-tree file's diff (`file`) or a past
 * commit's diff (`commit`) — never a staging area to mutate.
 */
type Selection =
	| { kind: "file"; path: string; mode: GitDiffMode }
	| { kind: "commit"; hash: string; short: string; subject: string };

/**
 * Git view for the right-dock "Git" tab. The header shows the branch, upstream
 * tracking state and HEAD commit; below it the working tree is grouped into
 * Staged / Changes / Untracked, and selecting a file opens its diff in a
 * resizable pane. A read-only Commits section lists recent history — click a
 * commit to inspect what it changed. Scoped to `workspace` (cwd).
 */
export default function GitStatusView({ workspace }: { workspace?: string | null }) {
	const { t } = useTranslation();
	const [summary, setSummary] = useState<GitStatusSummary | null>(null);
	const [loading, setLoading] = useState(true);
	const [error, setError] = useState("");
	const [commits, setCommits] = useState<GitLogEntry[]>([]);
	const [commitsError, setCommitsError] = useState("");
	const [branches, setBranches] = useState<GitBranchEntry[]>([]);
	const [branchesError, setBranchesError] = useState("");
	const [worktrees, setWorktrees] = useState<GitWorktreeItem[]>([]);
	const [branchMenuOpen, setBranchMenuOpen] = useState(false);
	const [branchQuery, setBranchQuery] = useState("");
	const branchMenuRef = useRef<HTMLDivElement>(null);
	const [selection, setSelection] = useState<Selection | null>(null);
	const [diff, setDiff] = useState("");
	const [diffLoading, setDiffLoading] = useState(false);
	const [diffError, setDiffError] = useState("");
	const [diffHeight, setDiffHeight] = usePersistedState<number>("git-diff-height", 340);
	const [wrap, setWrap] = usePersistedState<boolean>("git-diff-wrap", false);
	const [collapsed, setCollapsed] = useState<Set<string>>(new Set(["commits"]));
	const [filterQuery, setFilterQuery] = useState("");
	const [diffExpanded, setDiffExpanded] = useState(false);
	const [refreshing, setRefreshing] = useState(false);
	const [copiedDiff, setCopiedDiff] = useState(false);
	const [copiedHash, setCopiedHash] = useState(false);
	const filterInputRef = useRef<HTMLInputElement>(null);
	const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const hashTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

	const cwd = workspace ?? "";
	const remoteWorkspace = isRemoteWorkspaceKey(cwd);

	useEffect(() => () => {
		if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
		if (hashTimerRef.current) clearTimeout(hashTimerRef.current);
	}, []);

	useEffect(() => {
		if (!diffExpanded) return;
		const onKey = (e: KeyboardEvent) => {
			if (e.key === "Escape") {
				e.preventDefault();
				setDiffExpanded(false);
			}
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [diffExpanded]);

	const absolutePath = useCallback(
		(relPath: string) => {
			const executionPath = resolveWorkspaceExecutionPath(cwd);
			return executionPath ? `${executionPath.replace(/\/$/, "")}/${relPath}` : relPath;
		},
		[cwd],
	);

	const referenceFileInChat = useCallback(
		(relPath: string) => {
			const name = relPath.split("/").pop() ?? relPath;
			referenceWorkspaceFileInChat({
				workspace: cwd,
				relativePath: relPath,
				absolutePath: absolutePath(relPath),
				name,
				size: 0,
				isDir: false,
			});
		},
		[cwd, absolutePath],
	);

	const startFileDrag = useCallback(
		(e: React.DragEvent, relPath: string) => {
			const name = relPath.split("/").pop() ?? relPath;
			setWorkspaceFileDragData(e.dataTransfer, {
				workspace: cwd,
				relativePath: relPath,
				absolutePath: absolutePath(relPath),
				name,
				size: 0,
				isDir: false,
			});
		},
		[cwd, absolutePath],
	);

	const copyDiffText = useCallback(() => {
		void navigator.clipboard?.writeText(diff).then(() => {
			setCopiedDiff(true);
			if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
			copyTimerRef.current = setTimeout(() => setCopiedDiff(false), 1500);
		}).catch(() => {});
	}, [diff]);

	const copyCommitHash = useCallback((hash: string) => {
		void navigator.clipboard?.writeText(hash).then(() => {
			setCopiedHash(true);
			if (hashTimerRef.current) clearTimeout(hashTimerRef.current);
			hashTimerRef.current = setTimeout(() => setCopiedHash(false), 1500);
		}).catch(() => {});
	}, []);

	const clampDiff = useCallback((next: number) => {
		const max = Math.min(DIFF_MAX, Math.max(DIFF_MIN, window.innerHeight - 200));
		setDiffHeight(Math.min(max, Math.max(DIFF_MIN, next)));
	}, [setDiffHeight]);

	const load = useCallback(async () => {
		if (!cwd) {
			setSummary(null);
			setCommits([]);
			setBranches([]);
			setWorktrees([]);
			setLoading(false);
			return;
		}
		// Status is primary; commits are best-effort and must never block it.
		try {
			setError("");
			setSummary(await gitStatus(cwd));
		} catch (e) {
			setError(e instanceof Error ? e.message : String(e));
		} finally {
			setLoading(false);
		}
		try {
			setCommitsError("");
			setCommits(await gitLog(cwd, COMMIT_LIMIT));
		} catch (e) {
			setCommitsError(e instanceof Error ? e.message : String(e));
			setCommits([]);
		}
		// Branches are best-effort too — never block the status load.
		try {
			setBranchesError("");
			setBranches(await gitBranches(cwd));
		} catch (e) {
			setBranchesError(e instanceof Error ? e.message : String(e));
			setBranches([]);
		}
		try {
			setWorktrees(await gitWorktreeList(cwd));
		} catch {
			setWorktrees([]);
		}
	}, [cwd]);

	useEffect(() => {
		setLoading(true);
		setSummary(null);
		setCommits([]);
		setBranches([]);
		setWorktrees([]);
		setSelection(null);
		setDiff("");
		setDiffExpanded(false);
		setFilterQuery("");
		void load();
	}, [cwd, load]);

	// Keep status fresh when the agent edits files or completes a turn.
	useEffect(() => {
		if (!cwd) return;
		let cancelled = false;
		let timer: ReturnType<typeof setTimeout> | null = null;
		const unlistenP = subscribeEvents((event) => {
			const typed = event as { type?: string; _cwd?: string };
			if (typed._cwd && !samePath(typed._cwd, cwd)) return;
			if (typed.type === "FILE_MUTATION_APPLIED" || typed.type === "AGENT_TURN_COMPLETED") {
				if (timer) clearTimeout(timer);
				timer = setTimeout(() => {
					if (!cancelled) void load();
				}, 600);
			}
		});
		return () => {
			cancelled = true;
			if (timer) clearTimeout(timer);
			unlistenP.then((fn) => fn()).catch(() => {});
		};
	}, [cwd, load]);

	const openDiff = useCallback(
		async (path: string, mode: GitDiffMode) => {
			if (!cwd) return;
			setSelection({ kind: "file", path, mode });
			setDiff("");
			setDiffError("");
			setDiffLoading(true);
			try {
				setDiff(await gitDiff(cwd, path, mode));
			} catch (e) {
				setDiffError(e instanceof Error ? e.message : String(e));
			} finally {
				setDiffLoading(false);
			}
		},
		[cwd],
	);

	const openCommit = useCallback(
		async (hash: string, short: string, subject: string) => {
			if (!cwd) return;
			setSelection({ kind: "commit", hash, short, subject });
			setDiff("");
			setDiffError("");
			setDiffLoading(true);
			try {
				// A root/merge commit with no textual changes yields "" — the empty
				// diff renders the shared "no diff" placeholder below.
				setDiff(await gitShow(cwd, hash));
			} catch (e) {
				setDiffError(e instanceof Error ? e.message : String(e));
			} finally {
				setDiffLoading(false);
			}
		},
		[cwd],
	);

	// Re-fetch the open diff after a refresh so it never shows stale content.
	const refresh = useCallback(async () => {
		setRefreshing(true);
		try {
			await load();
			if (!selection) return;
			if (selection.kind === "file") await openDiff(selection.path, selection.mode);
			else await openCommit(selection.hash, selection.short, selection.subject);
		} finally {
			setRefreshing(false);
		}
	}, [load, selection, openDiff, openCommit]);

	const normalizedFilter = filterQuery.trim().toLowerCase();

	// Group into staged / unstaged / untracked. An entry can appear in both the
	// staged and unstaged groups (e.g. "MM" — staged edit plus further edits).
	const groups = useMemo(() => {
		const staged: GitStatusEntry[] = [];
		const unstaged: GitStatusEntry[] = [];
		const untracked: GitStatusEntry[] = [];
		for (const e of summary?.entries ?? []) {
			if (normalizedFilter && !e.path.toLowerCase().includes(normalizedFilter)) {
				continue;
			}
			if (e.xy === "??") {
				untracked.push(e);
				continue;
			}
			const [x, y] = [e.xy.charCodeAt(0), e.xy.charCodeAt(1)];
			if (x !== 32 && x !== 63) staged.push(e); // X is not ' ' or '?'
			if (y !== 32 && y !== 63) unstaged.push(e); // Y is not ' ' or '?'
		}
		return [
			{ key: "staged", label: t("git.staged"), mode: "staged" as GitDiffMode, entries: staged },
			{ key: "unstaged", label: t("git.unstaged"), mode: "worktree" as GitDiffMode, entries: unstaged },
			{ key: "untracked", label: t("git.untracked"), mode: "untracked" as GitDiffMode, entries: untracked },
		].filter((g) => g.entries.length > 0);
	}, [summary, t, normalizedFilter]);

	const filteredCommits = useMemo(() => {
		if (!normalizedFilter) return commits;
		return commits.filter(
			(c) =>
				c.subject.toLowerCase().includes(normalizedFilter) ||
				c.short.toLowerCase().includes(normalizedFilter) ||
				c.author.toLowerCase().includes(normalizedFilter) ||
				c.refs.toLowerCase().includes(normalizedFilter),
		);
	}, [commits, normalizedFilter]);

	// Repo-wide totals for the header stat badge.
	const totals = useMemo(() => {
		let added = 0;
		let removed = 0;
		for (const e of summary?.entries ?? []) {
			added += e.additions ?? 0;
			removed += e.deletions ?? 0;
		}
		return { added, removed };
	}, [summary]);

	// Branches: current first, then the rest of the locals, then remotes — so the
	// active branch is always visible without scrolling, mirroring `git branch`.
	const sortedBranches = useMemo(() => {
		const locals = branches.filter((b) => !b.is_remote);
		const remotes = branches.filter((b) => b.is_remote);
		const rank = (b: GitBranchEntry) => (b.is_current ? 0 : 1);
		locals.sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
		remotes.sort((a, b) => a.name.localeCompare(b.name));
		return [...locals, ...remotes];
	}, [branches]);

	// Branches matching the search box (case-insensitive substring on the name).
	const filteredBranches = useMemo(() => {
		const q = branchQuery.trim().toLowerCase();
		if (!q) return sortedBranches;
		return sortedBranches.filter((b) => b.name.toLowerCase().includes(q));
	}, [sortedBranches, branchQuery]);

	// Hand branch switching to the agent: prefill the composer with a prompt so
	// the action runs through the agent (logged, conflict-aware) rather than a
	// silent UI checkout the agent wouldnt know about.
	const switchInChat = useCallback((name: string) => {
		prefillComposer(cwd, `Switch to the ${name} branch.`);
		setBranchMenuOpen(false);
		setBranchQuery("");
	}, [cwd]);

	// Close the branch menu on outside click.
	useEffect(() => {
		if (!branchMenuOpen) return;
		const onDown = (e: MouseEvent) => {
			if (branchMenuRef.current && !branchMenuRef.current.contains(e.target as Node)) {
				setBranchMenuOpen(false);
			}
		};
		document.addEventListener("mousedown", onDown);
		return () => document.removeEventListener("mousedown", onDown);
	}, [branchMenuOpen]);

	const toggleGroup = useCallback((key: string) => {
		setCollapsed((prev) => {
			const next = new Set(prev);
			if (next.has(key)) next.delete(key);
			else next.add(key);
			return next;
		});
	}, []);

	const clean = !!summary && summary.entries.length === 0;
	const currentWorktree = useMemo(
		() => worktrees.find((w) => samePath(w.path, cwd)),
		[worktrees, cwd],
	);

	return (
		<div className="flex h-full flex-col">
			{/* Branch bar */}
			<div className="flex shrink-0 items-center gap-1.5 border-b border-border px-3 py-2">
				{currentWorktree && !currentWorktree.isMain ? (
					<GitFork className="h-3.5 w-3.5 shrink-0 text-accent" />
				) : (
					<GitBranch className="h-3.5 w-3.5 shrink-0 text-accent" />
				)}
				<div className="relative">
					<button
						type="button"
						disabled={branches.length === 0}
						onClick={() => setBranchMenuOpen((v) => !v)}
						className={cn(
							"flex min-w-0 items-center gap-1 rounded px-1 py-0.5 font-mono text-xs text-fg transition-colors",
							branches.length > 0 && "hover:bg-surface-2",
							branches.length > 0 && branchMenuOpen && "bg-surface-2",
						)}
						title={branches.length > 0 ? t("git.branchesMenu") : summary?.branch || undefined}
					>
						<span className="min-w-0 truncate">{summary?.branch || t("git.detached")}</span>
						{branches.length > 0 && (
							<ChevronDown className={cn("h-3 w-3 shrink-0 text-muted transition-transform", branchMenuOpen && "rotate-180")} />
						)}
					</button>
					{/* Read-only branch picker, anchored right under the branch name. */}
					{branchMenuOpen && (
						<BranchMenu
							ref={branchMenuRef}
							branches={filteredBranches}
							total={branches.length}
							query={branchQuery}
							onQuery={setBranchQuery}
							onSwitch={switchInChat}
							error={branchesError}
						/>
					)}
				</div>
				{summary?.ahead ? (
					<span className="flex shrink-0 items-center gap-0.5 font-mono text-[10px] text-accent" title={t("git.ahead")}>
						<ArrowUp className="h-3 w-3" />
						{summary.ahead}
					</span>
				) : null}
				{summary?.behind ? (
					<span className="flex shrink-0 items-center gap-0.5 font-mono text-[10px] text-warning" title={t("git.behind")}>
						<ArrowDown className="h-3 w-3" />
						{summary.behind}
					</span>
				) : null}
				{summary?.upstream && (
					<span className="min-w-0 flex-1 truncate font-mono text-[10px] text-muted" title={summary.upstream}>
						{summary.upstream}
					</span>
				)}
				<div className="ml-auto flex shrink-0 items-center gap-1.5">
					<DiffStatBadge added={totals.added} removed={totals.removed} />
					{summary?.is_repo && (
						<IconButton
							onClick={() => {
								window.dispatchEvent(new CustomEvent("pizza:new-worktree", { detail: { repoCwd: cwd } }));
							}}
							title={t("git.newWorktree")}
						>
							<Plus className="h-3.5 w-3.5" />
						</IconButton>
					)}
					<IconButton onClick={() => void refresh()} disabled={refreshing} title={t("git.refresh")}>
						<RefreshCw className={cn("h-3.5 w-3.5", refreshing && "animate-spin")} />
					</IconButton>
				</div>
			</div>

			{/* Filter bar + quick AI review/commit helpers */}
			<div className="flex shrink-0 items-center gap-1.5 border-b border-border px-2.5 py-1.5">
				<div className="relative flex-1">
					<Search className="pointer-events-none absolute left-2 top-1/2 h-3 w-3 -translate-y-1/2 text-muted" />
					<input
						ref={filterInputRef}
						value={filterQuery}
						onChange={(e) => setFilterQuery(e.target.value)}
						onKeyDown={(e) => {
							if (e.key === "Escape" && filterQuery) {
								e.preventDefault();
								setFilterQuery("");
							}
						}}
						placeholder={t("git.filterPlaceholder")}
						className="h-6 w-full rounded-md border border-border bg-bg pl-6 pr-5 font-mono text-[11px] text-fg placeholder:text-muted focus:border-accent focus:outline-none"
					/>
					{filterQuery && (
						<button
							type="button"
							onClick={() => {
								setFilterQuery("");
								filterInputRef.current?.focus();
							}}
							aria-label={t("git.clearFilter")}
							className="absolute right-1 top-1/2 flex h-4 w-4 -translate-y-1/2 items-center justify-center rounded text-muted hover:bg-surface-2 hover:text-fg"
						>
							<X className="h-3 w-3" />
						</button>
					)}
				</div>
				{!clean && summary && summary.entries.length > 0 && (
					<div className="flex shrink-0 items-center gap-1">
						<button
							type="button"
							onClick={() => prefillComposer(cwd, t("git.askReviewPrompt"))}
							title={t("git.askReviewTitle")}
							className="inline-flex h-6 items-center gap-1 rounded-md border border-border bg-surface-2/60 px-2 text-[11px] font-medium text-fg transition-colors hover:border-accent/40 hover:text-accent"
						>
							<Sparkles className="h-3 w-3 text-accent" />
							<span>{t("git.askReview")}</span>
						</button>
						<button
							type="button"
							onClick={() => prefillComposer(cwd, t("git.askCommitPrompt"))}
							title={t("git.askCommitTitle")}
							className="inline-flex h-6 items-center gap-1 rounded-md border border-border bg-surface-2/60 px-2 text-[11px] font-medium text-fg transition-colors hover:border-accent/40 hover:text-accent"
						>
							<GitCommitHorizontal className="h-3 w-3 text-muted" />
							<span>{t("git.askCommit")}</span>
						</button>
					</div>
				)}
			</div>

			{/* HEAD commit */}
			{summary?.head && (
				<div className="flex shrink-0 items-center gap-1.5 border-b border-border bg-surface-2/40 px-3 py-1.5 font-mono text-[10px] text-muted">
					<GitCommitHorizontal className="h-3 w-3 shrink-0" />
					<button
						type="button"
						onClick={() => copyCommitHash(summary.head)}
						className="shrink-0 rounded px-1 py-px text-fg transition-colors hover:bg-surface-2 hover:text-accent"
						title={copiedHash ? t("common.copied") : t("git.copyHash")}
					>
						{copiedHash ? "✓" : summary.head}
					</button>
					<span className="min-w-0 flex-1 truncate" title={summary.head_subject}>{summary.head_subject}</span>
				</div>
			)}

			{error && <div className="px-3 pt-2"><ErrorBanner message={error} /></div>}

			{/* Status list + Commits */}
			<div className="min-h-0 flex-1 overflow-y-auto">
				{loading ? (
					<div className="flex h-full items-center justify-center"><Spinner /></div>
				) : (
					<>
						{clean ? (
							<div className="p-4">
								<EmptyState title={t("git.cleanTitle")} description={t("git.cleanDescription")} />
							</div>
						) : groups.length === 0 && filteredCommits.length === 0 && normalizedFilter ? (
							<div className="p-4">
								<EmptyState
									title={t("git.noFilterMatch")}
									action={
										<Button tone="neutral" size="sm" onClick={() => setFilterQuery("")}>
											{t("git.clearFilter")}
										</Button>
									}
								/>
							</div>
						) : (
							groups.map((group) => (
								<StatusGroup
									key={group.key}
									label={group.label}
									count={group.entries.length}
									entries={group.entries}
									collapsed={collapsed.has(group.key) && !normalizedFilter}
									onToggle={() => toggleGroup(group.key)}
									selection={selection?.kind === "file" ? selection : null}
									mode={group.mode}
									onSelect={(path) => void openDiff(path, group.mode)}
									onReferenceInChat={referenceFileInChat}
									onOpenInEditor={!remoteWorkspace ? (path) => void openInEditor(cwd, path).catch(() => {}) : undefined}
									onDragStart={startFileDrag}
								/>
							))
						)}

						{/* Sibling worktrees for this repo — click any to switch (auto-importing external worktrees). */}
						{worktrees.length > 1 && (
							<div className="border-t border-border/60">
								<button
									type="button"
									onClick={() => toggleGroup("worktrees")}
									className="flex w-full items-center gap-1.5 px-3 py-1.5 text-left text-[11px] font-medium text-muted transition-colors hover:bg-surface-2/60 hover:text-fg"
								>
									{collapsed.has("worktrees") ? (
										<ChevronRight className="h-3 w-3 shrink-0" />
									) : (
										<ChevronDown className="h-3 w-3 shrink-0" />
									)}
									<GitFork className="h-3 w-3 shrink-0" />
									<span>{t("git.worktrees")}</span>
									<span className="ml-auto font-mono text-[10px] tabular-nums text-muted/70">
										{worktrees.length}
									</span>
								</button>
								{!collapsed.has("worktrees") && (
									<div className="pb-1.5">
										{worktrees.map((wt) => {
											const isCurrent = samePath(wt.path, cwd);
											const missing = Boolean(wt.prunable || wt.exists === false);
											const label = wt.branch || (wt.detached ? wt.head.slice(0, 7) : wt.path.split(/[\\/]/).pop() || wt.path);
											return (
												<button
													key={wt.path}
													type="button"
													disabled={isCurrent || missing}
													onClick={() => requestWorkspaceSelect(wt.path, { fromWorkspace: cwd, allowOpen: true })}
													title={
														missing
															? t("layout.staleWorkspaceTitle", { cwd: wt.path })
															: isCurrent
																? wt.path
																: `${wt.path}\n${t("git.worktreeImportHint")}`
													}
													className={cn(
														"flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs transition-colors",
														isCurrent
															? "bg-surface-2/70 font-medium text-fg"
															: missing
																? "cursor-not-allowed text-muted opacity-60"
																: "text-fg/85 hover:bg-surface-2/50",
													)}
												>
													<GitBranch className={cn("h-3 w-3 shrink-0", isCurrent ? "text-accent" : "text-muted")} />
													<span className="min-w-0 flex-1 truncate font-mono text-[11px]">{label}</span>
													{wt.isMain && (
														<span className="shrink-0 rounded bg-surface-2 px-1 py-0.5 text-[9px] text-muted">
															{t("git.worktreeMainBadge")}
														</span>
													)}
													{missing && (
														<span className="shrink-0 rounded bg-warning/15 px-1 py-0.5 text-[9px] text-warning">
															{t("layout.staleWorkspaceBadge")}
														</span>
													)}
													{!missing && wt.dirtyCount > 0 && (
														<span className="shrink-0 font-mono text-[10px] text-warning">
															{wt.dirtyCount}
														</span>
													)}
													{!isCurrent && !missing && (
														<span className="shrink-0 text-[10px] text-accent opacity-80">
															{t("git.worktreeOpenAction")}
														</span>
													)}
												</button>
											);
										})}
									</div>
								)}
							</div>
						)}

						{/* Read-only commit history. Always shown (even when clean) so the
						    user can audit what landed in the repo — but only the latest
						    COMMIT_LIMIT entries; for anything deeper, ask the agent. */}
						{commitsError ? (
							<div className="px-2 pt-2"><ErrorBanner message={commitsError} /></div>
						) : filteredCommits.length > 0 ? (
							<CommitsGroup
								commits={filteredCommits}
								collapsed={collapsed.has("commits") && !normalizedFilter}
								onToggle={() => toggleGroup("commits")}
								selection={selection?.kind === "commit" ? selection : null}
								onSelect={(c) => void openCommit(c.hash, c.short, c.subject)}
							/>
						) : null}
					</>
				)}
			</div>

			{/* Diff pane — docked bottom split by default, one-click expand to wide lightbox modal. */}
			{selection && (() => {
				const diffSurface = (
					<div className="flex h-full min-h-0 flex-col bg-surface">
						<div className="flex shrink-0 items-center gap-1.5 border-b border-border bg-surface-2/40 px-2.5 py-1.5">
							{selection.kind === "file" ? (
								<>
									<span className="min-w-0 truncate font-mono text-[11px] font-medium text-fg" title={selection.path}>
										{selection.path.split("/").pop()}
									</span>
									<span className="min-w-0 flex-1 truncate font-mono text-[10px] text-muted">
										{selection.path.includes("/") ? selection.path.slice(0, selection.path.lastIndexOf("/")) : ""}
									</span>
									<span className="shrink-0 rounded-md bg-surface-2 px-1.5 py-0.5 text-[10px] font-medium text-muted">
										{t(`git.mode.${selection.mode}`)}
									</span>
									<IconButton
										onClick={() => referenceFileInChat(selection.path)}
										title={t("git.referenceInChat")}
									>
										<AtSign className="h-3.5 w-3.5" />
									</IconButton>
									{!remoteWorkspace && (
										<IconButton
											onClick={() => openInEditor(cwd, selection.path).catch((e) => console.error("openInEditor failed:", e))}
											title={t("files.openInEditor")}
										>
											<ExternalLink className="h-3.5 w-3.5" />
										</IconButton>
									)}
								</>
							) : (
								<>
									<GitCommitHorizontal className="h-3.5 w-3.5 shrink-0 text-accent" />
									<button
										type="button"
										onClick={() => copyCommitHash(selection.hash)}
										title={copiedHash ? t("common.copied") : t("git.copyHash")}
										className="shrink-0 rounded px-1 py-px font-mono text-[11px] text-accent hover:bg-surface-2"
									>
										{copiedHash ? "✓" : selection.short}
									</button>
									<span className="min-w-0 flex-1 truncate font-mono text-[10px] text-muted" title={selection.subject}>
										{selection.subject}
									</span>
									<button
										type="button"
										onClick={() => prefillComposer(cwd, t("git.askExplainCommitPrompt", { short: selection.short, subject: selection.subject }))}
										className="inline-flex shrink-0 items-center gap-1 rounded-md bg-surface-2 px-1.5 py-0.5 text-[10px] font-medium text-muted transition-colors hover:text-accent"
									>
										<Sparkles className="h-2.5 w-2.5" />
										<span>{t("git.askExplainCommit")}</span>
									</button>
								</>
							)}
							<IconButton onClick={() => setWrap((v) => !v)} title={t("files.toggleWrap")} active={wrap}>
								<WrapText className="h-3.5 w-3.5" />
							</IconButton>
							<IconButton onClick={copyDiffText} title={copiedDiff ? t("common.copied") : t("common.copy")}>
								{copiedDiff ? <Check className="h-3.5 w-3.5 text-success" /> : <Copy className="h-3.5 w-3.5" />}
							</IconButton>
							<IconButton
								onClick={() => setDiffExpanded((v) => !v)}
								title={diffExpanded ? t("files.dockPreview") : t("git.expandDiff")}
							>
								{diffExpanded ? <Minimize2 className="h-3.5 w-3.5" /> : <Maximize2 className="h-3.5 w-3.5" />}
							</IconButton>
							<IconButton onClick={() => { setSelection(null); setDiff(""); setDiffError(""); setDiffExpanded(false); }} title={t("git.closeDiff")}>
								<X className="h-3.5 w-3.5" />
							</IconButton>
						</div>
						<div className="min-h-0 flex-1">
							{diffLoading ? (
								<div className="flex h-full items-center justify-center bg-bg"><Spinner /></div>
							) : diffError ? (
								<div className="bg-bg p-3"><ErrorBanner message={diffError} /></div>
							) : diff ? (
								<DiffViewer text={diff} wrap={wrap} />
							) : (
								<div className="h-full bg-bg p-3 font-mono text-[11px] text-muted">{t("git.noDiff")}</div>
							)}
						</div>
					</div>
				);

				if (diffExpanded) {
					return createPortal(
						<div
							className={cn("fixed inset-0 flex items-center justify-center bg-black/55 p-6 backdrop-blur-[2px]", Z.modal)}
							onClick={() => setDiffExpanded(false)}
						>
							<div
								className="flex h-[84vh] w-[86vw] max-w-6xl flex-col overflow-hidden rounded-xl border border-border bg-surface shadow-2xl"
								onClick={(e) => e.stopPropagation()}
							>
								{diffSurface}
							</div>
						</div>,
						document.body,
					);
				}

				return (
					<>
						<ResizeHandle
							orientation="horizontal"
							invert
							getSize={() => diffHeight}
							onResize={clampDiff}
							className="border-t border-border"
						/>
						<div className="flex shrink-0 flex-col" style={{ height: diffHeight }}>
							{diffSurface}
						</div>
					</>
				);
			})()}
		</div>
	);
}

/** Compact "+N −M" badge; renders nothing when there is no change to show. */
function DiffStatBadge({ added, removed }: { added: number; removed: number }) {
	if (added === 0 && removed === 0) return null;
	return (
		<span className="flex shrink-0 items-center gap-1 font-mono text-[10px]">
			{added > 0 && <span className="text-success">+{added}</span>}
			{removed > 0 && <span className="text-danger">−{removed}</span>}
		</span>
	);
}

function StatusGroup({
	label,
	count,
	entries,
	collapsed,
	onToggle,
	selection,
	mode,
	onSelect,
	onReferenceInChat,
	onOpenInEditor,
	onDragStart,
}: {
	label: string;
	count: number;
	entries: GitStatusEntry[];
	collapsed: boolean;
	onToggle: () => void;
	selection: { path: string; mode: GitDiffMode } | null;
	mode: GitDiffMode;
	onSelect: (path: string) => void;
	onReferenceInChat: (path: string) => void;
	onOpenInEditor?: (path: string) => void;
	onDragStart: (e: React.DragEvent, path: string) => void;
}) {
	return (
		<div>
			{/* Sticky group header so the section stays identifiable while scrolling. */}
			<button
				onClick={onToggle}
				className="sticky top-0 z-10 flex w-full items-center gap-1 bg-surface px-2 py-1 text-left text-[11px] font-medium text-muted transition-colors hover:text-fg"
			>
				{collapsed ? <ChevronRight className="h-3 w-3" /> : <ChevronDown className="h-3 w-3" />}
				<span>{label}</span>
				<span className="rounded bg-surface-2 px-1 text-[9px] normal-case">{count}</span>
			</button>
			{!collapsed && (
				<ul>
					{entries.map((e) => (
						<StatusRow
							key={`${mode}-${e.path}`}
							entry={e}
							selected={selection?.path === e.path && selection.mode === mode}
							onSelect={() => onSelect(e.path)}
							onReferenceInChat={() => onReferenceInChat(e.path)}
							onOpenInEditor={onOpenInEditor ? () => onOpenInEditor(e.path) : undefined}
							onDragStart={(ev) => onDragStart(ev, e.path)}
						/>
					))}
				</ul>
			)}
		</div>
	);
}

function StatusRow({
	entry,
	selected,
	onSelect,
	onReferenceInChat,
	onOpenInEditor,
	onDragStart,
}: {
	entry: GitStatusEntry;
	selected: boolean;
	onSelect: () => void;
	onReferenceInChat: () => void;
	onOpenInEditor?: () => void;
	onDragStart: (e: React.DragEvent) => void;
}) {
	const { t } = useTranslation();
	const { Icon, color, code } = describeStatus(entry.xy);
	const dir = entry.path.includes("/") ? entry.path.slice(0, entry.path.lastIndexOf("/")) : "";
	const name = entry.path.split("/").pop() ?? entry.path;
	return (
		<li
			draggable
			onDragStart={onDragStart}
			onDragEnd={clearWorkspaceFileDragData}
			onClick={onSelect}
			className={cn(
				"group flex cursor-pointer items-center gap-1.5 px-2 py-1 font-mono text-xs transition-colors hover:bg-surface-2",
				selected && "bg-accent/10",
			)}
			title={entry.orig_path ? `${entry.orig_path} → ${entry.path}` : `${entry.path}\n${t("files.dragHint")}`}
		>
			<Icon className={cn("h-3.5 w-3.5 shrink-0", color)} />
			{/* Filename gets priority; the directory is de-emphasised and is the
			    first thing to be truncated in a narrow dock (full path in title). */}
			<span className="shrink-0 text-fg">{name}</span>
			<span className="min-w-0 flex-1 truncate text-[10px] text-muted">{dir}</span>
			<div className="flex shrink-0 items-center gap-1 group-hover:hidden">
				<DiffStatBadge added={entry.additions ?? 0} removed={entry.deletions ?? 0} />
				<span className={cn("w-4 shrink-0 text-right text-[10px]", color)}>{code}</span>
			</div>
			<div className="hidden shrink-0 items-center gap-0.5 group-hover:flex">
				<button
					type="button"
					onClick={(e) => {
						e.stopPropagation();
						onReferenceInChat();
					}}
					title={t("git.referenceInChat")}
					className="flex h-5 w-5 items-center justify-center rounded text-muted transition-colors hover:bg-surface hover:text-accent"
				>
					<AtSign className="h-3 w-3" />
				</button>
				{onOpenInEditor && (
					<button
						type="button"
						onClick={(e) => {
							e.stopPropagation();
							onOpenInEditor();
						}}
						title={t("files.openInEditor")}
						className="flex h-5 w-5 items-center justify-center rounded text-muted transition-colors hover:bg-surface hover:text-fg"
					>
						<ExternalLink className="h-3 w-3" />
					</button>
				)}
			</div>
		</li>
	);
}

/**
 * Map a porcelain status code to an icon, color and single-letter label.
 * The letter is shown alongside the icon so status is never conveyed by
 * color alone.
 */
function describeStatus(xy: string): { Icon: typeof FilePen; color: string; code: string } {
	if (xy === "??") return { Icon: FileQuestion, color: "text-muted", code: "U" };
	// The interesting code is whichever of X/Y is not a space.
	const code = xy[0] !== " " ? xy[0]! : xy[1]!;
	switch (code) {
		case "A": return { Icon: FilePlus, color: "text-success", code: "A" };
		case "D": return { Icon: FileMinus, color: "text-danger", code: "D" };
		case "R": return { Icon: FileSymlink, color: "text-accent", code: "R" };
		case "C": return { Icon: FileSymlink, color: "text-accent", code: "C" };
		case "U": return { Icon: FileQuestion, color: "text-warning", code: "!" };
		default: return { Icon: FilePen, color: "text-warning", code: "M" };
	}
}

/** Read-only, collapsible commit history section. */
function CommitsGroup({
	commits,
	collapsed,
	onToggle,
	selection,
	onSelect,
}: {
	commits: GitLogEntry[];
	collapsed: boolean;
	onToggle: () => void;
	selection: { hash: string } | null;
	onSelect: (c: GitLogEntry) => void;
}) {
	const { t } = useTranslation();
	return (
		<div>
			<button
				onClick={onToggle}
				className="sticky top-0 z-10 flex w-full items-center gap-1 bg-surface px-2 py-1 text-left text-[11px] font-medium text-muted transition-colors hover:text-fg"
			>
				{collapsed ? <ChevronRight className="h-3 w-3" /> : <ChevronDown className="h-3 w-3" />}
				<span>{t("git.commits")}</span>
				<span className="rounded bg-surface-2 px-1 text-[9px] normal-case">{commits.length}</span>
			</button>
			{!collapsed && (
				<ul>
					{commits.map((c) => (
						<CommitRow
							key={c.hash}
							entry={c}
							selected={selection?.hash === c.hash}
							onSelect={() => onSelect(c)}
						/>
					))}
				</ul>
			)}
		</div>
	);
}

function CommitRow({
	entry,
	selected,
	onSelect,
}: {
	entry: GitLogEntry;
	selected: boolean;
	onSelect: () => void;
}) {
	// ISO date → "YYYY-MM-DD" for a compact, locale-stable timestamp.
	const date = entry.date.slice(0, 10);
	return (
		<li
			onClick={onSelect}
			className={cn(
				"flex cursor-pointer flex-col gap-0.5 px-2 py-1 font-mono text-xs transition-colors hover:bg-surface-2",
				selected && "bg-accent/10",
			)}
			title={`${entry.short} · ${entry.author} · ${entry.date}\n${entry.subject}`}
		>
			<div className="flex items-center gap-1.5">
				<GitCommitHorizontal className="h-3 w-3 shrink-0 text-muted" />
				<span className="shrink-0 text-accent">{entry.short}</span>
				<span className="min-w-0 flex-1 truncate text-fg">{entry.subject}</span>
				{entry.refs && (
					<span className="max-w-[40%] shrink-0 truncate rounded bg-surface-2 px-1 text-[9px] text-muted" title={entry.refs}>
						{entry.refs}
					</span>
				)}
			</div>
			<div className="flex items-center gap-1.5 pl-[18px] text-[10px] text-muted">
				<span className="min-w-0 flex-1 truncate">{entry.author}</span>
				<span className="shrink-0">{date}</span>
			</div>
		</li>
	);
}


/**
 * Read-only branch picker shown as a popover under the Git tab's branch bar.
 * Lists local + remote branches behind a search box; each row offers to switch
 * to that branch *in chat* (the agent runs the checkout so it is logged and
 * conflict-aware) rather than performing a silent UI checkout.
 *
 * Anchored absolutely under the branch bar; the parent passes a ref so it can
 * close on outside click.
 */
const BranchMenu = forwardRef<HTMLDivElement, {
	branches: GitBranchEntry[];
	/** Total branch count before filtering (for the "N of M" hint). */
	total: number;
	query: string;
	onQuery: (q: string) => void;
	onSwitch: (name: string) => void;
	error?: string;
}>(function BranchMenu({ branches, total, query, onQuery, onSwitch, error }, ref) {
	const { t } = useTranslation();
	return (
		<div
			ref={ref}
			className={cn("absolute left-0 top-full flex w-64 max-h-72 flex-col overflow-hidden rounded-md border border-border bg-surface shadow-lg", Z.menu)}
		>
			{/* Search box */}
			<div className="flex shrink-0 items-center gap-1.5 border-b border-border px-2 py-1.5">
				<Search className="h-3.5 w-3.5 shrink-0 text-muted" />
				<input
					autoFocus
					value={query}
					onChange={(e) => onQuery(e.target.value)}
					placeholder={t("git.branchSearch")}
					className="min-w-0 flex-1 bg-transparent font-mono text-xs text-fg outline-none placeholder:text-muted/60"
				/>
				{query && (
					<span className="shrink-0 font-mono text-[10px] text-muted">
						{branches.length}/{total}
					</span>
				)}
			</div>
			{/* List */}
			<div className="min-h-0 flex-1 overflow-y-auto">
				{error ? (
					<div className="px-2 py-2"><ErrorBanner message={error} /></div>
				) : branches.length === 0 ? (
					<div className="px-2 py-3 font-mono text-[11px] text-muted">{t("git.branchNoMatch")}</div>
				) : (
					<ul>
						{branches.map((b) => {
							const Icon = b.is_remote ? Cloud : GitBranch;
							return (
								<li
									key={`${b.is_remote ? "r" : "l"}-${b.name}`}
									className="flex items-center gap-1.5 px-2 py-1 font-mono text-xs hover:bg-surface-2"
									title={b.upstream ? `${t("git.branchesTracks")}: ${b.upstream}` : b.name}
								>
									{b.is_current ? (
										<Check className="h-3.5 w-3.5 shrink-0 text-accent" />
									) : (
										<Icon className={cn("h-3.5 w-3.5 shrink-0", b.is_remote ? "text-muted/60" : "text-muted")} />
									)}
									<span className={cn("min-w-0 flex-1 truncate", b.is_current ? "text-accent" : b.is_remote ? "text-muted" : "text-fg")}>
										{b.name}
									</span>
									{b.is_current && (
										<span className="shrink-0 rounded-md bg-surface-2 px-1.5 py-0.5 text-[10px] font-medium text-accent">HEAD</span>
									)}
									{/* The only write affordance: hand it to the agent via chat. */}
									<button
										type="button"
										disabled={b.is_current}
										onClick={() => onSwitch(b.name)}
										className="flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[10px] text-muted transition-colors hover:bg-accent/10 hover:text-accent disabled:opacity-40 disabled:hover:bg-transparent disabled:hover:text-muted"
										title={b.is_current ? t("git.currentBranch") : t("git.switchInChat")}
									>
										<CornerDownLeft className="h-3 w-3" />
										<span>{t("git.switchInChat")}</span>
									</button>
								</li>
							);
						})}
					</ul>
				)}
			</div>
		</div>
	);
});

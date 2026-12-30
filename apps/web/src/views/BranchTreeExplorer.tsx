import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import {
	Check,
	ChevronDown,
	ChevronRight,
	ChevronsDownUp,
	ChevronsUpDown,
	Clock,
	Copy,
	CornerUpRight,
	Eye,
	GitBranch,
	GitFork,
	LocateFixed,
	LogIn,
	MessageSquare,
	MessageSquarePlus,
	MoreHorizontal,
	Pencil,
	RefreshCw,
	Search,
	X,
} from "lucide-react";
import {
	historyTreeList,
	historyTreeView,
	historyTreeFork,
	historyTreeJump,
	historyTreeSwitch,
	historyTreeRename,
	newSession,
	subscribeEvents,
} from "@/lib/transport";
import type { RpcHistorySessionView, RpcHistoryTreeNode } from "@/lib/types";
import { Button, ContextMenu, EmptyState, ErrorBanner, Spinner, type ContextMenuItem } from "@/components/ui";
import { cn, samePath } from "@/lib/utils";

type ViewMode = "tree" | "recent";
type StatusFilter = "all" | "open" | "forked";

interface ContextMenuState {
	node: RpcHistoryTreeNode;
	x: number;
	y: number;
}

interface DisplayRow {
	node: RpcHistoryTreeNode;
	/** Effective display depth in the rendered tree (0 for recent flat mode). */
	visualDepth: number;
	/** Ancestor guide lines: true when a vertical line continues at that column. */
	guideColumns: boolean[];
	/** Whether this row is the last visible sibling under its parent. */
	isLastSibling: boolean;
	/** True when this node has children in the full (unfiltered) tree. */
	hasChildren: boolean;
	/** True when the collapse toggle is interactive (disabled while filtering auto-expands). */
	canCollapse: boolean;
	/** Whether this node's subtree is currently collapsed. */
	isCollapsed: boolean;
	/** Number of hidden descendants when collapsed. */
	hiddenCount: number;
	/** True when shown only as an ancestor container for a matching descendant. */
	isContextAncestor: boolean;
}

const VIEW_MODE_KEY = "pizza:history-view-mode";
const MAX_VISUAL_INDENT_DEPTH = 6;
const INDENT_STEP_PX = 14;
const PREVIEW_MAX_MESSAGES = 6;

function parsePreviewMessage(line: string): { role: string; text: string } {
	const colonIdx = line.indexOf(": ");
	if (colonIdx > 0 && colonIdx <= 16) {
		return { role: line.slice(0, colonIdx).trim(), text: line.slice(colonIdx + 2) };
	}
	return { role: "message", text: line };
}

function readViewMode(): ViewMode {
	try {
		return localStorage.getItem(VIEW_MODE_KEY) === "recent" ? "recent" : "tree";
	} catch {
		return "tree";
	}
}

function saveViewMode(mode: ViewMode): void {
	try {
		localStorage.setItem(VIEW_MODE_KEY, mode);
	} catch {
		/* ignore */
	}
}

function collapsedStorageKey(workspace?: string | null): string {
	return `pizza:history-collapsed:${workspace || "default"}`;
}

function readCollapsedIds(workspace?: string | null): Set<string> {
	try {
		const raw = localStorage.getItem(collapsedStorageKey(workspace));
		if (raw) {
			const parsed = JSON.parse(raw);
			if (Array.isArray(parsed)) return new Set(parsed.filter((v): v is string => typeof v === "string"));
		}
	} catch {
		/* ignore */
	}
	return new Set();
}

function saveCollapsedIds(workspace: string | null | undefined, ids: Set<string>): void {
	try {
		localStorage.setItem(collapsedStorageKey(workspace), JSON.stringify([...ids]));
	} catch {
		/* ignore */
	}
}

function shortId(id: string): string {
	return id.length > 12 ? id.slice(0, 12) : id;
}

function nodeActivity(node: RpcHistoryTreeNode): number {
	return node.last_activity_at ?? node.created_at;
}

/**
 * The label a user actually recognizes: the explicit branch name, else the
 * sidecar-derived title (cut from the first user message), else the short id.
 */
function nodeLabel(node: RpcHistoryTreeNode, untitled: string, t?: TFunction): string {
	const raw = node.name?.trim() || node.title?.trim() || (node.snippet ? untitled : shortId(node.session_id));
	if (t) {
		if (raw.startsWith("[main_greeting]")) return t("history.labelMainGreeting");
		if (raw.startsWith('<message from="agent:')) return t("history.labelAgentMessage");
	}
	return raw;
}

/** Secondary line: the first user message, hidden when it duplicates the title. */
function nodeSubtitle(node: RpcHistoryTreeNode): string | undefined {
	const snippet = node.snippet?.trim();
	if (!snippet) return undefined;
	const title = (node.name?.trim() || node.title?.trim() || "").replace(/…$/, "");
	if (title && snippet.startsWith(title)) return undefined;
	return snippet;
}

function formatTime(ts: number): string {
	try {
		return new Date(ts).toLocaleString(undefined, {
			month: "short",
			day: "numeric",
			hour: "2-digit",
			minute: "2-digit",
		});
	} catch {
		return "";
	}
}

/** Localized compact recency label ("now", "5m", "3h", "2d"), falling back to date past a week. */
function formatRelative(ts: number, t: TFunction): string {
	const diff = Date.now() - ts;
	if (diff < 60_000) return t("history.timeNow");
	const minutes = Math.floor(diff / 60_000);
	if (minutes < 60) return t("history.timeMinutes", { count: minutes });
	const hours = Math.floor(minutes / 60);
	if (hours < 24) return t("history.timeHours", { count: hours });
	const days = Math.floor(hours / 24);
	if (days < 7) return t("history.timeDays", { count: days });
	return formatTime(ts);
}

type TimeBucket = "today" | "yesterday" | "thisWeek" | "earlier";

function timeBucketFor(ts: number): TimeBucket {
	const now = new Date();
	const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
	const startOfYesterday = startOfToday - 86_400_000;
	const startOfWeek = startOfToday - 6 * 86_400_000;
	if (ts >= startOfToday) return "today";
	if (ts >= startOfYesterday) return "yesterday";
	if (ts >= startOfWeek) return "thisWeek";
	return "earlier";
}

function matchesFilter(node: RpcHistoryTreeNode, filter: StatusFilter): boolean {
	if (filter === "open") return !node.closed;
	if (filter === "forked") return node.child_count > 0 || node.depth > 0;
	return true;
}

/** Build ordered ancestor chain from root -> active node. */
function getAncestorChain(nodes: RpcHistoryTreeNode[], activeNode?: RpcHistoryTreeNode): RpcHistoryTreeNode[] {
	if (!activeNode) return [];
	const byId = new Map(nodes.map((n) => [n.session_id, n]));
	const chain: RpcHistoryTreeNode[] = [];
	const seen = new Set<string>();
	let current: RpcHistoryTreeNode | undefined = activeNode;
	while (current && !seen.has(current.session_id)) {
		seen.add(current.session_id);
		chain.push(current);
		current = current.parent_session_id ? byId.get(current.parent_session_id) : undefined;
	}
	return chain.reverse();
}

/**
 * Compute display rows for either:
 * - "tree": true parent-above-children DFS, siblings sorted by latest activity desc,
 *           with connector guides, collapsible subtrees, and ancestor context when filtering.
 * - "recent": flat list sorted strictly by latest activity desc.
 */
function buildDisplayRows(
	rawNodes: RpcHistoryTreeNode[],
	viewMode: ViewMode,
	statusFilter: StatusFilter,
	hasSearchQuery: boolean,
	collapsedIds: Set<string>,
): DisplayRow[] {
	const byId = new Map(rawNodes.map((n) => [n.session_id, n]));
	const childrenMap = new Map<string, RpcHistoryTreeNode[]>();
	const roots: RpcHistoryTreeNode[] = [];

	for (const node of rawNodes) {
		const parentId = node.parent_session_id;
		if (parentId && byId.has(parentId)) {
			const list = childrenMap.get(parentId) ?? [];
			list.push(node);
			childrenMap.set(parentId, list);
		} else {
			roots.push(node);
		}
	}

	const byActivityDesc = (a: RpcHistoryTreeNode, b: RpcHistoryTreeNode) =>
		nodeActivity(b) - nodeActivity(a) || b.created_at - a.created_at;

	if (viewMode === "recent") {
		return rawNodes
			.filter((n) => matchesFilter(n, statusFilter))
			.sort(byActivityDesc)
			.map((node) => ({
				node,
				visualDepth: 0,
				guideColumns: [],
				isLastSibling: true,
				hasChildren: (childrenMap.get(node.session_id)?.length ?? 0) > 0,
				canCollapse: false,
				isCollapsed: false,
				hiddenCount: 0,
				isContextAncestor: false,
			}));
	}

	const isFiltering = hasSearchQuery || statusFilter !== "all";
	const directMatches = new Set<string>();
	const visibleSet = new Set<string>();

	for (const node of rawNodes) {
		if (matchesFilter(node, statusFilter)) {
			directMatches.add(node.session_id);
			visibleSet.add(node.session_id);
			if (isFiltering) {
				// Include ancestor chain so matching branches keep their tree context.
				let parentId = node.parent_session_id;
				const guard = new Set<string>();
				while (parentId && byId.has(parentId) && !guard.has(parentId)) {
					guard.add(parentId);
					visibleSet.add(parentId);
					parentId = byId.get(parentId)?.parent_session_id;
				}
			}
		}
	}

	// Compute subtree activity so active branches bubble their parent up cleanly.
	const subtreeMaxActivity = new Map<string, number>();
	const computeSubtreeActivity = (id: string, visiting: Set<string>): number => {
		const cached = subtreeMaxActivity.get(id);
		if (cached !== undefined) return cached;
		const node = byId.get(id);
		if (!node || visiting.has(id)) return 0;
		visiting.add(id);
		let max = nodeActivity(node);
		for (const child of childrenMap.get(id) ?? []) {
			if (!visibleSet.has(child.session_id)) continue;
			max = Math.max(max, computeSubtreeActivity(child.session_id, visiting));
		}
		visiting.delete(id);
		subtreeMaxActivity.set(id, max);
		return max;
	};

	const countDescendants = (id: string, visiting: Set<string>): number => {
		if (visiting.has(id)) return 0;
		visiting.add(id);
		let total = 0;
		for (const child of childrenMap.get(id) ?? []) {
			if (!visibleSet.has(child.session_id)) continue;
			total += 1 + countDescendants(child.session_id, visiting);
		}
		visiting.delete(id);
		return total;
	};

	const sortBySubtreeActivity = (a: RpcHistoryTreeNode, b: RpcHistoryTreeNode) =>
		computeSubtreeActivity(b.session_id, new Set()) - computeSubtreeActivity(a.session_id, new Set()) ||
		byActivityDesc(a, b);

	const rows: DisplayRow[] = [];
	const visit = (
		node: RpcHistoryTreeNode,
		depth: number,
		guideColumns: boolean[],
		isLastSibling: boolean,
	) => {
		const visibleChildren = (childrenMap.get(node.session_id) ?? [])
			.filter((c) => visibleSet.has(c.session_id))
			.sort(sortBySubtreeActivity);
		const hasChildren = visibleChildren.length > 0;
		const isCollapsed = !isFiltering && hasChildren && collapsedIds.has(node.session_id);
		const hiddenCount = isCollapsed ? countDescendants(node.session_id, new Set()) : 0;

		rows.push({
			node,
			visualDepth: depth,
			guideColumns,
			isLastSibling,
			hasChildren,
			canCollapse: !isFiltering && hasChildren,
			isCollapsed,
			hiddenCount,
			isContextAncestor: isFiltering && !directMatches.has(node.session_id),
		});

		if (!isCollapsed && visibleChildren.length > 0) {
			const nextGuides = depth === 0 ? [] : [...guideColumns, !isLastSibling];
			visibleChildren.forEach((child, index) => {
				visit(child, depth + 1, nextGuides, index === visibleChildren.length - 1);
			});
		}
	};

	const visibleRoots = roots.filter((r) => visibleSet.has(r.session_id)).sort(sortBySubtreeActivity);
	visibleRoots.forEach((root, index) => {
		visit(root, 0, [], index === visibleRoots.length - 1);
	});

	return rows;
}

/**
 * Branch Tree Explorer — git-graph style visualization of the session tree
 * for the active workspace. Data comes from the sidecar `history_tree` RPC.
 */
export default function BranchTreeExplorer({ workspace }: { workspace?: string | null }) {
	const { t } = useTranslation();
	const [nodes, setNodes] = useState<RpcHistoryTreeNode[]>([]);
	const [loading, setLoading] = useState(true);
	const [refreshing, setRefreshing] = useState(false);
	const [error, setError] = useState("");
	const [query, setQuery] = useState("");
	const [viewMode, setViewMode] = useState<ViewMode>(readViewMode);
	const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
	const [collapsedIds, setCollapsedIds] = useState<Set<string>>(() => readCollapsedIds(workspace));
	const [focusedId, setFocusedId] = useState<string | null>(null);
	const [switchingId, setSwitchingId] = useState<string | null>(null);
	const [streamingIds, setStreamingIds] = useState<Set<string>>(() => new Set());
	const [menu, setMenu] = useState<ContextMenuState | null>(null);
	const [renamingId, setRenamingId] = useState<string | null>(null);
	const [renameDraft, setRenameDraft] = useState("");
	const [copiedId, setCopiedId] = useState<string | null>(null);
	const [previewSessionId, setPreviewSessionId] = useState<string | null>(null);
	const [previewData, setPreviewData] = useState<RpcHistorySessionView | null>(null);
	const [previewLoading, setPreviewLoading] = useState(false);
	const [previewError, setPreviewError] = useState("");
	const [, setClockTick] = useState(0);

	const queryRef = useRef(query);
	queryRef.current = query;
	const nodesRef = useRef(nodes);
	nodesRef.current = nodes;
	const loadSeqRef = useRef(0);
	const switchSeqRef = useRef(0);
	const previewSeqRef = useRef(0);
	const previewCacheRef = useRef<Map<string, RpcHistorySessionView>>(new Map());
	const skipNextSearchEffectRef = useRef(true);
	const searchInputRef = useRef<HTMLInputElement>(null);
	const renameInputRef = useRef<HTMLInputElement>(null);
	const renameCancelledRef = useRef(false);
	const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

	// Scroll stabilization for background refreshes.
	const listRef = useRef<HTMLDivElement>(null);
	const anchorRef = useRef<{ id: string; offset: number } | null>(null);
	const keepScrollRef = useRef(false);

	// Refresh relative timestamps every 30s.
	useEffect(() => {
		const id = setInterval(() => setClockTick((n) => n + 1), 30_000);
		return () => clearInterval(id);
	}, []);

	useEffect(() => {
		return () => {
			if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
		};
	}, []);

	const captureAnchor = useCallback(() => {
		const el = listRef.current;
		if (!el) return;
		let topRowId: string | undefined;
		let topRowOffset = 0;
		for (const child of Array.from(el.querySelectorAll<HTMLElement>("[data-session-row]"))) {
			if (child.offsetTop + child.offsetHeight > el.scrollTop) {
				topRowId = child.dataset.sessionRow;
				topRowOffset = child.offsetTop - el.scrollTop;
				break;
			}
		}
		anchorRef.current = topRowId ? { id: topRowId, offset: topRowOffset } : null;
	}, []);

	const restoreAnchor = useCallback(() => {
		const el = listRef.current;
		const anchor = anchorRef.current;
		anchorRef.current = null;
		if (!el || !anchor) return;
		const row = el.querySelector<HTMLElement>(`[data-session-row="${anchor.id}"]`);
		if (row) el.scrollTop = Math.max(0, row.offsetTop - anchor.offset);
	}, []);

	const load = useCallback(async (opts?: { query?: string; manualRefresh?: boolean; preserveScroll?: boolean }) => {
		const seq = ++loadSeqRef.current;
		const q = opts?.query !== undefined ? opts.query : queryRef.current;
		if (opts?.manualRefresh) {
			setRefreshing(true);
		}
		if (opts?.manualRefresh || opts?.preserveScroll) {
			previewCacheRef.current.clear();
		}
		if (opts?.preserveScroll) {
			captureAnchor();
			keepScrollRef.current = true;
		}
		try {
			setError("");
			const list = await historyTreeList(q.trim() || undefined);
			if (seq !== loadSeqRef.current) return;
			setNodes(list);
			setStreamingIds(new Set(list.filter((n) => n.is_streaming).map((n) => n.session_id)));
			if (keepScrollRef.current) {
				keepScrollRef.current = false;
				requestAnimationFrame(restoreAnchor);
			}
		} catch (e) {
			if (seq !== loadSeqRef.current) return;
			setError(e instanceof Error ? e.message : String(e));
		} finally {
			if (seq === loadSeqRef.current) {
				setLoading(false);
				setRefreshing(false);
			}
		}
	}, [captureAnchor, restoreAnchor]);

	// Reload on workspace change — avoids duplicate mount fetches.
	useEffect(() => {
		setLoading(true);
		setNodes([]);
		setFocusedId(null);
		setSwitchingId(null);
		setStreamingIds(new Set());
		setRenamingId(null);
		setMenu(null);
		setPreviewSessionId(null);
		setPreviewData(null);
		setPreviewError("");
		previewCacheRef.current.clear();
		setCollapsedIds(readCollapsedIds(workspace));
		skipNextSearchEffectRef.current = true;
		void load({ query: queryRef.current });
	}, [workspace, load]);

	// Debounced search (skipped right after workspace change / mount).
	useEffect(() => {
		if (skipNextSearchEffectRef.current) {
			skipNextSearchEffectRef.current = false;
			return;
		}
		const timer = setTimeout(() => void load({ query }), 200);
		return () => clearTimeout(timer);
	}, [query, load]);

	// Auto-refresh when the session tree changes or turns start/complete,
	// keeping scroll anchored and live streaming badges up to date.
	useEffect(() => {
		let cancelled = false;
		let timer: ReturnType<typeof setTimeout> | null = null;
		const scheduleRefresh = (delayMs = 200) => {
			if (timer) clearTimeout(timer);
			timer = setTimeout(() => {
				if (cancelled) return;
				void load({ preserveScroll: true });
			}, delayMs);
		};
		const unlistenP = subscribeEvents((event) => {
			const typed = event as { type?: string; _cwd?: string; session_id?: string; thread_id?: string };
			if (typed._cwd && workspace && !samePath(typed._cwd, workspace)) return;
			if (
				typed.type === "SESSION_CREATED" ||
				typed.type === "SESSION_FORKED" ||
				typed.type === "SESSION_JUMPED"
			) {
				scheduleRefresh(150);
			} else if (typed.type === "AGENT_TURN_START" || typed.type === "AGENT_TURN_COMPLETED") {
				const isStart = typed.type === "AGENT_TURN_START";
				if (typed.session_id || typed.thread_id) {
					const matched = nodesRef.current.filter(
						(n) =>
							(typed.session_id && n.session_id === typed.session_id) ||
							(!typed.session_id && typed.thread_id && n.thread_id === typed.thread_id && !n.closed),
					);
					if (matched.length > 0) {
						setStreamingIds((prev) => {
							const next = new Set(prev);
							for (const m of matched) {
								if (isStart) next.add(m.session_id);
								else next.delete(m.session_id);
							}
							return next;
						});
					}
				}
				// Refresh tree metadata so derived titles, message counts, and
				// continuation-mapped streaming states stay accurate.
				scheduleRefresh(isStart ? 300 : 250);
			}
		});
		return () => {
			cancelled = true;
			if (timer) clearTimeout(timer);
			unlistenP.then((fn) => fn()).catch(() => {});
		};
	}, [workspace, load]);

	// Ensure ancestors of the active session stay expanded so the current position is visible.
	const activeNode = useMemo(() => nodes.find((n) => n.is_active), [nodes]);
	const ancestorChain = useMemo(() => getAncestorChain(nodes, activeNode), [nodes, activeNode]);
	useEffect(() => {
		if (ancestorChain.length <= 1) return;
		setCollapsedIds((prev) => {
			let changed = false;
			const next = new Set(prev);
			for (let i = 0; i < ancestorChain.length - 1; i++) {
				if (next.delete(ancestorChain[i].session_id)) changed = true;
			}
			if (changed) {
				saveCollapsedIds(workspace, next);
				return next;
			}
			return prev;
		});
	}, [ancestorChain, workspace]);

	// Dismiss context menu on outside click / escape (ContextMenu itself does not bind window listeners).
	useEffect(() => {
		if (!menu) return;
		const onDown = () => setMenu(null);
		const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setMenu(null); };
		window.addEventListener("mousedown", onDown);
		window.addEventListener("keydown", onKey);
		return () => {
			window.removeEventListener("mousedown", onDown);
			window.removeEventListener("keydown", onKey);
		};
	}, [menu]);

	// Focus & select inline rename input reliably after commit.
	useEffect(() => {
		if (!renamingId) return;
		const id = requestAnimationFrame(() => {
			renameInputRef.current?.focus();
			renameInputRef.current?.select();
		});
		return () => cancelAnimationFrame(id);
	}, [renamingId]);

	const toggleViewMode = useCallback((next: ViewMode) => {
		setViewMode(next);
		saveViewMode(next);
	}, []);

	const toggleCollapse = useCallback((sessionId: string) => {
		setCollapsedIds((prev) => {
			const next = new Set(prev);
			if (next.has(sessionId)) next.delete(sessionId);
			else next.add(sessionId);
			saveCollapsedIds(workspace, next);
			return next;
		});
	}, [workspace]);

	const switchToNode = useCallback(async (node: RpcHistoryTreeNode, reason: string) => {
		setMenu(null);
		setError("");
		setFocusedId(node.session_id);
		if (node.is_active) return;
		const seq = ++switchSeqRef.current;
		setSwitchingId(node.session_id);
		try {
			const result = await historyTreeSwitch(node.session_id, reason);
			if (seq !== switchSeqRef.current) return;
			setFocusedId(result.session_id);
			setNodes((prev) => prev.map((n) => ({ ...n, is_active: n.session_id === node.session_id || n.session_id === result.session_id })));
			await load({ preserveScroll: true });
		} catch (e) {
			if (seq === switchSeqRef.current) {
				setError(e instanceof Error ? e.message : String(e));
			}
		} finally {
			if (seq === switchSeqRef.current) {
				setSwitchingId(null);
			}
		}
	}, [load]);

	const onFork = useCallback(async (node: RpcHistoryTreeNode) => {
		setMenu(null);
		setError("");
		const seq = ++switchSeqRef.current;
		setSwitchingId(node.session_id);
		try {
			const result = await historyTreeFork(node.session_id);
			if (seq !== switchSeqRef.current) return;
			setFocusedId(result.session_id);
			await load({ preserveScroll: true });
		} catch (e) {
			if (seq === switchSeqRef.current) {
				setError(e instanceof Error ? e.message : String(e));
			}
		} finally {
			if (seq === switchSeqRef.current) {
				setSwitchingId(null);
			}
		}
	}, [load]);

	const onJump = useCallback(async (node: RpcHistoryTreeNode) => {
		setMenu(null);
		setError("");
		const seq = ++switchSeqRef.current;
		setSwitchingId(node.session_id);
		try {
			const result = await historyTreeJump(node.session_id);
			if (seq !== switchSeqRef.current) return;
			setFocusedId(result.session_id);
			await load({ preserveScroll: true });
		} catch (e) {
			if (seq === switchSeqRef.current) {
				setError(e instanceof Error ? e.message : String(e));
			}
		} finally {
			if (seq === switchSeqRef.current) {
				setSwitchingId(null);
			}
		}
	}, [load]);

	const startRename = useCallback((node: RpcHistoryTreeNode) => {
		renameCancelledRef.current = false;
		setMenu(null);
		setRenamingId(node.session_id);
		setRenameDraft(node.name?.trim() || node.title?.trim() || "");
	}, []);

	const commitRename = useCallback(async (node: RpcHistoryTreeNode) => {
		if (renameCancelledRef.current) {
			renameCancelledRef.current = false;
			setRenamingId(null);
			return;
		}
		const trimmed = renameDraft.trim();
		const previous = node.name?.trim() || "";
		setRenamingId(null);
		if (trimmed === previous) return;
		try {
			await historyTreeRename(node.session_id, trimmed);
			await load({ preserveScroll: true });
		} catch (e) {
			setError(e instanceof Error ? e.message : String(e));
		}
	}, [load, renameDraft]);

	const copySessionId = useCallback(async (sessionId: string) => {
		setMenu(null);
		try {
			await navigator.clipboard?.writeText(sessionId);
			setCopiedId(sessionId);
			if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
			copyTimerRef.current = setTimeout(() => {
				setCopiedId((current) => (current === sessionId ? null : current));
			}, 1500);
		} catch {
			/* ignore */
		}
	}, []);

	const togglePreview = useCallback(async (node: RpcHistoryTreeNode) => {
		setMenu(null);
		const id = node.session_id;
		if (previewSessionId === id) {
			setPreviewSessionId(null);
			setPreviewData(null);
			setPreviewError("");
			return;
		}
		setPreviewSessionId(id);
		setPreviewError("");
		const cached = previewCacheRef.current.get(id);
		if (cached) {
			setPreviewData(cached);
			setPreviewLoading(false);
			return;
		}
		setPreviewData(null);
		setPreviewLoading(true);
		const seq = ++previewSeqRef.current;
		try {
			const view = await historyTreeView(id, PREVIEW_MAX_MESSAGES);
			if (seq !== previewSeqRef.current) return;
			if (view) previewCacheRef.current.set(id, view);
			setPreviewData(view);
		} catch (e) {
			if (seq !== previewSeqRef.current) return;
			setPreviewError(e instanceof Error ? e.message : String(e));
		} finally {
			if (seq === previewSeqRef.current) {
				setPreviewLoading(false);
			}
		}
	}, [previewSessionId]);

	const closePreview = useCallback(() => {
		previewSeqRef.current += 1;
		setPreviewSessionId(null);
		setPreviewData(null);
		setPreviewError("");
		setPreviewLoading(false);
	}, []);

	const previewNode = useMemo(
		() => (previewSessionId ? nodes.find((n) => n.session_id === previewSessionId) ?? null : null),
		[nodes, previewSessionId],
	);

	const hasActiveFilters = query.trim().length > 0 || statusFilter !== "all";
	const displayRows = useMemo(
		() => buildDisplayRows(nodes, viewMode, statusFilter, query.trim().length > 0, collapsedIds),
		[nodes, viewMode, statusFilter, query, collapsedIds],
	);

	const openCount = useMemo(() => nodes.filter((n) => !n.closed).length, [nodes]);
	const forkedCount = useMemo(() => nodes.filter((n) => n.child_count > 0 || n.depth > 0).length, [nodes]);
	const collapsibleIds = useMemo(() => {
		const ids = new Set<string>();
		const byId = new Set(nodes.map((n) => n.session_id));
		for (const n of nodes) {
			if (n.parent_session_id && byId.has(n.parent_session_id)) {
				ids.add(n.parent_session_id);
			}
		}
		return ids;
	}, [nodes]);
	const allCollapsed = collapsibleIds.size > 0 && Array.from(collapsibleIds).every((id) => collapsedIds.has(id));

	const [creatingSession, setCreatingSession] = useState(false);
	const handleNewSession = useCallback(async () => {
		if (creatingSession) return;
		setError("");
		setCreatingSession(true);
		try {
			const createdId = await newSession();
			if (createdId) {
				setFocusedId(createdId);
				await load({ preserveScroll: false });
			}
		} catch (e) {
			setError(e instanceof Error ? e.message : String(e));
		} finally {
			setCreatingSession(false);
		}
	}, [creatingSession, load]);

	const locateActive = useCallback(() => {
		if (!activeNode) return;
		setFocusedId(activeNode.session_id);
		const rowEl = listRef.current?.querySelector<HTMLElement>(`[data-session-row="${activeNode.session_id}"]`);
		rowEl?.scrollIntoView({ behavior: "smooth", block: "center" });
	}, [activeNode]);

	const toggleCollapseAll = useCallback(() => {
		if (allCollapsed) {
			const next = new Set<string>();
			setCollapsedIds(next);
			saveCollapsedIds(workspace, next);
		} else {
			// Keep ancestors of the active session expanded so the active node stays visible.
			const ancestorSet = new Set(ancestorChain.slice(0, -1).map((n) => n.session_id));
			const next = new Set(Array.from(collapsibleIds).filter((id) => !ancestorSet.has(id)));
			setCollapsedIds(next);
			saveCollapsedIds(workspace, next);
		}
	}, [allCollapsed, ancestorChain, collapsibleIds, workspace]);

	const clearAllFilters = useCallback(() => {
		setQuery("");
		setStatusFilter("all");
	}, []);

	// Keyboard navigation inside the tree list (ArrowUp/ArrowDown/Enter).
	const handleListKeyDown = useCallback((event: React.KeyboardEvent<HTMLDivElement>) => {
		if (renamingId || displayRows.length === 0) return;
		if (event.key !== "ArrowDown" && event.key !== "ArrowUp" && event.key !== "Enter") return;
		const target = event.target as HTMLElement | null;
		if (target && ["INPUT", "TEXTAREA"].includes(target.tagName)) return;

		if (event.key === "Enter") {
			const current = displayRows.find((r) => r.node.session_id === focusedId)
				?? displayRows.find((r) => r.node.is_active);
			if (current) {
				event.preventDefault();
				void switchToNode(current.node, "history tree keyboard");
			}
			return;
		}

		event.preventDefault();
		const currentIdx = displayRows.findIndex((r) => r.node.session_id === (focusedId ?? activeNode?.session_id));
		const nextIdx = event.key === "ArrowDown"
			? Math.min(displayRows.length - 1, currentIdx + 1)
			: Math.max(0, currentIdx <= 0 ? 0 : currentIdx - 1);
		const nextId = displayRows[nextIdx]?.node.session_id;
		if (nextId) {
			setFocusedId(nextId);
			const rowEl = listRef.current?.querySelector<HTMLElement>(`[data-session-row="${nextId}"]`);
			rowEl?.scrollIntoView({ block: "nearest" });
		}
	}, [activeNode?.session_id, displayRows, focusedId, renamingId, switchToNode]);

	return (
		<div className="flex h-full flex-col">
			{/* Toolbar */}
			<div className="shrink-0 space-y-2 border-b border-border px-3 py-2">
				<div className="flex items-center gap-1.5">
					<div className="relative flex-1">
						<Search className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted" />
						<input
							ref={searchInputRef}
							value={query}
							onChange={(e) => setQuery(e.target.value)}
							onKeyDown={(e) => {
								if (e.key === "Escape" && query) {
									e.preventDefault();
									setQuery("");
								}
							}}
							placeholder={t("history.search")}
							className="h-7 w-full rounded-md border border-border bg-bg pl-7 pr-6 text-xs text-fg placeholder:text-muted focus:border-accent focus:outline-none"
						/>
						{query && (
							<button
								type="button"
								onClick={() => {
									setQuery("");
									searchInputRef.current?.focus();
								}}
								aria-label={t("history.clearSearch")}
								title={t("history.clearSearch")}
								className="absolute right-1.5 top-1/2 flex h-4 w-4 -translate-y-1/2 items-center justify-center rounded text-muted hover:bg-surface-2 hover:text-fg"
							>
								<X className="h-3 w-3" />
							</button>
						)}
					</div>
					<button
						type="button"
						disabled={creatingSession}
						onClick={() => void handleNewSession()}
						className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted transition-colors hover:bg-surface-2 hover:text-accent disabled:opacity-50"
						title={t("history.newSession")}
						aria-label={t("history.newSession")}
					>
						<MessageSquarePlus className="h-3.5 w-3.5" />
					</button>
					{activeNode && (
						<button
							type="button"
							onClick={locateActive}
							className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted transition-colors hover:bg-surface-2 hover:text-fg"
							title={t("history.locateActive")}
							aria-label={t("history.locateActive")}
						>
							<LocateFixed className="h-3.5 w-3.5" />
						</button>
					)}
					{viewMode === "tree" && collapsibleIds.size > 0 && !hasActiveFilters && (
						<button
							type="button"
							onClick={toggleCollapseAll}
							className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted transition-colors hover:bg-surface-2 hover:text-fg"
							title={allCollapsed ? t("history.expandAll") : t("history.collapseAll")}
							aria-label={allCollapsed ? t("history.expandAll") : t("history.collapseAll")}
						>
							{allCollapsed ? <ChevronsUpDown className="h-3.5 w-3.5" /> : <ChevronsDownUp className="h-3.5 w-3.5" />}
						</button>
					)}
					<button
						type="button"
						disabled={refreshing}
						onClick={() => void load({ manualRefresh: true, preserveScroll: true })}
						className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted transition-colors hover:bg-surface-2 hover:text-fg disabled:opacity-50"
						title={t("history.refresh")}
						aria-label={t("history.refresh")}
					>
						<RefreshCw className={cn("h-3.5 w-3.5", refreshing && "animate-spin")} />
					</button>
				</div>

				{/* Mode toggle + quick filters */}
				<div className="flex items-center justify-between gap-2">
					<div className="inline-flex rounded-md border border-border bg-bg p-0.5 text-[11px]">
						<button
							type="button"
							onClick={() => toggleViewMode("tree")}
							className={cn(
								"inline-flex items-center gap-1 rounded px-1.5 py-0.5 transition-colors",
								viewMode === "tree" ? "bg-surface-2 font-medium text-fg" : "text-muted hover:text-fg",
							)}
						>
							<GitBranch className="h-3 w-3" />
							<span>{t("history.viewTree")}</span>
						</button>
						<button
							type="button"
							onClick={() => toggleViewMode("recent")}
							className={cn(
								"inline-flex items-center gap-1 rounded px-1.5 py-0.5 transition-colors",
								viewMode === "recent" ? "bg-surface-2 font-medium text-fg" : "text-muted hover:text-fg",
							)}
						>
							<Clock className="h-3 w-3" />
							<span>{t("history.viewRecent")}</span>
						</button>
					</div>

					<div className="flex items-center gap-1 text-[11px]">
						{([
							{ id: "all" as const, label: t("history.filterAll"), count: undefined },
							{ id: "open" as const, label: t("history.filterOpen"), count: openCount },
							{ id: "forked" as const, label: t("history.filterForked"), count: forkedCount },
						]).map((item) => (
							<button
								key={item.id}
								type="button"
								onClick={() => setStatusFilter(item.id)}
								className={cn(
									"inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 transition-colors",
									statusFilter === item.id
										? "bg-accent/12 font-medium text-accent"
										: "text-muted hover:bg-surface-2 hover:text-fg",
								)}
							>
								<span>{item.label}</span>
								{item.count !== undefined && item.count > 0 && (
									<span className="font-mono text-[10px] opacity-70">{item.count}</span>
								)}
							</button>
						))}
					</div>
				</div>
			</div>

			{error && <div className="px-3 pt-2"><ErrorBanner message={error} /></div>}

			{/* Tree / List */}
			<div
				ref={listRef}
				tabIndex={0}
				role={viewMode === "tree" ? "tree" : "list"}
				aria-label={t("history.title")}
				onKeyDown={handleListKeyDown}
				className="min-h-0 flex-1 overflow-y-auto py-1 focus:outline-none"
			>
				{loading ? (
					<div className="flex h-full items-center justify-center"><Spinner /></div>
				) : displayRows.length === 0 ? (
					<div className="p-4">
						<EmptyState
							title={hasActiveFilters ? t("history.noMatchTitle") : t("history.emptyTitle")}
							description={hasActiveFilters ? t("history.noMatch") : t("history.emptyDescription")}
							action={
								hasActiveFilters ? (
									<Button tone="neutral" size="sm" onClick={clearAllFilters}>
										{t("history.clearFilters")}
									</Button>
								) : undefined
							}
						/>
					</div>
				) : (
					<ul>
						{displayRows.map((row, idx) => {
							const bucket = viewMode === "recent" ? timeBucketFor(nodeActivity(row.node)) : null;
							const prevBucket = viewMode === "recent" && idx > 0 ? timeBucketFor(nodeActivity(displayRows[idx - 1].node)) : null;
							const showBucketHeader = bucket !== null && bucket !== prevBucket;
							const bucketLabel = bucket === "today"
								? t("history.groupToday")
								: bucket === "yesterday"
									? t("history.groupYesterday")
									: bucket === "thisWeek"
										? t("history.groupThisWeek")
										: t("history.groupEarlier");
							return (
								<div key={row.node.session_id}>
									{showBucketHeader && (
										<li role="presentation" className="sticky top-0 z-10 bg-surface/95 px-3 py-1 text-[10px] font-medium text-muted backdrop-blur-xs">
											{bucketLabel}
										</li>
									)}
									<TreeRow
										row={row}
										viewMode={viewMode}
										selected={focusedId === row.node.session_id && !row.node.is_active}
										isStreaming={streamingIds.has(row.node.session_id)}
										isSwitching={switchingId === row.node.session_id}
										isRenaming={renamingId === row.node.session_id}
										renameDraft={renameDraft}
										renameInputRef={renameInputRef}
										copied={copiedId === row.node.session_id}
										previewing={previewSessionId === row.node.session_id}
										onRenameDraftChange={setRenameDraft}
										onCommitRename={() => void commitRename(row.node)}
										onCancelRename={() => {
											renameCancelledRef.current = true;
											setRenamingId(null);
										}}
										onToggleCollapse={() => toggleCollapse(row.node.session_id)}
										onSelect={() => void switchToNode(row.node, "history tree row click")}
										onPreview={() => void togglePreview(row.node)}
										onFork={() => void onFork(row.node)}
										onOpenMenu={(x, y) => setMenu({ node: row.node, x, y })}
									/>
								</div>
							);
						})}
					</ul>
				)}
			</div>

			{/* Collapsible message preview drawer */}
			{previewNode && (
				<div className="shrink-0 border-t border-border bg-bg/60">
					<div className="flex items-center justify-between gap-2 border-b border-border/60 px-3 py-1.5">
						<div className="flex min-w-0 items-center gap-1.5">
							<Eye className="h-3.5 w-3.5 shrink-0 text-accent" />
							<span className="truncate text-xs font-medium text-fg">
								{nodeLabel(previewNode, t("history.untitled"), t)}
							</span>
							{previewData && (
								<span className="shrink-0 rounded bg-surface-2 px-1.5 py-0.5 font-mono text-[10px] leading-none text-muted">
									{t("history.previewCount", { count: previewData.message_count })}
								</span>
							)}
						</div>
						<div className="flex shrink-0 items-center gap-1">
							<button
								type="button"
								onClick={() => void onFork(previewNode)}
								title={t("history.forkFromHere")}
								className="inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[11px] font-medium text-muted transition-colors hover:bg-surface-2 hover:text-fg"
							>
								<GitFork className="h-3 w-3" />
								<span>{t("history.previewFork")}</span>
							</button>
							{!previewNode.is_active && (
								<button
									type="button"
									onClick={() => void switchToNode(previewNode, "history preview switch")}
									className="rounded px-1.5 py-0.5 text-[11px] font-medium text-accent transition-colors hover:bg-accent/12"
								>
									{t("history.previewSwitch")}
								</button>
							)}
							<button
								type="button"
								onClick={closePreview}
								aria-label={t("history.closePreview")}
								title={t("history.closePreview")}
								className="flex h-5 w-5 items-center justify-center rounded text-muted transition-colors hover:bg-surface-2 hover:text-fg"
							>
								<X className="h-3.5 w-3.5" />
							</button>
						</div>
					</div>
					<div className="max-h-44 overflow-y-auto px-3 py-2">
						{previewLoading ? (
							<div className="flex items-center gap-2 py-3 text-xs text-muted">
								<Spinner />
								<span>{t("history.previewLoading")}</span>
							</div>
						) : previewError ? (
							<p className="py-1 text-xs text-danger">{previewError}</p>
						) : !previewData || previewData.messages.length === 0 ? (
							<p className="py-2 text-xs text-muted">{t("history.previewEmpty")}</p>
						) : (
							<div className="space-y-1.5">
								{previewData.message_count > previewData.messages.length && (
									<div className="font-mono text-[10px] text-muted/80">
										{t("history.previewShowingLatest", { count: previewData.messages.length, total: previewData.message_count })}
									</div>
								)}
								{previewData.messages.map((line, idx) => {
									const { role, text } = parsePreviewMessage(line);
									const isUser = role === "user";
									const isAssistant = role === "assistant";
									const roleLabel = isUser
										? t("history.roleUser")
										: isAssistant
											? t("history.roleAssistant")
											: role;
									return (
										<div key={idx} className="flex items-start gap-2 text-[11px] leading-relaxed">
											<span
												className={cn(
													"mt-0.5 shrink-0 rounded px-1 py-0.5 font-mono text-[9px] font-medium leading-none",
													isUser
														? "bg-accent/12 text-accent"
														: isAssistant
															? "bg-surface-2 text-fg/80"
															: "bg-surface-2/60 text-muted",
												)}
											>
												{roleLabel}
											</span>
											<span className="min-w-0 flex-1 break-words text-fg/90">{text}</span>
										</div>
									);
								})}
							</div>
						)}
					</div>
				</div>
			)}

			{/* Clickable ancestor breadcrumb + count */}
			{nodes.length > 0 && (
				<div className="flex shrink-0 items-center justify-between gap-2 border-t border-border px-3 py-1.5 text-[11px] text-muted">
					<div className="flex min-w-0 flex-1 items-center gap-0.5 overflow-hidden">
						{ancestorChain.length > 0 ? (
							ancestorChain.map((item, idx) => {
								const isCurrent = idx === ancestorChain.length - 1;
								const label = nodeLabel(item, t("history.untitled"), t);
								return (
									<div key={item.session_id} className="flex min-w-0 items-center gap-0.5">
										{idx > 0 && <ChevronRight className="h-3 w-3 shrink-0 opacity-50" />}
										<button
											type="button"
											disabled={isCurrent}
											onClick={() => void switchToNode(item, "history breadcrumb")}
											title={label}
											className={cn(
												"max-w-[110px] truncate rounded px-1 py-0.5 transition-colors",
												isCurrent
													? "cursor-default font-medium text-fg"
													: "text-muted hover:bg-surface-2 hover:text-fg",
											)}
										>
											{label}
										</button>
									</div>
								);
							})
						) : (
							<span className="truncate">{t("history.noActiveSession")}</span>
						)}
					</div>
					<span className="shrink-0 font-mono text-[10px] text-muted/80">
						{hasActiveFilters
							? `${displayRows.length}/${nodes.length}`
							: t("history.countSummary", { count: nodes.length })}
					</span>
				</div>
			)}

			{/* Context menu */}
			{menu && (
				<ContextMenu
					x={menu.x}
					y={menu.y}
					onDismiss={() => setMenu(null)}
					items={buildHistoryMenuItems(menu.node, t, {
						onPreview: () => void togglePreview(menu.node),
						onSwitch: () => void switchToNode(menu.node, "history tree switch"),
						onJump: () => void onJump(menu.node),
						onFork: () => void onFork(menu.node),
						onRename: () => startRename(menu.node),
						onCopyId: () => void copySessionId(menu.node.session_id),
					})}
				/>
			)}
		</div>
	);
}

function buildHistoryMenuItems(
	node: RpcHistoryTreeNode,
	t: TFunction,
	handlers: { onPreview: () => void; onSwitch: () => void; onJump: () => void; onFork: () => void; onRename: () => void; onCopyId: () => void },
): ContextMenuItem[] {
	return [
		{
			icon: Eye,
			label: t("history.preview"),
			onClick: handlers.onPreview,
		},
		{
			icon: LogIn,
			label: t("history.switchHere"),
			hint: node.closed ? t("history.switchClosedHint") : t("history.switchOpenHint"),
			disabled: node.is_active,
			onClick: handlers.onSwitch,
		},
		{
			icon: CornerUpRight,
			label: t("history.jumpHere"),
			hint: node.is_active
				? undefined
				: node.closed
					? t("history.jumpClosedHint")
					: t("history.jumpOpenHint"),
			disabled: node.is_active,
			onClick: handlers.onJump,
		},
		{
			icon: GitFork,
			label: t("history.forkFromHere"),
			hint: t("history.forkHint"),
			onClick: handlers.onFork,
		},
		{
			icon: Pencil,
			label: t("history.rename"),
			onClick: handlers.onRename,
		},
		{ divider: true },
		{
			icon: Copy,
			label: t("history.copyId"),
			onClick: handlers.onCopyId,
		},
	];
}

function TreeRow({
	row,
	viewMode,
	selected,
	isStreaming,
	isSwitching,
	isRenaming,
	renameDraft,
	renameInputRef,
	copied,
	previewing,
	onRenameDraftChange,
	onCommitRename,
	onCancelRename,
	onToggleCollapse,
	onSelect,
	onPreview,
	onFork,
	onOpenMenu,
}: {
	row: DisplayRow;
	viewMode: ViewMode;
	selected: boolean;
	isStreaming: boolean;
	isSwitching: boolean;
	isRenaming: boolean;
	renameDraft: string;
	renameInputRef: React.RefObject<HTMLInputElement>;
	copied: boolean;
	previewing: boolean;
	onRenameDraftChange: (value: string) => void;
	onCommitRename: () => void;
	onCancelRename: () => void;
	onToggleCollapse: () => void;
	onSelect: () => void;
	onPreview: () => void;
	onFork: () => void;
	onOpenMenu: (x: number, y: number) => void;
}) {
	const { t } = useTranslation();
	const { node, visualDepth, guideColumns, isLastSibling, hasChildren, canCollapse, isCollapsed, hiddenCount, isContextAncestor } = row;
	const label = nodeLabel(node, t("history.untitled"), t);
	const subtitle = nodeSubtitle(node);
	const activityAt = nodeActivity(node);
	const cappedDepth = viewMode === "tree" ? Math.min(visualDepth, MAX_VISUAL_INDENT_DEPTH) : 0;
	const showDepthBadge = viewMode === "tree" && visualDepth > MAX_VISUAL_INDENT_DEPTH;

	return (
		<li role={viewMode === "tree" ? "treeitem" : "listitem"} aria-selected={node.is_active || selected} aria-expanded={viewMode === "tree" && hasChildren ? !isCollapsed : undefined}>
			<div
				data-session-row={node.session_id}
				onClick={() => { if (!isRenaming) onSelect(); }}
				onContextMenu={(e) => { e.preventDefault(); onOpenMenu(e.clientX, e.clientY); }}
				title={`${label}\n${node.session_id}\n${formatTime(node.created_at)}${node.snippet ? `\n\n${node.snippet}` : ""}`}
				className={cn(
					"group relative flex cursor-pointer items-stretch px-2.5 transition-colors",
					node.is_active
						? "bg-accent/10"
						: selected
							? "bg-surface-2"
							: "hover:bg-surface-2/70",
					isContextAncestor && "opacity-75",
				)}
			>
				{/* Tree guide lines */}
				{viewMode === "tree" && cappedDepth > 0 && (
					<div className="flex shrink-0" aria-hidden="true">
						{guideColumns.slice(0, Math.max(0, cappedDepth - 1)).map((drawLine, idx) => (
							<div key={idx} className="relative" style={{ width: INDENT_STEP_PX }}>
								{drawLine && <span className="absolute inset-y-0 left-[6px] w-px bg-border" />}
							</div>
						))}
						{/* Connector elbow for current node */}
						<div className="relative" style={{ width: INDENT_STEP_PX }}>
							<span
								className={cn(
									"absolute left-[6px] top-0 w-px bg-border",
									isLastSibling ? "h-[15px]" : "bottom-0",
								)}
							/>
							<span className="absolute left-[6px] top-[15px] h-px w-[7px] bg-border" />
						</div>
					</div>
				)}

				{/* Collapse toggle / Graph dot */}
				<div className="flex shrink-0 items-start pt-[9px]">
					{viewMode === "tree" && canCollapse ? (
						<button
							type="button"
							onClick={(e) => {
								e.stopPropagation();
								onToggleCollapse();
							}}
							aria-label={isCollapsed ? t("history.expandBranch") : t("history.collapseBranch")}
							title={isCollapsed ? t("history.expandBranch") : t("history.collapseBranch")}
							className="mr-1 flex h-4 w-4 items-center justify-center rounded text-muted transition-colors hover:bg-surface-2 hover:text-fg"
						>
							{isCollapsed ? <ChevronRight className="h-3 w-3" /> : <ChevronDown className="h-3 w-3" />}
						</button>
					) : (
						<span className="mr-1 flex h-4 w-4 items-center justify-center">
							<span
								className={cn(
									"inline-block h-2 w-2 rounded-full",
									isStreaming
										? "bg-accent ring-2 ring-accent/30 animate-pulse motion-reduce:animate-none"
										: node.is_active
											? "bg-accent ring-2 ring-accent/30"
											: node.closed
												? "border border-muted/80 bg-transparent"
												: "bg-success",
								)}
							/>
						</span>
					)}
				</div>

				{/* Main row body */}
				<div className="min-w-0 flex-1 py-1.5 pr-1">
					<div className="flex items-center gap-1.5">
						{isRenaming ? (
							<input
								ref={renameInputRef}
								type="text"
								value={renameDraft}
								placeholder={t("history.renamePlaceholder")}
								onClick={(e) => e.stopPropagation()}
								onChange={(e) => onRenameDraftChange(e.target.value)}
								onBlur={onCommitRename}
								onKeyDown={(e) => {
									if (e.key === "Enter") {
										e.preventDefault();
										e.currentTarget.blur();
									} else if (e.key === "Escape") {
										e.preventDefault();
										onCancelRename();
									}
								}}
								className="min-w-0 flex-1 rounded border border-accent bg-surface px-1.5 py-0.5 text-[13px] text-fg focus:outline-none"
							/>
						) : (
							<>
								<span
									className={cn(
										"truncate text-[13px] leading-snug",
										node.is_active ? "font-semibold text-accent" : "font-medium text-fg/95",
										!node.name?.trim() && !node.title?.trim() && "font-normal text-muted",
									)}
								>
									{label}
								</span>
								{isStreaming && (
									<span className="inline-flex shrink-0 items-center gap-1 rounded bg-accent/15 px-1.5 py-0.5 text-[10px] font-medium leading-none text-accent">
										<span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-accent animate-pulse motion-reduce:animate-none" />
										{t("history.badgeStreaming")}
									</span>
								)}
								{node.is_active && (
									<span className="shrink-0 rounded bg-accent/15 px-1.5 py-0.5 text-[10px] font-medium leading-none text-accent">
										{t("history.badgeActive")}
									</span>
								)}
								{!node.is_active && !isStreaming && !node.closed && (
									<span className="shrink-0 rounded bg-success/12 px-1.5 py-0.5 text-[10px] font-medium leading-none text-success">
										{t("history.badgeOpen")}
									</span>
								)}
								{isSwitching && (
									<span aria-hidden="true" className="shrink-0 text-accent">
										<Spinner />
									</span>
								)}
								{showDepthBadge && (
									<span className="shrink-0 rounded bg-surface-2 px-1 py-0.5 font-mono text-[9px] leading-none text-muted">
										d{visualDepth}
									</span>
								)}
								{isCollapsed && hiddenCount > 0 && (
									<span className="shrink-0 rounded bg-surface-2 px-1.5 py-0.5 font-mono text-[10px] leading-none text-muted">
										+{hiddenCount}
									</span>
								)}
							</>
						)}

						{/* Right slot: timestamp normally, quick actions on hover */}
						{!isRenaming && (
							<div className="ml-auto flex shrink-0 items-center">
								{copied ? (
									<span className="inline-flex items-center gap-0.5 text-[10px] font-medium text-success">
										<Check className="h-3 w-3" />
										{t("history.copied")}
									</span>
								) : (
									<>
										<span
											className="font-mono text-[10px] text-muted group-hover:hidden"
											title={formatTime(activityAt)}
										>
											{formatRelative(activityAt, t)}
										</span>
										<div className="hidden items-center gap-0.5 group-hover:flex">
											<button
												type="button"
												onClick={(e) => {
													e.stopPropagation();
													onPreview();
												}}
												title={t("history.preview")}
												aria-label={t("history.preview")}
												className={cn(
													"flex h-5 w-5 items-center justify-center rounded transition-colors hover:bg-surface hover:text-fg",
													previewing ? "text-accent" : "text-muted",
												)}
											>
												<Eye className="h-3 w-3" />
											</button>
											<button
												type="button"
												onClick={(e) => {
													e.stopPropagation();
													onFork();
												}}
												title={t("history.forkFromHere")}
												aria-label={t("history.forkFromHere")}
												className="flex h-5 w-5 items-center justify-center rounded text-muted transition-colors hover:bg-surface hover:text-fg"
											>
												<GitFork className="h-3 w-3" />
											</button>
											<button
												type="button"
												onClick={(e) => {
													e.stopPropagation();
													const rect = e.currentTarget.getBoundingClientRect();
													onOpenMenu(rect.right, rect.bottom + 4);
												}}
												title={t("history.moreActions")}
												aria-label={t("history.moreActions")}
												className="flex h-5 w-5 items-center justify-center rounded text-muted transition-colors hover:bg-surface hover:text-fg"
											>
												<MoreHorizontal className="h-3.5 w-3.5" />
											</button>
										</div>
									</>
								)}
							</div>
						)}
					</div>

					{subtitle && !isRenaming && (
						<div className="mt-0.5 truncate text-[11px] leading-snug text-muted">
							{subtitle}
						</div>
					)}

					{!isRenaming && (
						<div className="mt-0.5 flex items-center gap-2 font-mono text-[10px] text-muted/75">
							{!!node.message_count && (
								<span className="inline-flex items-center gap-0.5">
									<MessageSquare className="h-2.5 w-2.5" />
									{node.message_count}
								</span>
							)}
							{node.child_count > 0 && (
								<span className="inline-flex items-center gap-0.5">
									<GitBranch className="h-2.5 w-2.5" />
									{node.child_count}
								</span>
							)}
							<span className="truncate opacity-0 transition-opacity group-hover:opacity-80">
								{shortId(node.session_id)}
							</span>
						</div>
					)}
				</div>
			</div>
		</li>
	);
}

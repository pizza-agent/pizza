import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
	ArrowDownAZ,
	ArrowDownWideNarrow,
	AtSign,
	ChevronDown,
	ChevronRight,
	ChevronsDownUp,
	ChevronsUpDown,
	ClipboardCopy,
	Copy,
	ExternalLink,
	Eye,
	EyeOff,
	Folder,
	FolderOpen,
	FolderSearch,
	RefreshCw,
	Search,
	X,
} from "lucide-react";
import {
	gitStatus,
	listDir,
	openInEditor,
	readFilePreview,
	revealPath,
	searchFiles,
	subscribeEvents,
	type DirEntry,
	type FilePreviewData,
	type FileSearchEntry,
} from "@/lib/transport";
import { ContextMenu, EmptyState, ErrorBanner, IconButton, Spinner, type ContextMenuItem } from "@/components/ui";
import { FilePreview, FileTypeIcon } from "@/components/FilePreview";
import { formatFileSize } from "@/lib/file-format";
import { ResizeHandle } from "@/components/ResizeHandle";
import { usePersistedState } from "@/lib/usePersistedState";
import { cn, isRemoteWorkspaceKey, samePath } from "@/lib/utils";
import { resolveWorkspaceExecutionPath } from "@/lib/workspace-paths";
import {
	clearWorkspaceFileDragData,
	referenceWorkspaceFileInChat,
	setWorkspaceFileDragData,
} from "@/lib/workspace-file-drag";

type SortMode = "name" | "size";

interface ContextMenuState {
	node: TreeNode;
	x: number;
	y: number;
}

/** Bounds for the draggable tree / preview split, in px. */
const PREVIEW_MIN = 140;
const PREVIEW_MAX = 900;

interface TreeNode extends DirEntry {
	children?: TreeNode[];
	loaded?: boolean;
	loading?: boolean;
}

type GitBadge = { code: string; color: string };

function gitBadgeForXy(xy: string): GitBadge {
	if (xy === "??") return { code: "U", color: "text-success" };
	const code = xy[0] !== " " ? xy[0]! : xy[1]!;
	switch (code) {
		case "A": return { code: "A", color: "text-success" };
		case "D": return { code: "D", color: "text-danger" };
		case "R":
		case "C": return { code, color: "text-accent" };
		case "U": return { code: "!", color: "text-warning" };
		default: return { code: "M", color: "text-warning" };
	}
}

function sortNodes(nodes: TreeNode[], sortMode: SortMode): TreeNode[] {
	const sorted = [...nodes].sort((a, b) => {
		if (a.is_dir !== b.is_dir) return a.is_dir ? -1 : 1;
		if (sortMode === "size" && !a.is_dir && !b.is_dir && a.size !== b.size) {
			return b.size - a.size;
		}
		return a.name.toLowerCase().localeCompare(b.name.toLowerCase());
	});
	return sorted.map((n) => (n.children ? { ...n, children: sortNodes(n.children, sortMode) } : n));
}

function filterHidden(nodes: TreeNode[], showHidden: boolean): TreeNode[] {
	if (showHidden) return nodes;
	return nodes
		.filter((n) => !n.name.startsWith("."))
		.map((n) => (n.children ? { ...n, children: filterHidden(n.children, showHidden) } : n));
}

export default function FileExplorer({ workspace }: { workspace?: string | null }) {
	const { t } = useTranslation();
	const [tree, setTree] = useState<TreeNode[]>([]);
	const [loading, setLoading] = useState(true);
	const [refreshing, setRefreshing] = useState(false);
	const [error, setError] = useState("");
	const [query, setQuery] = useState("");
	const [searchResults, setSearchResults] = useState<FileSearchEntry[] | null>(null);
	const [searching, setSearching] = useState(false);
	const [expanded, setExpanded] = useState<Set<string>>(new Set());
	const [selectedFile, setSelectedFile] = useState<string | null>(null);
	const [filePreview, setFilePreview] = useState<FilePreviewData | null>(null);
	const [fileLoading, setFileLoading] = useState(false);
	const [fileError, setFileError] = useState("");
	const [previewExpanded, setPreviewExpanded] = useState(false);
	const [menu, setMenu] = useState<ContextMenuState | null>(null);
	const [previewHeight, setPreviewHeight] = usePersistedState<number>("files-preview-height", 320);
	const [wrap, setWrap] = usePersistedState<boolean>("files-preview-wrap", false);
	const [showHidden, setShowHidden] = usePersistedState<boolean>("files-show-hidden", true);
	const [sortMode, setSortMode] = usePersistedState<SortMode>("files-sort-mode", "name");
	const [gitStatusMap, setGitStatusMap] = useState<Map<string, GitBadge>>(new Map());
	const [gitDirtyDirs, setGitDirtyDirs] = useState<Set<string>>(new Set());

	const expandedRef = useRef(expanded);
	expandedRef.current = expanded;
	const searchInputRef = useRef<HTMLInputElement>(null);
	const previewSeqRef = useRef(0);
	const searchSeqRef = useRef(0);

	const cwd = workspace ?? "";
	const remoteWorkspace = isRemoteWorkspaceKey(cwd);

	const clampPreview = useCallback((next: number) => {
		const max = Math.min(PREVIEW_MAX, Math.max(PREVIEW_MIN, window.innerHeight - 200));
		setPreviewHeight(Math.min(max, Math.max(PREVIEW_MIN, next)));
	}, [setPreviewHeight]);

	// Dismiss context menu on outside click / escape.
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

	const absolutePath = useCallback(
		(relPath: string) => {
			const executionPath = resolveWorkspaceExecutionPath(cwd);
			return executionPath ? `${executionPath.replace(/\/$/, "")}/${relPath}` : relPath;
		},
		[cwd],
	);

	const referenceInChat = useCallback(
		(relPath: string, name: string, size: number, isDir = false) => {
			referenceWorkspaceFileInChat({
				workspace: cwd,
				relativePath: relPath,
				absolutePath: absolutePath(relPath),
				name,
				size,
				isDir,
			});
		},
		[cwd, absolutePath],
	);

	const copyText = useCallback((text: string) => {
		try {
			void navigator.clipboard?.writeText(text);
		} catch {
			/* clipboard unavailable */
		}
	}, []);

	const loadGitBadges = useCallback(async () => {
		if (!cwd) {
			setGitStatusMap(new Map());
			setGitDirtyDirs(new Set());
			return;
		}
		try {
			const summary = await gitStatus(cwd);
			if (!summary.is_repo) {
				setGitStatusMap(new Map());
				setGitDirtyDirs(new Set());
				return;
			}
			const nextMap = new Map<string, GitBadge>();
			const nextDirs = new Set<string>();
			for (const entry of summary.entries) {
				nextMap.set(entry.path, gitBadgeForXy(entry.xy));
				const parts = entry.path.split("/");
				for (let i = 1; i < parts.length; i++) {
					nextDirs.add(parts.slice(0, i).join("/"));
				}
			}
			setGitStatusMap(nextMap);
			setGitDirtyDirs(nextDirs);
		} catch {
			setGitStatusMap(new Map());
			setGitDirtyDirs(new Set());
		}
	}, [cwd]);

	/** Load root and re-hydrate any currently expanded directories so refresh preserves tree state. */
	const loadTree = useCallback(async (opts?: { manual?: boolean }) => {
		if (!cwd) return;
		if (opts?.manual) setRefreshing(true);
		try {
			setError("");
			const rootEntries = await listDir(cwd);
			let built: TreeNode[] = rootEntries.map((e) => ({ ...e, loaded: e.is_dir ? false : undefined }));
			const expandedPaths = Array.from(expandedRef.current).sort(
				(a, b) => a.split("/").length - b.split("/").length,
			);
			for (const dirPath of expandedPaths) {
				if (!findNode(built, dirPath)) continue;
				try {
					const subEntries = await listDir(cwd, dirPath);
					built = updateNodeChildren(
						built,
						dirPath,
						subEntries.map((e) => ({ ...e, loaded: e.is_dir ? false : undefined })),
					);
				} catch {
					/* folder may have been deleted */
				}
			}
			setTree(built);
		} catch (e) {
			setError(e instanceof Error ? e.message : String(e));
		} finally {
			setLoading(false);
			setRefreshing(false);
		}
	}, [cwd]);

	useEffect(() => {
		setLoading(true);
		setTree([]);
		setExpanded(new Set());
		setSelectedFile(null);
		setFilePreview(null);
		setFileError("");
		setPreviewExpanded(false);
		setQuery("");
		setSearchResults(null);
		void loadTree();
		void loadGitBadges();
	}, [cwd, loadTree, loadGitBadges]);

	// Keep git decorations & file tree fresh when the agent modifies files.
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
					if (cancelled) return;
					void loadGitBadges();
					if (typed.type === "FILE_MUTATION_APPLIED") {
						void loadTree();
					}
				}, 600);
			}
		});
		return () => {
			cancelled = true;
			if (timer) clearTimeout(timer);
			unlistenP.then((fn) => fn()).catch(() => {});
		};
	}, [cwd, loadGitBadges, loadTree]);

	// Recursive workspace file search (debounced).
	useEffect(() => {
		const trimmed = query.trim();
		if (!trimmed || !cwd) {
			setSearchResults(null);
			setSearching(false);
			return;
		}
		const seq = ++searchSeqRef.current;
		setSearching(true);
		const timer = setTimeout(() => {
			void searchFiles(cwd, trimmed, 200)
				.then((results) => {
					if (seq !== searchSeqRef.current) return;
					setSearchResults(results);
				})
				.catch(() => {
					if (seq !== searchSeqRef.current) return;
					// Fallback to loaded nodes if search_files fails.
					const fallback: FileSearchEntry[] = [];
					const qLower = trimmed.toLowerCase();
					const walk = (nodes: TreeNode[]) => {
						for (const n of nodes) {
							if (n.path.toLowerCase().includes(qLower)) {
								fallback.push({ name: n.name, path: n.path, is_dir: n.is_dir });
							}
							if (n.children) walk(n.children);
						}
					};
					walk(tree);
					setSearchResults(fallback);
				})
				.finally(() => {
					if (seq === searchSeqRef.current) setSearching(false);
				});
		}, 150);
		return () => clearTimeout(timer);
	}, [query, cwd, tree]);

	const loadChildren = useCallback(
		async (nodePath: string) => {
			if (!cwd) return;
			setTree((prev) => updateNodeLoading(prev, nodePath, true));
			try {
				const entries = await listDir(cwd, nodePath);
				setTree((prev) =>
					updateNodeChildren(prev, nodePath, entries.map((e) => ({ ...e, loaded: e.is_dir ? false : undefined }))),
				);
			} catch (e) {
				setError(e instanceof Error ? e.message : String(e));
			}
		},
		[cwd],
	);

	const toggleExpand = useCallback(
		(nodePath: string) => {
			setExpanded((prev) => {
				const next = new Set(prev);
				if (next.has(nodePath)) {
					next.delete(nodePath);
				} else {
					next.add(nodePath);
					const node = findNode(tree, nodePath);
					if (node && node.is_dir && !node.loaded && !node.loading) {
						void loadChildren(nodePath);
					}
				}
				return next;
			});
		},
		[tree, loadChildren],
	);

	const openFile = useCallback(
		async (filePath: string, opts?: { expand?: boolean }) => {
			if (!cwd) return;
			const seq = ++previewSeqRef.current;
			setSelectedFile(filePath);
			if (opts?.expand) setPreviewExpanded(true);
			setFilePreview(null);
			setFileError("");
			setFileLoading(true);
			try {
				const preview = await readFilePreview(cwd, filePath);
				if (seq !== previewSeqRef.current) return;
				setFilePreview(preview);
			} catch (e) {
				if (seq !== previewSeqRef.current) return;
				setFileError(e instanceof Error ? e.message : String(e));
			} finally {
				if (seq === previewSeqRef.current) setFileLoading(false);
			}
		},
		[cwd],
	);

	const closePreview = useCallback(() => {
		previewSeqRef.current += 1;
		setSelectedFile(null);
		setFilePreview(null);
		setFileError("");
		setPreviewExpanded(false);
	}, []);

	const visibleTree = useMemo(
		() => sortNodes(filterHidden(tree, showHidden), sortMode),
		[tree, showHidden, sortMode],
	);

	const visibleSearchResults = useMemo(() => {
		if (!searchResults) return null;
		if (showHidden) return searchResults;
		return searchResults.filter((item) => !item.path.split("/").some((seg) => seg.startsWith(".")));
	}, [searchResults, showHidden]);

	const startDrag = useCallback(
		(e: React.DragEvent, relPath: string, name: string, size: number, isDir: boolean) => {
			setWorkspaceFileDragData(e.dataTransfer, {
				workspace: cwd,
				relativePath: relPath,
				absolutePath: absolutePath(relPath),
				name,
				size,
				isDir,
			});
		},
		[cwd, absolutePath],
	);

	return (
		<div className="flex h-full flex-col">
			{/* Toolbar */}
			<div className="flex shrink-0 items-center gap-1 border-b border-border px-2.5 py-2">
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
						placeholder={t("files.search")}
						className="h-7 w-full rounded-md border border-border bg-bg pl-7 pr-6 font-mono text-xs text-fg placeholder:text-muted focus:border-accent focus:outline-none"
					/>
					{query && (
						<button
							type="button"
							onClick={() => {
								setQuery("");
								searchInputRef.current?.focus();
							}}
							aria-label={t("files.clearSearch")}
							title={t("files.clearSearch")}
							className="absolute right-1.5 top-1/2 flex h-4 w-4 -translate-y-1/2 items-center justify-center rounded text-muted hover:bg-surface-2 hover:text-fg"
						>
							<X className="h-3 w-3" />
						</button>
					)}
				</div>
				<IconButton
					onClick={() => setShowHidden((v) => !v)}
					active={!showHidden}
					title={showHidden ? t("files.hideHidden") : t("files.showHidden")}
				>
					{showHidden ? <Eye className="h-3.5 w-3.5" /> : <EyeOff className="h-3.5 w-3.5" />}
				</IconButton>
				<IconButton
					onClick={() => setSortMode((m) => (m === "name" ? "size" : "name"))}
					active={sortMode === "size"}
					title={sortMode === "name" ? t("files.sortBySize") : t("files.sortByName")}
				>
					{sortMode === "size" ? <ArrowDownWideNarrow className="h-3.5 w-3.5" /> : <ArrowDownAZ className="h-3.5 w-3.5" />}
				</IconButton>
				{expanded.size > 0 && !query.trim() && (
					<IconButton onClick={() => setExpanded(new Set())} title={t("files.collapseAll")}>
						<ChevronsDownUp className="h-3.5 w-3.5" />
					</IconButton>
				)}
				<IconButton
					onClick={() => {
						void loadTree({ manual: true });
						void loadGitBadges();
						if (selectedFile) void openFile(selectedFile);
					}}
					disabled={refreshing}
					title={t("files.refresh")}
				>
					<RefreshCw className={cn("h-3.5 w-3.5", refreshing && "animate-spin")} />
				</IconButton>
			</div>

			{error && <div className="px-3 pt-2"><ErrorBanner message={error} /></div>}

			{/* Tree or recursive search results */}
			<div className="min-h-0 flex-1 overflow-y-auto py-1">
				{loading ? (
					<div className="flex h-full items-center justify-center"><Spinner /></div>
				) : tree.length === 0 ? (
					<div className="p-4">
						<EmptyState title={t("files.emptyTitle")} description={t("files.emptyDescription")} />
					</div>
				) : query.trim() ? (
					<div className="font-mono text-xs">
						<div className="flex items-center justify-between px-3 py-1 text-[10px] text-muted">
							<span>
								{searching
									? t("files.searching")
									: t("files.matchCount", { count: visibleSearchResults?.length ?? 0 })}
							</span>
							<span className="truncate text-[10px] opacity-70">{t("files.dragHint")}</span>
						</div>
						{searching && !visibleSearchResults ? (
							<div className="flex items-center justify-center py-6"><Spinner /></div>
						) : !visibleSearchResults || visibleSearchResults.length === 0 ? (
							<div className="px-3 py-4 text-center text-muted">{t("files.noMatch")}</div>
						) : (
							<ul>
								{visibleSearchResults.map((item) => {
									const badge = gitStatusMap.get(item.path);
									const dir = item.path.includes("/") ? item.path.slice(0, item.path.lastIndexOf("/")) : "";
									const node: TreeNode = { name: item.name, path: item.path, is_dir: item.is_dir, size: 0 };
									return (
										<li
											key={item.path}
											draggable
											onDragStart={(e) => startDrag(e, item.path, item.name, 0, item.is_dir)}
											onDragEnd={clearWorkspaceFileDragData}
											onClick={() => (item.is_dir ? void toggleExpand(item.path) : void openFile(item.path))}
											onDoubleClick={() => { if (!item.is_dir) void openFile(item.path, { expand: true }); }}
											onContextMenu={(e) => {
												e.preventDefault();
												setMenu({ node, x: e.clientX, y: e.clientY });
											}}
											className={cn(
												"group flex cursor-pointer items-center gap-1.5 px-3 py-1.5 transition-colors hover:bg-surface-2",
												selectedFile === item.path && "bg-accent/10",
											)}
											title={`${item.path}\n${t("files.dragHint")}`}
										>
											{item.is_dir ? (
												<Folder className="h-3.5 w-3.5 shrink-0 text-muted" />
											) : (
												<FileTypeIcon name={item.name} />
											)}
											<span className="shrink-0 text-fg">{item.name}</span>
											{dir && <span className="min-w-0 flex-1 truncate text-[10px] text-muted">{dir}</span>}
											{!dir && <span className="flex-1" />}
											{badge && (
												<span className={cn("shrink-0 text-[10px] font-medium group-hover:hidden", badge.color)}>
													{badge.code}
												</span>
											)}
											<button
												type="button"
												onClick={(e) => {
													e.stopPropagation();
													referenceInChat(item.path, item.name, 0, item.is_dir);
												}}
												title={t("files.referenceInChat")}
												aria-label={t("files.referenceInChat")}
												className="hidden h-5 w-5 shrink-0 items-center justify-center rounded text-muted transition-colors hover:bg-surface hover:text-accent group-hover:flex"
											>
												<AtSign className="h-3 w-3" />
											</button>
										</li>
									);
								})}
							</ul>
						)}
					</div>
				) : (
					<TreeList
						nodes={visibleTree}
						expanded={expanded}
						selectedFile={selectedFile}
						gitStatusMap={gitStatusMap}
						gitDirtyDirs={gitDirtyDirs}
						onToggle={toggleExpand}
						onOpenFile={(path) => void openFile(path)}
						onOpenFileExpanded={(path) => void openFile(path, { expand: true })}
						onReferenceInChat={referenceInChat}
						onDragStart={startDrag}
						onContextMenu={(node, x, y) => setMenu({ node, x, y })}
						depth={0}
					/>
				)}
			</div>

			{/* Subtle drag hint footer when preview is closed */}
			{!selectedFile && tree.length > 0 && !query.trim() && (
				<div className="flex shrink-0 items-center justify-between border-t border-border/60 px-3 py-1 text-[10px] text-muted/80">
					<span className="truncate">{t("files.dragHint")}</span>
				</div>
			)}

			{/* Context menu */}
			{menu && (
				<ContextMenu
					x={menu.x}
					y={menu.y}
					onDismiss={() => setMenu(null)}
					items={buildFileMenuItems(menu.node, t, {
						absolutePath,
						copyText,
						onView: (node) => void openFile(node.path),
						onReferenceInChat: (node) => referenceInChat(node.path, node.name, node.size, node.is_dir),
						onOpenInEditor: (node) =>
							openInEditor(cwd, node.path).catch((e) =>
								console.error("openInEditor failed:", e),
							),
						onReveal: (node) =>
							revealPath(cwd, node.path).catch((e) =>
								console.error("revealPath failed:", e),
							),
						onToggleExpand: (node) => void toggleExpand(node.path),
						onRefreshFolder: (node) => void loadChildren(node.path),
					}, !remoteWorkspace)}
				/>
			)}

			{/* File preview: docked bottom split by default, one-click expand to spacious lightbox modal */}
			{selectedFile && !previewExpanded && (
				<>
					<ResizeHandle
						orientation="horizontal"
						invert
						getSize={() => previewHeight}
						onResize={clampPreview}
						className="border-t border-border"
					/>
					<div className="flex shrink-0 flex-col" style={{ height: previewHeight }}>
						<FilePreview
							filePath={selectedFile}
							preview={filePreview}
							loading={fileLoading}
							error={fileError}
							wrap={wrap}
							onToggleWrap={() => setWrap((v) => !v)}
							expanded={false}
							onToggleExpanded={() => setPreviewExpanded(true)}
							onClose={closePreview}
							onReferenceInChat={() => {
								const node = findNode(tree, selectedFile);
								referenceInChat(
									selectedFile,
									selectedFile.split("/").pop() ?? selectedFile,
									filePreview?.size ?? node?.size ?? 0,
									false,
								);
							}}
							onOpenInEditor={!remoteWorkspace ? () => {
								void openInEditor(cwd, selectedFile).catch((e) => console.error("openInEditor failed:", e));
							} : undefined}
							onReveal={!remoteWorkspace ? () => {
								void revealPath(cwd, selectedFile).catch((e) => console.error("revealPath failed:", e));
							} : undefined}
						/>
					</div>
				</>
			)}
			{selectedFile && previewExpanded && (
				<FilePreview
					filePath={selectedFile}
					preview={filePreview}
					loading={fileLoading}
					error={fileError}
					wrap={wrap}
					onToggleWrap={() => setWrap((v) => !v)}
					expanded={true}
					onToggleExpanded={() => setPreviewExpanded(false)}
					onClose={closePreview}
					onReferenceInChat={() => {
						const node = findNode(tree, selectedFile);
						referenceInChat(
							selectedFile,
							selectedFile.split("/").pop() ?? selectedFile,
							filePreview?.size ?? node?.size ?? 0,
							false,
						);
					}}
					onOpenInEditor={!remoteWorkspace ? () => {
						void openInEditor(cwd, selectedFile).catch((e) => console.error("openInEditor failed:", e));
					} : undefined}
					onReveal={!remoteWorkspace ? () => {
						void revealPath(cwd, selectedFile).catch((e) => console.error("revealPath failed:", e));
					} : undefined}
				/>
			)}
		</div>
	);
}

function TreeList({
	nodes,
	expanded,
	selectedFile,
	gitStatusMap,
	gitDirtyDirs,
	onToggle,
	onOpenFile,
	onOpenFileExpanded,
	onReferenceInChat,
	onDragStart,
	onContextMenu,
	depth,
}: {
	nodes: TreeNode[];
	expanded: Set<string>;
	selectedFile: string | null;
	gitStatusMap: Map<string, GitBadge>;
	gitDirtyDirs: Set<string>;
	onToggle: (path: string) => void;
	onOpenFile: (path: string) => void;
	onOpenFileExpanded: (path: string) => void;
	onReferenceInChat: (relPath: string, name: string, size: number, isDir: boolean) => void;
	onDragStart: (e: React.DragEvent, relPath: string, name: string, size: number, isDir: boolean) => void;
	onContextMenu: (node: TreeNode, x: number, y: number) => void;
	depth: number;
}) {
	return (
		<ul className="font-mono text-xs">
			{nodes.map((node) => (
				<TreeItem
					key={node.path}
					node={node}
					expanded={expanded}
					selectedFile={selectedFile}
					gitStatusMap={gitStatusMap}
					gitDirtyDirs={gitDirtyDirs}
					onToggle={onToggle}
					onOpenFile={onOpenFile}
					onOpenFileExpanded={onOpenFileExpanded}
					onReferenceInChat={onReferenceInChat}
					onDragStart={onDragStart}
					onContextMenu={onContextMenu}
					depth={depth}
				/>
			))}
		</ul>
	);
}

function TreeItem({
	node,
	expanded,
	selectedFile,
	gitStatusMap,
	gitDirtyDirs,
	onToggle,
	onOpenFile,
	onOpenFileExpanded,
	onReferenceInChat,
	onDragStart,
	onContextMenu,
	depth,
}: {
	node: TreeNode;
	expanded: Set<string>;
	selectedFile: string | null;
	gitStatusMap: Map<string, GitBadge>;
	gitDirtyDirs: Set<string>;
	onToggle: (path: string) => void;
	onOpenFile: (path: string) => void;
	onOpenFileExpanded: (path: string) => void;
	onReferenceInChat: (relPath: string, name: string, size: number, isDir: boolean) => void;
	onDragStart: (e: React.DragEvent, relPath: string, name: string, size: number, isDir: boolean) => void;
	onContextMenu: (node: TreeNode, x: number, y: number) => void;
	depth: number;
}) {
	const { t } = useTranslation();
	const isOpen = expanded.has(node.path);
	const indent = depth * 14 + 10;
	const gitBadge = !node.is_dir ? gitStatusMap.get(node.path) : undefined;
	const dirDirty = node.is_dir && gitDirtyDirs.has(node.path);

	return (
		<li>
			<div
				draggable
				onDragStart={(e) => onDragStart(e, node.path, node.name, node.size, node.is_dir)}
				onDragEnd={clearWorkspaceFileDragData}
				onClick={() => (node.is_dir ? onToggle(node.path) : onOpenFile(node.path))}
				onDoubleClick={() => { if (!node.is_dir) onOpenFileExpanded(node.path); }}
				onContextMenu={(e) => {
					e.preventDefault();
					onContextMenu(node, e.clientX, e.clientY);
				}}
				className={cn(
					"group relative flex cursor-pointer items-center gap-1.5 py-1 pr-2.5 transition-colors hover:bg-surface-2",
					selectedFile === node.path && "bg-accent/10",
				)}
				style={{ paddingLeft: indent }}
				title={`${node.path}\n${t("files.dragHint")}`}
			>
				{/* Subtle indent guide lines */}
				{depth > 0 && Array.from({ length: depth }, (_, i) => (
					<span
						key={i}
						aria-hidden="true"
						className="pointer-events-none absolute inset-y-0 w-px bg-border/50"
						style={{ left: i * 14 + 16 }}
					/>
				))}

				{node.is_dir ? (
					<>
						{isOpen ? (
							<ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted" />
						) : (
							<ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted" />
						)}
						{isOpen ? (
							<FolderOpen className="h-3.5 w-3.5 shrink-0 text-accent" />
						) : (
							<Folder className="h-3.5 w-3.5 shrink-0 text-muted" />
						)}
					</>
				) : (
					<>
						<span className="w-3.5 shrink-0" />
						<FileTypeIcon name={node.name} />
					</>
				)}
				<span
					className={cn(
						"min-w-0 flex-1 truncate",
						gitBadge ? gitBadge.color : "text-fg",
					)}
				>
					{node.name}
				</span>

				{/* Right slot: git indicator + file size, swapped to Reference-in-chat button on hover */}
				<div className="ml-auto flex shrink-0 items-center gap-1.5">
					{dirDirty && !isOpen && (
						<span className="h-1.5 w-1.5 rounded-full bg-warning/80 group-hover:hidden" />
					)}
					{gitBadge && (
						<span className={cn("text-[10px] font-medium group-hover:hidden", gitBadge.color)}>
							{gitBadge.code}
						</span>
					)}
					{!node.is_dir && node.size > 0 && (
						<span className="text-[10px] tabular-nums text-muted group-hover:hidden">
							{formatFileSize(node.size)}
						</span>
					)}
					<button
						type="button"
						onClick={(e) => {
							e.stopPropagation();
							onReferenceInChat(node.path, node.name, node.size, node.is_dir);
						}}
						title={t("files.referenceInChat")}
						aria-label={t("files.referenceInChat")}
						className="hidden h-5 w-5 items-center justify-center rounded text-muted transition-colors hover:bg-surface hover:text-accent group-hover:flex"
					>
						<AtSign className="h-3 w-3" />
					</button>
				</div>
			</div>
			{node.is_dir && isOpen && (
				<>
					{node.loading && !node.loaded ? (
						<div className="flex items-center gap-2 py-1" style={{ paddingLeft: indent + 18 }}>
							<Spinner />
						</div>
					) : node.children && node.children.length > 0 ? (
						<TreeList
							nodes={node.children}
							expanded={expanded}
							selectedFile={selectedFile}
							gitStatusMap={gitStatusMap}
							gitDirtyDirs={gitDirtyDirs}
							onToggle={onToggle}
							onOpenFile={onOpenFile}
							onOpenFileExpanded={onOpenFileExpanded}
							onReferenceInChat={onReferenceInChat}
							onDragStart={onDragStart}
							onContextMenu={onContextMenu}
							depth={depth + 1}
						/>
					) : (
						<div className="py-1 font-mono text-[10px] text-muted" style={{ paddingLeft: indent + 18 }}>
							({t("files.emptyDir")})
						</div>
					)}
				</>
			)}
		</li>
	);
}

// --- Menu helpers ---

interface FileMenuHandlers {
	absolutePath: (rel: string) => string;
	copyText: (text: string) => void;
	onView: (node: TreeNode) => void;
	onReferenceInChat: (node: TreeNode) => void;
	onOpenInEditor: (node: TreeNode) => void;
	onReveal: (node: TreeNode) => void;
	onToggleExpand: (node: TreeNode) => void;
	onRefreshFolder: (node: TreeNode) => void;
}

function buildFileMenuItems(
	node: TreeNode,
	t: (k: string) => string,
	h: FileMenuHandlers,
	showLocalActions: boolean,
): ContextMenuItem[] {
	const abs = h.absolutePath(node.path);
	const items: ContextMenuItem[] = [];

	if (node.is_dir) {
		items.push({
			icon: ChevronsUpDown,
			label: t("files.toggleExpand"),
			onClick: () => h.onToggleExpand(node),
		});
		items.push({
			icon: RefreshCw,
			label: t("files.refreshFolder"),
			onClick: () => h.onRefreshFolder(node),
		});
	} else {
		items.push({
			icon: Eye,
			label: t("files.view"),
			onClick: () => h.onView(node),
		});
	}

	items.push({
		icon: AtSign,
		label: t("files.referenceInChat"),
		hint: `@${node.path}`,
		onClick: () => h.onReferenceInChat(node),
	});

	if (showLocalActions) {
		items.push({ divider: true });
		items.push({
			icon: ExternalLink,
			label: t("files.openInEditor"),
			onClick: () => h.onOpenInEditor(node),
		});
		items.push({
			icon: FolderSearch,
			label: node.is_dir ? t("files.revealInFiles") : t("files.revealInFilesDir"),
			onClick: () => h.onReveal(node),
		});
	}

	items.push({ divider: true });

	items.push({
		icon: Copy,
		label: t("files.copyRelativePath"),
		hint: node.path,
		onClick: () => h.copyText(node.path),
	});
	items.push({
		icon: ClipboardCopy,
		label: t("files.copyAbsolutePath"),
		hint: abs,
		onClick: () => h.copyText(abs),
	});
	items.push({
		icon: Copy,
		label: t("files.copyFileName"),
		onClick: () => h.copyText(node.name),
	});
	return items;
}

// --- Tree helpers ---

function findNode(nodes: TreeNode[], path: string): TreeNode | null {
	for (const node of nodes) {
		if (node.path === path) return node;
		if (node.children) {
			const found = findNode(node.children, path);
			if (found) return found;
		}
	}
	return null;
}

function updateNodeLoading(nodes: TreeNode[], path: string, loading: boolean): TreeNode[] {
	return nodes.map((node) => {
		if (node.path === path) {
			return { ...node, loading };
		}
		if (node.children) {
			return { ...node, children: updateNodeLoading(node.children, path, loading) };
		}
		return node;
	});
}

function updateNodeChildren(nodes: TreeNode[], path: string, children: TreeNode[]): TreeNode[] {
	return nodes.map((node) => {
		if (node.path === path) {
			return { ...node, children, loaded: true, loading: false };
		}
		if (node.children) {
			return { ...node, children: updateNodeChildren(node.children, path, children) };
		}
		return node;
	});
}

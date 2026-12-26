import { useEffect, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Bot, MessagesSquare, FolderTree, GitBranch, History, Globe } from "lucide-react";
import { usePersistedState } from "@/lib/usePersistedState";
import { cn, samePath } from "@/lib/utils";
import { gitStatus, subscribeEvents } from "@/lib/transport";
import BranchTreeExplorer from "@/views/BranchTreeExplorer";
import EventTimeline from "@/views/EventTimeline";
import FileExplorer from "@/views/FileExplorer";
import GitStatusView from "@/views/GitStatusView";
import MainAgentView from "@/views/MainAgentView";
import type { MainAgentProfileState } from "@/lib/main-agent-profile";
import BrowserPane from "./browser/BrowserPane";

export type RightDockTab = "agent" | "history" | "files" | "git" | "timeline" | "browser";

/**
 * The right-hand dock hosting Assistant (main only), Sessions, Explorer,
 * Source Control (git repos only), Timeline, and Browser tabs.
 * Scoped to the active workspace — its children refetch/reset when `workspace` changes.
 */
export default function RightDock({ workspace, isMain = false, selectedTab, onTabChange, mainAgent, running = false, connected = false, headerAction }: {
	workspace?: string | null;
	isMain?: boolean;
	selectedTab?: RightDockTab;
	onTabChange?: (tab: RightDockTab) => void;
	mainAgent?: MainAgentProfileState;
	running?: boolean;
	connected?: boolean;
	headerAction?: ReactNode;
}) {
	const { t } = useTranslation();
	const [savedTab, setSavedTab] = usePersistedState<RightDockTab>("right-dock-tab", "files");
	const tab = selectedTab ?? savedTab;
	const setTab = onTabChange ?? setSavedTab;
	const [isGitRepo, setIsGitRepo] = useState(false);
	const [gitChangeCount, setGitChangeCount] = useState(0);

	// Detect whether the current workspace is a git repo and keep a lightweight
	// uncommitted-change badge in sync when the agent modifies files.
	useEffect(() => {
		let cancelled = false;
		if (!workspace) {
			setIsGitRepo(false);
			setGitChangeCount(0);
			return;
		}
		const fetchStatus = () => {
			void gitStatus(workspace)
				.then((s) => {
					if (cancelled) return;
					setIsGitRepo(s.is_repo);
					setGitChangeCount(s.is_repo ? s.entries.length : 0);
				})
				.catch(() => {
					if (cancelled) return;
					setIsGitRepo(false);
					setGitChangeCount(0);
				});
		};
		fetchStatus();

		let timer: ReturnType<typeof setTimeout> | null = null;
		const unlistenP = subscribeEvents((event) => {
			const typed = event as { type?: string; _cwd?: string };
			if (typed._cwd && !samePath(typed._cwd, workspace)) return;
			if (typed.type === "FILE_MUTATION_APPLIED" || typed.type === "AGENT_TURN_COMPLETED") {
				if (timer) clearTimeout(timer);
				timer = setTimeout(() => {
					if (!cancelled) fetchStatus();
				}, 500);
			}
		});
		return () => {
			cancelled = true;
			if (timer) clearTimeout(timer);
			unlistenP.then((fn) => fn()).catch(() => {});
		};
	}, [workspace]);

	// If the persisted tab is "git" but the workspace is not a repo, fall back
	// to "files" so the dock never shows an empty pane.
	const activeTab: RightDockTab = (tab === "git" && !isGitRepo) || (tab === "agent" && !isMain) ? "files" : tab;

	const tabs: Array<{ id: RightDockTab; label: string; icon: typeof GitBranch; badge?: number }> = [
		...(isMain ? [{ id: "agent" as const, label: t("layout.agent"), icon: Bot }] : []),
		{ id: "history", label: t("history.title"), icon: MessagesSquare },
		{ id: "files", label: t("files.title"), icon: FolderTree },
		...(isGitRepo ? [{ id: "git" as const, label: t("git.title"), icon: GitBranch, badge: gitChangeCount }] : []),
		{ id: "timeline", label: t("timeline.title"), icon: History },
		{ id: "browser", label: t("browser.title"), icon: Globe },
	];

	return (
		<div className="flex h-full flex-col bg-surface">
			{/* The action has its own fixed slot; scrolling tabs never cover it.
			    Compact panels keep the selected label and all other tool icons. */}
			<div data-right-dock-header className="@container/dock relative flex h-11 shrink-0 items-center after:pointer-events-none after:absolute after:inset-x-3 after:bottom-0 after:h-px after:bg-border/50">
			<div role="tablist" aria-label={t("dock.toggleRight")} onKeyDown={(event) => {
				if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
				event.preventDefault();
				const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("[role=tab]"));
				const current = buttons.indexOf(event.target as HTMLButtonElement);
				const next = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1 : (current + (event.key === "ArrowRight" ? 1 : -1) + buttons.length) % buttons.length;
				buttons[next]?.click(); buttons[next]?.focus(); buttons[next]?.scrollIntoView({ block: "nearest", inline: "nearest" });
			}} className="scrollbar-hide flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto px-1.5">
				{tabs.map(({ id, label, icon: Icon, badge }) => (
					<button
						key={id}
						role="tab"
						aria-selected={activeTab === id}
						tabIndex={activeTab === id ? 0 : -1}
						aria-controls="right-dock-content"
						aria-label={label}
						onClick={(event) => {
							setTab(id);
							const button = event.currentTarget;
							requestAnimationFrame(() => button.scrollIntoView({ block: "nearest", inline: "nearest" }));
						}}
						className={cn(
							"relative flex max-w-44 shrink-0 items-center gap-1.5 rounded-lg px-2 py-1.5 text-xs font-medium transition-colors @min-[560px]/dock:px-2.5",
							activeTab === id
								? "bg-surface-2 px-2.5 text-accent"
								: "text-muted hover:bg-surface-2/60 hover:text-fg",
						)}
						title={badge ? `${label} (${badge})` : label}
					>
						<Icon className="h-3.5 w-3.5 shrink-0" />
						<span className={cn("truncate", activeTab !== id && "hidden @min-[560px]/dock:inline")}>{label}</span>
						{badge !== undefined && badge > 0 && (
							<span className={cn(
								"shrink-0 rounded-full px-1 py-px font-mono text-[9px] leading-none tabular-nums",
								activeTab === id ? "bg-accent/15 text-accent" : "bg-surface-2 text-muted",
							)}>
								{badge > 99 ? "99+" : badge}
							</span>
						)}
					</button>
				))}
			</div>
			{headerAction && <div className="flex h-full shrink-0 items-start gap-1 pl-2 pr-2 pt-2">{headerAction}</div>}
			</div>
			<div id="right-dock-content" role="tabpanel" aria-label={tabs.find((item) => item.id === activeTab)?.label} className="min-h-0 flex-1">
				{activeTab === "agent" && isMain && mainAgent && workspace ? (
					<MainAgentView key={workspace} workspace={workspace} data={mainAgent} running={running} connected={connected} />
				) : activeTab === "history" ? (
					<BranchTreeExplorer workspace={workspace} />
				) : activeTab === "files" ? (
					<FileExplorer workspace={workspace} />
				) : activeTab === "git" ? (
					<GitStatusView workspace={workspace} />
				) : activeTab === "browser" ? (
					<BrowserPane workspace={workspace} />
				) : (
					<EventTimeline workspace={workspace} />
				)}
			</div>
		</div>
	);
}

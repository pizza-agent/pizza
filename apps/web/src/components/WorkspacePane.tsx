import type { ReactNode } from "react";
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useProcesses, ProcessContext } from "@/lib/processes";
import { PanelRight, SquareTerminal } from "lucide-react";
import { usePersistedState } from "@/lib/usePersistedState";
import { cn } from "@/lib/utils";
import { Z } from "@/lib/z-index";
import { ResizeHandle } from "./ResizeHandle";
import type { BottomDockTab } from "./BottomDock";
import type { RightDockTab } from "./RightDock";
import { MainAgentPet } from "./MainAgentPet";
import { useMainAgentProfile } from "@/lib/main-agent-profile";

const RightDock = lazy(() => import("./RightDock"));
const BottomDock = lazy(() => import("./BottomDock"));

const RIGHT_MIN = 320;
const RIGHT_MAX_RATIO = 0.6;
const BOTTOM_MIN = 200;
const BOTTOM_MAX = 640;

/**
 * Wraps the routed main view (Chat) with a collapsible right dock
 * (History / Timeline) and a collapsible bottom dock (terminal and background tasks), plus the
 * top-right toggle buttons. All docks are scoped to the active workspace.
 */
export default function WorkspacePane({
	workspace,
	ptyPort,
	processWorkspaceId,
	children,
	isMain = false,
	running = false,
	hasBackgroundStreaming = false,
	connected = false,
}: {
	workspace?: string | null;
	ptyPort?: number;
	processWorkspaceId?: string;
	children: ReactNode;
	isMain?: boolean;
	running?: boolean;
	hasBackgroundStreaming?: boolean;
	connected?: boolean;
}) {
	const { t } = useTranslation();
	const [workspaceRightOpen, setWorkspaceRightOpen] = usePersistedState<boolean>("right-dock-open", true);
	const [mainRightOpen, setMainRightOpen] = usePersistedState<boolean>("main-right-dock-open", false);
	const [mainTab, setMainTab] = usePersistedState<RightDockTab>("main-right-dock-tab", "agent");
	const rightOpen = isMain ? mainRightOpen : workspaceRightOpen;
	const setRightOpen = isMain ? setMainRightOpen : setWorkspaceRightOpen;
	const mainAgent = useMainAgentProfile(isMain, workspace, running, connected);
	const toggle = useRef<HTMLButtonElement>(null);
	const [rightWidth, setRightWidth] = usePersistedState<number>("right-dock-width", 420);
	const [bottomOpen, setBottomOpen] = usePersistedState<boolean>("bottom-dock-open", false);
	const [bottomHeight, setBottomHeight] = usePersistedState<number>("bottom-dock-height", 300);
	const [tab, setTab] = usePersistedState<BottomDockTab>("bottom-dock-tab", "terminal");
	const [large, setLarge] = useState(false);
	const bottomRef = useRef<HTMLDivElement>(null);
	const visible = bottomOpen && !isMain;
	const [retained, setRetained] = useState<{ workspace?: string | null }>();
	useEffect(() => {
		setRetained(prev => {
			if (visible) return { workspace };
			return !isMain && prev?.workspace === workspace ? prev : undefined;
		});
	}, [visible, workspace, isMain]);
	const tasksVisible = visible && !!processWorkspaceId && tab === "tasks";
	const model = useProcesses(processWorkspaceId, tasksVisible, connected);
	const showTask = (id: string) => {
		model.select({ id, fromChat: true });
		setTab("tasks");
		setBottomOpen(true);
	};
	const collapse = () => {
		setLarge(false);
		setBottomOpen(false);
	};
	useEffect(() => {
		setLarge(false);
	}, [workspace]);

	const closeDock = useCallback(() => {
		setRightOpen(false);
		requestAnimationFrame(() => toggle.current?.focus());
	}, [setRightOpen]);
	const openAgent = useCallback(() => {
		if (mainRightOpen && mainTab === "agent") closeDock();
		else { setMainTab("agent"); setMainRightOpen(true); }
	}, [mainRightOpen, mainTab, closeDock, setMainTab, setMainRightOpen]);
	const showAgent = useCallback(() => { setMainTab("agent"); setMainRightOpen(true); }, [setMainTab, setMainRightOpen]);
	useEffect(() => {
		window.addEventListener("pizza:open-agent-profile", showAgent);
		return () => window.removeEventListener("pizza:open-agent-profile", showAgent);
	}, [showAgent]);

	const clampRight = useCallback((next: number) => {
		const max = Math.max(RIGHT_MIN, window.innerWidth * RIGHT_MAX_RATIO);
		setRightWidth(Math.min(max, Math.max(RIGHT_MIN, next)));
	}, [setRightWidth]);

	const clampBottom = useCallback((next: number) => {
		setBottomHeight(Math.min(BOTTOM_MAX, Math.max(BOTTOM_MIN, next)));
	}, [setBottomHeight]);

	// The controls travel together into the panel header when it is open.
	const dockControls = <>
		{!isMain && <button
			type="button"
			aria-label={t("terminal.toggle")}
			aria-expanded={visible}
			aria-controls={visible ? "workspace-bottom-dock" : undefined}
			onClick={() => visible ? collapse() : setBottomOpen(true)}
			className={cn(
				"relative flex h-8 w-8 shrink-0 items-center justify-center rounded-lg transition-colors hover:bg-surface-2 focus-visible:outline-2 focus-visible:outline-accent",
				visible ? "text-accent" : "text-muted/60 hover:text-muted",
			)}
			title={t("terminal.toggle")}
		>
			<SquareTerminal className="h-4 w-4" />
			{model.attention && !visible && <span className="absolute right-1 top-1 size-1.5 rounded-full bg-danger" />}
		</button>}
		<button
			ref={toggle}
			type="button"
			aria-label={t(rightOpen ? "dock.closeRight" : "dock.openRight")}
			aria-expanded={rightOpen}
			aria-controls={rightOpen ? "right-dock-content" : undefined}
			onClick={() => {
				setRightOpen((value) => !value);
				requestAnimationFrame(() => toggle.current?.focus());
			}}
			className={cn(
				"relative flex h-8 w-8 shrink-0 items-center justify-center rounded-lg transition-colors hover:bg-surface-2 focus-visible:outline-2 focus-visible:outline-accent",
				rightOpen ? "text-accent" : "text-muted/60 hover:text-muted",
			)}
			title={t(rightOpen ? "dock.closeRight" : "dock.openRight")}
		>
			<PanelRight className="h-4 w-4" />
			{hasBackgroundStreaming && !rightOpen && (
				<span
					aria-hidden="true"
					className="absolute right-1 top-1 size-1.5 rounded-full bg-accent animate-pulse motion-reduce:animate-none"
				/>
			)}
		</button>
	</>;

	return (
		<div className="relative flex h-full flex-col">
			{/* Main row: routed view + right dock. */}
			<div className={cn("relative min-h-0 flex-1", visible && large ? "hidden" : "flex")}>
				<div className="relative min-w-0 flex-1 overflow-hidden">
					{!rightOpen && <div className={cn("absolute right-2 top-2 flex items-center gap-1", Z.chrome)}>{dockControls}</div>}
					<ProcessContext.Provider value={processWorkspaceId && !isMain && !tasksVisible ? { model, online: connected, show: showTask } : null}>
						{children}
					</ProcessContext.Provider>
					{isMain && <MainAgentPet profile={mainAgent.profile} pet={mainAgent.pet} running={running} onOpen={openAgent} onShowProfile={showAgent} />}
				</div>
				{rightOpen && (
					<>
						<ResizeHandle
							orientation="vertical"
							subtle
							invert
							getSize={() => rightWidth}
							onResize={clampRight}
						/>
						<div className="shrink-0" style={{ width: rightWidth }}>
							<Suspense fallback={<div className="h-full bg-surface" />}>
								<RightDock key={isMain ? "main" : workspace} workspace={workspace} isMain={isMain} selectedTab={isMain ? mainTab : undefined} onTabChange={isMain ? setMainTab : undefined} mainAgent={mainAgent} running={running} connected={connected} headerAction={dockControls} />
							</Suspense>
						</div>
					</>
				)}
			</div>

			{!isMain && (visible || (retained && retained.workspace === workspace)) && <>
				{visible && !large && <ResizeHandle
					orientation="horizontal" subtle invert
					getSize={() => bottomRef.current?.clientHeight ?? bottomHeight}
					onResize={clampBottom}
				/>}
				{/* One panel and one height. Keep shells mounted when the panel is hidden. */}
				<div id="workspace-bottom-dock" ref={bottomRef} hidden={!visible}
					className={large ? "min-h-0 flex-1" : "shrink-0"}
					style={large ? undefined : { height: Math.max(BOTTOM_MIN, bottomHeight), maxHeight: "min(72%, max(160px, 100% - 16rem))" }}>
					<Suspense fallback={<div className="h-full bg-bg" />}>
						<BottomDock key={workspace} visible={visible} workspace={workspace} ptyPort={ptyPort}
							tab={tab} onTabChange={setTab} large={large} toggleSize={() => setLarge(value => !value)}
							processWorkspaceId={processWorkspaceId} model={model} online={connected} onCollapse={collapse} />
					</Suspense>
				</div>
			</>}
		</div>
	);
}

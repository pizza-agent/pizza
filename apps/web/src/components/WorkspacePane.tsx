import type { ReactNode } from "react";
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { isRemoteWorkspaceKey } from "@/lib/platform";
import { useProcesses, ProcessContext } from "@/lib/processes";
import { ListTree, PanelRight, PanelBottom } from "lucide-react";
import { usePersistedState } from "@/lib/usePersistedState";
import { cn } from "@/lib/utils";
import { Z } from "@/lib/z-index";
import { ResizeHandle } from "./ResizeHandle";
import type { RightDockTab } from "./RightDock";
import { MainAgentPet } from "./MainAgentPet";
import { useMainAgentProfile } from "@/lib/main-agent-profile";

const RightDock = lazy(() => import("./RightDock"));
const BottomDock = lazy(() => import("./BottomDock"));
const ProcessDock = lazy(() => import("./ProcessDock"));

const RIGHT_MIN = 320;
const RIGHT_MAX_RATIO = 0.6;
const BOTTOM_MIN = 120;
const BOTTOM_MAX = 640;

/**
 * Wraps the routed main view (Chat) with a collapsible right dock
 * (History / Timeline) and a collapsible bottom dock (Terminal), plus the
 * top-right toggle buttons. All docks are scoped to the active workspace.
 */
export default function WorkspacePane({
	workspace,
	ptyPort,
	processWorkspaceId,
	children,
	isMain = false,
	running = false,
	connected = false,
}: {
	workspace?: string | null;
	ptyPort?: number;
	processWorkspaceId?: string;
	children: ReactNode;
	isMain?: boolean;
	running?: boolean;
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
	const [bottomHeight, setBottomHeight] = usePersistedState<number>("bottom-dock-height", 240);

	const [tasksOpen, setTasksOpen] = useState(false);
	const [large, setLarge] = useState(false);
	const [taskHeight, setTaskHeight] = usePersistedState<number>("process-dock-height", 320);
	const [retained, setRetained] = useState<{ workspace?: string | null }>();
	const tasksVisible = !!processWorkspaceId && tasksOpen && !isMain;
	const terminalVisible = bottomOpen && !tasksVisible;
	const model = useProcesses(processWorkspaceId, tasksVisible, connected);
	const showTask = (id: string) => {
		model.select(id);
		setTasksOpen(true);
	};
	useEffect(() => {
		setRetained(prev => {
			if (terminalVisible && !isMain) return { workspace };
			return prev?.workspace === workspace && !isMain ? prev : undefined;
		});
	}, [workspace, isMain, terminalVisible]);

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
		{!isMain && processWorkspaceId && <button
			type="button" aria-label={t("processes.title")} title={t("processes.title")} aria-expanded={tasksVisible}
			onClick={() => setTasksOpen(value => !value)}
			className={cn("relative flex h-8 shrink-0 items-center gap-1 rounded-lg px-2 hover:bg-surface-2",
				tasksVisible || model.count ? "text-accent" : "text-muted")}>
			<ListTree size={16} />
			{model.attention && <span className="absolute right-0.5 top-1 size-1.5 rounded-full bg-danger" />}
		</button>}
		{!isMain && <button
			type="button"
			aria-label={t("terminal.toggle")}
			aria-expanded={terminalVisible}
			onClick={() => {
				setTasksOpen(false);
				setBottomOpen(!terminalVisible);
			}}
			className={cn(
				"flex h-8 w-8 shrink-0 items-center justify-center rounded-lg transition-colors hover:bg-surface-2 focus-visible:outline-2 focus-visible:outline-accent",
				terminalVisible ? "text-accent" : "text-muted/60 hover:text-muted",
			)}
			title={t("terminal.toggle")}
		>
			<PanelBottom className="h-4 w-4" />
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
				"flex h-8 w-8 shrink-0 items-center justify-center rounded-lg transition-colors hover:bg-surface-2 focus-visible:outline-2 focus-visible:outline-accent",
				rightOpen ? "text-accent" : "text-muted/60 hover:text-muted",
			)}
			title={t(rightOpen ? "dock.closeRight" : "dock.openRight")}
		>
			<PanelRight className="h-4 w-4" />
		</button>
	</>;

	return (
		<div className="relative flex h-full flex-col">
			{/* Main row: routed view + right dock. */}
			<div className={cn("relative min-h-0 flex-1", tasksVisible && large ? "hidden" : "flex")}>
				{/* Leave room for the third control beside chat search when the right dock is closed. */}
				<div className={cn("relative min-w-0 flex-1 overflow-hidden", !rightOpen && !isMain && processWorkspaceId && "[--task-control-width:36px]")}>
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

			{tasksVisible && processWorkspaceId && <>
				{!large && <ResizeHandle orientation="horizontal" subtle invert getSize={() => taskHeight}
					onResize={height => setTaskHeight(Math.max(240, Math.min(BOTTOM_MAX, height)))} />}
				{/* Leave room for the chat header and composer at the desktop minimum height. */}
				<div className={large ? "min-h-0 flex-1" : "shrink-0 border-t border-border"}
					style={large ? undefined : { height: taskHeight, maxHeight: "min(72%, max(160px, 100% - 14rem))" }}>
					<Suspense fallback={<div className="h-full bg-bg" />}>
						<ProcessDock key={processWorkspaceId} workspaceId={processWorkspaceId} remote={isRemoteWorkspaceKey(workspace)} model={model} online={connected}
							close={() => { setLarge(false); setTasksOpen(false); }} large={large} toggleSize={() => setLarge(value => !value)} />
					</Suspense>
				</div>
			</>}
			{/* Hiding a dock must not tear down its terminal connections. */}
			{!isMain && (terminalVisible || (retained && retained.workspace === workspace)) && (
				<>
					{terminalVisible && <ResizeHandle
						orientation="horizontal"
						subtle
						invert
						getSize={() => bottomHeight}
						onResize={clampBottom}
					/>}
					<div className="shrink-0" hidden={!terminalVisible} style={{ height: bottomHeight }}>
						<Suspense fallback={<div className="h-full bg-surface" />}>
							<BottomDock key={workspace} visible={terminalVisible} workspace={workspace} ptyPort={ptyPort} onCollapse={() => setBottomOpen(false)} />
						</Suspense>
					</div>
				</>
			)}
		</div>
	);
}

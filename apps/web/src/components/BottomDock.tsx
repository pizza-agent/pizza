import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
	SquareTerminal,
	ListTree,
	Maximize2,
	Minimize2,
	ChevronDown,
	Plus,
	X,
	SplitSquareVertical,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { isRemoteWorkspaceKey } from "@/lib/platform";
import type { useProcesses } from "@/lib/processes";
import { IconButton } from "./ui";
import Terminal from "./Terminal";
import ProcessPanel from "./ProcessPanel";

export type BottomDockTab = "terminal" | "tasks";

/**
 * The bottom dock hosts interactive terminals and a pinned task tab for the
 * active workspace. Mirrors the terminal panels found in modern IDEs:
 *
 *  - A tab strip across the top; each tab owns one or more stacked terminal
 *    panes. Switching tabs keeps every PTY alive (panes are mounted but
 *    hidden while inactive).
 *  - "New tab" (+) creates a fresh single-pane tab.
 *  - "Split" (⇕) splits the focused pane vertically — stacking a new terminal
 *    below the current one. The divider between two stacked panes can be
 *    dragged up/down to resize them.
 *  - Close (×) on a tab chip closes the whole tab; close on a pane removes
 *    just that terminal.
 *
 * Collapsing the dock is owned by the parent (WorkspacePane); this component
 * only requests collapse via `onCollapse`.
 */

interface Pane {
	id: string;
	/** flex-grow weight controlling this pane's share of the tab height. */
	weight: number;
}

interface Tab {
	id: string;
	panes: Pane[];
	activePaneId: string;
}

let _seq = 0;
const uid = (p: string): string => `${p}-${++_seq}`;

const newTab = (): Tab => {
	const paneId = uid("pane");
	return { id: uid("tab"), panes: [{ id: paneId, weight: 1 }], activePaneId: paneId };
};

const MIN_PANE_RATIO = 0.12;

export default function BottomDock({
	workspace, ptyPort, visible, tab, onTabChange, processWorkspaceId, model, online, large, toggleSize, onCollapse,
}: {
	workspace?: string | null;
	ptyPort?: number;
	visible: boolean;
	tab: BottomDockTab;
	onTabChange: (tab: BottomDockTab) => void;
	processWorkspaceId?: string;
	model: ReturnType<typeof useProcesses>;
	online: boolean;
	large: boolean;
	toggleSize: () => void;
	onCollapse: () => void;
}) {
	const { t } = useTranslation();
	const [tabs, setTabs] = useState<Tab[]>(() => [newTab()]);
	const [activeTabId, setActiveTabId] = useState<string>(() => tabs[0]!.id);
	/** Per-tab body height capture for weight-based split dragging. */
	const bodyRef = useRef<HTMLDivElement | null>(null);
	const dragRef = useRef<{
		tabId: string;
		index: number;
		startY: number;
		pairPx: number;
		startFrac: number;
	} | null>(null);

	/* ---------- tabs ---------- */

	const addTab = useCallback(() => {
		setTabs((prev) => {
			const tb = newTab();
			setActiveTabId(tb.id);
			return [...prev, tb];
		});
	}, []);

	const closeTab = useCallback(
		(id: string) => {
			setTabs((prev) => {
				if (prev.length <= 1) {
					// Always keep at least one tab; reset it to a fresh pane.
					const fresh = newTab();
					setActiveTabId(fresh.id);
					return [fresh];
				}
				const idx = prev.findIndex((tb) => tb.id === id);
				const next = prev.filter((tb) => tb.id !== id);
				if (id === activeTabId) {
					const neighbor = next[Math.min(idx, next.length - 1)]!;
					setActiveTabId(neighbor.id);
				}
				return next;
			});
		},
		[activeTabId],
	);

	/* ---------- panes (vertical splits) ---------- */

	const splitPane = useCallback(() => {
		setTabs((prev) =>
			prev.map((tb) => {
				if (tb.id !== activeTabId) return tb;
				const i = tb.panes.findIndex((p) => p.id === tb.activePaneId);
				if (i < 0) return tb;
				const cur = tb.panes[i]!;
				const half = cur.weight / 2;
				const paneId = uid("pane");
				const panes = [...tb.panes];
				panes[i] = { ...cur, weight: half };
				panes.splice(i + 1, 0, { id: paneId, weight: half });
				return { ...tb, panes, activePaneId: paneId };
			}),
		);
	}, [activeTabId]);

	const closePane = useCallback((tabId: string, paneId: string) => {
		setTabs((prev) =>
			prev.flatMap((tb) => {
				if (tb.id !== tabId) return [tb];
				if (tb.panes.length <= 1) {
					// Closing the last pane of a tab closes the tab (unless it is
					// the only tab left, which we reset instead).
					if (prev.length <= 1) {
						const fresh = newTab();
						setActiveTabId(fresh.id);
						return [fresh];
					}
					if (tabId === activeTabId) {
						const idx = prev.findIndex((p) => p.id === tabId);
						const next = prev.filter((p) => p.id !== tabId);
						const neighbor = next[Math.min(idx, next.length - 1)]!;
						setActiveTabId(neighbor.id);
						return [];
					}
					return [];
				}
				const remaining = tb.panes.filter((p) => p.id !== paneId);
				// Redistribute the closed pane's weight across the survivors.
				const lost = tb.panes.find((p) => p.id === paneId)?.weight ?? 0;
				const share = remaining.length ? lost / remaining.length : 0;
				const panes = remaining.map((p) => ({ ...p, weight: p.weight + share }));
				const activePaneId = tb.activePaneId === paneId ? panes[0]!.id : tb.activePaneId;
				return [{ ...tb, panes, activePaneId }];
			}),
		);
	}, [activeTabId]);

	const focusPane = useCallback((tabId: string, paneId: string) => {
		setTabs((prev) => prev.map((tb) => (tb.id === tabId ? { ...tb, activePaneId: paneId } : tb)));
		setActiveTabId(tabId);
	}, []);

	/* ---------- split drag (up/down to resize stacked panes) ---------- */

	const onSplitPointerDown = useCallback(
		(e: React.PointerEvent, tabId: string, index: number) => {
			const body = bodyRef.current;
			const tb = tabs.find((t) => t.id === tabId);
			if (!body || !tb) return;
			e.preventDefault();
			(e.target as HTMLElement).setPointerCapture(e.pointerId);
			const totalW = tb.panes.reduce((s, p) => s + p.weight, 0) || 1;
			const sumW = tb.panes[index]!.weight + tb.panes[index + 1]!.weight;
			const pairPx = (sumW / totalW) * body.getBoundingClientRect().height;
			const startFrac = tb.panes[index]!.weight / sumW;
			dragRef.current = { tabId, index, startY: e.clientY, pairPx, startFrac };
		},
		[tabs],
	);

	const onSplitPointerMove = useCallback((e: React.PointerEvent) => {
		const drag = dragRef.current;
		if (!drag || !(e.target as HTMLElement).hasPointerCapture?.(e.pointerId)) return;
		const delta = e.clientY - drag.startY;
		const curFrac = clamp(
			drag.startFrac + delta / drag.pairPx,
			MIN_PANE_RATIO,
			1 - MIN_PANE_RATIO,
		);
		setTabs((prev) =>
			prev.map((tb) => {
				if (tb.id !== drag.tabId) return tb;
				const panes = [...tb.panes];
				const a = panes[drag.index]!;
				const b = panes[drag.index + 1]!;
				const sum = a.weight + b.weight;
				const newA = curFrac * sum;
				panes[drag.index] = { ...a, weight: newA };
				panes[drag.index + 1] = { ...b, weight: sum - newA };
				return { ...tb, panes };
			}),
		);
	}, []);

	const onSplitPointerUp = useCallback((e: React.PointerEvent) => {
		if (dragRef.current) {
			try { (e.target as HTMLElement).releasePointerCapture(e.pointerId); } catch { /* ignore */ }
		}
		dragRef.current = null;
	}, []);

	const tasksSelected = !!processWorkspaceId && tab === "tasks";
	const terminalVisible = visible && !tasksSelected;
	// Opening a log from chat must not spawn an unrelated interactive shell.
	const [openedTerminal, setOpenedTerminal] = useState(terminalVisible);
	const [toolbar, setToolbar] = useState<HTMLDivElement | null>(null);
	const strip = useRef<HTMLDivElement>(null);
	useEffect(() => {
		if (terminalVisible) setOpenedTerminal(true);
	}, [terminalVisible]);

	// The pinned tab and toolbar can change width independently of the window.
	useEffect(() => {
		const container = strip.current;
		if (!visible || !container) return;
		const current = container.querySelector<HTMLElement>("[data-current-terminal]");
		if (!current) return;
		const observer = new ResizeObserver(() => {
			current.scrollIntoView({ block: "nearest", inline: "nearest" });
		});
		observer.observe(container);
		observer.observe(current);
		return () => observer.disconnect();
	}, [visible, activeTabId]);

	const tabClass = (active: boolean) => cn(
		"relative flex h-7 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg px-1.5 @min-[560px]/dock:px-2.5 text-xs font-medium transition-colors focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent",
		active ? "bg-surface-2 text-accent" : "text-muted hover:bg-surface-2/60 hover:text-fg",
	);
	const tasksLabel = t("processes.title");
	const tabTitle = (i: number) => tabs.length > 1 ? t("terminal.title") + " " + (i + 1) : t("terminal.title");

	return (
		<div className="@container/dock flex h-full min-h-0 flex-col bg-bg">
			<div data-tauri-drag-region={large ? "deep" : undefined}
				className={cn("flex shrink-0 items-center gap-2 border-b border-border/60 px-2",
					large ? "h-11 ml-[var(--window-controls-width,0px)]" : "h-10")}>
				<div className="flex min-w-0 items-center gap-0.5" role="tablist" aria-label={t("terminal.title")}
					onKeyDown={event => {
						if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
						const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
						const current = buttons.indexOf(event.target as HTMLButtonElement);
						if (current < 0) return;
						event.preventDefault();
						const next = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1
							: (current + (event.key === "ArrowRight" ? 1 : -1) + buttons.length) % buttons.length;
						buttons[next]?.click();
						buttons[next]?.focus();
					}}>
					<div ref={strip} className="scrollbar-hide flex min-w-0 items-center gap-0.5 overflow-x-auto">
						{tabs.map((tb, i) => {
							const selected = !tasksSelected && tb.id === activeTabId;
							return <div key={tb.id} data-current-terminal={tb.id === activeTabId || undefined}
								className="group relative flex shrink-0 items-center">
								<button type="button" role="tab" aria-selected={selected} aria-label={tabTitle(i)}
									tabIndex={selected ? 0 : -1} aria-controls={tb.id}
									onClick={() => { setActiveTabId(tb.id); onTabChange("terminal"); }}
									title={tabTitle(i)}
									className={cn(tabClass(selected), tabs.length > 1 && "gap-1 pr-6 @min-[560px]/dock:gap-1.5 @min-[560px]/dock:pr-7")}>
									{tb.panes.length > 1 ? <SplitSquareVertical size={14} /> : <SquareTerminal size={14} />}
									<span className={cn(tabs.length > 1 && "hidden @min-[560px]/dock:inline")}>{tabTitle(i)}</span>
									{tabs.length > 1 && <span className="tabular-nums @min-[560px]/dock:hidden">{i + 1}</span>}
								</button>
								{tabs.length > 1 && <button type="button" onClick={() => closeTab(tb.id)}
									className="absolute right-1 grid size-5 place-items-center rounded text-muted opacity-0 hover:bg-danger/10 hover:text-danger focus-visible:opacity-100 group-hover:opacity-100"
									title={t("terminal.closeTab")} aria-label={t("terminal.closeTab") + " " + tabTitle(i)}>
									<X size={12} />
								</button>}
							</div>;
						})}
					</div>
					{processWorkspaceId && <button type="button" role="tab" aria-label={tasksLabel} aria-selected={tasksSelected}
						tabIndex={tasksSelected ? 0 : -1} aria-controls="workspace-tasks"
						title={model.count ? tasksLabel + " · " + t("processes.count", { n: model.count }) : tasksLabel}
						className={tabClass(tasksSelected)} onClick={() => onTabChange("tasks")}>
						<ListTree size={14} />
						<span className="hidden @min-[400px]/dock:inline">{tasksLabel}</span>
						{model.count > 0 && <span aria-hidden className="rounded-full bg-accent/10 px-1.5 text-[10px] leading-4 tabular-nums text-accent">{model.count}</span>}
						{model.attention && <span className="size-1.5 rounded-full bg-danger" />}
					</button>}
				</div>
				<div className="ml-auto flex shrink-0 items-center gap-0.5">
					<div ref={setToolbar} className="flex items-center gap-0.5 empty:hidden" />
					{!tasksSelected && <>
						<IconButton title={t("terminal.newTab")} onClick={addTab}><Plus size={15} /></IconButton>
						<IconButton title={t("terminal.split")} onClick={splitPane}><SplitSquareVertical size={14} /></IconButton>
					</>}
					{(!tasksSelected || model.tasks.length > 0) && <span className="mx-1 h-3.5 w-px bg-border" />}
					<IconButton title={t(large ? "terminal.restore" : "terminal.expand")} onClick={toggleSize}>
						{large ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
					</IconButton>
					<IconButton title={t("terminal.collapse")} onClick={onCollapse}><ChevronDown size={15} /></IconButton>
				</div>
			</div>
			{processWorkspaceId && <ProcessPanel key={processWorkspaceId} workspaceId={processWorkspaceId}
				visible={visible && tasksSelected} toolbar={toolbar} remote={isRemoteWorkspaceKey(workspace)}
				model={model} online={online} />}
			<div ref={bodyRef} hidden={tasksSelected} className="relative min-h-0 flex-1">
				{tabs.map((tb, i) => {
					const active = tb.id === activeTabId;
					return (
						<div
							key={tb.id} id={tb.id} role="tabpanel" aria-label={tabTitle(i)}
							className={cn("h-full w-full", active ? "flex flex-col" : "hidden")}
						>
							{(terminalVisible || openedTerminal) && tb.panes.map((pane, i) => (
								<div key={pane.id} className="group/pane relative flex min-h-0 flex-col" style={{ flexGrow: pane.weight, flexBasis: 0 }}>
									<div
										className="relative min-h-0 flex-1"
										onFocus={() => focusPane(tb.id, pane.id)}
										onMouseDown={() => focusPane(tb.id, pane.id)}
									>
										<Terminal workspace={workspace} ptyPort={ptyPort} visible={terminalVisible && active} />
										{tb.panes.length > 1 && (
											<button
												onClick={() => closePane(tb.id, pane.id)}
												className="absolute right-1.5 top-1.5 z-10 flex h-5 w-5 items-center justify-center rounded bg-surface-2/80 text-muted opacity-0 transition-opacity hover:bg-danger/20 hover:text-danger group-hover/pane:opacity-100"
												title={t("terminal.closePane")}
											>
												<X className="h-3 w-3" />
											</button>
										)}
									</div>
									{i < tb.panes.length - 1 && (
										<div
											onPointerDown={(e) => onSplitPointerDown(e, tb.id, i)}
											onPointerMove={onSplitPointerMove}
											onPointerUp={onSplitPointerUp}
											className="h-1 shrink-0 cursor-row-resize bg-transparent transition-colors hover:bg-accent/30"
										/>
									)}
								</div>
							))}
						</div>
					);
				})}
			</div>
		</div>
	);
}

function clamp(v: number, lo: number, hi: number): number {
	return Math.min(hi, Math.max(lo, v));
}

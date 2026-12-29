import { useContext, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { ChevronDown, ChevronUp, SquareTerminal } from "lucide-react";
import { useTranslation } from "react-i18next";
import { isLive, message, ProcessContext } from "@/lib/processes";
import { Z } from "@/lib/z-index";
import { cn } from "@/lib/utils";
import { StopProcessButton } from "./StopProcessButton";

export function BackgroundCommands() {
	const context = useContext(ProcessContext);
	const { t } = useTranslation();
	const wrapper = useRef<HTMLDivElement>(null);
	const menu = useRef<HTMLDivElement>(null);
	const trigger = useRef<HTMLButtonElement>(null);
	const panelId = useId();
	const [expanded, setExpanded] = useState(false);
	const [now, setNow] = useState(Date.now);
	const [error, setError] = useState("");
	const tasks = context?.model.tasks.filter(task => !task.foreground && isLive(task)) ?? [];
	const visible = tasks.length > 0;
	const open = visible && expanded;

	useEffect(() => {
		if (!visible) {
			setExpanded(false);
			setError("");
		}
	}, [visible]);

	useEffect(() => {
		if (!open) return;
		const dismissOutside = (event: Event) => {
			if (!wrapper.current?.contains(event.target as Node)) setExpanded(false);
		};
		const escape = (event: KeyboardEvent) => {
			if (event.key !== "Escape") return;
			event.preventDefault();
			event.stopPropagation();
			setExpanded(false);
			trigger.current?.focus();
		};
		const timer = window.setInterval(() => setNow(Date.now()), 1000);
		document.addEventListener("pointerdown", dismissOutside, true);
		document.addEventListener("focusin", dismissOutside, true);
		document.addEventListener("keydown", escape, true);
		return () => {
			window.clearInterval(timer);
			document.removeEventListener("pointerdown", dismissOutside, true);
			document.removeEventListener("focusin", dismissOutside, true);
			document.removeEventListener("keydown", escape, true);
		};
	}, [open]);

	// An open terminal can leave only a single row of space above the composer.
	// Keep every command reachable, even at the minimum desktop window height.
	useLayoutEffect(() => {
		const panel = menu.current;
		const anchor = wrapper.current;
		if (!open || !panel || !anchor) return;
		const fit = () => {
			const above = anchor.getBoundingClientRect().top - 16;
			const below = above < Math.min(144, panel.scrollHeight);
			panel.style.maxHeight = below ? "144px" : `min(17rem, 38vh, ${above}px)`;
			panel.style.bottom = below ? "auto" : "100%";
			panel.style.top = below ? "100%" : "auto";
		};
		fit();
		window.addEventListener("resize", fit);
		return () => window.removeEventListener("resize", fit);
	}, [open, tasks.length]);

	if (!visible || !context) return null;
	const { model, online, show } = context;
	const notice = online ? error || model.error : t("processes.disconnected");
	const label = t("processes.commands", { count: tasks.length });
	const Chevron = open ? ChevronDown : ChevronUp;
	const elapsed = (start: number) => {
		const seconds = Math.max(0, Math.floor((now - start) / 1000));
		if (seconds < 60) return t("mainAgent.timeSeconds", { count: seconds });
		if (seconds < 3600) return t("mainAgent.timeMinutes", { count: Math.floor(seconds / 60) });
		return t("mainAgent.timeHours", { count: Math.floor(seconds / 3600) });
	};
	const stop = async (id: string) => {
		setError("");
		try {
			await model.act({ op: "stop", id });
		} catch (e) {
			setError(message(e));
			void model.refresh();
		}
	};

	return (
		<div ref={wrapper} className="relative mb-2 flex justify-center">
			<button
				ref={trigger} type="button" aria-expanded={open} aria-controls={open ? panelId : undefined}
				onClick={() => { setNow(Date.now()); setExpanded(!open); }}
				className="inline-flex h-7 items-center gap-2 rounded-full border border-border bg-bg px-3 text-xs text-fg shadow-[0_1px_4px_rgb(0_0_0/0.13)] transition-colors hover:bg-surface aria-expanded:bg-surface focus-visible:outline-2 focus-visible:outline-accent"
			>
				<SquareTerminal size={13} className="text-warning" />
				{label}
				<Chevron size={13} className="text-muted" />
			</button>
			{open && <div ref={menu} id={panelId} role="group" aria-label={label}
				className={cn("absolute inset-x-0 mx-auto my-2 max-w-[580px] overflow-y-auto overscroll-contain rounded-[14px] border border-border bg-bg p-1 shadow-[0_8px_24px_rgb(0_0_0/0.14)]", Z.menu)}>
				{notice && <p role="alert" className="px-3 py-1 text-xs text-danger">{notice}</p>}
				{tasks.map(task => (
					<div key={task.id} className="flex items-center gap-1 rounded-[10px] pr-1 hover:bg-surface focus-within:bg-surface">
						<button type="button" title={task.command} aria-label={t("processes.view") + " " + task.command} onClick={() => show(task.id)}
							className="flex h-9 min-w-0 flex-1 items-center gap-2.5 rounded-[10px] pl-3 pr-1 text-left focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent">
							<span className="size-2.5 shrink-0 rounded-full border-[1.5px] border-warning" aria-hidden="true" />
							<span className="min-w-0 flex-1 truncate font-mono text-[13px]">{task.command}</span>
							<span className="shrink-0 text-[11px] tabular-nums text-muted">{elapsed(task.startedAt)}</span>
						</button>
						<StopProcessButton task={task} disabled={model.busy || !online} onStop={() => void stop(task.id)} />
					</div>
				))}
			</div>}
		</div>
	);
}

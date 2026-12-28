import { createPortal } from "react-dom";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ArrowUpRight, Bell, BellRing, CheckCircle2, CircleSlash, CircleX, CornerDownRight, Keyboard, ListFilter, Loader2, Play, Plus, RotateCw, Square, Trash2, X } from "lucide-react";
import type { ProcessInfo, ProcessRequest } from "@tomsun28/pizza-protocol";
import { cn } from "@/lib/utils";
import { openExternal } from "@/lib/transport";
import { isLive, message, type useProcesses } from "@/lib/processes";
import { Button, IconButton } from "./ui";
import { StopProcessButton } from "./StopProcessButton";
import ProcessTerminal from "./ProcessTerminal";

type Model = ReturnType<typeof useProcesses>;
const indicators = {
	running: [Play, "text-accent"],
	stopping: [Loader2, "text-warning motion-safe:animate-spin"],
	succeeded: [CheckCircle2, "text-accent"],
	failed: [CircleX, "text-danger"],
	stopped: [CircleSlash, "text-muted"],
} as const;

function elapsed(task: ProcessInfo, now: number) {
	const s = Math.max(0, Math.floor(((task.endedAt ?? now) - task.startedAt) / 1000));
	const pad = (n: number) => String(n).padStart(2, "0");
	return (s >= 3600 ? Math.floor(s / 3600) + ":" : "") + pad(Math.floor(s / 60) % 60) + ":" + pad(s % 60);
}

function Indicator({ task }: { task: ProcessInfo }) {
	const { t } = useTranslation(undefined, { keyPrefix: "processes" });
	const [Icon, color] = indicators[task.state];
	return <Icon className={cn("shrink-0", color)} size={14} aria-label={t(task.state)} />;
}

export default function ProcessPanel({ workspaceId, remote, model, online, visible, toolbar }: {
	workspaceId: string;
	remote: boolean;
	model: Model;
	online: boolean;
	visible: boolean;
	toolbar: HTMLDivElement | null;
}) {
	const { t } = useTranslation(undefined, { keyPrefix: "processes" });
	const { tasks, selected, selection, count, error, busy, select } = model;
	const [creating, setCreating] = useState(false);
	const [draft, setDraft] = useState("");
	const [notify, setNotify] = useState(false);
	const [controlId, setControlId] = useState<string>();
	const [notice, setNotice] = useState("");
	const [now, setNow] = useState(Date.now);
	const [onlyLive, setOnlyLive] = useState(false);
	const field = useRef<HTMLInputElement>(null);
	const activeRow = useRef<HTMLDivElement>(null);
	const active = tasks.filter(isLive);
	const list = onlyLive ? active : [...active, ...tasks.filter(task => !isLive(task))];
	const task = onlyLive && selected && !isLive(selected) ? list[0] : selected;
	const locked = busy || !online;
	const control = task && task.id === controlId && task.state === "running";
	const launch = creating || !tasks.length;
	useEffect(() => {
		if (!visible || !count) return;
		setNow(Date.now());
		const timer = window.setInterval(() => setNow(Date.now()), 1000);
		return () => window.clearInterval(timer);
	}, [count, visible]);
	useEffect(() => {
		if (visible && launch && creating) field.current?.focus();
	}, [visible, launch, creating]);
	useLayoutEffect(() => {
		if (!selection?.fromChat) return;
		setCreating(false);
		setOnlyLive(false);
		setNotice("");
	}, [selection]);
	useLayoutEffect(() => {
		if (!visible || launch) return;
		activeRow.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
	}, [visible, launch, task?.id, onlyLive]);
	useEffect(() => {
		setControlId(undefined);
	}, [task?.id, visible]);
	async function act(request: ProcessRequest) {
		setNotice("");
		try {
			if (!await model.act(request)) return;
			if (request.op === "start" || request.op === "restart") {
				setDraft("");
				setNotify(false);
				setCreating(false);
				setOnlyLive(false);
			}
		} catch (e) { setNotice(message(e)); }
	}
	// Keep the command draft across tabs, but stop polling the log and release
	// keyboard control whenever the user leaves this panel.
	if (!visible) return <section id="workspace-tasks" role="tabpanel" aria-label={t("title")} hidden />;
	return <section id="workspace-tasks" role="tabpanel" aria-label={t("title")} className="@container flex min-h-0 flex-1 flex-col bg-bg text-fg">
		{toolbar && createPortal(<>
			{!launch && <button type="button" aria-label={t("new")} title={t("new")} disabled={locked}
				onClick={() => { setCreating(true); setControlId(undefined); }}
				className="flex h-6 items-center gap-1 rounded px-1.5 text-xs font-medium hover:bg-surface-2 disabled:opacity-40">
				<Plus size={14} /><span className="hidden @min-[560px]/dock:inline">{t("new")}</span>
			</button>}
			{tasks.length > 0 && <IconButton title={t("onlyRunning")} active={onlyLive} onClick={() => setOnlyLive(!onlyLive)}><ListFilter size={15} /></IconButton>}
			{tasks.length > count && <IconButton title={t("clear")} disabled={locked} onClick={() => act({ op: "clear" })}><Trash2 size={14} /></IconButton>}
		</>, toolbar)}
		{(!online || error || notice) && <div role="alert" className="flex items-center justify-between gap-2 bg-danger/10 px-3 py-1.5 text-xs text-danger">
			<span className="truncate">{!online ? t("disconnected") : notice || error}</span>
			{online && <button className="underline" onClick={() => { setNotice(""); void model.refresh(); }}>{t("retry")}</button>}
		</div>}
		<div className="flex min-h-0 flex-1 flex-col @[560px]:flex-row">
			{!!list.length && <div className={cn(
				"shrink-0 gap-1 overflow-auto border-b border-border p-1 @[560px]:p-1.5 @[560px]:w-[clamp(180px,26%,320px)] @[560px]:flex-col @[560px]:border-b-0 @[560px]:border-r",
				launch || list.length === 1 ? "hidden @[560px]:flex" : "flex",
			)}>
				{list.map(row => <div key={row.id} ref={row.id === task?.id ? activeRow : null} className={cn("flex w-52 shrink-0 items-center rounded-md pr-1 hover:bg-surface @[560px]:w-full",
					row.id === task?.id && !launch && "bg-surface-2")}>
					<button type="button" className="min-w-0 flex-1 rounded-md py-1.5 pl-2 pr-1 text-left text-xs @[560px]:space-y-1 @[560px]:py-2"
						aria-pressed={row.id === task?.id && !launch} title={row.command} onClick={() => { select({ id: row.id }); setCreating(false); setNotice(""); }}>
						<span className="flex items-center gap-1.5"><Indicator task={row} /><span className="flex-1 truncate font-mono font-medium">{row.command}</span>
							<span className="text-[10px] tabular-nums text-muted">{elapsed(row, now)}</span></span>
						<span className="hidden truncate pl-5 text-[11px] text-fg/65 @[560px]:block">{row.foreground ? t("foreground") : row.url || row.preview || t(row.state)}</span>
					</button>
					{isLive(row) && <StopProcessButton task={row} disabled={locked} onStop={() => act({ op: "stop", id: row.id })} />}
				</div>)}
			</div>}
			{!launch && !list.length && <div className="m-auto text-xs text-muted">{t("noActive")}</div>}
			{launch ? <form className="m-auto w-full max-w-xl space-y-2 overflow-auto p-3 @[560px]:space-y-3 @[560px]:p-4" onSubmit={e => {
				e.preventDefault();
				if (!locked && draft.trim()) void act({ op: "start", command: draft.trim(), notify });
			}}>
				<div className="flex items-center gap-2">
					<label htmlFor="task-command" className="text-[13px] font-semibold">{t("launch")}</label>
					{tasks.length > 0 && <button type="button" className="ml-auto" aria-label={t("cancel")} onClick={() => setCreating(false)}><X size={15} /></button>}
				</div>
				<div className="flex gap-2">
					<div className="flex min-w-0 flex-1 items-center gap-2 rounded-lg border border-border px-3 focus-within:border-accent">
						<span className="text-accent">$</span>
						<input id="task-command" ref={field} className="h-9 min-w-0 flex-1 bg-transparent font-mono text-[13px] outline-none" spellCheck={false}
							placeholder="npm run dev" value={draft} onChange={event => setDraft(event.target.value)} />
					</div>
					<Button type="submit" tone="accent" disabled={locked || !draft.trim()} iconLeft={<Play size={13} />}>{t("start")}</Button>
				</div>
				<p className="text-xs leading-relaxed text-fg/65">{t("hint")}</p>
				<label className="flex items-center gap-2 text-xs"><input type="checkbox" checked={notify} onChange={e => setNotify(e.target.checked)} />{t("followUp")}</label>
			</form> : task && <div className="flex min-h-0 min-w-0 flex-1 flex-col">
				<div className="flex flex-wrap items-center gap-1 border-b border-border px-3 py-1 @[560px]:py-1.5">
					<div className="mr-auto flex min-w-24 flex-1 items-center gap-1.5 text-xs">
						<Indicator task={task} /><span title={task.command} className="truncate font-mono">{task.command}</span>
					</div>
					{task.state === "running" && <>
						{task.foreground && <Button size="sm" variant="outline" disabled={locked} iconLeft={<CornerDownRight size={14} />} onClick={() => act({ op: "background", id: task.id })}>{t("detach")}</Button>}
						{task.interactive && <Button size="sm" variant="outline" tone={control ? "accent" : "neutral"} disabled={locked}
							iconLeft={<Keyboard size={14} />} onClick={() => setControlId(control ? undefined : task.id)}>{t(control ? "release" : "control")}</Button>}
						{task.sessionId && <IconButton title={t(task.notify ? "unnotify" : "followUp")} active={task.notify} disabled={locked}
							onClick={() => act({ op: "notify", id: task.id, enabled: !task.notify })}>{task.notify ? <BellRing size={14} /> : <Bell size={14} />}</IconButton>}
						<Button size="sm" tone="danger" variant="ghost" disabled={locked} iconLeft={<Square size={12} />} onClick={() => act({ op: "stop", id: task.id })}>{t("stop")}</Button>
					</>}
					{!isLive(task) && <>
						<Button size="sm" variant="outline" disabled={locked} iconLeft={<RotateCw size={13} />} onClick={() => act({ op: "restart", id: task.id })}>{t("restart")}</Button>
						<IconButton title={t("remove")} disabled={locked} onClick={() => act({ op: "remove", id: task.id })}><X size={15} /></IconButton>
					</>}
				</div>
				{online && <ProcessTerminal key={task.id} workspaceId={workspaceId} id={task.id} interactive={task.interactive} control={!!control} />}
				<div className="flex shrink-0 items-center gap-3 overflow-x-auto whitespace-nowrap border-t border-border px-3 py-1.5 text-[11px] tabular-nums text-fg/70">
					<span role="status" className={cn(task.state === "failed" && "text-danger", control && "text-accent")}>{t(control ? "typing" : task.foreground ? "foreground" : task.state)}{task.exitCode !== undefined && " · " + task.exitCode}</span>
					<span>{t(task.origin)}</span>
					{isLive(task) && !control && <span>{t("readOnly")}</span>}
					{task.pid && <span>PID {task.pid}</span>}
					{task.cpu !== undefined && <span>CPU {task.cpu.toFixed(1)}%</span>}
					{task.rssKB !== undefined && <span>{Math.round(task.rssKB / 1024)} MB</span>}
					{task.url && !remote && isLive(task) && <button className="ml-auto inline-flex items-center gap-1 text-accent hover:underline" onClick={() => void openExternal(task.url!)}>{task.url}<ArrowUpRight size={12} /></button>}
				</div>
			</div>}
		</div>
	</section>;
}

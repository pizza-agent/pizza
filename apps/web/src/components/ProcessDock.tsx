import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ArrowUpRight, Bell, BellRing, CheckCircle2, ChevronDown, CircleSlash, CircleX, CornerDownRight, Keyboard, ListFilter, Loader2, Maximize2, Minimize2, Play, Plus, RotateCw, Square, TerminalSquare, Trash2, X } from "lucide-react";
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

export default function ProcessDock({ workspaceId, remote, model, close, large, toggleSize, online }: {
	workspaceId: string; remote: boolean; model: Model; close: () => void; large: boolean; toggleSize: () => void; online: boolean;
}) {
	const { t } = useTranslation(undefined, { keyPrefix: "processes" });
	const { tasks, selected, count, error, busy, select } = model;
	const [creating, setCreating] = useState(false);
	const [draft, setDraft] = useState("");
	const [notify, setNotify] = useState(false);
	const [controlId, setControlId] = useState<string>();
	const [notice, setNotice] = useState("");
	const [now, setNow] = useState(Date.now);
	const [onlyLive, setOnlyLive] = useState(false);
	const field = useRef<HTMLInputElement>(null);
	const active = tasks.filter(isLive);
	const list = onlyLive ? active : [...active, ...tasks.filter(task => !isLive(task))];
	const task = onlyLive && selected && !isLive(selected) ? list[0] : selected;
	const locked = busy || !online;
	const control = task && task.id === controlId && task.state === "running";
	const launch = creating || !tasks.length;
	useEffect(() => {
		if (!count) return;
		const timer = window.setInterval(() => setNow(Date.now()), 1000);
		return () => window.clearInterval(timer);
	}, [count]);
	useEffect(() => {
		if (launch) field.current?.focus();
	}, [launch]);
	useEffect(() => {
		setControlId(undefined);
	}, [task?.id]);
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
	return <section aria-label={t("title")} className="@container flex h-full min-h-0 flex-col bg-bg text-fg">
		<div data-tauri-drag-region={large ? "deep" : undefined}
			className={cn("flex shrink-0 items-center gap-1 overflow-x-auto whitespace-nowrap border-b border-border px-2 text-xs",
				large ? "h-11 ml-[var(--window-controls-width,0px)]" : "h-10")}>
			<TerminalSquare className="mx-1 text-muted" size={15} />
			<strong>{t("title")}</strong>
			{count > 0 && <span className="ml-1 hidden @[420px]:inline-flex items-center gap-1.5 text-accent"><span className="size-1.5 rounded-full bg-current" />{t("count", { n: count })}</span>}
			<div className="flex-1" />
			{!launch && <Button variant="ghost" size="sm" disabled={locked} iconLeft={<Plus size={14} />} onClick={() => { setCreating(true); setControlId(undefined); }}>{t("new")}</Button>}
			{tasks.length > 0 && <IconButton title={t("onlyRunning")} active={onlyLive} onClick={() => setOnlyLive(!onlyLive)}><ListFilter size={15} /></IconButton>}
			{tasks.length > count && <IconButton title={t("clear")} disabled={locked} onClick={() => act({ op: "clear" })}><Trash2 size={14} /></IconButton>}
			<IconButton title={t(large ? "restore" : "expand")} onClick={toggleSize}>{large ? <Minimize2 size={14} /> : <Maximize2 size={14} />}</IconButton>
			<IconButton title={t("collapse")} onClick={close}><ChevronDown size={16} /></IconButton>
		</div>
		{(!online || error || notice) && <div role="alert" className="flex items-center justify-between gap-2 bg-danger/10 px-3 py-1.5 text-xs text-danger">
			<span className="truncate">{!online ? t("disconnected") : notice || error}</span>
			{online && <button className="underline" onClick={() => { setNotice(""); void model.refresh(); }}>{t("retry")}</button>}
		</div>}
		<div className="flex min-h-0 flex-1 flex-col @[560px]:flex-row">
			{!!tasks.length && <div className="flex max-h-20 shrink-0 gap-1 overflow-auto border-b border-border p-1.5 @[560px]:max-h-none @[560px]:w-[clamp(180px,26%,320px)] @[560px]:flex-col @[560px]:border-b-0 @[560px]:border-r">
				{list.map(row => <div key={row.id} className={cn("flex w-52 shrink-0 items-center rounded-md pr-1 hover:bg-surface @[560px]:w-full",
					row.id === task?.id && !launch && "bg-surface-2")}>
					<button type="button" className="min-w-0 flex-1 space-y-1 rounded-md py-2 pl-2 pr-1 text-left text-xs"
						aria-pressed={row.id === task?.id && !launch} title={row.command} onClick={() => { select(row.id); setCreating(false); setNotice(""); }}>
						<span className="flex items-center gap-1.5"><Indicator task={row} /><span className="flex-1 truncate font-mono font-medium">{row.command}</span>
							<span className="text-[10px] tabular-nums text-muted">{elapsed(row, now)}</span></span>
						<span className="block truncate pl-5 text-[11px] text-fg/65">{row.foreground ? t("foreground") : row.url || row.preview || t(row.state)}</span>
					</button>
					{isLive(row) && <StopProcessButton task={row} disabled={locked} onStop={() => act({ op: "stop", id: row.id })} />}
				</div>)}
				{!list.length && <span className="p-2 text-xs text-muted">{t("noActive")}</span>}
			</div>}
			{launch ? <form className="m-auto w-full max-w-xl space-y-3 overflow-auto p-4" onSubmit={e => {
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
				<div className="flex flex-wrap items-center gap-1 border-b border-border px-3 py-1.5">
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

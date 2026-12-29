import { useState } from "react";
import { useTranslation } from "react-i18next";
import {
	BellOff, Bot, Check, CheckCircle2, ChevronRight, CircleAlert, CircleCheck, CircleX,
	Clock3, Globe, Inbox, MessageSquare, Pencil, RefreshCw, Terminal, Trash2, X,
} from "lucide-react";
import type { RadarRequest, RadarSnapshot, WatchIncident, WatchRule } from "@tomsun28/pizza-protocol";
import { formatInterval, watchDraft } from "@/lib/radar";
import { cn } from "@/lib/utils";
import { Button, IconButton, MiniSwitch } from "../ui";
import { ErrorText, Timestamp } from "./shared";

type WatchActionOp = Extract<RadarRequest, {
	op: "checkWatch" | "pauseWatch" | "resumeWatch" | "deleteWatch" | "readWatchEvent" | "muteWatchEvent" | "unmuteWatchEvent" | "resolveWatchEvent";
}>;

const incidentStates = {
	open: { icon: CircleX, color: "text-danger" },
	observing: { icon: Clock3, color: "text-warning" },
	resolved: { icon: CircleCheck, color: "text-accent" },
	muted: { icon: BellOff, color: "text-fg/65" },
	cancelled: { icon: X, color: "text-fg/65" },
	expired: { icon: Clock3, color: "text-fg/65" },
};

export function WatchIncidentRow({ item, locked, history, act, analyze }: {
	item: WatchIncident;
	locked: boolean;
	history: boolean;
	act: (req: WatchActionOp) => void;
	analyze: (text: string) => void;
}) {
	const { t, i18n } = useTranslation(undefined, { keyPrefix: "radar" });
	const [expanded, setExpanded] = useState(!history && item.state === "open");
	const { icon: StateIcon, color } = incidentStates[item.state];
	const SourceIcon = item.source.kind === "command" ? Terminal : Globe;
	const isOpen = item.state === "open";
	const sourceLabel = item.source.kind === "command" ? item.source.command : item.source.url;

	return <article className="py-0.5">
		<button type="button" aria-expanded={expanded} onClick={() => setExpanded(e => !e)}
			className="flex w-full items-start gap-2 rounded-lg px-2 py-2 text-left hover:bg-surface-2">
			<StateIcon className={cn("mt-0.5 shrink-0", color)} size={15} />
			<div className="min-w-0 flex-1 space-y-1">
				<div className="flex flex-wrap items-center gap-1.5">
					<SourceIcon size={12} className="shrink-0 text-muted" />
					<span className="truncate font-semibold">{item.watchName}</span>
					<span className={cn("text-[11px]", color)}>{t("watchState_" + item.state, { defaultValue: t(item.state) })}</span>
					{isOpen && !item.read && <span className="size-1.5 rounded-full bg-danger" aria-label={t("unread")} />}
				</div>
				<p className="truncate text-[11px] text-fg/80">{item.last.summary}</p>
				{item.dispatch && <span className={cn("inline-flex items-center gap-1 text-[10px]",
					item.dispatch.error ? "text-warning" : "text-accent")}>
					<Bot size={11} />
					{item.dispatch.error ? t("dispatchFailed", { error: item.dispatch.error }) : t("dispatchedToAgent")}
				</span>}
			</div>
			<span className="mt-0.5 flex shrink-0 items-center gap-1 text-[11px] text-muted">
				<Timestamp at={item.closedAt ?? item.openedAt ?? item.first} />
				<ChevronRight size={14} className={cn("motion-safe:transition-transform", expanded && "rotate-90")} />
			</span>
		</button>
		{expanded && <div className="space-y-2 pb-2 pl-7 pr-2">
			<div className="space-y-1.5 rounded-lg bg-surface-2 p-2 text-[11px]">
				<div className="truncate font-mono text-fg/75" title={sourceLabel}>{sourceLabel}</div>
				<div className="flex flex-wrap gap-x-3 gap-y-1 text-muted">
					<span>{t("first")} <Timestamp full at={item.first} /></span>
					<span>{t("triggersCount", { n: item.triggers })}</span>
					<span>{item.last.durationMs}ms</span>
				</div>
				{item.last.snippet && <pre className="max-h-24 overflow-auto whitespace-pre-wrap break-all rounded bg-bg/70 p-1.5 font-mono text-[10px] text-fg/80">
					{item.last.snippet}
				</pre>}
			</div>
			{item.state === "muted" && <Button size="sm" variant="outline" disabled={locked} iconLeft={<Inbox size={13} />}
				onClick={() => act({ op: "unmuteWatchEvent", incidentId: item.id })}>{t("restore")}</Button>}
			{isOpen && <div className="flex flex-wrap items-center gap-1.5">
				<Button size="sm" tone="accent" iconLeft={<MessageSquare size={13} />}
					onClick={() => analyze(watchDraft(item, i18n.language.startsWith("zh")))}>{t("askAgent")}</Button>
				<Button size="sm" variant="outline" disabled={locked} iconLeft={<CheckCircle2 size={13} />}
					onClick={() => act({ op: "resolveWatchEvent", incidentId: item.id })}>{t("resolveEvent")}</Button>
				{!item.read && <IconButton title={t("markRead")} disabled={locked}
					onClick={() => act({ op: "readWatchEvent", incidentId: item.id })}><Check size={14} /></IconButton>}
				<Button size="sm" variant="ghost" disabled={locked} iconLeft={<BellOff size={13} />}
					onClick={() => act({ op: "muteWatchEvent", incidentId: item.id })}>{t("mute")}</Button>
			</div>}
		</div>}
	</article>;
}

export function WatchRow({ data, watch, locked, checking, act, onEdit }: {
	data: RadarSnapshot;
	watch: WatchRule;
	locked: boolean;
	checking?: boolean;
	act: (req: WatchActionOp) => void;
	onEdit: (watch: WatchRule) => void;
}) {
	const { t, i18n } = useTranslation(undefined, { keyPrefix: "radar" });
	const zh = i18n.language.startsWith("zh");
	const [expanded, setExpanded] = useState(false);
	const [armedDelete, setArmedDelete] = useState(false);
	const health = data.watchHealth[watch.id];
	const last = health?.last;
	const SourceIcon = watch.source.kind === "command" ? Terminal : Globe;
	const target = { watchId: watch.id, revision: watch.revision };
	const offline = locked || (watch.source.kind === "http" && data.offline);
	const sourceDetail = watch.source.kind === "command" ? watch.source.command : `${watch.source.method ?? "GET"} ${watch.source.url}`;
	const statusTone = !watch.enabled
		? "text-muted"
		: health?.error || last?.triggered
			? "text-danger"
			: last
				? "text-accent"
				: "text-muted";
	const statusLabel = !watch.enabled
		? t("paused")
		: checking
			? t("checking")
			: health?.error
				? t("failedChecks", { n: health.failures ?? 1 })
				: last
					? last.triggered ? t("probeTriggered") : t("probeHealthy")
					: t("waiting");

	return <article className="py-0.5">
		<div className="group flex items-center gap-1 rounded-lg pr-1.5 hover:bg-surface-2">
			<button type="button" aria-expanded={expanded} onClick={() => { setExpanded(e => !e); setArmedDelete(false); }}
				className="flex min-w-0 flex-1 items-start gap-1.5 rounded-lg py-2 pl-2 pr-1 text-left">
				<ChevronRight size={14} className={cn("mt-0.5 shrink-0 text-muted", expanded && "rotate-90")} />
				<SourceIcon size={14} className="mt-0.5 shrink-0 text-muted" />
				<span className="min-w-0 flex-1">
					<span className="flex items-center gap-1.5">
						<span className={cn("truncate font-medium", !watch.enabled && "text-muted line-through")}>{watch.name}</span>
						{watch.action.kind === "agent" && <span title={t("actionAgent")} className="shrink-0 text-accent"><Bot size={12} /></span>}
					</span>
					<span className="mt-0.5 flex flex-wrap items-center gap-x-2 text-[11px] text-muted">
						<span className={cn("inline-flex items-center gap-1", statusTone)}>
							{health?.error || last?.triggered ? <CircleAlert size={11} /> : last && watch.enabled ? <CircleCheck size={11} /> : null}
							{statusLabel}
						</span>
						<span>{t("everyInterval", { interval: formatInterval(watch.intervalSeconds, zh) })}</span>
						{health?.checked && <Timestamp at={health.checked} />}
					</span>
				</span>
			</button>
			<div className="flex shrink-0 items-center gap-1">
				{watch.enabled && <IconButton title={t("check")} disabled={offline}
					onClick={() => act({ op: "checkWatch", ...target })}>
					<RefreshCw size={13} className={checking ? "motion-safe:animate-spin" : ""} />
				</IconButton>}
				<MiniSwitch checked={watch.enabled} disabled={locked}
					aria-label={t(watch.enabled ? "pause" : "resume")}
					onChange={enabled => act({ op: enabled ? "resumeWatch" : "pauseWatch", ...target })} />
			</div>
		</div>
		{expanded && <div className="space-y-2 pb-2 pl-7 pr-2 text-[11px]">
			<div className="truncate font-mono text-fg/75" title={sourceDetail}>{sourceDetail}</div>
			{health?.error && <p className="break-words text-danger"><ErrorText error={health.error} /></p>}
			{last && <p className="truncate text-muted">{last.summary} · {last.durationMs}ms</p>}
			{last?.snippet && <pre className="max-h-20 overflow-auto whitespace-pre-wrap break-all rounded bg-surface-2 p-1.5 font-mono text-[10px] text-fg/80">
				{last.snippet}
			</pre>}
			<div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-muted">
				<span>{t("cond_" + watch.source.condition)}</span>
				<span>{watch.waitMinutes === 0 ? t("immediateTrigger") : t("trigger", { n: watch.waitMinutes })}</span>
				<span>{watch.action.kind === "agent" ? t("actionAgent") : t("actionNotify")}</span>
			</div>
			<div className="flex flex-wrap items-center gap-1.5">
				<Button size="sm" variant="ghost" disabled={locked} iconLeft={<Pencil size={12} />}
					onClick={() => onEdit(watch)}>{t("editWatch")}</Button>
				<Button size="sm" variant={armedDelete ? "solid" : "ghost"} tone={armedDelete ? "danger" : undefined}
					disabled={locked} iconLeft={<Trash2 size={12} />}
					onClick={() => armedDelete ? act({ op: "deleteWatch", ...target }) : setArmedDelete(true)}>
					{t(armedDelete ? "confirmDelete" : "delete")}
				</Button>
				{armedDelete && <Button size="sm" variant="ghost" onClick={() => setArmedDelete(false)}>{t("cancel")}</Button>}
			</div>
		</div>}
	</article>;
}

import { useState } from "react";
import { useTranslation } from "react-i18next";
import {
	BellOff, Bot, Check, CheckCheck, ChevronRight, CircleAlert, CircleCheck, CirclePause,
	CircleX, Clock3, GitFork, Inbox, MessageSquare, Pause, Play, RefreshCw,
	Search, Trash2, Workflow, X,
} from "lucide-react";
import type { RadarIncident, RadarRequest, RadarRule, RadarSnapshot } from "@tomsun28/pizza-protocol";
import { cn } from "@/lib/utils";
import { runLink, searchHistory } from "@/lib/radar";
import { Button } from "../ui";
import { ErrorText, External, SourceLine, Timestamp } from "./shared";

type RadarPage = "overview" | "history";
type Action = Exclude<RadarRequest, { op: "suggest" | "list" | "preview" | "enable" }>;
interface Props {
	data: RadarSnapshot;
	page: RadarPage;
	locked: boolean;
	checking?: string;
	act: (request: Action) => void;
	editDelay: (rule: RadarRule) => void;
	repair?: (item: RadarIncident) => void;
	analyze: (message: string) => void;
}

const states = {
	open: { icon: CircleX, color: "text-danger" },
	observing: { icon: Clock3, color: "text-warning" },
	resolved: { icon: CircleCheck, color: "text-accent" },
	muted: { icon: BellOff, color: "text-fg/65" },
	cancelled: { icon: X, color: "text-fg/65" },
	expired: { icon: Clock3, color: "text-fg/65" },
	superseded: { icon: GitFork, color: "text-fg/65" },
};

function RuleRow({ data, rule, locked, checking, act, editDelay }: Pick<Props, "editDelay" | "data" | "locked" | "checking" | "act"> & { rule: RadarRule }) {
	const { t } = useTranslation(undefined, { keyPrefix: "radar" });
	const [deleting, setDeleting] = useState(false);
	const [expanded, setExpanded] = useState(false);
	const health = data.health[rule.id];
	const run = health?.run;
	const target = { ruleId: rule.id, revision: rule.revision };
	const updating = checking === rule.id;
	const stale = !data.owner || data.offline || (health?.next && Date.now() > health.next + 60000);
	const status = !rule.enabled ? "paused" : updating ? "checking" : health?.error ? "run_failure" : stale ? "stale" :
		!health?.checked ? "waiting" : run ? "run_" + run.result : "noRun";
	return <article className="py-0.5">
		<button type="button" aria-expanded={expanded} onClick={() => { setExpanded(!expanded); setDeleting(false); }}
			className="flex w-full items-start gap-1.5 rounded-lg px-2 py-2 text-left hover:bg-surface-2">
			<ChevronRight size={14} className={cn("mt-0.5 shrink-0 text-muted", expanded && "rotate-90")} />
			<Workflow size={14} className="mt-0.5 shrink-0 text-muted" />
			<span className="min-w-0 flex-1 space-y-1">
				<span className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
					<span className="flex min-w-0 items-center gap-1.5">
						<span className="truncate font-medium" title={rule.workflow}>{rule.workflow}</span>
						{rule.action?.kind === "agent" && <span title={t("actionAgent")} className="shrink-0 text-accent"><Bot size={12} /></span>}
					</span>
					<span className={cn("inline-flex items-center gap-1 text-[11px]",
						status === "run_success" ? "text-accent" : status === "run_failure" ? "text-danger" : "text-muted")}>
						{!rule.enabled ? <CirclePause size={13} /> : status === "run_success" ? <CircleCheck size={13} /> :
							status === "run_failure" ? <CircleAlert size={13} /> : <Clock3 size={13} />}
						{health?.error && rule.enabled && !updating ? t("failedChecks", { n: health.failures }) : t(status)}
					</span>
				</span>
				<span className="block truncate text-[11px] text-muted">{rule.repo} · {rule.branch}</span>
			</span>
		</button>
		{expanded && <div className="space-y-2 pb-2 pl-7 pr-1">
			{health?.error && <p className="break-words text-xs text-danger"><ErrorText error={health.error} /></p>}
			<div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-fg/70">
				{run && <span className="font-mono">{run.sha.slice(0, 7)}</span>}
				<span>{t("trigger", { n: rule.waitMinutes })}</span>
				{health?.checked && <span>{t("checked")} <Timestamp at={health.checked} /></span>}
				{health?.next && !stale && !updating && <span>{t(health.error ? "retry" : "next")} <Timestamp at={health.next} /></span>}
			</div>
			{deleting ? <div className="flex flex-wrap items-center gap-2 rounded-lg bg-surface p-3">
				<p className="min-w-40 flex-1 break-words text-xs">{t("deleteHint", { name: rule.workflow })}</p>
				<Button size="sm" variant="ghost" onClick={() => setDeleting(false)}>{t("cancel")}</Button>
				<Button size="sm" tone="danger" disabled={locked} onClick={() => act({ op: "delete", ...target })}>{t("confirmDelete")}</Button>
			</div> : <div className="flex flex-wrap items-center gap-1">
				{rule.enabled && <Button size="sm" variant="outline" disabled={locked || data.offline} iconLeft={<RefreshCw size={13} className={updating ? "motion-safe:animate-spin" : ""} />}
					onClick={() => act({ op: "check", ...target })}>{t("check")}</Button>}
				<Button size="sm" variant="ghost" disabled={locked || (!rule.enabled && data.offline)}
					iconLeft={rule.enabled ? <Pause size={13} /> : <Play size={13} />}
					onClick={() => act({ op: rule.enabled ? "pause" : "resume", ...target })}>
					{t(rule.enabled ? "pause" : "resume")}
				</Button>
				<Button size="sm" variant="ghost" disabled={locked || data.offline} iconLeft={<Clock3 size={13} />}
					onClick={() => editDelay(rule)}>{t("editDelay")}</Button>
				{run && <External url={runLink(rule.repo, run.id, run.attempt)}>#{run.id}</External>}
				<button type="button" disabled={locked} className="ml-auto rounded-md p-2 text-fg/60 hover:bg-danger/10 hover:text-danger" aria-label={t("delete")} title={t("delete")}
					onClick={() => setDeleting(true)}><Trash2 size={15} /></button>
			</div>}
		</div>}
	</article>;
}

function IncidentRow({ item, locked, repair, analyze, act, page }: Pick<Props, "locked" | "repair" | "analyze" | "act" | "page"> & { item: RadarIncident }) {
	const { t } = useTranslation(undefined, { keyPrefix: "radar" });
	const [expanded, setExpanded] = useState(page === "overview" && item.state === "open");
	const [armed, setArmed] = useState(false);
	const { spec, last, state } = item;
	const { icon: Icon, color } = states[state];
	const url = runLink(spec.repo, last.id, last.attempt);
	const evidenceUrl = runLink(spec.repo, item.failureRunId ?? last.id);
	const open = state === "open";
	return <article className="py-1">
		<button type="button" aria-expanded={expanded} onClick={() => { setExpanded(!expanded); setArmed(false); }}
			className="flex w-full items-start gap-2 rounded-lg px-2 py-2 text-left hover:bg-surface-2">
			<Icon className={cn("mt-0.5 shrink-0", color)} size={15} />
			<div className="min-w-0 flex-1 space-y-1.5">
				<div className="flex flex-wrap items-center gap-2">
					<span className="break-all font-semibold">{spec.workflow}</span>
					<span className={cn("text-xs", color)}>{t(state)}</span>
					{open && !item.read && <span className="size-1.5 rounded-full bg-accent" role="img" aria-label={t("unread")} />}
				</div>
				<SourceLine spec={spec} sha={last.sha} />
				{item.dispatch && <span className={cn("inline-flex items-center gap-1 text-[10px]",
					item.dispatch.error ? "text-warning" : "text-accent")}>
					<Bot size={11} />
					{item.dispatch.error ? t("dispatchFailed", { error: item.dispatch.error }) : t("dispatchedToAgent")}
				</span>}
				{state === "observing" && <p className="text-xs text-fg/75">{item.due > Date.now()
					? <>{t("due")} <Timestamp at={item.due} /></> : t("pending")}</p>}
			</div>
			<span className="mt-0.5 flex shrink-0 items-center gap-1 text-xs text-fg/65">
				<Timestamp at={item.closedAt ?? item.openedAt ?? item.first} />
				<ChevronRight size={15} className={cn("motion-safe:transition-transform", expanded && "rotate-90")} />
			</span>
		</button>
		{expanded && <div className="space-y-2 pb-2 pl-7 pr-1">
			<div className="space-y-2.5 rounded-lg bg-surface-2 p-2.5 text-xs">
				{open && <p className="leading-relaxed">{t("why", { n: spec.waitMinutes })}</p>}
				<div className="flex flex-wrap gap-x-4 gap-y-1.5 text-fg/75">
					<span>{t("first")} <Timestamp full at={item.first} /></span>
					{item.openedAt && <span>{t("alerted")} <Timestamp at={item.openedAt} /></span>}
					<span>{t("failures", { n: item.failures })}</span>
				</div>
				<div className="flex flex-wrap gap-x-4 gap-y-2">
					<External url={url}>{t("run")} #{last.id}</External>
					{item.failedJob && <External url={evidenceUrl + "/job/" + item.failedJob}>
						{item.failedStep ? t("step", { n: item.failedStep }) : "Job #" + item.failedJob}
					</External>}
					{item.previousRunId && <External url={runLink(spec.repo, item.previousRunId)}>{t("similar")} #{item.previousRunId}</External>}
				</div>
			</div>
			{state === "muted" && <Button size="sm" variant="outline" disabled={locked} iconLeft={<Inbox size={14} />}
				onClick={() => act({ op: "unmute", incidentId: item.id })}>{t("restore")}</Button>}
			{open && (armed && repair ? <div className="space-y-3">
				<p className="text-xs leading-relaxed text-fg/75">{t("repairHint", { sha: last.sha.slice(0, 8) })}</p>
				<div className="flex gap-2">
					<Button size="sm" tone="accent" disabled={locked} onClick={() => repair(item)}>{t("confirmOpen")}</Button>
					<Button size="sm" variant="ghost" disabled={locked} onClick={() => setArmed(false)}>{t("cancel")}</Button>
				</div>
			</div> : <div className="flex flex-wrap items-center gap-2">
				{repair && <Button size="sm" tone="accent" iconLeft={<GitFork size={14} />} disabled={locked} onClick={() => setArmed(true)}>{t("repair")}</Button>}
				<Button size="sm" variant="outline" iconLeft={<MessageSquare size={14} />} onClick={() => analyze(t("prompt", { url }))}>{t("analysis")}</Button>
				{!item.read && <button type="button" title={t("markRead")} aria-label={t("markRead")} disabled={locked}
					className="rounded-md p-2 text-fg/70 hover:bg-surface-2" onClick={() => act({ op: "read", incidentId: item.id })}><Check size={15} /></button>}
				<Button size="sm" variant="ghost" disabled={locked} iconLeft={<BellOff size={14} />} onClick={() => act({ op: "mute", incidentId: item.id })}>{t("mute")}</Button>
			</div>)}
		</div>}
	</article>;
}

export default function Records(props: Props) {
	const { t } = useTranslation(undefined, { keyPrefix: "radar" });
	const { data, page, locked, act } = props;
	const [query, setQuery] = useState("");
	const [filter, setFilter] = useState("");
	const unread = data.items.filter(i => i.state === "open" && !i.read).length;
	const inbox = data.items.filter(i => i.state === "open").concat(data.items.filter(i => i.state === "observing"));
	const items = page === "history" ? searchHistory(data.items, query, filter) : inbox;
	if (page === "history" && !data.items.length) return null;
	return <>
		{page === "history" && <h4 className="px-2 pt-2 text-[11px] text-muted">{t("ciHistory")}</h4>}
		{page === "overview" && items.length > 0 && <h4 className="px-2 pt-2 text-[11px] text-muted">{t("ciAlerts")}</h4>}
		{page === "history" && <div className="m-2 flex flex-wrap gap-1.5">
			<label className="flex min-w-40 flex-1 items-center gap-2 rounded-lg border border-border px-3 focus-within:border-accent">
				<Search size={15} className="shrink-0 text-fg/60" />
				<input type="search" className="h-8 min-w-0 flex-1 bg-transparent text-xs outline-none placeholder:text-fg/60" aria-label={t("search")}
					placeholder={t("search")} value={query} onChange={e => setQuery(e.target.value)} />
			</label>
			<select className="h-8 rounded-lg border border-border bg-bg px-2 text-xs" aria-label={t("all")} value={filter} onChange={e => setFilter(e.target.value)}>
				<option value="">{t("all")}</option>
				{Object.keys(states).map(s => <option key={s} value={s}>{t(s)}</option>)}
			</select>
		</div>}
		{page === "overview" && unread > 1 && <div className="flex justify-end pt-3">
			<Button size="sm" variant="ghost" disabled={locked} iconLeft={<CheckCheck size={14} />} onClick={() => act({ op: "readAll" })}>{t("allRead")}</Button>
		</div>}
		{page === "history" && items.length === 0 && <p className="py-4 text-center text-xs text-fg/70">{t("noMatch")}</p>}
		<div className="divide-y divide-border">
			{items.map(item => <IncidentRow {...props} key={item.id + "-" + item.last.id + "-" + item.last.attempt + "-" + item.state} item={item} />)}
		</div>
		{page === "overview" && data.rules.length > 0 && <>
			<h4 className="px-2 pt-2 text-[11px] text-muted">{t("rules")} · {data.rules.length}</h4>
			<div className="divide-y divide-border/60">
				{data.rules.map(rule => <RuleRow key={rule.id + rule.revision} {...props} rule={rule} />)}
			</div>
		</>}
	</>;
}

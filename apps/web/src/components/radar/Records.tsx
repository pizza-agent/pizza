import { useState } from "react";
import { useTranslation } from "react-i18next";
import {
	ArrowUpRight, BellOff, Check, CheckCheck, ChevronRight, CircleAlert, CircleCheck, CirclePause,
	CircleX, Clock3, GitFork, History, Inbox, MessageSquare, Pause, Play, Radar, RefreshCw,
	Search, Trash2, Workflow, X,
} from "lucide-react";
import type { RadarIncident, RadarRequest, RadarRule, RadarSnapshot } from "@tomsun28/pizza-protocol";
import { cn } from "@/lib/utils";
import { runLink, searchHistory } from "@/lib/radar";
import { Button } from "../ui";
import { ErrorText, External, SourceLine, Timestamp } from "./shared";

export type RadarPage = "pulls" | "inbox" | "rules" | "history";
type Action = Exclude<RadarRequest, { op: "suggest" | "list" | "preview" | "enable" }>;
interface Props {
	data: RadarSnapshot;
	page: RadarPage;
	locked: boolean;
	checking?: string;
	act: (request: Action) => void;
	goTo: (page: RadarPage | "new") => void;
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
	const health = data.health[rule.id];
	const run = health?.run;
	const target = { ruleId: rule.id, revision: rule.revision };
	const updating = checking === rule.id;
	const stale = !data.owner || data.offline || (health?.next && Date.now() > health.next + 60000);
	const status = !rule.enabled ? "paused" : updating ? "checking" : health?.error ? "run_failure" : stale ? "stale" :
		!health?.checked ? "waiting" : run ? "run_" + run.result : "noRun";
	return <article className="space-y-3 py-4">
		<div className="flex items-start gap-3">
			<div className="rounded-lg bg-surface-2 p-2 text-fg/70"><Workflow size={18} /></div>
			<div className="min-w-0 flex-1 space-y-1.5">
				<div className="flex flex-wrap items-center justify-between gap-2">
					<h4 className="break-all font-semibold">{rule.workflow}</h4>
					<span className={cn("inline-flex items-center gap-1 text-xs font-medium",
						status === "run_success" ? "text-accent" : status === "run_failure" ? "text-danger" : "text-fg/70")}>
						{!rule.enabled ? <CirclePause size={14} /> : status === "run_success" ? <CircleCheck size={14} /> :
							status === "run_failure" ? <CircleAlert size={14} /> : <Clock3 size={14} />}
						{health?.error && rule.enabled && !updating ? t("failedChecks", { n: health.failures }) : t(status)}
					</span>
				</div>
				<SourceLine spec={rule} sha={run?.sha} />
			</div>
		</div>
		{health?.error && <p className="break-words text-xs text-danger"><ErrorText error={health.error} /></p>}
		<div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-fg/70">
			<span>{t("trigger", { n: rule.waitMinutes })}</span>
			{health?.checked && <span>{t("checked")} <Timestamp at={health.checked} /></span>}
			{health?.next && !stale && !updating && <span>{t(health.error ? "retry" : "next")} <Timestamp at={health.next} /></span>}
		</div>
		{deleting ? <div className="flex flex-wrap items-center gap-2 rounded-lg bg-surface p-3">
			<p className="min-w-40 flex-1 break-words text-xs">{t("deleteHint", { name: rule.workflow })}</p>
			<Button size="sm" variant="ghost" onClick={() => setDeleting(false)}>{t("cancel")}</Button>
			<Button size="sm" tone="danger" disabled={locked} onClick={() => act({ op: "delete", ...target })}>{t("confirmDelete")}</Button>
		</div> : <div className="flex flex-wrap items-center gap-2">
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
	</article>;
}

function IncidentRow({ item, locked, repair, analyze, act, page }: Pick<Props, "locked" | "repair" | "analyze" | "act" | "page"> & { item: RadarIncident }) {
	const { t } = useTranslation(undefined, { keyPrefix: "radar" });
	const [expanded, setExpanded] = useState(page === "inbox" && item.state === "open");
	const [armed, setArmed] = useState(false);
	const { spec, last, state } = item;
	const { icon: Icon, color } = states[state];
	const url = runLink(spec.repo, last.id, last.attempt);
	const evidenceUrl = runLink(spec.repo, item.failureRunId ?? last.id);
	const open = state === "open";
	return <article className="py-1">
		<button type="button" aria-expanded={expanded} onClick={() => { setExpanded(!expanded); setArmed(false); }}
			className="flex w-full items-start gap-3 rounded-lg py-3 text-left hover:bg-surface">
			<Icon className={cn("mt-0.5 shrink-0", color)} size={18} />
			<div className="min-w-0 flex-1 space-y-1.5">
				<div className="flex flex-wrap items-center gap-2">
					<span className="break-all font-semibold">{spec.workflow}</span>
					<span className={cn("text-xs", color)}>{t(state)}</span>
					{open && !item.read && <span className="size-1.5 rounded-full bg-accent" role="img" aria-label={t("unread")} />}
				</div>
				<SourceLine spec={spec} sha={last.sha} />
				{state === "observing" && <p className="text-xs text-fg/75">{item.due > Date.now()
					? <>{t("due")} <Timestamp at={item.due} /></> : t("pending")}</p>}
			</div>
			<span className="mt-0.5 flex shrink-0 items-center gap-1 text-xs text-fg/65">
				<Timestamp at={item.closedAt ?? item.openedAt ?? item.first} />
				<ChevronRight size={15} className={cn("motion-safe:transition-transform", expanded && "rotate-90")} />
			</span>
		</button>
		{expanded && <div className="space-y-3 pb-4 sm:pl-[30px]">
			<div className="space-y-2.5 rounded-lg bg-surface px-3.5 py-3 text-xs">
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
	const { data, page, goTo, locked, act } = props;
	const [query, setQuery] = useState("");
	const [filter, setFilter] = useState("");
	const enabled = data.rules.filter(r => r.enabled).length;
	const unread = data.items.filter(i => i.state === "open" && !i.read).length;
	const inbox = data.items.filter(i => i.state === "open").concat(data.items.filter(i => i.state === "observing"));
	const items = page === "history" ? searchHistory(data.items, query, filter) : inbox;
	const first = !data.rules.length && !data.items.length && !data.draft;
	const empty = page === "rules" ? !data.rules.length : page === "history" ? !data.items.length : !inbox.length;
	const EmptyIcon = first ? Radar : page === "history" ? History : !data.rules.length ? Workflow : !enabled ? CirclePause : Inbox;
	const title = first ? "intro" : page === "history" ? "noHistory" : !data.rules.length ? "noRules" : !enabled ? "pausedAll" : "quiet";
	const hint = first || title === "noRules" ? "introHint" : title === "noHistory" ? "historyHint" : !enabled ? "pausedHint" : "watching";
	if (empty) return <div className="flex min-h-60 flex-col items-center justify-center gap-3 py-8 text-center">
		<div className="mb-2 rounded-full bg-accent/10 p-3 text-accent ring-8 ring-accent/5"><EmptyIcon size={28} strokeWidth={1.6} /></div>
		<h3 className="text-base font-semibold">{t(title)}</h3>
		<p className="max-w-sm text-[13px] leading-relaxed text-fg/70">{t(hint, { n: enabled })}</p>
		{(first || title === "pausedAll") && <Button className="mt-2" tone="accent" iconRight={<ArrowUpRight size={15} />}
			onClick={() => goTo(first ? "new" : "rules")}>{t(first ? "new" : "rules")}</Button>}
	</div>;
	if (page === "rules") return <div className="divide-y divide-border">
		{data.rules.map(rule => <RuleRow key={rule.id + rule.revision} {...props} rule={rule} />)}
	</div>;
	return <>
		{page === "history" && <div className="my-3 flex flex-wrap gap-2">
			<label className="flex min-w-40 flex-1 items-center gap-2 rounded-lg border border-border px-3 focus-within:border-accent">
				<Search size={15} className="shrink-0 text-fg/60" />
				<input type="search" className="h-9 min-w-0 flex-1 bg-transparent text-xs outline-none placeholder:text-fg/60" aria-label={t("search")}
					placeholder={t("search")} value={query} onChange={e => setQuery(e.target.value)} />
			</label>
			<select className="h-9 rounded-lg border border-border bg-bg px-2 text-xs" aria-label={t("all")} value={filter} onChange={e => setFilter(e.target.value)}>
				<option value="">{t("all")}</option>
				{Object.keys(states).map(s => <option key={s} value={s}>{t(s)}</option>)}
			</select>
		</div>}
		{page === "inbox" && unread > 1 && <div className="flex justify-end pt-3">
			<Button size="sm" variant="ghost" disabled={locked} iconLeft={<CheckCheck size={14} />} onClick={() => act({ op: "readAll" })}>{t("allRead")}</Button>
		</div>}
		{items.length === 0 && <p className="py-10 text-center text-sm text-fg/70">{t("noMatch")}</p>}
		<div className="divide-y divide-border">
			{items.map(item => <IncidentRow {...props} key={item.id + "-" + item.last.id + "-" + item.last.attempt + "-" + item.state} item={item} />)}
		</div>
	</>;
}

import { useState } from "react";
import { useTranslation } from "react-i18next";
import { ArrowRight, BellOff, Check, ChevronRight, GitPullRequest, MessageSquare, RefreshCw, Wrench } from "lucide-react";
import type { RadarPull, RadarRequest, RadarSnapshot } from "@tomsun28/pizza-protocol";
import { pullLink, isTracking } from "@/lib/radar-pulls";
import { cn } from "@/lib/utils";
import { Button, IconButton } from "../ui";
import { PullStatus } from "./PullNotice";
import { ErrorText, External, Timestamp } from "./shared";

type Action = Extract<RadarRequest, { op: "trackPull" | "refreshPull" | "stopPull" | "readPull" }>;

export default function PullList({ data, pulls, locked, focus, checking, act, prepare }: {
	data: RadarSnapshot;
	pulls: RadarPull[];
	locked: boolean;
	focus?: string;
	checking?: string;
	act: (action: Action) => Promise<boolean>;
	prepare: (pull: RadarPull, fix: boolean) => void;
}) {
	const { t } = useTranslation(undefined, { keyPrefix: "radar" });
	const [selected, setSelected] = useState<string | undefined>(focus ?? pulls.find(p => !p.read)?.id);
	const offline = locked || data.offline;
	return <div className="divide-y divide-border/60">
		{pulls.map(pull => {
			const { id } = pull;
			const health = data.pullHealth[id];
			const expanded = selected === id;
			const active = isTracking(pull);
			const done = pull.state === "closed" || pull.state === "merged";
			const url = pullLink(pull);
			const issue = active && (pull.ci === "failed" || pull.merge === "conflict");
			return <article key={id} className="py-0.5">
				<div className="flex items-center gap-0.5 rounded-lg pr-1 hover:bg-surface-2">
					<button type="button" className="flex min-w-0 flex-1 items-start gap-1.5 rounded-lg py-2 pl-2 pr-1 text-left"
						aria-expanded={expanded} onClick={() => setSelected(expanded ? undefined : id)}>
						<ChevronRight size={14} className={cn("mt-0.5 shrink-0 text-muted", expanded && "rotate-90")} />
						<GitPullRequest size={14} className="mt-0.5 shrink-0 text-muted" />
						<span className="min-w-0 flex-1">
							<span className="flex flex-wrap items-center gap-x-2 gap-y-1">
								<span className="flex min-w-0 items-center gap-1.5">
									<span className="truncate font-medium" title={id}>{id}</span>
									{!pull.read && active && <span className="size-1.5 shrink-0 rounded-full bg-danger" aria-label={t("unread")} />}
								</span>
								<PullStatus pull={pull} />
							</span>
							<span className="mt-1 flex items-center gap-1 text-[11px] text-muted">
								<bdi className="truncate" title={pull.branch}>{pull.branch}</bdi>
								<ArrowRight size={11} className="shrink-0" />
								<bdi className="max-w-[40%] shrink-0 truncate" title={pull.base}>{pull.base}</bdi>
							</span>
						</span>
					</button>
					{active && <>
						<IconButton title={t("check")} disabled={offline} onClick={() => void act({ op: "refreshPull", id })}>
							<RefreshCw size={13} className={checking === id ? "motion-safe:animate-spin" : ""} />
						</IconButton>
						<IconButton title={t("stopTracking")} disabled={locked} onClick={() => void act({ op: "stopPull", id })}><BellOff size={14} /></IconButton>
					</>}
					{!active && !done && <Button size="sm" variant="ghost" disabled={offline}
						onClick={() => void act({ op: "trackPull", url })}>{t("resumeTracking")}</Button>}
				</div>
				{active && health?.error && <div role="alert" className="px-2 pb-2 pl-7 text-[11px] text-warning"><ErrorText error={health.error} /></div>}
				{expanded && <div className="space-y-2 pb-2 pl-7 pr-2">
					<div className="flex flex-wrap items-center gap-x-3 gap-y-1">
						<External url={url}>{t("viewPull")}</External>
						<External url={"https://github.com/" + pull.repo + "/commit/" + pull.sha}>{pull.sha.slice(0, 7)}</External>
						<span className="text-[11px] text-muted">
							{health?.checked ? t("checked") : t("lastChange")} <Timestamp at={health?.checked ?? pull.updated} />
						</span>
						{active && !pull.read && <IconButton className="ml-auto" title={t("markRead")} disabled={locked}
							onClick={() => void act({ op: "readPull", id })}><Check size={14} /></IconButton>}
					</div>
					{active && pull.merge === "conflict" && <p className="break-words text-danger">{t("conflictHint", { base: pull.base })}</p>}
					{active && !!pull.failures.length && <ul className="space-y-1 rounded-lg bg-surface-2 p-2">
						{pull.failures.map(({ name, job }, i) => <li className="flex items-center justify-between gap-2" key={i}>
							<bdi className="min-w-0 truncate font-mono" title={name}>{name}</bdi>
							{job && <External url={"https://github.com/" + pull.repo + "/runs/" + job}>{t("viewJob")}</External>}
						</li>)}
						{pull.failed > pull.failures.length && <li><External url={url + "/checks"}>{t("allChecks")}</External></li>}
					</ul>}
					{issue && <div className="flex flex-wrap items-center gap-1.5">
						<Button size="sm" tone="accent" disabled={offline} iconLeft={<Wrench size={13} />}
							onClick={() => prepare(pull, true)}>{t("fixDraft")}</Button>
						<Button size="sm" variant="outline" disabled={offline} iconLeft={<MessageSquare size={13} />}
							onClick={() => prepare(pull, false)}>{t("analysis")}</Button>
					</div>}
				</div>}
			</article>;
		})}
	</div>;
}

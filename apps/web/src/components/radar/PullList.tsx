import { useState } from "react";
import { useTranslation } from "react-i18next";
import { ArrowRight, BellOff, Check, ChevronDown, GitPullRequest, MessageSquare, RefreshCw, Wrench } from "lucide-react";
import type { RadarPull, RadarRequest, RadarSnapshot } from "@tomsun28/pizza-protocol";
import { pullLink } from "@/lib/radar-pulls";
import { cn } from "@/lib/utils";
import { Button, IconButton } from "../ui";
import { PullStatus } from "./PullNotice";
import { ErrorText, External, Timestamp } from "./shared";

type Action = Extract<RadarRequest, { op: "trackPull" | "refreshPull" | "stopPull" | "readPull" | "autoTrack" }>;

export default function PullList({ data, locked, focus, act, prepare }: {
	data: RadarSnapshot;
	locked: boolean;
	focus?: string;
	act: (action: Action) => Promise<boolean>;
	prepare: (pull: RadarPull, fix: boolean) => void;
}) {
	const { t } = useTranslation(undefined, { keyPrefix: "radar" });
	const [url, setUrl] = useState("");
	const [selected, setSelected] = useState<string | undefined>(focus ?? data.pulls.find(p => !p.read)?.id ?? data.pulls[0]?.id);
	const offline = locked || data.offline;
	return <div className="py-3">
		<form className="flex items-center gap-2" onSubmit={async event => {
			event.preventDefault();
			if (!url.trim() || offline) return;
			if (await act({ op: "trackPull", url: url.trim() })) {
				setSelected(url.trim().toLowerCase().replace("https://github.com/", "").replace("/pull/", "#").replace(/\/$/, ""));
				setUrl("");
			}
		}}>
			<label className="flex min-w-0 flex-1 items-center gap-2 rounded-lg border border-border px-3 focus-within:border-accent">
				<GitPullRequest className="shrink-0 text-muted" size={15} />
				<input type="url" required spellCheck={false} value={url} disabled={offline} aria-label={t("prLink")} placeholder={t("prLink")}
					onChange={e => setUrl(e.target.value)} className="h-9 min-w-0 flex-1 bg-transparent text-[13px] outline-none" />
			</label>
			<Button type="submit" disabled={offline || !url.trim()} tone="accent">{t("track")}</Button>
		</form>
		<label className="mt-3 flex items-start gap-2 text-xs leading-5 text-fg/70">
			<input type="checkbox" className="mt-1 accent-accent" disabled={locked} checked={data.autoTrack}
				onChange={e => void act({ op: "autoTrack", enabled: e.target.checked })} />
			{t("automatic")}
		</label>
		{!data.pulls.length && <div className="flex min-h-48 flex-col items-center justify-center gap-2 text-center">
			<GitPullRequest className="text-muted" size={25} />
			<p className="font-medium">{t("emptyPulls")}</p>
			<p className="max-w-sm text-xs leading-5 text-muted">{t("pullHint")}</p>
		</div>}
		<div className="mt-3 divide-y divide-border">
			{[...data.pulls].sort((a, b) => Number(b.id === focus) - Number(a.id === focus)).map(pull => {
				const { id } = pull;
				const health = data.pullHealth[id];
				const expanded = selected === id;
				const done = pull.state === "closed" || pull.state === "merged";
				const stopped = pull.stopped || pull.until <= Date.now();
				return <article key={id} className="py-1.5">
					<button type="button" className="flex w-full flex-wrap items-center gap-2 rounded-lg px-2 py-2 text-left hover:bg-surface"
						aria-expanded={expanded} onClick={() => setSelected(expanded ? undefined : id)}>
						<ChevronDown size={14} className={cn("shrink-0 text-muted", !expanded && "-rotate-90")} />
						<span className="mr-auto flex min-w-0 items-center gap-2 text-[13px] font-medium">
							<span className="truncate">{id}</span>
							{!pull.read && !stopped && <span className="size-1.5 rounded-full bg-danger" aria-label={t("unread")} />}
						</span>
						<PullStatus pull={pull} />
					</button>
					{expanded && <div className="space-y-3 pb-2 pl-7 pr-2 text-xs">
						<div className="flex flex-wrap items-center gap-2 text-muted">
							<span className="inline-flex min-w-0 items-center gap-1.5 break-all font-mono">
								<bdi>{pull.branch}</bdi><ArrowRight size={12} className="shrink-0" /><bdi>{pull.base}</bdi>
							</span>
							<External url={pullLink(pull)}>{t("viewPull")}</External>
							<External url={"https://github.com/" + pull.repo + "/commit/" + pull.sha}>{pull.sha.slice(0, 7)}</External>
						</div>
						{!done && pull.merge === "conflict" && <p className="text-danger">{t("conflictHint", { base: pull.base })}</p>}
						{!done && !!pull.failures.length && <ul className="space-y-1 rounded-lg bg-surface p-2">
							{pull.failures.map(({ name, job }, i) => <li className="flex items-center justify-between gap-2" key={i}>
								<bdi className="min-w-0 truncate font-mono" title={name}>{name}</bdi>
								{job && <External url={"https://github.com/" + pull.repo + "/runs/" + job}>{t("viewJob")}</External>}
							</li>)}
							{pull.failed > pull.failures.length && <li><External url={pullLink(pull) + "/checks"}>{t("allChecks")}</External></li>}
						</ul>}
						{health?.error && <div role="alert" className="text-warning"><ErrorText error={health.error} /></div>}
						<div className="flex flex-wrap items-center gap-1.5">
							{!done && !stopped && (pull.ci === "failed" || pull.merge === "conflict") && <>
								<Button size="sm" tone="accent" disabled={offline} iconLeft={<Wrench size={13} />}
									onClick={() => prepare(pull, true)}>{t("fixDraft")}</Button>
								<Button size="sm" variant="outline" disabled={offline} iconLeft={<MessageSquare size={13} />}
									onClick={() => prepare(pull, false)}>{t("analysis")}</Button>
							</>}
							<span className="mr-auto text-[11px] text-muted">
								{health?.checked ? t("checked") : t("lastChange")} <Timestamp at={health?.checked ?? pull.updated} />
							</span>
							{!pull.read && <IconButton title={t("markRead")} disabled={locked} onClick={() => void act({ op: "readPull", id })}><Check size={15} /></IconButton>}
							{!done && !stopped && <>
								<IconButton title={t("check")} disabled={offline} onClick={() => void act({ op: "refreshPull", id })}><RefreshCw size={14} /></IconButton>
								<IconButton title={t("stopTracking")} disabled={locked} onClick={() => void act({ op: "stopPull", id })}><BellOff size={15} /></IconButton>
							</>}
							{!done && stopped && <Button size="sm" variant="outline" disabled={offline}
								onClick={() => void act({ op: "trackPull", url: pullLink(pull) })}>{t("resume")}</Button>}
						</div>
					</div>}
				</article>;
			})}
		</div>
	</div>;
}

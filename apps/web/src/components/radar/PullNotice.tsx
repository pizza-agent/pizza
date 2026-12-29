import { useTranslation } from "react-i18next";
import { CircleCheck, CircleDashed, CircleX, GitMerge, GitPullRequest, GitPullRequestClosed, GitPullRequestDraft, ChevronRight, TriangleAlert } from "lucide-react";
import type { RadarPull } from "@tomsun28/pizza-protocol";
import { isTracking } from "@/lib/radar-pulls";
import { cn } from "@/lib/utils";

export function PullStatus({ pull }: { pull: RadarPull }) {
	const { t } = useTranslation(undefined, { keyPrefix: "radar" });
	const done = pull.state === "merged" || pull.state === "closed";
	const tracking = isTracking(pull);
	const CI = pull.ci === "failed" ? CircleX : pull.ci === "passed" ? CircleCheck : CircleDashed;
	const Merge = pull.merge === "conflict" ? TriangleAlert : CircleDashed;
	return <span className="inline-flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-xs">
		{pull.state !== "open" && <span className="text-muted">{t("prState." + pull.state)}</span>}
		{!done && !tracking && <span className="text-muted">{t("trackingOff")}</span>}
		{tracking && <>
			<span className={cn("inline-flex items-center gap-1", pull.ci === "failed" ? "text-danger" :
				pull.ci === "passed" ? "text-accent" : "text-muted")}>
				<CI size={13} />{t("ci." + pull.ci, { failed: pull.failed, n: pull.total - pull.pending, total: pull.total })}
			</span>
			{pull.merge !== "clear" && <span className={cn("inline-flex items-center gap-1", pull.merge === "conflict" ? "text-danger" : "text-muted")}>
				<Merge size={13} />{t("merge." + pull.merge)}
			</span>}
		</>}
	</span>;
}

export function PullNotice({ pull, open }: { pull: RadarPull; open: (id: string) => void }) {
	const Icon = { draft: GitPullRequestDraft, open: GitPullRequest, closed: GitPullRequestClosed, merged: GitMerge }[pull.state];
	return <button type="button" onClick={() => open(pull.id)}
		className="group my-2 flex max-w-full flex-wrap items-center gap-x-3 gap-y-1.5 rounded-lg px-2 py-1.5 text-left text-xs text-fg/70 hover:bg-surface focus-visible:outline-accent">
		<span title={pull.id} className="inline-flex min-w-0 items-center gap-1.5">
			<Icon size={14} className="shrink-0" />
			<span className="truncate font-medium text-fg">{pull.id}</span>
			<span className="font-mono text-muted">{pull.sha.slice(0, 7)}</span>
		</span>
		<PullStatus pull={pull} />
		<ChevronRight size={13} className="text-muted group-hover:text-fg" />
	</button>;
}

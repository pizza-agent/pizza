import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { ArrowRight, ChevronDown, ChevronUp } from "lucide-react";
import { listGatewayTells, listWorkspaces, type GatewayTell } from "@/lib/transport";
import { requestWorkspaceSelect } from "@/lib/workspace-select";
import { cn, pathBasename, samePath } from "@/lib/utils";

const ACTIVE_STATES = new Set(["delivering", "delivered", "queued"]);

function relativeTime(timestamp: number, now: number, t: TFunction): string {
	const seconds = Math.max(0, Math.round((now - timestamp) / 1000));
	if (seconds < 60) return t("mainAgent.timeSeconds", { count: seconds });
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return t("mainAgent.timeMinutes", { count: minutes });
	const hours = Math.floor(minutes / 60);
	if (hours < 24) return t("mainAgent.timeHours", { count: hours });
	return t("mainAgent.timeDays", { count: Math.floor(hours / 24) });
}

const DOT: Record<string, string> = {
	delivering: "bg-accent animate-pulse motion-reduce:animate-none",
	delivered: "bg-accent animate-pulse motion-reduce:animate-none",
	queued: "bg-warning",
	replied: "bg-success",
	failed: "bg-danger",
	reply_timeout: "bg-danger",
};

/**
 * Live view of the gateway's delegation ledger: which workspace delegations
 * the main agent has in flight, recently completed, or failed. Polls while
 * visible and pauses when the window is hidden.
 */
export function MainAgentDelegations() {
	const { t } = useTranslation();
	const [tells, setTells] = useState<GatewayTell[] | null>(null);
	const [knownCwds, setKnownCwds] = useState<string[] | null>(null);
	const [expandedId, setExpandedId] = useState<string | null>(null);
	const [, setClockTick] = useState(0);

	useEffect(() => {
		let disposed = false;
		const poll = async () => {
			if (typeof document !== "undefined" && document.hidden) return;
			try {
				const result = await listGatewayTells();
				if (!disposed) {
					setTells(result);
					setClockTick((n) => n + 1);
				}
			} catch {
				if (!disposed) setTells([]);
			}
		};
		void poll();
		const timer = setInterval(() => { void poll(); }, 4000);
		const onVisibility = () => { if (!document.hidden) void poll(); };
		document.addEventListener("visibilitychange", onVisibility);
		return () => {
			disposed = true;
			clearInterval(timer);
			document.removeEventListener("visibilitychange", onVisibility);
		};
	}, []);

	// Track known workspaces once tells appear so deleted targets disable cleanly.
	const hasTells = Boolean(tells && tells.length > 0);
	useEffect(() => {
		if (!hasTells) return;
		let cancelled = false;
		void listWorkspaces()
			.then((list) => { if (!cancelled) setKnownCwds(list.map((w) => w.cwd)); })
			.catch(() => { if (!cancelled) setKnownCwds(null); });
		return () => { cancelled = true; };
	}, [hasTells]);

	if (tells === null || tells.length === 0) return null;
	const now = Date.now();
	const active = tells.filter((tell) => ACTIVE_STATES.has(tell.state));
	const settled = tells.filter((tell) => !ACTIVE_STATES.has(tell.state));
	const shown = [...active, ...settled].slice(0, 8);

	return (
		<section className="border-t border-border py-5">
			<h3 className="mb-1 text-xs font-semibold text-fg">{t("mainAgent.delegations")}</h3>
			{shown.map((tell) => {
				const stateLabel = t(`mainAgent.delegationState.${tell.state}`);
				const detail = tell.error || tell.preview;
				const isExpanded = expandedId === tell.messageId;
				const isMissing = knownCwds !== null && !knownCwds.some((cwd) => samePath(cwd, tell.to));
				const canExpand = Boolean(detail && detail.length > 64);
				return (
					<div
						key={tell.messageId}
						className="group border-b border-border/60 py-3 last:border-b-0"
					>
						<button
							type="button"
							disabled={isMissing}
							onClick={() => requestWorkspaceSelect(tell.to)}
							title={isMissing ? t("mainAgent.delegationWorkspaceMissing", { path: tell.to }) : `${tell.to}\n${detail}`}
							className={cn(
								"flex w-full items-start gap-2.5 text-left",
								isMissing ? "cursor-not-allowed opacity-65" : "hover:text-accent",
							)}
						>
							<span aria-hidden="true" className={cn("mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full", DOT[tell.state] ?? "bg-muted")} />
							<span className="min-w-0 flex-1">
								<span className="flex items-baseline justify-between gap-2">
									<span className="flex min-w-0 items-center gap-1.5">
										<span className="truncate text-xs font-medium">{pathBasename(tell.to)}</span>
										{isMissing && (
											<span className="shrink-0 rounded bg-warning/12 px-1 py-0.5 text-[9px] font-normal leading-none text-warning">
												{t("layout.staleWorkspaceBadge")}
											</span>
										)}
									</span>
									<span className="shrink-0 text-[10px] tabular-nums text-muted">
										{relativeTime(tell.updatedAt, now, t)}
									</span>
								</span>
								{detail && (
									<span className={cn("mt-0.5 block break-words text-[11px] leading-relaxed text-muted", !isExpanded && "line-clamp-2")}>
										{detail}
									</span>
								)}
								<span className="mt-1 flex items-center gap-1 text-[10px] text-muted">
									<span className={cn(ACTIVE_STATES.has(tell.state) && "text-accent", (tell.state === "failed" || tell.state === "reply_timeout") && "text-danger", tell.state === "replied" && "text-success")}>
										{stateLabel}
									</span>
									{!isMissing && (
										<ArrowRight className="h-2.5 w-2.5 opacity-0 transition-opacity group-hover:opacity-100" />
									)}
								</span>
							</span>
						</button>
						{canExpand && (
							<button
								type="button"
								onClick={() => setExpandedId(isExpanded ? null : tell.messageId)}
								className="ml-4 mt-1 inline-flex items-center gap-0.5 text-[10px] text-muted transition-colors hover:text-fg"
							>
								{isExpanded ? <ChevronUp className="h-3 w-3" /> : <ChevronDown className="h-3 w-3" />}
								<span>{t(isExpanded ? "mainAgent.collapseDetail" : "mainAgent.expandDetail")}</span>
							</button>
						)}
					</div>
				);
			})}
		</section>
	);
}

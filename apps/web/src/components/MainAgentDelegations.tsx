import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { ArrowRight } from "lucide-react";
import { listGatewayTells, type GatewayTell } from "@/lib/transport";
import { requestWorkspaceSelect } from "@/lib/workspace-select";
import { cn } from "@/lib/utils";

const ACTIVE_STATES = new Set(["delivering", "delivered", "queued"]);

function basename(path: string): string {
	const trimmed = path.replace(/[/\\]+$/, "");
	const parts = trimmed.split(/[/\\]/);
	return parts[parts.length - 1] || trimmed;
}

function relativeTime(timestamp: number, now: number): string {
	const seconds = Math.max(0, Math.round((now - timestamp) / 1000));
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes}m`;
	const hours = Math.floor(minutes / 60);
	if (hours < 24) return `${hours}h`;
	return `${Math.floor(hours / 24)}d`;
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
 * the main agent has in flight, recently completed, or failed. Polls the
 * desktop bridge (which queries the gateway status socket) while mounted.
 */
export function MainAgentDelegations() {
	const { t } = useTranslation();
	const [tells, setTells] = useState<GatewayTell[] | null>(null);
	useEffect(() => {
		let disposed = false;
		const poll = async () => {
			try {
				const result = await listGatewayTells();
				if (!disposed) setTells(result);
			} catch {
				if (!disposed) setTells([]);
			}
		};
		void poll();
		const timer = setInterval(() => { void poll(); }, 4000);
		return () => { disposed = true; clearInterval(timer); };
	}, []);

	if (tells === null || tells.length === 0) return null;
	const now = Date.now();
	// Inflight first, then recent terminal states — the gateway returns
	// updatedAt-sorted, so a stable partition keeps each group fresh-first.
	const active = tells.filter((tell) => ACTIVE_STATES.has(tell.state));
	const settled = tells.filter((tell) => !ACTIVE_STATES.has(tell.state));
	const shown = [...active, ...settled].slice(0, 8);

	return (
		<section className="border-t border-border py-5">
			<h3 className="mb-1 text-xs font-semibold text-fg">{t("mainAgent.delegations")}</h3>
			{shown.map((tell) => {
				const stateLabel = t(`mainAgent.delegationState.${tell.state}`);
				const detail = tell.error || tell.preview;
				return (
					<button
						key={tell.messageId}
						type="button"
						onClick={() => requestWorkspaceSelect(tell.to)}
						title={`${tell.to}\n${detail}`}
						className="group flex w-full items-start gap-2.5 border-b border-border/60 py-3 text-left last:border-b-0 hover:text-accent"
					>
						<span aria-hidden="true" className={cn("mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full", DOT[tell.state] ?? "bg-muted")} />
						<span className="min-w-0 flex-1">
							<span className="flex items-baseline justify-between gap-2">
								<span className="truncate text-xs font-medium">{basename(tell.to)}</span>
								<span className="shrink-0 text-[10px] tabular-nums text-muted">{relativeTime(tell.updatedAt, now)}</span>
							</span>
							{detail && <span className="mt-0.5 line-clamp-2 block text-[11px] leading-relaxed text-muted">{detail}</span>}
							<span className="mt-1 flex items-center gap-1 text-[10px] text-muted">
								<span className={cn(ACTIVE_STATES.has(tell.state) && "text-accent", (tell.state === "failed" || tell.state === "reply_timeout") && "text-danger", tell.state === "replied" && "text-success")}>{stateLabel}</span>
								<ArrowRight className="h-2.5 w-2.5 opacity-0 transition-opacity group-hover:opacity-100" />
							</span>
						</span>
					</button>
				);
			})}
		</section>
	);
}

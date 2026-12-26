import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { ArrowUpRight, ChevronDown, ChevronUp, Square, Waypoints } from "lucide-react";
import { useGatewayTells } from "@/lib/gateway-tells";
import { requestWorkspaceSelect } from "@/lib/workspace-select";
import { cn, isMainChatCwd, pathBasename, samePath } from "@/lib/utils";
import type { GatewayTell } from "@/lib/transport";

function formatElapsed(createdAt: number, now: number): string {
	const seconds = Math.max(0, Math.round((now - createdAt) / 1000));
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	const rem = seconds % 60;
	return `${minutes}m ${rem}s`;
}

function tellFromCwd(tell: GatewayTell): string | null {
	if (!tell.from?.startsWith("agent:")) return null;
	return tell.from.slice("agent:".length);
}

/**
 * Compact live banner surfaced inside the chat view whenever delegations are
 * actively running or queued — keeps cross-workspace work visible even when
 * the right dock is closed.
 */
export function ActiveDelegationsBar({
	workspace,
	isMainAgent = false,
}: {
	workspace?: string | null;
	isMainAgent?: boolean;
}) {
	const { t } = useTranslation();
	const { activeTells, cancel } = useGatewayTells();
	const [expanded, setExpanded] = useState(false);
	const [cancellingIds, setCancellingIds] = useState<Set<string>>(() => new Set());
	const [now, setNow] = useState(() => Date.now());

	const relevant = useMemo(() => {
		if (activeTells.length === 0) return [];
		if (isMainAgent || isMainChatCwd(workspace)) return activeTells;
		if (!workspace) return [];
		return activeTells.filter((tell) => {
			if (samePath(tell.to, workspace)) return true;
			const fromCwd = tellFromCwd(tell);
			return Boolean(fromCwd && samePath(fromCwd, workspace));
		});
	}, [activeTells, isMainAgent, workspace]);

	useEffect(() => {
		if (relevant.length === 0) return;
		const timer = setInterval(() => setNow(Date.now()), 1000);
		return () => clearInterval(timer);
	}, [relevant.length]);

	if (relevant.length === 0) return null;

	const handleCancel = async (messageId: string) => {
		setCancellingIds((prev) => new Set(prev).add(messageId));
		try {
			await cancel(messageId);
		} finally {
			setCancellingIds((prev) => {
				const next = new Set(prev);
				next.delete(messageId);
				return next;
			});
		}
	};

	return (
		<div className="shrink-0 border-b border-border/60 bg-surface/70 px-4 py-1.5 backdrop-blur-sm">
			<div className="mx-auto max-w-3xl">
				<div className="flex flex-wrap items-center gap-2">
					<button
						type="button"
						onClick={() => setExpanded((v) => !v)}
						className="inline-flex shrink-0 items-center gap-1.5 rounded-md px-1.5 py-0.5 text-xs font-medium text-fg transition-colors hover:bg-surface-2"
						aria-expanded={expanded}
					>
						<Waypoints className="h-3.5 w-3.5 text-accent" />
						<span>{t("mainAgent.delegationActiveBar", { count: relevant.length })}</span>
						{expanded ? (
							<ChevronUp className="h-3 w-3 text-muted" />
						) : (
							<ChevronDown className="h-3 w-3 text-muted" />
						)}
					</button>

					{!expanded && (
						<div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
							{relevant.slice(0, 3).map((tell) => {
								const targetLabel = tell.toDisplayName || pathBasename(tell.to);
								const isCurrentTarget = Boolean(workspace && samePath(tell.to, workspace));
								return (
									<button
										key={tell.messageId}
										type="button"
										disabled={isCurrentTarget}
										onClick={() => requestWorkspaceSelect(tell.to, { fromWorkspace: workspace })}
										title={`${tell.to}\n${tell.preview}`}
										className={cn(
											"inline-flex max-w-[220px] items-center gap-1.5 rounded-full border border-border/80 bg-bg/70 px-2.5 py-0.5 text-[11px] transition-colors",
											isCurrentTarget
												? "cursor-default text-muted"
												: "text-fg hover:border-accent/50 hover:text-accent",
										)}
									>
										<span
											aria-hidden="true"
											className={cn(
												"h-1.5 w-1.5 shrink-0 rounded-full",
												tell.state === "queued"
													? "bg-warning"
													: "bg-accent animate-pulse motion-reduce:animate-none",
											)}
										/>
										<span className="truncate font-medium">{targetLabel}</span>
										<span className="shrink-0 font-mono text-[10px] tabular-nums text-muted">
											{tell.state === "queued"
												? t("mainAgent.delegationState.queued")
												: formatElapsed(tell.createdAt, now)}
										</span>
										{!isCurrentTarget && <ArrowUpRight className="h-2.5 w-2.5 shrink-0 opacity-60" />}
									</button>
								);
							})}
						</div>
					)}
				</div>

				{expanded && (
					<div className="mt-1.5 space-y-1.5 pb-1">
						{relevant.map((tell) => {
							const targetLabel = tell.toDisplayName || pathBasename(tell.to);
							const isCurrentTarget = Boolean(workspace && samePath(tell.to, workspace));
							const stopping = cancellingIds.has(tell.messageId);
							return (
								<div
									key={tell.messageId}
									className="flex items-start justify-between gap-2 rounded-lg border border-border/70 bg-bg/80 px-2.5 py-1.5 text-xs"
								>
									<div className="min-w-0 flex-1">
										<div className="flex items-center gap-1.5">
											<span
												aria-hidden="true"
												className={cn(
													"h-1.5 w-1.5 shrink-0 rounded-full",
													tell.state === "queued"
														? "bg-warning"
														: "bg-accent animate-pulse motion-reduce:animate-none",
												)}
											/>
											<button
												type="button"
												disabled={isCurrentTarget}
												onClick={() => requestWorkspaceSelect(tell.to, { fromWorkspace: workspace })}
												className={cn(
													"inline-flex items-center gap-0.5 truncate font-medium",
													isCurrentTarget ? "cursor-default text-fg" : "text-fg hover:text-accent",
												)}
												title={tell.to}
											>
												<span className="truncate">{targetLabel}</span>
												{!isCurrentTarget && <ArrowUpRight className="h-3 w-3 shrink-0 opacity-70" />}
											</button>
											<span className="shrink-0 text-[10px] text-muted">
												{t(`mainAgent.delegationState.${tell.state}`)}
											</span>
											<span className="shrink-0 font-mono text-[10px] tabular-nums text-muted">
												{formatElapsed(tell.createdAt, now)}
											</span>
										</div>
										{tell.preview && (
											<p className="mt-0.5 line-clamp-2 break-words text-[11px] leading-relaxed text-muted">
												{tell.preview}
											</p>
										)}
									</div>
									<button
										type="button"
										disabled={stopping}
										onClick={() => void handleCancel(tell.messageId)}
										className="inline-flex shrink-0 items-center gap-1 rounded-md border border-border px-2 py-1 text-[11px] text-muted transition-colors hover:border-danger/40 hover:bg-danger/10 hover:text-danger disabled:opacity-50"
										title={t("mainAgent.delegationCancel")}
									>
										<Square className="h-2.5 w-2.5 fill-current" />
										<span>{stopping ? t("mainAgent.delegationCancelling") : t("mainAgent.delegationCancel")}</span>
									</button>
								</div>
							);
						})}
					</div>
				)}
			</div>
		</div>
	);
}

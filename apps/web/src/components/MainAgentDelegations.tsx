import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { ArrowRight, ChevronDown, ChevronUp, CornerDownRight, Square } from "lucide-react";
import { listWorkspaces, type GatewayTell } from "@/lib/transport";
import { isTellActive, useGatewayTells } from "@/lib/gateway-tells";
import { requestWorkspaceSelect } from "@/lib/workspace-select";
import { cn, isMainChatCwd, MAIN_CHAT_CWD, pathBasename, samePath } from "@/lib/utils";
import type { WorkspaceMeta } from "@/lib/types";

type FilterMode = "all" | "active" | "issues";

function relativeTime(timestamp: number, now: number, t: TFunction): string {
	const seconds = Math.max(0, Math.round((now - timestamp) / 1000));
	if (seconds < 60) return t("mainAgent.timeSeconds", { count: seconds });
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return t("mainAgent.timeMinutes", { count: minutes });
	const hours = Math.floor(minutes / 60);
	if (hours < 24) return t("mainAgent.timeHours", { count: hours });
	return t("mainAgent.timeDays", { count: Math.floor(hours / 24) });
}

function formatDuration(ms: number): string {
	if (ms < 1000) return `${Math.round(ms)}ms`;
	const total = Math.round(ms / 100) / 10;
	if (total < 60) return `${total}s`;
	return `${Math.floor(total / 60)}m ${Math.round(total % 60)}s`;
}

const DOT: Record<string, string> = {
	delivering: "bg-accent animate-pulse motion-reduce:animate-none",
	delivered: "bg-accent animate-pulse motion-reduce:animate-none",
	queued: "bg-warning",
	replied: "bg-success",
	failed: "bg-danger",
	reply_timeout: "bg-danger",
	cancelled: "bg-muted",
};

const ISSUE_STATES = new Set(["failed", "reply_timeout"]);

function tellSenderCwd(tell: GatewayTell): string | null {
	if (!tell.from?.startsWith("agent:")) return null;
	return tell.from.slice("agent:".length);
}

/**
 * Live view of the gateway's delegation ledger: which workspace delegations
 * are in flight, recently completed, cancelled, or failed. Driven by real-time
 * `TELL_LEDGER_UPDATED` push events via `useGatewayTells()`.
 */
export function MainAgentDelegations() {
	const { t } = useTranslation();
	const { tells, loaded, cancel } = useGatewayTells();
	const [knownWorkspaces, setKnownWorkspaces] = useState<WorkspaceMeta[] | null>(null);
	const [expandedId, setExpandedId] = useState<string | null>(null);
	const [filter, setFilter] = useState<FilterMode>("all");
	const [limit, setLimit] = useState(8);
	const [cancellingIds, setCancellingIds] = useState<Set<string>>(() => new Set());
	const [now, setNow] = useState(() => Date.now());

	// Keep elapsed clocks fresh while delegations exist.
	const hasActive = useMemo(() => tells.some((tell) => isTellActive(tell.state)), [tells]);
	useEffect(() => {
		if (tells.length === 0) return;
		const timer = setInterval(() => setNow(Date.now()), hasActive ? 1000 : 15_000);
		return () => clearInterval(timer);
	}, [tells.length, hasActive]);

	// Re-fetch known workspaces whenever tells introduce a target cwd we haven't
	// seen yet, so freshly delegated workspaces are never falsely marked stale.
	const targetSignature = useMemo(
		() => Array.from(new Set(tells.map((tell) => tell.to))).sort().join("\n"),
		[tells],
	);
	useEffect(() => {
		if (!targetSignature) return;
		let cancelled = false;
		void listWorkspaces()
			.then((list) => { if (!cancelled) setKnownWorkspaces(list); })
			.catch(() => { if (!cancelled) setKnownWorkspaces(null); });
		return () => { cancelled = true; };
	}, [targetSignature]);

	const activeCount = useMemo(() => tells.filter((tell) => isTellActive(tell.state)).length, [tells]);
	const issueCount = useMemo(() => tells.filter((tell) => ISSUE_STATES.has(tell.state)).length, [tells]);

	const ordered = useMemo(() => {
		const active = tells.filter((tell) => isTellActive(tell.state));
		const settled = tells.filter((tell) => !isTellActive(tell.state));
		const all = [...active, ...settled];
		if (filter === "active") return active;
		if (filter === "issues") return all.filter((tell) => ISSUE_STATES.has(tell.state));
		return all;
	}, [tells, filter]);

	if (!loaded || tells.length === 0) return null;

	const shown = ordered.slice(0, limit);
	const remaining = ordered.length - shown.length;

	const resolveLabel = (cwd: string, fallbackDisplay?: string): string => {
		const ws = knownWorkspaces?.find((w) => samePath(w.cwd, cwd));
		return ws?.display_name?.trim() || ws?.git_branch || ws?.worktree?.branch || fallbackDisplay || pathBasename(cwd);
	};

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
		<section className="border-t border-border py-5">
			<div className="mb-2 flex items-center justify-between gap-2">
				<h3 className="text-xs font-semibold text-fg">{t("mainAgent.delegations")}</h3>
				{tells.length > 2 && (
					<div className="flex items-center gap-1">
						{(
							[
								{ id: "all" as const, label: t("mainAgent.delegationFilterAll"), count: tells.length },
								{ id: "active" as const, label: t("mainAgent.delegationFilterActive"), count: activeCount },
								{ id: "issues" as const, label: t("mainAgent.delegationFilterIssues"), count: issueCount },
							] as const
						)
							.filter((tab) => tab.id === "all" || tab.count > 0)
							.map((tab) => (
								<button
									key={tab.id}
									type="button"
									onClick={() => setFilter(tab.id)}
									className={cn(
										"rounded-md px-1.5 py-0.5 text-[10px] transition-colors",
										filter === tab.id
											? "bg-surface-2 font-medium text-fg"
											: "text-muted hover:text-fg",
									)}
								>
									{tab.label}
									{tab.id !== "all" && ` ${tab.count}`}
								</button>
							))}
					</div>
				)}
			</div>

			{shown.map((tell) => {
				const stateLabel = t(`mainAgent.delegationState.${tell.state}`);
				const active = isTellActive(tell.state);
				const detail = tell.error || tell.preview;
				const isExpanded = expandedId === tell.messageId;
				const matchedWs = knownWorkspaces?.find((w) => samePath(w.cwd, tell.to));
				const isMissing = knownWorkspaces !== null && (!matchedWs || matchedWs.dir_exists === false);
				const targetLabel = resolveLabel(tell.to, tell.toDisplayName);
				const senderCwd = tellSenderCwd(tell);
				const showSender = Boolean(senderCwd && !isMainChatCwd(senderCwd));
				const senderLabel = senderCwd ? resolveLabel(senderCwd, tell.fromDisplayName) : undefined;
				const hasReply = Boolean(tell.replyPreview && !tell.error);
				const canExpand = Boolean((detail && detail.length > 64) || hasReply);
				const stopping = cancellingIds.has(tell.messageId);
				const elapsedText = active
					? formatDuration(Math.max(0, now - tell.createdAt))
					: tell.durationMs !== undefined
						? formatDuration(tell.durationMs)
						: null;

				return (
					<div
						key={tell.messageId}
						className="group border-b border-border/60 py-3 last:border-b-0"
					>
						<div className="flex items-start gap-2.5">
							<span
								aria-hidden="true"
								className={cn("mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full", DOT[tell.state] ?? "bg-muted")}
							/>
							<div className="min-w-0 flex-1">
								<button
									type="button"
									disabled={isMissing}
									onClick={() => requestWorkspaceSelect(tell.to, { fromWorkspace: MAIN_CHAT_CWD })}
									title={isMissing ? t("mainAgent.delegationWorkspaceMissing", { path: tell.to }) : `${tell.to}\n${detail}`}
									className={cn(
										"block w-full text-left",
										isMissing ? "cursor-not-allowed opacity-65" : "hover:text-accent",
									)}
								>
									<span className="flex items-baseline justify-between gap-2">
										<span className="flex min-w-0 items-center gap-1">
											{showSender && senderLabel && (
												<>
													<span className="truncate text-[11px] text-muted">{senderLabel}</span>
													<span className="shrink-0 text-[10px] text-muted/70">→</span>
												</>
											)}
											<span className="truncate text-xs font-medium">{targetLabel}</span>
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
										<span
											className={cn(
												"mt-0.5 block break-words text-[11px] leading-relaxed text-muted",
												!isExpanded && "line-clamp-2",
											)}
										>
											{detail}
										</span>
									)}
								</button>

								{hasReply && (
									<div
										className={cn(
											"mt-1.5 flex items-start gap-1.5 rounded-md bg-surface-2/60 px-2 py-1 text-[11px] text-fg/80",
											!isExpanded && "line-clamp-2",
										)}
									>
										<CornerDownRight className="mt-0.5 h-3 w-3 shrink-0 text-success" />
										<span className={cn("min-w-0 break-words leading-relaxed", !isExpanded && "line-clamp-2")}>
											{tell.replyPreview}
										</span>
									</div>
								)}

								<div className="mt-1.5 flex items-center justify-between gap-2 text-[10px] text-muted">
									<div className="flex items-center gap-1.5">
										<span
											className={cn(
												active && "text-accent",
												ISSUE_STATES.has(tell.state) && "text-danger",
												tell.state === "replied" && "text-success",
											)}
										>
											{stateLabel}
										</span>
										{elapsedText && (
											<span className="font-mono tabular-nums text-muted/70">· {elapsedText}</span>
										)}
										{!isMissing && (
											<button
												type="button"
												onClick={() => requestWorkspaceSelect(tell.to, { fromWorkspace: MAIN_CHAT_CWD })}
												className="inline-flex items-center gap-0.5 text-muted opacity-0 transition-opacity hover:text-accent group-hover:opacity-100"
												title={t("conversation.agentMessage.openWorkspace")}
											>
												<ArrowRight className="h-2.5 w-2.5" />
											</button>
										)}
									</div>
									<div className="flex items-center gap-2">
										{active && (
											<button
												type="button"
												disabled={stopping}
												onClick={() => void handleCancel(tell.messageId)}
												className="inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[10px] text-muted transition-colors hover:bg-danger/10 hover:text-danger disabled:opacity-50"
											>
												<Square className="h-2 w-2 fill-current" />
												<span>{stopping ? t("mainAgent.delegationCancelling") : t("mainAgent.delegationCancel")}</span>
											</button>
										)}
										{canExpand && (
											<button
												type="button"
												onClick={() => setExpandedId(isExpanded ? null : tell.messageId)}
												className="inline-flex items-center gap-0.5 text-[10px] text-muted transition-colors hover:text-fg"
											>
												{isExpanded ? <ChevronUp className="h-3 w-3" /> : <ChevronDown className="h-3 w-3" />}
												<span>{t(isExpanded ? "mainAgent.collapseDetail" : "mainAgent.expandDetail")}</span>
											</button>
										)}
									</div>
								</div>
							</div>
						</div>
					</div>
				);
			})}

			{remaining > 0 && (
				<button
					type="button"
					onClick={() => setLimit((n) => n + 10)}
					className="mt-2 w-full rounded-lg border border-border/70 py-1.5 text-center text-[11px] text-muted transition-colors hover:bg-surface-2 hover:text-fg"
				>
					{t("mainAgent.delegationShowMore", { count: remaining })}
				</button>
			)}
		</section>
	);
}

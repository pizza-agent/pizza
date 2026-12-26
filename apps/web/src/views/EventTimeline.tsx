import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ArrowDownToLine, Check, Copy, Pause, Play, RefreshCw, Search, X } from "lucide-react";
import { getEvents, rewindToEvent, subscribeEvents } from "@/lib/transport";
import type { RpcForensicEvent } from "@/lib/types";
import { Button, EmptyState, ErrorBanner, IconButton, Spinner } from "@/components/ui";
import { ResizeHandle } from "@/components/ResizeHandle";
import { usePersistedState } from "@/lib/usePersistedState";
import { cn, samePath } from "@/lib/utils";

type Category = "user" | "agent" | "tools" | "reactor" | "session" | "compaction" | "runtime";

interface CategoryStyle {
	label: string;
	dot: string;
	text: string;
}

const DETAIL_MIN = 120;
const DETAIL_MAX = 560;

const REACTOR_TYPES = new Set([
	"AGENT_TURN_REQUESTED",
	"AGENT_TURN_COMPLETED",
	"LLM_CALL_REQUESTED",
	"LLM_CALL_FAILED",
	"TOOL_RESULTS_AGGREGATED",
	"RETRY_SCHEDULED",
	"RETRY_ABORTED",
	"COMPACTION_REQUESTED",
]);

const ERROR_TYPES = new Set(["AGENT_ERROR", "RUNTIME_ERROR", "LLM_CALL_FAILED"]);

function categoryOf(type: string): Category {
	if (REACTOR_TYPES.has(type)) return "reactor";
	if (type.startsWith("USER_")) return "user";
	if (type.startsWith("SESSION_")) return "session";
	if (type.startsWith("COMPACTION_")) return "compaction";
	if (type.startsWith("TOOL_") || type.startsWith("FILE_") || type.startsWith("BASH_") || type === "COMMAND_EXECUTED") return "tools";
	if (type.startsWith("AGENT_") || type.startsWith("INTENT_")) return "agent";
	return "runtime";
}

function isError(e: RpcForensicEvent): boolean {
	if (ERROR_TYPES.has(e.type)) return true;
	const p = e.payload as { is_error?: boolean; any_error?: boolean } | undefined;
	return Boolean(p?.is_error || p?.any_error);
}

function isFileChange(e: RpcForensicEvent): boolean {
	return e.type === "FILE_MUTATION_APPLIED" || e.type === "INTENT_FILE_EDIT";
}

/** Short, human-readable summary derived from an event's payload. */
function summarize(e: RpcForensicEvent): string {
	const p = (e.payload ?? {}) as Record<string, unknown>;
	const s = (k: string) => (typeof p[k] === "string" ? (p[k] as string) : undefined);
	const n = (k: string) => (typeof p[k] === "number" ? (p[k] as number) : undefined);
	switch (e.type) {
		case "USER_MESSAGE": {
			const c = s("content") ?? "";
			return c.length > 90 ? `"${c.slice(0, 90)}…"` : c ? `"${c}"` : "";
		}
		case "AGENT_TURN_REQUESTED": return `reason=${s("reason") ?? "?"}${n("retry_attempt") != null ? ` attempt=${n("retry_attempt")}` : ""}`;
		case "AGENT_TURN_COMPLETED": return `reason=${s("reason") ?? "?"}`;
		case "LLM_CALL_REQUESTED": return `messages=${n("message_count") ?? "?"}`;
		case "LLM_CALL_FAILED": return `${s("error") ?? "error"} · retryable=${(p.retryable as boolean) ?? false}${n("status_code") != null ? ` (${n("status_code")})` : ""}`;
		case "TOOL_RESULTS_AGGREGATED": return `count=${n("tool_call_count") ?? "?"} any_error=${(p.any_error as boolean) ?? false}`;
		case "RETRY_SCHEDULED": return `attempt ${n("attempt")}/${n("max_attempts")} · delay=${n("delay_ms")}ms`;
		case "RETRY_ABORTED": return `reason=${s("reason") ?? "?"}`;
		case "COMPACTION_REQUESTED": return `reason=${s("reason") ?? "?"} · tokens=${n("token_count") ?? "?"}`;
		case "INTENT_TOOL_CALL":
		case "TOOL_EXECUTION_START":
		case "TOOL_EXECUTION_END": return `${s("tool_name") ?? "tool"}${(p.is_error as boolean) ? " ✗" : ""}`;
		case "FILE_MUTATION_APPLIED": {
			const path = s("path") ?? (p.mutation as { path?: string } | undefined)?.path;
			return `${s("operation") ?? (p.mutation as { operation?: string } | undefined)?.operation ?? "edit"} ${path ?? ""}`.trim();
		}
		case "SESSION_FORKED": return `→ ${s("new_session_id") ?? ""}`;
		case "SESSION_JUMPED": return `→ ${s("target_session_id") ?? ""}`;
		case "SESSION_CREATED": return s("name") ?? s("session_id") ?? "";
		case "MODEL_CHANGED": return `${s("provider") ?? ""}/${s("model_id") ?? ""}`;
		case "AGENT_MESSAGE_END": {
			const content = p.content as Array<{ type?: string; text?: string }> | undefined;
			const text = content?.find((b) => b.type === "text")?.text ?? "";
			return text.length > 90 ? `${text.slice(0, 90)}…` : text || `(${s("stop_reason") ?? "response"})`;
		}
		case "AGENT_ERROR":
		case "RUNTIME_ERROR": return s("error") ?? s("message") ?? "";
		default: return "";
	}
}

function formatClock(ts: number): string {
	try {
		const d = new Date(ts);
		return `${d.toLocaleTimeString(undefined, { hour12: false })}.${String(d.getMilliseconds()).padStart(3, "0")}`;
	} catch { return ""; }
}

/**
 * Event Timeline & Replay — DevTools-style raw event stream for the active
 * workspace with reactor-control events surfaced. Click a row to inspect its
 * payload and optionally fork/replay from that point.
 */
export default function EventTimeline({ workspace }: { workspace?: string | null }) {
	const { t } = useTranslation();
	const [events, setEvents] = useState<RpcForensicEvent[]>([]);
	const [loading, setLoading] = useState(true);
	const [refreshing, setRefreshing] = useState(false);
	const [error, setError] = useState("");
	const [query, setQuery] = useState("");
	const [cats, setCats] = useState<Set<Category>>(new Set());
	const [errorsOnly, setErrorsOnly] = useState(false);
	const [filesOnly, setFilesOnly] = useState(false);
	const [cursor, setCursor] = useState<string | null>(null);
	const [followLatest, setFollowLatest] = useState(true);
	const [copiedPayload, setCopiedPayload] = useState(false);
	const [detailHeight, setDetailHeight] = usePersistedState<number>("timeline-detail-height", 210);
	const bottomRef = useRef<HTMLDivElement>(null);
	const searchInputRef = useRef<HTMLInputElement>(null);
	const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

	useEffect(() => () => {
		if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
	}, []);

	const clampDetail = useCallback((next: number) => {
		const max = Math.min(DETAIL_MAX, Math.max(DETAIL_MIN, window.innerHeight - 240));
		setDetailHeight(Math.min(max, Math.max(DETAIL_MIN, next)));
	}, [setDetailHeight]);

	const load = useCallback(async (opts?: { manual?: boolean }) => {
		if (opts?.manual) setRefreshing(true);
		try {
			setError("");
			setEvents(await getEvents({ limit: 2000, sessionScoped: true }));
		} catch (e) {
			setError(e instanceof Error ? e.message : String(e));
		} finally {
			setLoading(false);
			setRefreshing(false);
		}
	}, []);

	useEffect(() => {
		setLoading(true);
		setEvents([]);
		setCursor(null);
		void load();
	}, [workspace, load]);

	// Live-append on new events for the active workspace (debounced reload).
	useEffect(() => {
		let cancelled = false;
		let timer: ReturnType<typeof setTimeout> | null = null;
		const unlistenP = subscribeEvents((event) => {
			const typed = event as { _cwd?: string };
			if (typed._cwd && workspace && !samePath(typed._cwd, workspace)) return;
			if (timer) clearTimeout(timer);
			timer = setTimeout(() => { if (!cancelled) void load(); }, 400);
		});
		return () => {
			cancelled = true;
			if (timer) clearTimeout(timer);
			unlistenP.then((fn) => fn()).catch(() => {});
		};
	}, [workspace, load]);

	const catStyles: Record<Category, CategoryStyle> = useMemo(() => ({
		user: { label: t("timeline.catUser"), dot: "bg-accent", text: "text-accent" },
		agent: { label: t("timeline.catAgent"), dot: "bg-success", text: "text-success" },
		tools: { label: t("timeline.catTools"), dot: "bg-muted", text: "text-fg" },
		reactor: { label: t("timeline.catReactor"), dot: "bg-violet-400", text: "text-violet-400" },
		session: { label: t("timeline.catSession"), dot: "bg-warning", text: "text-warning" },
		compaction: { label: t("timeline.catCompaction"), dot: "bg-warning", text: "text-warning" },
		runtime: { label: t("timeline.catRuntime"), dot: "bg-muted", text: "text-muted" },
	}), [t]);

	const errorCount = useMemo(() => events.filter(isError).length, [events]);
	const fileCount = useMemo(() => events.filter(isFileChange).length, [events]);

	const hasActiveFilters = query.trim().length > 0 || cats.size > 0 || errorsOnly || filesOnly;

	const filtered = useMemo(() => {
		const q = query.trim().toLowerCase();
		return events.filter((e) => {
			if (cats.size > 0 && !cats.has(categoryOf(e.type))) return false;
			if (errorsOnly && !isError(e)) return false;
			if (filesOnly && !isFileChange(e)) return false;
			if (q && !e.type.toLowerCase().includes(q) && !summarize(e).toLowerCase().includes(q)) return false;
			return true;
		});
	}, [events, cats, errorsOnly, filesOnly, query]);

	// Auto-scroll to latest event when followLatest is active and no event is locked open.
	useEffect(() => {
		if (!followLatest || cursor) return;
		bottomRef.current?.scrollIntoView({ block: "end" });
	}, [filtered.length, followLatest, cursor]);

	const toggleCat = (c: Category) => setCats((prev) => {
		const next = new Set(prev);
		if (next.has(c)) next.delete(c); else next.add(c);
		return next;
	});

	const clearAllFilters = () => {
		setQuery("");
		setCats(new Set());
		setErrorsOnly(false);
		setFilesOnly(false);
	};

	const cursorEvent = events.find((e) => e.event_id === cursor);
	const onReplay = useCallback(async () => {
		if (!cursor) return;
		try { await rewindToEvent(cursor); }
		catch (e) { setError(e instanceof Error ? e.message : String(e)); }
	}, [cursor]);

	const copyPayload = useCallback(() => {
		if (!cursorEvent) return;
		const json = JSON.stringify(cursorEvent.payload, null, 2);
		void navigator.clipboard?.writeText(json).then(() => {
			setCopiedPayload(true);
			if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
			copyTimerRef.current = setTimeout(() => setCopiedPayload(false), 1500);
		}).catch(() => {});
	}, [cursorEvent]);

	const filterChips: Category[] = ["user", "agent", "tools", "reactor", "session", "compaction"];

	return (
		<div className="flex h-full flex-col">
			{/* Toolbar */}
			<div className="shrink-0 space-y-2 border-b border-border px-2.5 py-2">
				<div className="flex items-center gap-1">
					<div className="relative flex-1">
						<Search className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted" />
						<input
							ref={searchInputRef}
							value={query}
							onChange={(e) => setQuery(e.target.value)}
							onKeyDown={(e) => {
								if (e.key === "Escape" && query) {
									e.preventDefault();
									setQuery("");
								}
							}}
							placeholder={t("timeline.search")}
							className="h-7 w-full rounded-md border border-border bg-bg pl-7 pr-6 font-mono text-xs text-fg placeholder:text-muted focus:border-accent focus:outline-none"
						/>
						{query && (
							<button
								type="button"
								onClick={() => {
									setQuery("");
									searchInputRef.current?.focus();
								}}
								aria-label={t("timeline.clearSearch")}
								title={t("timeline.clearSearch")}
								className="absolute right-1.5 top-1/2 flex h-4 w-4 -translate-y-1/2 items-center justify-center rounded text-muted hover:bg-surface-2 hover:text-fg"
							>
								<X className="h-3 w-3" />
							</button>
						)}
					</div>
					<IconButton
						onClick={() => {
							setFollowLatest((v) => {
								const next = !v;
								if (next) {
									setCursor(null);
									requestAnimationFrame(() => bottomRef.current?.scrollIntoView({ behavior: "smooth", block: "end" }));
								}
								return next;
							});
						}}
						active={followLatest}
						title={followLatest ? t("timeline.pauseFollow") : t("timeline.followLatest")}
					>
						{followLatest ? <ArrowDownToLine className="h-3.5 w-3.5" /> : <Pause className="h-3.5 w-3.5" />}
					</IconButton>
					<IconButton
						onClick={() => void load({ manual: true })}
						disabled={refreshing}
						title={t("history.refresh")}
					>
						<RefreshCw className={cn("h-3.5 w-3.5", refreshing && "animate-spin")} />
					</IconButton>
				</div>
				<div className="flex flex-wrap items-center gap-1">
					{filterChips.map((c) => (
						<button
							key={c}
							type="button"
							onClick={() => toggleCat(c)}
							className={cn(
								"flex items-center gap-1 rounded-full border px-2 py-0.5 font-mono text-[10px] transition-colors",
								cats.has(c)
									? "border-accent bg-accent/10 text-accent"
									: "border-border text-muted hover:text-fg",
							)}
						>
							<span className={cn("h-1.5 w-1.5 rounded-full", catStyles[c].dot)} />
							{catStyles[c].label}
						</button>
					))}
					<button
						type="button"
						onClick={() => setErrorsOnly((v) => !v)}
						className={cn(
							"inline-flex items-center gap-1 rounded-full border px-2 py-0.5 font-mono text-[10px] transition-colors",
							errorsOnly
								? "border-danger bg-danger/10 text-danger"
								: errorCount > 0
									? "border-danger/40 text-danger/90 hover:border-danger"
									: "border-border text-muted hover:text-fg",
						)}
					>
						<span>{t("timeline.errorsOnly")}</span>
						{errorCount > 0 && <span className="tabular-nums opacity-80">{errorCount}</span>}
					</button>
					<button
						type="button"
						onClick={() => setFilesOnly((v) => !v)}
						className={cn(
							"inline-flex items-center gap-1 rounded-full border px-2 py-0.5 font-mono text-[10px] transition-colors",
							filesOnly ? "border-accent bg-accent/10 text-accent" : "border-border text-muted hover:text-fg",
						)}
					>
						<span>{t("timeline.filesOnly")}</span>
						{fileCount > 0 && <span className="tabular-nums opacity-70">{fileCount}</span>}
					</button>
					{events.length > 0 && (
						<span className="ml-auto font-mono text-[10px] tabular-nums text-muted/80">
							{hasActiveFilters
								? t("timeline.eventCount", { shown: filtered.length, total: events.length })
								: t("timeline.totalCount", { count: events.length })}
						</span>
					)}
				</div>
			</div>

			{error && <div className="px-3 pt-2"><ErrorBanner message={error} /></div>}

			{/* Event stream */}
			<div className="min-h-0 flex-1 overflow-y-auto">
				{loading ? (
					<div className="flex h-full items-center justify-center"><Spinner /></div>
				) : filtered.length === 0 ? (
					<div className="p-4">
						<EmptyState
							title={hasActiveFilters ? t("timeline.noMatchTitle") : t("timeline.emptyTitle")}
							description={hasActiveFilters ? t("timeline.noMatchDescription") : t("timeline.emptyDescription")}
							action={
								hasActiveFilters ? (
									<Button tone="neutral" size="sm" onClick={clearAllFilters}>
										{t("timeline.clearAllFilters")}
									</Button>
								) : undefined
							}
						/>
					</div>
				) : (
					<ul className="divide-y divide-border/30 font-mono text-[11px]">
						{filtered.map((e) => {
							const cat = categoryOf(e.type);
							const style = catStyles[cat];
							const err = isError(e);
							const summary = summarize(e);
							const selected = cursor === e.event_id;
							return (
								<li key={e.event_id}>
									<button
										type="button"
										onClick={() => setCursor(selected ? null : e.event_id)}
										className={cn(
											"flex w-full flex-col gap-0.5 border-l-2 px-2.5 py-1.5 text-left transition-colors hover:bg-surface-2/80",
											selected ? "border-accent bg-accent/10" : err ? "border-danger/60 bg-danger/5" : "border-transparent",
										)}
									>
										<div className="flex min-w-0 items-center gap-1.5">
											<span className={cn("h-1.5 w-1.5 shrink-0 rounded-full", err ? "bg-danger" : style.dot)} />
											<span className={cn("min-w-0 flex-1 truncate font-medium", err ? "text-danger" : style.text)}>
												{e.type}
											</span>
											<span className="shrink-0 text-[10px] tabular-nums text-muted/80" title={new Date(e.timestamp).toLocaleString()}>
												{formatClock(e.timestamp)}
											</span>
										</div>
										{summary && (
											<div className="truncate pl-3 text-[10px] text-muted">
												{summary}
											</div>
										)}
									</button>
								</li>
							);
						})}
						<div ref={bottomRef} />
					</ul>
				)}
			</div>

			{/* Resizable cursor detail drawer */}
			{cursorEvent && (
				<>
					<ResizeHandle
						orientation="horizontal"
						invert
						getSize={() => detailHeight}
						onResize={clampDetail}
						className="border-t border-border"
					/>
					<div className="flex shrink-0 flex-col bg-surface-2/70" style={{ height: detailHeight }}>
						<div className="flex shrink-0 items-center gap-1.5 border-b border-border/70 px-2.5 py-1.5">
							<span className={cn("truncate font-mono text-[11px] font-medium", catStyles[categoryOf(cursorEvent.type)].text)}>
								{cursorEvent.type}
							</span>
							<span className="min-w-0 flex-1 truncate font-mono text-[10px] text-muted" title={cursorEvent.event_id}>
								{cursorEvent.event_id}
							</span>
							<button
								type="button"
								onClick={() => void onReplay()}
								className="inline-flex shrink-0 items-center gap-1 rounded-md border border-accent/60 bg-accent/10 px-2 py-0.5 font-mono text-[10px] text-accent transition-colors hover:bg-accent/20"
								title={t("timeline.replayHint")}
							>
								<Play className="h-2.5 w-2.5" />
								{t("timeline.replayFromHere")}
							</button>
							<IconButton onClick={copyPayload} title={copiedPayload ? t("common.copied") : t("timeline.copyPayload")}>
								{copiedPayload ? <Check className="h-3.5 w-3.5 text-success" /> : <Copy className="h-3.5 w-3.5" />}
							</IconButton>
							<IconButton onClick={() => setCursor(null)} title={t("timeline.closeDetail")}>
								<X className="h-3.5 w-3.5" />
							</IconButton>
						</div>
						<div className="min-h-0 flex-1 overflow-auto bg-bg/70 p-2.5">
							<pre className="select-text whitespace-pre-wrap break-all font-mono text-[10px] leading-relaxed text-fg/85">
								{JSON.stringify(cursorEvent.payload, null, 2)}
							</pre>
						</div>
					</div>
				</>
			)}
		</div>
	);
}

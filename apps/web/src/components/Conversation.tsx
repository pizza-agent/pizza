import { PullNotice } from "./radar/PullNotice";
import { InteractionCard } from "./InteractionCard";
import { interactionResponseDisplay, type InteractionRecord, type InteractionAnswer } from "@/lib/interactions";
import { memo, useState, useEffect, useLayoutEffect, useMemo, useRef, useCallback } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "@/lib/utils";
import { highlightText, textMatches } from "@/lib/highlight";
import { loadHljs } from "@/lib/hljs";
import {
	extractTellDeliveryMessageId,
	INTERNAL_MESSAGE_KINDS,
	parseTellSendBody,
	splitVoiceSegments,
	workspaceNameFrom,
	type AgentMessageInfo,
	type TellCommandInfo,
} from "@/lib/agent-messages";
import { isTellActive, useGatewayTells } from "@/lib/gateway-tells";
import { requestWorkspaceSelect } from "@/lib/workspace-select";
import type { GatewayTell } from "@/lib/transport";
import {
	buildConversationBlocks,
	describeToolCall,
	findFinalAssistantItemIds,
	summarizeActivityGroup,
	type ActivityEntry,
	type ActivityGroupSummary,
	type ToolCallPresentation,
	type ToolCategory,
} from "@/lib/conversation-groups";
import { VoiceClipChip } from "./VoiceClip";
import { CHANNEL_TYPES } from "@/lib/channels";
import { Markdown } from "./Markdown";
import { ConversationNav } from "./ConversationNav";
import { Button, Badge } from "@/components/ui";
import { FileAttachmentIcon } from "@/components/FileAttachmentIcon";
import { FileChangeCard } from "@/components/FileChangeCard";
import { formatFileSize } from "@/lib/file-format";
import type { FileChange } from "@/lib/file-changes";
import {
	Terminal,
	ChevronRight,
	Copy,
	Check,
	ThumbsUp,
	ThumbsDown,
	Brain,
	Loader2,
	AlertCircle,
	ShieldAlert,
	Waypoints,
	ArrowUp,
	ArrowUpRight,
	ArrowDown,
	CornerDownRight,
	Square,
	FileText,
	FilePen,
	FilePlus,
	Search,
	Sparkles,
	Clock,
	GitBranch,
	Monitor,
	Globe,
	Wrench,
} from "lucide-react";

export interface TimelineItem {
	radar?: { pull: import("@tomsun28/pizza-protocol").RadarPull; open: (id: string) => void };
	id: string;
	role: "user" | "assistant" | "tool" | "system";
	title: string;
	text: string;
	status: string;
	streaming?: boolean;
	/** Accumulated reasoning/thinking text (assistant messages). */
	thinking?: string;
	toolName?: string;
	toolArgs?: string;
	toolResult?: string;
	codeCalls?: Array<{ id: number; command?: string; tool: string; status: string; durationMs: number }>;
	/** Images returned by the tool (data URLs), rendered as thumbnails. */
	toolImages?: string[];
	isError?: boolean;
	/** Attached images as data URLs (for user messages). */
	images?: string[];

	/** Attached file path references (for user messages). */
	files?: Array<{ absolutePath: string; mimeType: string; name: string; size: number }>;
	/** True for a follow-up message queued while the agent is still running. */
	queued?: boolean;
	/** Pending approval for a risky tool call (safe mode on). */
	pendingApproval?: {
		intentEventId: string;
		risk?: string;
		category?: string;
		description?: string;
		affectedFiles?: string[];
		status: "pending" | "approved" | "rejected" | "stale";
	};
	/** Unix ms timestamp when the message was emitted. */
	timestamp?: number;
	/** Unix ms when the tool started executing (TOOL_EXECUTION_START / upsert). */
	toolStartedAt?: number;
	/** Final execution time from TOOL_EXECUTION_END (`duration_ms`). */
	toolDurationMs?: number;
	/** Parsed cross-workspace agent message (rendered as a dedicated card). */
	agentMessage?: AgentMessageInfo;
	/** File mutations produced by this tool call, rendered as an inline change card. */
	fileChanges?: FileChange[];
}

/** True if two Unix ms timestamps fall on the same calendar day (local time). */
function isSameDay(a: number, b: number): boolean {
	const da = new Date(a);
	const db = new Date(b);
	return (
		da.getFullYear() === db.getFullYear() &&
		da.getMonth() === db.getMonth() &&
		da.getDate() === db.getDate()
	);
}

/**
 * Format a Unix ms timestamp for message timestamps.
 * Today: HH:mm; other days: MM-DD HH:mm (with year if a different year).
 * Returns "" if invalid.
 */
function formatMessageTime(ts?: number): string {
	if (!ts || !Number.isFinite(ts)) return "";
	try {
		const d = new Date(ts);
		const time = d.toLocaleTimeString(undefined, {
			hour: "2-digit",
			minute: "2-digit",
			hour12: false,
		});
		if (isSameDay(ts, Date.now())) return time;
		const sameYear = d.getFullYear() === new Date().getFullYear();
		const date = d.toLocaleDateString(undefined, {
			year: sameYear ? undefined : "numeric",
			month: "2-digit",
			day: "2-digit",
		});
		return `${date} ${time}`;
	} catch {
		return "";
	}
}

const COLLAPSE_LINES = 6;

/** Rendering caps for tool output/args: protect the DOM from huge payloads
 * (base64 images, minified JSON) that can arrive as a single enormous line. */
const MAX_PREVIEW_LINE_CHARS = 240;
const MAX_PREVIEW_TOTAL_CHARS = 1500;
const MAX_EXPANDED_LINE_CHARS = 4000;

/** Only surface per-step duration inline when slow enough to be meaningful. */
const INLINE_DURATION_THRESHOLD_MS = 1000;
/** Only surface group total duration inline when non-trivial. */
const GROUP_DURATION_THRESHOLD_MS = 500;
/** Recent entries shown in a running group's live window before hiding older ones. */
const LIVE_WINDOW_SIZE = 2;

/** Clamp text for display: cap the number of lines in the collapsed preview
 * and the length of every line in either state. Returns the text to render
 * plus whether anything was cut (a "show more" affordance is then shown). */
function clampForDisplay(text: string, expanded: boolean): { shown: string; clamped: boolean } {
	const lines = text.split("\n");
	const lineCap = expanded ? MAX_EXPANDED_LINE_CHARS : MAX_PREVIEW_LINE_CHARS;
	const maxLines = expanded ? lines.length : COLLAPSE_LINES;
	const out: string[] = [];
	let total = 0;
	let clamped = false;
	for (let i = 0; i < lines.length && i < maxLines; i++) {
		let line = lines[i]!;
		if (lineCap < line.length) {
			line = `${line.slice(0, lineCap)} …[+${line.length - lineCap} chars]`;
			clamped = true;
		}
		if (!expanded && MAX_PREVIEW_TOTAL_CHARS < total + line.length) {
			clamped = true;
			break;
		}
		out.push(line);
		total += line.length;
	}
	if (out.length < lines.length) clamped = true;
	return { shown: out.join("\n"), clamped };
}

/** Extract the last N non-empty lines for a compact live streaming preview. */
function tailPreviewLines(text: string, maxLines = 3): string {
	const lines = text
		.split("\n")
		.map((l) => l.trimEnd())
		.filter((l) => l.length > 0);
	const tail = lines.slice(-maxLines).map((l) => (l.length > 160 ? `${l.slice(0, 160)}…` : l));
	return tail.join("\n");
}

function firstNonEmptyLine(text?: string): string {
	if (!text) return "";
	for (const line of text.split("\n")) {
		const trimmed = line.trim();
		if (trimmed) return trimmed;
	}
	return "";
}

function useCopy(): [boolean, (text: string) => void] {
	const [copied, setCopied] = useState(false);
	const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	useEffect(() => {
		return () => {
			if (timerRef.current) clearTimeout(timerRef.current);
		};
	}, []);
	const copy = (text: string) => {
		void navigator.clipboard.writeText(text);
		setCopied(true);
		if (timerRef.current) clearTimeout(timerRef.current);
		timerRef.current = setTimeout(() => setCopied(false), 1500);
	};
	return [copied, copy];
}

/** Diff-shaped output (git diff, _edit previews) gets colored via hljs. */
const DIFF_RE = /^(diff --git |@@ |--- |\+\+\+ )/m;

/** Long monospace block that collapses to a preview by default. */
function CollapsibleCode({ text, isError, highlight, highlightActive }: { text: string; isError?: boolean; highlight?: string; highlightActive?: boolean }) {
	const { t } = useTranslation();
	const [expanded, setExpanded] = useState(false);
	const [highlighted, setHighlighted] = useState<{ source: string; html: string } | null>(null);
	const { shown, clamped } = clampForDisplay(text, expanded);
	// Colorize unified diffs (git diff, patch output); everything else stays
	// plain so stdout noise never gets false colors. Search highlight wins.
	const isDiff = !highlight && !isError && DIFF_RE.test(text) && shown.length < 100_000;
	const html = isDiff && highlighted?.source === shown ? highlighted.html : null;
	useEffect(() => {
		if (!isDiff) {
			setHighlighted(null);
			return;
		}
		let cancelled = false;
		void loadHljs()
			.then((hljs) => { if (!cancelled) setHighlighted({ source: shown, html: hljs.highlight(shown, { language: "diff", ignoreIllegals: true }).value }); })
			.catch(() => undefined);
		return () => { cancelled = true; };
	}, [shown, isDiff]);
	return (
		<div className="relative">
			<pre
				className={cn(
					"select-text overflow-x-auto whitespace-pre-wrap break-words rounded-lg bg-surface-2/40 px-3 py-2 font-mono text-xs leading-relaxed",
					isError ? "text-danger" : "text-muted",
				)}
			>
				{html !== null ? (
					<code className="hljs" dangerouslySetInnerHTML={{ __html: html }} />
				) : (
					highlight ? highlightText(shown, highlight, highlightActive) : shown
				)}
				{clamped && !expanded && <span className="text-muted/60">{"\n…"}</span>}
			</pre>
			{clamped && (
				<button
					type="button"
					onClick={() => setExpanded((e) => !e)}
					className="mt-1 text-[11px] text-muted transition-colors hover:text-fg"
				>
					{expanded ? t("conversation.showLess") : t("conversation.showMore")}
				</button>
			)}
		</div>
	);
}

/** Collapsible reasoning/thinking block, collapsed by default (auto-expands on active search hit). */
function Thinking({
	text,
	streaming,
	highlight,
	highlightActive,
	compact,
}: {
	text: string;
	streaming?: boolean;
	highlight?: string;
	highlightActive?: boolean;
	/** Compact timeline row styling when rendered inside an ActivityGroup. */
	compact?: boolean;
}) {
	const { t } = useTranslation();
	const [open, setOpen] = useState(false);
	const searchHit = Boolean(highlightActive && highlight && textMatches(text, highlight));
	useEffect(() => {
		if (searchHit) setOpen(true);
	}, [searchHit]);
	const preview = firstNonEmptyLine(text);

	if (compact) {
		return (
			<div>
				<button
					type="button"
					onClick={() => setOpen((o) => !o)}
					className="group/think flex w-full items-center gap-2 rounded-lg px-2 py-1 text-left text-[13px] text-muted transition-colors hover:bg-surface/80 hover:text-fg"
				>
					<Brain className={cn("h-3.5 w-3.5 shrink-0 text-muted/80", streaming && "animate-pulse text-accent")} strokeWidth={1.75} />
					<span className="shrink-0 text-xs font-medium text-muted">
						{streaming ? t("conversation.thinking") : t("conversation.thoughtProcess")}
					</span>
					{preview && !open && (
						<span className="min-w-0 flex-1 truncate text-xs italic text-muted/60">
							{highlight ? highlightText(preview, highlight, highlightActive) : preview}
						</span>
					)}
					<ChevronRight
						className={cn(
							"ml-auto h-3 w-3 shrink-0 text-muted/40 transition-transform group-hover/think:text-muted",
							open && "rotate-90 text-muted",
						)}
					/>
				</button>
				{open && (
					<div className="mb-1.5 ml-5 mt-1 border-l-2 border-border/70 pl-3 text-xs italic leading-relaxed text-muted">
						<div className="select-text whitespace-pre-wrap break-words">
							{highlight ? highlightText(text, highlight, highlightActive) : text}
						</div>
					</div>
				)}
			</div>
		);
	}

	return (
		<div className="mb-2">
			<button
				type="button"
				onClick={() => setOpen((o) => !o)}
				className="group/think flex max-w-full items-center gap-1.5 rounded-md py-0.5 text-[13px] text-muted transition-colors hover:text-fg"
			>
				<Brain className={cn("h-3.5 w-3.5 shrink-0", streaming && "animate-pulse text-accent")} strokeWidth={1.75} />
				<span className="shrink-0">{streaming ? t("conversation.thinking") : t("conversation.thoughtProcess")}</span>
				{preview && !open && (
					<span className="min-w-0 truncate text-xs italic text-muted/60">
						· {highlight ? highlightText(preview, highlight, highlightActive) : preview}
					</span>
				)}
				<ChevronRight className={cn("h-3 w-3 shrink-0 text-muted/50 transition-transform group-hover/think:text-muted", open && "rotate-90")} />
			</button>
			{open && (
				<div className="mt-1.5 border-l-2 border-border/80 pl-3 text-xs italic leading-relaxed text-muted">
					<div className="select-text whitespace-pre-wrap break-words">{highlight ? highlightText(text, highlight, highlightActive) : text}</div>
				</div>
			)}
		</div>
	);
}

function approvalRiskTone(risk?: string): "neutral" | "warning" | "danger" {
	switch (risk) {
		case "dangerous":
			return "danger";
		case "moderate":
			return "warning";
		default:
			return "neutral";
	}
}

type ResolveApproval = (intentEventId: string, approved: boolean) => Promise<void>;

/** Inline approval card rendered inside a tool card when safe mode pauses a risky call. */
function ApprovalSection({
	approval,
	onResolve,
}: {
	approval: NonNullable<TimelineItem["pendingApproval"]>;
	onResolve?: ResolveApproval;
}) {
	const { t } = useTranslation();
	const [delivery, setDelivery] = useState<"idle" | "sending" | "failed">("idle");
	const pending = approval.status === "pending";
	const sending = delivery === "sending";
	async function submit(approved: boolean) {
		if (!pending || sending || !onResolve) return;
		setDelivery("sending");
		try {
			await onResolve(approval.intentEventId, approved);
			setDelivery("idle");
		} catch {
			setDelivery("failed");
		}
	}
	return (
		<div className="rounded-xl border border-warning/30 bg-warning/5 px-3 py-2.5">
			<div className="flex flex-wrap items-center gap-2">
				<ShieldAlert className="h-3.5 w-3.5 shrink-0 text-warning" />
				<span className="text-xs font-semibold text-warning">
					{t("approval.title")}
				</span>
				{approval.risk && (
					<Badge tone={approvalRiskTone(approval.risk)}>
						{t("approval.riskPrefix")} {approval.risk}
					</Badge>
				)}
				{approval.category && <Badge tone="neutral">{approval.category}</Badge>}
			</div>
			{approval.description && (
				<p className="mt-1.5 text-xs leading-relaxed text-muted">{approval.description}</p>
			)}
			{approval.affectedFiles && approval.affectedFiles.length > 0 && (
				<div className="mt-1.5 flex flex-col gap-0.5">
					{approval.affectedFiles.map((f) => (
						<code key={f} className="block truncate font-mono text-[11px] text-fg" title={f}>
							{f}
						</code>
					))}
				</div>
			)}
			{pending && onResolve ? (
				<div className="mt-2.5 flex items-center gap-2">
					<Button
						size="sm"
						tone="danger"
						variant="soft"
						disabled={sending}
						onClick={() => void submit(false)}
					>
						{t("approval.reject")}
					</Button>
					<Button size="sm" variant="solid" disabled={sending} onClick={() => void submit(true)}>
						{t("approval.approve")}
					</Button>
				</div>
			) : approval.status === "stale" ? (
				<span className="mt-1.5 block text-[11px] text-muted">{t("approval.stale")}</span>
			) : approval.status === "approved" ? (
				<span className="mt-1.5 block text-[11px] font-medium text-success">
					{t("approval.approved")}
				</span>
			) : approval.status === "rejected" ? (
				<span className="mt-1.5 block text-[11px] font-medium text-danger">
					{t("approval.rejected")}
				</span>
			) : null}
			{pending && delivery === "failed" && (
				<p role="alert" className="mt-1.5 text-xs text-danger">{t("approval.failed")}</p>
			)}
		</div>
	);
}

/** Thumbnail for an image returned by a tool. Click to open full size. */
function ToolImage({ src, index, count, compact }: { src: string; index: number; count: number; compact?: boolean }) {
	const [zoom, setZoom] = useState(false);
	return (
		<>
			<button
				type="button"
				onClick={() => setZoom(true)}
				className="group relative overflow-hidden rounded-lg border border-border/80 bg-surface"
				title="🔍"
			>
				<img
					src={src}
					alt={`tool image ${index + 1}/${count}`}
					className={cn(
						"object-contain transition-transform group-hover:scale-[1.02]",
						compact ? "max-h-28" : "max-h-40",
					)}
				/>
			</button>
			{zoom && (
				<div
					className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-8"
					onClick={() => setZoom(false)}
				>
					<img src={src} alt={`tool image ${index + 1}/${count}`} className="max-h-full max-w-full rounded-md object-contain" />
					<button
						type="button"
						className="absolute right-4 top-4 rounded-full bg-white/10 px-3 py-1.5 text-xs text-white hover:bg-white/20"
						onClick={() => setZoom(false)}
					>
						✕
					</button>
				</div>
			)}
		</>
	);
}

/** Compact duration: "1.2s" under a minute, "1m 23s" above it. */
function formatDuration(ms: number): string {
	if (ms < 1000) return `${Math.round(ms)}ms`;
	const total = Math.round(ms / 100) / 10;
	if (total < 60) return `${total}s`;
	return `${Math.floor(total / 60)}m ${Math.round(total % 60)}s`;
}

/** Ticking elapsed-time badge for a running tool (re-renders every 500ms). */
const Elapsed = memo(function Elapsed({ since }: { since: number }) {
	const [, tick] = useState(0);
	useEffect(() => {
		const t = setInterval(() => tick((n) => n + 1), 500);
		return () => clearInterval(t);
	}, []);
	return <>{formatDuration(Math.max(0, Date.now() - since))}</>;
});

function ToolCategoryIcon({
	category,
	verbKey,
	className,
}: {
	category: ToolCategory;
	verbKey?: string;
	className?: string;
}) {
	const props = { className: cn("h-3.5 w-3.5 shrink-0", className), strokeWidth: 1.75 };
	switch (category) {
		case "read":
			return <FileText {...props} />;
		case "edit":
			return verbKey === "write" ? <FilePlus {...props} /> : <FilePen {...props} />;
		case "search":
			return <Search {...props} />;
		case "command":
			return <Terminal {...props} />;
		case "tell":
			return <Waypoints {...props} />;
		case "skill":
			return <Sparkles {...props} />;
		case "cron":
			return <Clock {...props} />;
		case "session":
			return <GitBranch {...props} />;
		case "desktop":
			return <Monitor {...props} />;
		case "browser":
			return <Globe {...props} />;
		default:
			return <Wrench {...props} />;
	}
}

function resolveVerbLabel(
	info: ToolCallPresentation,
	t: (key: string, options?: Record<string, unknown>) => string,
): string {
	if (info.tellInfo) {
		if (info.tellInfo.action === "list") return t("conversation.tell.list");
		if (info.tellInfo.action === "status") return t("conversation.tell.status");
		return t("conversation.tell.send");
	}
	if (info.verbKey) return t(`conversation.toolVerbs.${info.verbKey}`);
	return info.customLabel ?? "";
}

/**
 * Prominent standalone card reserved exclusively for tool calls awaiting
 * explicit user approval in safe mode — never collapsed into an activity group.
 */
const ApprovalCard = memo(function ApprovalCard({
	item,
	onResolveApproval,
	highlight,
	highlightActive,
}: {
	item: TimelineItem;
	onResolveApproval?: ResolveApproval;
	highlight?: string;
	highlightActive?: boolean;
}) {
	const { t } = useTranslation();
	const [argsExpanded, setArgsExpanded] = useState(false);
	const info = useMemo(() => describeToolCall(item), [item]);
	const { shown: commandShown, clamped: commandClamped } = clampForDisplay(info.command, argsExpanded);
	const verb = resolveVerbLabel(info, t);
	const approval = item.pendingApproval!;

	return (
		<div className="my-2.5 flex justify-start">
			<div className="w-full max-w-full overflow-hidden rounded-2xl border border-warning/40 bg-warning/[0.03]">
				<div className="flex items-center gap-2 px-3.5 py-2.5 text-[13px] font-medium text-fg">
					<ShieldAlert className="h-3.5 w-3.5 shrink-0 text-warning" />
					{verb && <span className="shrink-0">{verb}</span>}
					{info.subject && (
						<span className="min-w-0 truncate font-mono text-xs font-normal text-muted">
							{highlight ? highlightText(info.subject, highlight, highlightActive) : info.subject}
						</span>
					)}
				</div>
				<div className="space-y-2.5 px-3.5 pb-3">
					{info.command && (
						<div className="rounded-lg bg-surface/70 px-3 py-2 font-mono text-xs leading-relaxed text-fg/90">
							<span className="select-text whitespace-pre-wrap break-words">
								{highlight ? highlightText(commandShown, highlight, highlightActive) : commandShown}
							</span>
							{commandClamped && (
								<button
									type="button"
									onClick={() => setArgsExpanded((e) => !e)}
									className="mt-1 block text-[11px] text-muted transition-colors hover:text-fg"
								>
									{argsExpanded ? t("conversation.showLess") : t("conversation.showMore")}
								</button>
							)}
						</div>
					)}
					<ApprovalSection key={approval.intentEventId} approval={approval} onResolve={onResolveApproval} />
				</div>
			</div>
		</div>
	);
});

/**
 * Minimal, de-boxed single tool row used inside `ActivityGroup` (and directly
 * for standalone 1-tool turns without adding redundant wrapper chrome).
 */
const ToolRow = memo(function ToolRow({
	item,
	onResolveApproval,
	highlight,
	highlightActive,
	workspace,
	standalone,
	forceExpanded,
}: {
	item: TimelineItem;
	onResolveApproval?: ResolveApproval;
	highlight?: string;
	highlightActive?: boolean;
	workspace?: string | null;
	/** True when rendered directly in the timeline (not inside a multi-step ActivityGroup). */
	standalone?: boolean;
	/** Auto-open details when search focus or an error-shortcut targets this row. */
	forceExpanded?: boolean;
}) {
	const { t } = useTranslation();
	const [expanded, setExpanded] = useState(false);
	const [argsExpanded, setArgsExpanded] = useState(false);
	const [copied, copy] = useCopy();

	const info = useMemo(() => describeToolCall(item), [item]);
	const running = Boolean(item.streaming && !item.toolResult);
	const interrupted = item.status === "INTERRUPTED";
	const verb = resolveVerbLabel(info, t);
	const tellToName = info.tellInfo?.to ? workspaceNameFrom(info.tellInfo.to) : undefined;
	const { shown: commandShown, clamped: commandClamped } = clampForDisplay(info.command, argsExpanded);
	const hasBody = Boolean(
		info.command ||
			item.pendingApproval ||
			(item.toolImages && item.toolImages.length > 0) ||
			item.toolResult ||
			running,
	);

	// Auto-expand when active search match or explicit error jump targets this row.
	useEffect(() => {
		if (forceExpanded && hasBody) {
			setExpanded(true);
		}
	}, [forceExpanded, hasBody]);

	const showInlineDuration =
		!running && item.toolDurationMs !== undefined && item.toolDurationMs >= INLINE_DURATION_THRESHOLD_MS;

	const metaTooltipParts: string[] = [];
	if (info.fullSubject) metaTooltipParts.push(info.fullSubject);
	if (item.toolStartedAt !== undefined) {
		metaTooltipParts.push(t("tools.startedAt", { time: new Date(item.toolStartedAt).toLocaleString() }));
	}
	if (item.toolDurationMs !== undefined) {
		metaTooltipParts.push(formatDuration(item.toolDurationMs));
	}
	const rowTitle = metaTooltipParts.join(" · ") || undefined;

	// Live streaming tail preview while running with partial output (keeps the
	// user informed during builds/tests without expanding the full card).
	const liveTail = running && !expanded && item.toolResult ? tailPreviewLines(item.toolResult, 3) : "";

	return (
		<div className={cn(standalone && "my-1.5")}>
			<div
				className={cn(
					"group/tool flex min-h-[28px] items-center gap-2 rounded-lg px-2 py-1 transition-colors",
					standalone && "-mx-2",
					hasBody && "cursor-pointer select-none",
					item.isError
						? "bg-danger/[0.04] hover:bg-danger/[0.08]"
						: expanded
							? "bg-surface/80"
							: "hover:bg-surface/80",
				)}
				title={rowTitle}
				onClick={() => hasBody && setExpanded((e) => !e)}
			>
				<span className="flex h-4 w-4 shrink-0 items-center justify-center">
					{running ? (
						<Loader2 className="h-3.5 w-3.5 animate-spin text-accent" />
					) : item.isError ? (
						<AlertCircle className="h-3.5 w-3.5 text-danger" />
					) : (
						<ToolCategoryIcon
							category={info.category}
							verbKey={info.verbKey}
							className="text-muted/80 group-hover/tool:text-fg/80"
						/>
					)}
				</span>

				<span className="flex min-w-0 flex-1 items-baseline gap-1.5 text-[13px]">
					{info.tellInfo ? (
						<>
							<span className="shrink-0 font-medium text-fg/85">{verb}</span>
							{tellToName && (
								<span
									className="truncate rounded bg-surface-2 px-1.5 py-0.5 font-mono text-[11px] text-muted"
									title={info.tellInfo.to}
								>
									{highlight ? highlightText(tellToName, highlight, highlightActive) : tellToName}
								</span>
							)}
						</>
					) : (
						<>
							{verb && (
								<span
									className={cn(
										"shrink-0 text-xs font-medium",
										item.isError ? "text-danger" : "text-fg/80",
									)}
								>
									{highlight ? highlightText(verb, highlight, highlightActive) : verb}
								</span>
							)}
							{info.subject && (
								<span
									className={cn(
										"min-w-0 truncate font-mono text-xs",
										item.isError ? "text-danger/80" : "text-muted",
									)}
								>
									{highlight ? highlightText(info.subject, highlight, highlightActive) : info.subject}
								</span>
							)}
							{info.detail && (
								<span className="shrink-0 rounded bg-surface-2/70 px-1 py-0.5 font-mono text-[10px] leading-none text-muted/80">
									{info.detail}
								</span>
							)}
						</>
					)}
				</span>

				<span className="flex shrink-0 items-center gap-1">
					{running && item.toolStartedAt !== undefined && (
						<span className="font-mono text-[11px] tabular-nums text-muted/70">
							<Elapsed since={item.toolStartedAt} />
						</span>
					)}
					{item.isError && (
						<span className="text-[11px] font-medium text-danger">{t("conversation.activity.failed")}</span>
					)}
					{!item.isError && interrupted && (
						<span className="text-[11px] text-muted/70">{t("conversation.activity.interrupted")}</span>
					)}
					{showInlineDuration && (
						<span className="font-mono text-[11px] tabular-nums text-muted/60">
							{formatDuration(item.toolDurationMs!)}
						</span>
					)}
					{(info.command || item.toolResult) && (
						<button
							type="button"
							onClick={(e) => {
								e.stopPropagation();
								copy(item.toolResult || info.command || "");
							}}
							className={cn(
								"flex h-5 w-5 items-center justify-center rounded text-muted/70 transition-opacity hover:bg-surface-2 hover:text-fg",
								copied ? "opacity-100" : "opacity-0 group-hover/tool:opacity-100",
							)}
							title={t("common.copy")}
						>
							{copied ? <Check className="h-3 w-3 text-success" /> : <Copy className="h-3 w-3" />}
						</button>
					)}
					{hasBody && (
						<ChevronRight
							className={cn(
								"h-3 w-3 text-muted/40 transition-transform group-hover/tool:text-muted",
								expanded && "rotate-90 text-muted",
							)}
						/>
					)}
				</span>
			</div>

			{liveTail && (
				<pre className="ml-5 mt-1 overflow-hidden border-l-2 border-border/60 pl-2.5 font-mono text-[11px] leading-relaxed text-muted/80">
					{liveTail}
				</pre>
			)}

			{expanded && (
				<div className="mb-1.5 ml-5 mt-1 space-y-2 rounded-xl border border-border/70 bg-surface/60 px-3 py-2.5">
					{(item.toolStartedAt !== undefined || item.toolDurationMs !== undefined) && (
						<div className="flex items-center gap-2 text-[10px] text-muted/70">
							{item.toolStartedAt !== undefined && (
								<span title={new Date(item.toolStartedAt).toLocaleString()}>
									{formatMessageTime(item.toolStartedAt)}
								</span>
							)}
							{item.toolDurationMs !== undefined && (
								<span className="font-mono tabular-nums">· {formatDuration(item.toolDurationMs)}</span>
							)}
						</div>
					)}
					{info.command && (
						<div className="font-mono text-xs leading-relaxed text-fg/90">
							<span className="select-text whitespace-pre-wrap break-words">
								{highlight ? highlightText(commandShown, highlight, highlightActive) : commandShown}
							</span>
							{commandClamped && (
								<button
									type="button"
									onClick={() => setArgsExpanded((e) => !e)}
									className="mt-1 block text-[11px] text-muted transition-colors hover:text-fg"
								>
									{argsExpanded ? t("conversation.showLess") : t("conversation.showMore")}
								</button>
							)}
						</div>
					)}
					{item.pendingApproval && (
						<ApprovalSection key={item.pendingApproval.intentEventId} approval={item.pendingApproval} onResolve={onResolveApproval} />
					)}
					{item.toolImages && item.toolImages.length > 0 && (
						<div className="flex flex-wrap gap-2">
							{item.toolImages.map((src, i) => (
								<ToolImage key={i} src={src} index={i} count={item.toolImages!.length} />
							))}
						</div>
					)}
					{item.codeCalls?.length ? (
						<ol className="max-h-56 space-y-1 overflow-y-auto border-t border-border/50 pt-2 font-mono text-xs text-muted">
							{item.codeCalls.map((call) => (
								<li className="flex items-baseline gap-2" key={call.id}>
									<span className="tabular-nums">#{call.id}</span>
									<span className="min-w-0 flex-1 break-all text-fg/90">tools.{call.tool}{call.command ? ` ${call.command}` : ""}</span>
									{call.status === "ok" ? <Check className="h-3 w-3 text-success" aria-label={t("schedule.runOk")} /> : (
										<span className="text-danger">{t(call.status === "error" ? "conversation.activity.failed" : "conversation.activity.interrupted")}</span>
									)}
									<span className="tabular-nums">{formatDuration(call.durationMs)}</span>
								</li>
							))}
						</ol>
					) : null}
					{item.toolResult && (
						<div className="border-t border-border/50 pt-2">
							<CollapsibleCode
								text={item.toolResult}
								isError={item.isError}
								highlight={highlight}
								highlightActive={highlightActive}
							/>
						</div>
					)}
					{running && !item.toolResult && (
						<span className="text-xs text-muted">{t("conversation.running")}</span>
					)}
				</div>
			)}

			{standalone && !expanded && item.toolImages && item.toolImages.length > 0 && (
				<div className="ml-5 mt-1.5 flex flex-wrap gap-2">
					{item.toolImages.map((src, i) => (
						<ToolImage key={i} src={src} index={i} count={item.toolImages!.length} compact />
					))}
				</div>
			)}

			{standalone && item.fileChanges && item.fileChanges.length > 0 && (
				<div className="mt-1.5">
					<FileChangeCard changes={item.fileChanges} workspace={workspace} />
				</div>
			)}
		</div>
	);
});

/** Build concise semantic summary fragments like "Read 4 files · 2 searches · Edited 2 files". */
function buildGroupSummaryText(
	summary: ActivityGroupSummary,
	t: (key: string, options?: Record<string, unknown>) => string,
): string {
	const parts: string[] = [];
	const { counts } = summary;
	if (counts.read > 0) parts.push(t("conversation.activity.read", { count: counts.read }));
	if (counts.search > 0) parts.push(t("conversation.activity.search", { count: counts.search }));
	const editCount = summary.fileChanges.length > 0 ? summary.fileChanges.length : counts.edit;
	if (editCount > 0) parts.push(t("conversation.activity.edit", { count: editCount }));
	if (counts.command > 0) parts.push(t("conversation.activity.command", { count: counts.command }));
	if (counts.tell > 0) parts.push(t("conversation.activity.tell", { count: counts.tell }));
	if (counts.skill > 0) parts.push(t("conversation.activity.skill", { count: counts.skill }));
	if (counts.browser > 0) parts.push(t("conversation.activity.browser", { count: counts.browser }));
	if (counts.desktop > 0) parts.push(t("conversation.activity.desktop", { count: counts.desktop }));
	const otherCount = counts.cron + counts.session + counts.tool;
	if (otherCount > 0) parts.push(t("conversation.activity.other", { count: otherCount }));

	if (parts.length > 0) return parts.join(" · ");
	return t("conversation.activity.steps", { count: summary.toolCount });
}

/** Build a live header phrase for the active running entry (e.g. "Running npm test…"). */
function buildRunningHeadline(
	summary: ActivityGroupSummary,
	t: (key: string, options?: Record<string, unknown>) => string,
): string {
	const active = summary.activeEntry;
	if (!active) return t("conversation.activity.working");
	if (active.kind === "thinking") return t("conversation.thinking");
	const info = describeToolCall(active.item);
	const verb = resolveVerbLabel(info, t);
	if (info.subject) return verb ? `${verb} ${info.subject}` : info.subject;
	return verb || t("conversation.activity.working");
}

/**
 * Grouped agent activity block:
 * - Single tool call (no thinking): renders directly as a clean `ToolRow`.
 * - Multi-step runs:
 *   - While running: shows a compact live window of the latest 2 steps so the
 *     conversation stays calm without hiding live progress.
 *   - Once complete: collapses smoothly to a single muted semantic summary line
 *     while keeping high-signal outputs (aggregated FileChangeCard, errors,
 *     screenshots) immediately accessible.
 *   - Respects manual user expand/collapse and auto-expands when ⌘F search
 *     focuses a match inside the group.
 */
const ActivityGroup = memo(function ActivityGroup({
	entries,
	waitingNext,
	isLastBlock,
	turnStreaming,
	onResolveApproval,
	highlight,
	highlightActiveId,
	workspace,
	registerItemRef,
}: {
	entries: ActivityEntry[];
	waitingNext?: boolean;
	/** True when this group is the trailing block in the timeline (no reply after it yet). */
	isLastBlock?: boolean;
	/** True while the active agent turn is still running. */
	turnStreaming?: boolean;
	onResolveApproval?: ResolveApproval;
	highlight?: string;
	highlightActiveId?: string | null;
	workspace?: string | null;
	registerItemRef: (id: string, el: HTMLDivElement | null) => void;
}) {
	const { t } = useTranslation();
	const summary = useMemo(() => summarizeActivityGroup(entries), [entries]);
	const [userExpanded, setUserExpanded] = useState<boolean | null>(null);
	const [focusedErrorId, setFocusedErrorId] = useState<string | null>(null);

	// Keep the group live across inter-tool gaps while the turn is still running
	// or waiting for the next assistant chunk, preventing rapid collapse/re-expand
	// flicker between serial tool calls.
	const rawLive = summary.running || Boolean(waitingNext) || Boolean(isLastBlock && turnStreaming);
	// Brief settle hold when a trailing live group becomes idle before the next
	// tool or final text arrives; collapses immediately once a reply follows.
	const [holdLive, setHoldLive] = useState(rawLive);
	useEffect(() => {
		if (rawLive) {
			setHoldLive(true);
			return;
		}
		if (!isLastBlock) {
			setHoldLive(false);
			return;
		}
		const timer = setTimeout(() => setHoldLive(false), 450);
		return () => clearTimeout(timer);
	}, [rawLive, isLastBlock]);

	const isLive = rawLive || holdLive;
	const containsActiveMatch = Boolean(highlightActiveId && summary.itemIds.has(highlightActiveId));
	const isSingleTool = entries.length === 1 && entries[0].kind === "tool" && !waitingNext;

	// Visual mode:
	// - "expanded": show all steps along the vertical timeline rail
	// - "live": running & untouched by user -> show compact recent window
	// - "collapsed": finished & untouched (or manually collapsed) -> single summary line
	const mode: "expanded" | "live" | "collapsed" = containsActiveMatch
		? "expanded"
		: userExpanded === true
			? "expanded"
			: userExpanded === false
				? "collapsed"
				: isLive
					? "live"
					: "collapsed";

	// When collapsed, register the group root as fallback ref for contained ids
	// so scroll-to-match always has a target even on the first frame before expansion.
	const rootRef = useCallback(
		(el: HTMLDivElement | null) => {
			if (!isSingleTool && mode === "collapsed") {
				for (const entry of entries) {
					registerItemRef(entry.item.id, el);
				}
			}
		},
		[isSingleTool, mode, entries, registerItemRef],
	);

	if (isSingleTool) {
		const item = entries[0].item;
		const isActive = item.id === highlightActiveId;
		return (
			<div ref={(el) => registerItemRef(item.id, el)}>
				<ToolRow
					item={item}
					onResolveApproval={onResolveApproval}
					highlight={highlight}
					highlightActive={isActive}
					workspace={workspace}
					standalone
					forceExpanded={isActive}
				/>
			</div>
		);
	}

	const toggleExpanded = () => {
		setFocusedErrorId(null);
		setUserExpanded(mode === "expanded" ? false : true);
	};

	// In live mode, only hide earlier entries if at least 2 would be hidden
	// (hiding 1 item behind a "+1 earlier" button saves zero vertical space).
	const liveHiddenCount =
		mode === "live" && entries.length > LIVE_WINDOW_SIZE + 1 ? entries.length - LIVE_WINDOW_SIZE : 0;
	const visibleEntries = mode === "live" ? entries.slice(liveHiddenCount) : entries;

	const summaryText = buildGroupSummaryText(summary, t);
	const runningHeadline = summary.running
		? buildRunningHeadline(summary, t)
		: summaryText;
	const showGroupDuration =
		!isLive &&
		summary.totalDurationMs !== undefined &&
		summary.totalDurationMs >= GROUP_DURATION_THRESHOLD_MS;

	return (
		<div ref={rootRef} className="my-2">
			{/* Single quiet header / toggle trigger aligned with message text */}
			<button
				type="button"
				onClick={toggleExpanded}
				className={cn(
					"group/act -mx-2 flex min-h-[28px] w-[calc(100%+1rem)] items-center gap-2 rounded-lg px-2 py-1 text-left transition-colors hover:bg-surface/80",
					mode === "expanded" && "bg-surface/40",
				)}
				aria-expanded={mode === "expanded"}
			>
				<span className="flex h-4 w-4 shrink-0 items-center justify-center">
					{isLive ? (
						<Loader2 className="h-3.5 w-3.5 animate-spin text-accent" />
					) : (
						<ChevronRight
							className={cn(
								"h-3.5 w-3.5 text-muted/70 transition-transform group-hover/act:text-fg",
								mode === "expanded" && "rotate-90 text-fg/80",
							)}
						/>
					)}
				</span>

				<span className="flex min-w-0 flex-1 items-center gap-2 text-[13px]">
					{isLive ? (
						<>
							<span className="min-w-0 truncate font-medium text-fg/85">{runningHeadline}</span>
							{summary.toolCount > 1 && (
								<span className="shrink-0 rounded-full bg-surface-2/80 px-1.5 py-0.5 font-mono text-[10px] tabular-nums text-muted">
									{t("conversation.activity.stepCount", { count: summary.toolCount })}
								</span>
							)}
						</>
					) : (
						<span className="min-w-0 truncate text-muted transition-colors group-hover/act:text-fg/90">
							{summaryText}
						</span>
					)}
				</span>

				<span className="flex shrink-0 items-center gap-1.5">
					{summary.errorItems.length > 0 && (
						<span className="inline-flex items-center gap-1 rounded-full bg-danger/10 px-1.5 py-0.5 text-[10px] font-medium text-danger">
							<AlertCircle className="h-2.5 w-2.5" />
							{t("conversation.activity.errorCount", { count: summary.errorItems.length })}
						</span>
					)}
					{isLive && summary.earliestStartedAt !== undefined ? (
						<span className="font-mono text-[11px] tabular-nums text-muted/70">
							<Elapsed since={summary.earliestStartedAt} />
						</span>
					) : showGroupDuration ? (
						<span className="font-mono text-[11px] tabular-nums text-muted/60">
							{formatDuration(summary.totalDurationMs!)}
						</span>
					) : null}
				</span>
			</button>

			{/* Timeline rail: full list (expanded) or compact trailing window (live) */}
			{mode !== "collapsed" && (
				<div className="ml-[7px] mt-1 space-y-0.5 border-l border-border/70 pl-3">
					{liveHiddenCount > 0 && (
						<button
							type="button"
							onClick={() => setUserExpanded(true)}
							className="flex items-center gap-1.5 rounded-md px-2 py-0.5 text-[11px] text-muted/70 transition-colors hover:bg-surface/80 hover:text-fg"
						>
							<span>{t("conversation.activity.earlierSteps", { count: liveHiddenCount })}</span>
						</button>
					)}
					{visibleEntries.map((entry) => {
						const isActive = entry.item.id === highlightActiveId;
						if (entry.kind === "thinking") {
							return (
								<div key={entry.item.id} ref={(el) => registerItemRef(entry.item.id, el)}>
									<Thinking
										text={entry.item.thinking ?? ""}
										streaming={entry.item.streaming}
										highlight={highlight}
										highlightActive={isActive}
										compact
									/>
								</div>
							);
						}
						return (
							<div key={entry.item.id} ref={(el) => registerItemRef(entry.item.id, el)}>
								<ToolRow
									item={entry.item}
									onResolveApproval={onResolveApproval}
									highlight={highlight}
									highlightActive={isActive}
									workspace={workspace}
									forceExpanded={isActive || focusedErrorId === entry.item.id}
								/>
							</div>
						);
					})}
				</div>
			)}

			{/* High-signal error preview when collapsed so failures are never silently buried */}
			{mode === "collapsed" && summary.errorItems.length > 0 && (
				<div className="ml-[7px] mt-1 space-y-1 border-l-2 border-danger/40 pl-3">
					{summary.errorItems.slice(0, 2).map((errItem) => {
						const errInfo = describeToolCall(errItem);
						const errVerb = resolveVerbLabel(errInfo, t);
						const errFirstLine = firstNonEmptyLine(errItem.toolResult);
						return (
							<button
								key={errItem.id}
								type="button"
								onClick={() => {
									setFocusedErrorId(errItem.id);
									setUserExpanded(true);
								}}
								className="flex w-full items-baseline gap-1.5 rounded-md px-2 py-0.5 text-left text-xs text-danger/90 transition-colors hover:bg-danger/[0.06]"
							>
								<span className="shrink-0 font-medium">{errVerb || errItem.toolName}</span>
								{errInfo.subject && (
									<span className="shrink-0 max-w-[40%] truncate font-mono text-[11px] text-danger/70">
										{errInfo.subject}
									</span>
								)}
								{errFirstLine && (
									<span className="min-w-0 flex-1 truncate font-mono text-[11px] text-muted">
										— {errFirstLine}
									</span>
								)}
							</button>
						);
					})}
				</div>
			)}

			{/* Screenshots / images returned by tools remain accessible when collapsed */}
			{mode === "collapsed" && summary.images.length > 0 && (
				<div className="ml-5 mt-1.5 flex flex-wrap gap-2">
					{summary.images.map((img, i) => (
						<ToolImage key={`${img.toolId}-${i}`} src={img.src} index={i} count={summary.images.length} compact />
					))}
				</div>
			)}

			{/* Aggregated file changes across the whole activity group (one clean card) */}
			{summary.fileChanges.length > 0 && (
				<div className="mt-1.5">
					<FileChangeCard changes={summary.fileChanges} workspace={workspace} />
				</div>
			)}
		</div>
	);
});

function AssistantActions({ text, visible, timestamp }: { text: string; visible: boolean; timestamp?: number }) {
	const { t } = useTranslation();
	const [copied, copy] = useCopy();
	const [feedback, setFeedback] = useState<null | "up" | "down">(null);
	const time = formatMessageTime(timestamp);
	return (
		<div
			className={cn(
				"mt-2 flex items-center gap-1 transition-opacity",
				visible ? "opacity-100" : "pointer-events-none opacity-0",
			)}
		>
			<button
				type="button"
				onClick={() => copy(text)}
				className="flex h-7 w-7 items-center justify-center rounded-md text-muted transition-colors hover:bg-surface-2 hover:text-fg"
				title={t("common.copy")}
			>
				{copied ? <Check className="h-3.5 w-3.5 text-success" /> : <Copy className="h-3.5 w-3.5" />}
			</button>
			<button
				type="button"
				onClick={() => setFeedback((f) => (f === "up" ? null : "up"))}
				className={cn(
					"flex h-7 w-7 items-center justify-center rounded-md transition-colors hover:bg-surface-2",
					feedback === "up" ? "text-success" : "text-muted hover:text-fg",
				)}
				title={t("conversation.goodResponse")}
			>
				<ThumbsUp className="h-3.5 w-3.5" />
			</button>
			<button
				type="button"
				onClick={() => setFeedback((f) => (f === "down" ? null : "down"))}
				className={cn(
					"flex h-7 w-7 items-center justify-center rounded-md transition-colors hover:bg-surface-2",
					feedback === "down" ? "text-danger" : "text-muted hover:text-fg",
				)}
				title={t("conversation.badResponse")}
			>
				<ThumbsDown className="h-3.5 w-3.5" />
			</button>
			{time && (
				<span className="ml-1 text-[11px] text-muted" title={new Date(timestamp!).toLocaleString()}>
					{time}
				</span>
			)}
		</div>
	);
}

const UserBubble = memo(function UserBubble({ item, highlight, highlightActive }: { item: TimelineItem; highlight?: string; highlightActive?: boolean }) {
	const { t } = useTranslation();
	const [copied, copy] = useCopy();
	const [hover, setHover] = useState(false);
	return (
		<div
			className="my-4 flex flex-col items-end"
			onMouseEnter={() => setHover(true)}
			onMouseLeave={() => setHover(false)}
		>
			<div
				className={cn(
					"max-w-[85%] rounded-2xl bg-surface-2 px-4 py-2.5 text-fg",
					item.queued && "opacity-60",
				)}
			>
				{item.images && item.images.length > 0 && (
					<div className="mb-2 flex flex-wrap gap-2">
						{item.images.map((src, i) => (
							<img
								key={i}
								src={src}
								alt={t("conversation.attachment")}
								className="max-h-48 rounded-md border border-current/20 object-contain"
							/>
						))}
					</div>
				)}
				{item.files && item.files.length > 0 && (
					<div className="mb-2 flex flex-wrap gap-2">
						{item.files.map((f) => (
							<div
								key={f.absolutePath}
								className="flex h-9 w-48 items-center gap-2 overflow-hidden rounded-lg border border-current/15 bg-current/10 px-2.5 text-xs"
								title={f.absolutePath}
							>
								<FileAttachmentIcon name={f.name} mimeType={f.mimeType} />
								<div className="flex min-w-0 flex-1 flex-col">
									<span className="truncate">{f.name}</span>
									{f.size > 0 && (
										<span className="truncate text-[10px] opacity-60">{formatFileSize(f.size)}</span>
									)}
								</div>
							</div>
						))}
					</div>
				)}
				{interactionResponseDisplay(item.text) && (
					<div className="select-text whitespace-pre-wrap break-words text-sm leading-relaxed">
						{highlight ? highlightText(interactionResponseDisplay(item.text), highlight, highlightActive) : interactionResponseDisplay(item.text)}
					</div>
				)}
			</div>
			{item.queued ? (
				<span className="mt-1 inline-flex items-center gap-1 text-[11px] text-muted">
					<Loader2 className="h-3 w-3 animate-spin" />
					{t("conversation.queued")}
				</span>
			) : (
				interactionResponseDisplay(item.text) && (
					<div
						className={cn(
							"mt-1 flex items-center gap-1 transition-opacity",
							hover ? "opacity-100" : "pointer-events-none opacity-0",
						)}
					>
						<button
							type="button"
							onClick={() => copy(interactionResponseDisplay(item.text))}
							className="flex h-7 w-7 items-center justify-center rounded-md text-muted transition-colors hover:bg-surface-2 hover:text-fg"
							title={t("common.copy")}
						>
							{copied ? <Check className="h-3.5 w-3.5 text-success" /> : <Copy className="h-3.5 w-3.5" />}
						</button>
						{formatMessageTime(item.timestamp) && (
							<span
								className="ml-1 text-[11px] text-muted"
								title={new Date(item.timestamp!).toLocaleString()}
							>
								{formatMessageTime(item.timestamp)}
							</span>
						)}
					</div>
				)
			)}
		</div>
	);
});

/**
 * First-class card for outbound `_tell send` delegations. Kept standalone in the
 * conversation timeline (never buried in a collapsed tool activity group) so
 * users can track live status, jump straight to the target workspace, abort
 * stuck delegations, or jump down to the relayed reply.
 */
const DelegationCallCard = memo(function DelegationCallCard({
	item,
	tellInfo,
	ledgerEntry,
	onCancel,
	replyItemId,
	onJumpToItem,
	workspace,
	highlight,
	highlightActive,
	forceExpanded,
}: {
	item: TimelineItem;
	tellInfo: TellCommandInfo;
	ledgerEntry?: GatewayTell;
	onCancel?: (messageId: string) => Promise<void>;
	replyItemId?: string;
	onJumpToItem?: (id: string) => void;
	workspace?: string | null;
	highlight?: string;
	highlightActive?: boolean;
	forceExpanded?: boolean;
}) {
	const { t } = useTranslation();
	const [bodyExpanded, setBodyExpanded] = useState(false);
	const [detailsOpen, setDetailsOpen] = useState(false);
	const [cancelling, setCancelling] = useState(false);

	const info = useMemo(() => describeToolCall(item), [item]);
	const messageBody = useMemo(() => parseTellSendBody(info.command), [info.command]);
	const messageId = useMemo(() => extractTellDeliveryMessageId(item.toolResult), [item.toolResult]);
	const running = Boolean(item.streaming && !item.toolResult);
	const state = ledgerEntry?.state;
	const active = Boolean(state && isTellActive(state));
	const targetCwd = ledgerEntry?.to ?? tellInfo.to;
	const targetName =
		ledgerEntry?.toDisplayName || (tellInfo.to ? workspaceNameFrom(tellInfo.to) : "?");
	const canExpandBody = messageBody.length > 180 || messageBody.split("\n").length > 3;

	useEffect(() => {
		if (forceExpanded) {
			setBodyExpanded(true);
			setDetailsOpen(true);
		}
	}, [forceExpanded]);

	const statusDotClass = running
		? "bg-accent animate-pulse motion-reduce:animate-none"
		: item.isError || state === "failed" || state === "reply_timeout"
			? "bg-danger"
			: state === "queued"
				? "bg-warning"
				: active
					? "bg-accent animate-pulse motion-reduce:animate-none"
					: state === "replied"
						? "bg-success"
						: "bg-muted/70";

	const statusLabel = running
		? t("mainAgent.delegationState.delivering")
		: state
			? t(`mainAgent.delegationState.${state}`)
			: item.isError
				? t("conversation.activity.failed")
				: t("conversation.agentMessage.sentStatus");

	const statusTextClass =
		item.isError || state === "failed" || state === "reply_timeout"
			? "text-danger"
			: state === "queued"
				? "text-warning"
				: running || active
					? "text-accent"
					: state === "replied"
						? "text-success"
						: "text-muted";

	const handleCancel = async () => {
		if (!messageId || !onCancel) return;
		setCancelling(true);
		try {
			await onCancel(messageId);
		} finally {
			setCancelling(false);
		}
	};

	const durationLabel =
		!active && ledgerEntry?.durationMs !== undefined
			? formatDuration(ledgerEntry.durationMs)
			: !running && item.toolDurationMs !== undefined && item.toolDurationMs >= INLINE_DURATION_THRESHOLD_MS
				? formatDuration(item.toolDurationMs)
				: null;

	return (
		<div className="my-2.5 flex justify-start">
			<div
				className={cn(
					"w-full max-w-[90%] overflow-hidden rounded-xl border bg-surface/90",
					item.isError || state === "failed" || state === "reply_timeout"
						? "border-danger/35"
						: active || running
							? "border-accent/35"
							: "border-border",
				)}
			>
				<div className="flex flex-wrap items-center gap-2 border-b border-border/60 px-3 py-2">
					<Waypoints className="h-3.5 w-3.5 shrink-0 text-accent" />
					<span className="shrink-0 text-[11px] font-medium text-muted">
						{t("conversation.agentMessage.sentTo")}
					</span>
					{targetCwd ? (
						<button
							type="button"
							onClick={() => requestWorkspaceSelect(targetCwd, { fromWorkspace: workspace })}
							title={`${t("conversation.agentMessage.openWorkspace")}: ${targetCwd}`}
							className="inline-flex max-w-[240px] items-center gap-1 rounded-md bg-surface-2 px-1.5 py-0.5 text-xs font-medium text-fg transition-colors hover:bg-accent/15 hover:text-accent"
						>
							<span className="truncate">
								{highlight ? highlightText(targetName, highlight, highlightActive) : targetName}
							</span>
							<ArrowUpRight className="h-3 w-3 shrink-0 opacity-70" />
						</button>
					) : (
						<span className="rounded-md bg-surface-2 px-1.5 py-0.5 text-xs font-medium text-fg">
							{targetName}
						</span>
					)}

					<div className="ml-auto flex items-center gap-1.5 text-[11px]">
						<span
							className="inline-flex items-center gap-1.5"
							title={messageId ? `ID: ${messageId}` : undefined}
						>
							<span aria-hidden="true" className={cn("h-1.5 w-1.5 shrink-0 rounded-full", statusDotClass)} />
							<span className={cn("font-medium", statusTextClass)}>{statusLabel}</span>
							{active && ledgerEntry?.createdAt !== undefined && (
								<span className="font-mono text-[10px] tabular-nums text-muted">
									<Elapsed since={ledgerEntry.createdAt} />
								</span>
							)}
							{!active && durationLabel && (
								<span className="font-mono text-[10px] tabular-nums text-muted/70">
									· {durationLabel}
								</span>
							)}
						</span>
						<button
							type="button"
							onClick={() => setDetailsOpen((v) => !v)}
							aria-expanded={detailsOpen}
							className="inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-muted transition-colors hover:bg-surface-2 hover:text-fg"
						>
							<span>{t("conversation.agentMessage.details")}</span>
							<ChevronRight className={cn("h-3 w-3 transition-transform", detailsOpen && "rotate-90")} />
						</button>
					</div>
				</div>

				{messageBody && (
					<div className="px-3.5 py-2.5 text-[13px] leading-relaxed text-fg/90">
						<div className={cn("select-text whitespace-pre-wrap break-words", !bodyExpanded && "line-clamp-3")}>
							{highlight ? highlightText(messageBody, highlight, highlightActive) : messageBody}
						</div>
						{canExpandBody && (
							<button
								type="button"
								onClick={() => setBodyExpanded((v) => !v)}
								className="mt-1 text-[11px] text-muted transition-colors hover:text-fg"
							>
								{bodyExpanded ? t("conversation.showLess") : t("conversation.showMore")}
							</button>
						)}
					</div>
				)}

				{ledgerEntry?.replyPreview && !replyItemId && (
					<div className="mx-3.5 mb-2.5 flex items-start gap-1.5 rounded-lg bg-surface-2/60 px-2.5 py-1.5 text-xs text-fg/80">
						<CornerDownRight className="mt-0.5 h-3 w-3 shrink-0 text-success" />
						<span className="line-clamp-2 min-w-0 break-words leading-relaxed">{ledgerEntry.replyPreview}</span>
					</div>
				)}

				{(item.isError || ledgerEntry?.error) && (
					<div className="mx-3.5 mb-2.5 rounded-lg bg-danger/10 px-2.5 py-1.5 text-xs text-danger">
						{ledgerEntry?.error || firstNonEmptyLine(item.toolResult)}
					</div>
				)}

				{((replyItemId && onJumpToItem) || (active && messageId && onCancel)) && (
					<div className="flex flex-wrap items-center gap-2 border-t border-border/50 bg-surface-2/25 px-3 py-1.5 text-[11px]">
						{replyItemId && onJumpToItem && (
							<button
								type="button"
								onClick={() => onJumpToItem(replyItemId)}
								className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 font-medium text-accent transition-colors hover:bg-accent/10"
							>
								<ArrowDown className="h-3 w-3" />
								<span>{t("conversation.agentMessage.jumpToReply")}</span>
							</button>
						)}
						{active && messageId && onCancel && (
							<button
								type="button"
								disabled={cancelling}
								onClick={() => void handleCancel()}
								className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-muted transition-colors hover:bg-danger/10 hover:text-danger disabled:opacity-50"
							>
								<Square className="h-2.5 w-2.5 fill-current" />
								<span>{cancelling ? t("mainAgent.delegationCancelling") : t("mainAgent.delegationCancel")}</span>
							</button>
						)}
					</div>
				)}

				{detailsOpen && (
					<div className="space-y-2 border-t border-border/60 bg-surface-2/30 px-3 py-2.5">
						{info.command && (
							<CollapsibleCode
								text={info.command}
								highlight={highlight}
								highlightActive={highlightActive}
							/>
						)}
						{item.toolResult && (
							<CollapsibleCode
								text={item.toolResult}
								isError={item.isError}
								highlight={highlight}
								highlightActive={highlightActive}
							/>
						)}
					</div>
				)}
			</div>
		</div>
	);
});

/**
 * Incoming cross-workspace agent message (a gateway `_tell` delivery or
 * auto-relayed reply). Left-aligned with a semantic accent border so it never
 * looks like an ordinary right-aligned user bubble; renders Markdown cleanly,
 * links back to the sender workspace and originating delegation, and copies
 * the unwrapped body text.
 */
const AgentMessageCard = memo(function AgentMessageCard({
	item,
	workspace,
	originItemId,
	onJumpToItem,
	highlight,
	highlightActive,
}: {
	item: TimelineItem;
	workspace?: string | null;
	originItemId?: string;
	onJumpToItem?: (id: string) => void;
	highlight?: string;
	highlightActive?: boolean;
}) {
	const { t } = useTranslation();
	const [copied, copy] = useCopy();
	const [hover, setHover] = useState(false);
	const am = item.agentMessage;
	const time = formatMessageTime(item.timestamp);
	if (!am) return <UserBubble item={item} highlight={highlight} highlightActive={highlightActive} />;
	const isExternal = !INTERNAL_MESSAGE_KINDS.has(am.kind);
	const isReply = Boolean(am.inReplyTo);
	const channelLabel = (CHANNEL_TYPES as readonly string[]).includes(am.kind)
		? t(`channels.types.${am.kind}`)
		: am.kind;
	const senderLabel = isExternal ? `${channelLabel} · ${am.senderName ?? am.fromName}` : am.fromName;
	const canJumpToSender = am.kind === "agent" && Boolean(am.fromId) && am.fromId !== "(unknown)";

	const borderToneClass = isReply
		? am.replyStatus === "error"
			? "border-l-danger/70"
			: am.replyStatus === "timeout"
				? "border-l-warning/70"
				: "border-l-success/70"
		: "border-l-accent/70";

	const headerVerb = isExternal
		? t("conversation.channelMessage.title")
		: isReply
			? am.replyStatus === "error"
				? t("conversation.agentMessage.replyErrorTitle")
				: am.replyStatus === "timeout"
					? t("conversation.agentMessage.replyTimeoutTitle")
					: t("conversation.agentMessage.replyTitle")
			: t("conversation.agentMessage.title");

	const headerTooltip = [am.from, am.id ? `id=${am.id}` : "", am.inReplyTo ? `inReplyTo=${am.inReplyTo}` : ""]
		.filter(Boolean)
		.join(" · ");

	return (
		<div
			className="my-4 flex flex-col items-start"
			onMouseEnter={() => setHover(true)}
			onMouseLeave={() => setHover(false)}
		>
			<div
				className={cn(
					"w-full max-w-[90%] overflow-hidden rounded-2xl border border-border border-l-2 bg-surface",
					borderToneClass,
				)}
			>
				<div className="flex flex-wrap items-center gap-2 border-b border-border/70 px-3.5 py-2" title={headerTooltip}>
					{isReply ? (
						<CornerDownRight
							className={cn(
								"h-3.5 w-3.5 shrink-0",
								am.replyStatus === "error"
									? "text-danger"
									: am.replyStatus === "timeout"
										? "text-warning"
										: "text-success",
							)}
						/>
					) : (
						<Waypoints className="h-3.5 w-3.5 shrink-0 text-accent" />
					)}
					{isReply ? (
						<>
							{canJumpToSender ? (
								<button
									type="button"
									onClick={() => requestWorkspaceSelect(am.fromId, { fromWorkspace: workspace })}
									title={`${t("conversation.agentMessage.openWorkspace")}: ${am.fromId}`}
									className="inline-flex max-w-[220px] items-center gap-1 rounded-md bg-surface-2 px-1.5 py-0.5 text-xs font-medium text-fg transition-colors hover:bg-accent/15 hover:text-accent"
								>
									<span className="truncate">
										{highlight ? highlightText(senderLabel, highlight, highlightActive) : senderLabel}
									</span>
									<ArrowUpRight className="h-3 w-3 shrink-0 opacity-70" />
								</button>
							) : (
								<span className="truncate rounded-md bg-surface-2 px-1.5 py-0.5 text-xs font-medium text-fg">
									{highlight ? highlightText(senderLabel, highlight, highlightActive) : senderLabel}
								</span>
							)}
							<span
								className={cn(
									"shrink-0 text-[11px] font-medium",
									am.replyStatus === "error"
										? "text-danger"
										: am.replyStatus === "timeout"
											? "text-warning"
											: "text-success",
								)}
							>
								{headerVerb}
							</span>
						</>
					) : (
						<>
							<span className="shrink-0 text-[11px] font-medium text-muted">{headerVerb}</span>
							{canJumpToSender ? (
								<button
									type="button"
									onClick={() => requestWorkspaceSelect(am.fromId, { fromWorkspace: workspace })}
									title={`${t("conversation.agentMessage.openWorkspace")}: ${am.fromId}`}
									className="inline-flex max-w-[220px] items-center gap-1 rounded-md bg-surface-2 px-1.5 py-0.5 text-xs font-medium text-fg transition-colors hover:bg-accent/15 hover:text-accent"
								>
									<span className="truncate">
										{highlight ? highlightText(senderLabel, highlight, highlightActive) : senderLabel}
									</span>
									<ArrowUpRight className="h-3 w-3 shrink-0 opacity-70" />
								</button>
							) : (
								<span
									className="truncate rounded-md bg-surface-2 px-1.5 py-0.5 text-xs font-medium text-fg"
									title={am.from}
								>
									{highlight ? highlightText(senderLabel, highlight, highlightActive) : senderLabel}
								</span>
							)}
						</>
					)}

					{am.autoRelay && (
						<span
							className="flex shrink-0 items-center gap-0.5 rounded-full border border-border bg-surface-2 px-1.5 py-0.5 text-[10px] font-medium text-muted"
							title={t("conversation.agentMessage.autoRelayHint")}
						>
							<ArrowUpRight className="h-3 w-3" />
							{t("conversation.agentMessage.autoRelay")}
						</span>
					)}

					{originItemId && onJumpToItem && (
						<button
							type="button"
							onClick={() => onJumpToItem(originItemId)}
							className="ml-auto inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] text-muted transition-colors hover:bg-surface-2 hover:text-accent"
						>
							<ArrowUp className="h-3 w-3" />
							<span>{t("conversation.agentMessage.jumpToOrigin")}</span>
						</button>
					)}
				</div>
				<div className="select-text px-4 py-3 text-sm leading-relaxed text-fg">
					{splitVoiceSegments(am.body).map((seg, i) =>
						seg.type === "voice" ? (
							<VoiceClipChip key={i} clip={seg.clip} />
						) : (
							<Markdown key={i} highlight={highlight} highlightActive={highlightActive}>
								{seg.text}
							</Markdown>
						),
					)}
				</div>
			</div>
			<div
				className={cn(
					"mt-1 flex items-center gap-1 transition-opacity",
					hover ? "opacity-100" : "pointer-events-none opacity-0",
				)}
			>
				<button
					type="button"
					onClick={() => copy(am.body)}
					className="flex h-7 w-7 items-center justify-center rounded-md text-muted transition-colors hover:bg-surface-2 hover:text-fg"
					title={t("common.copy")}
				>
					{copied ? <Check className="h-3.5 w-3.5 text-success" /> : <Copy className="h-3.5 w-3.5" />}
				</button>
				{time && (
					<span className="ml-1 text-[11px] text-muted" title={new Date(item.timestamp!).toLocaleString()}>
						{time}
					</span>
				)}
			</div>
		</div>
	);
});

/** Small inline notice for system-originated events (e.g. scheduled task fired). */
const SystemNotice = memo(function SystemNotice({ item }: { item: TimelineItem }) {
	const ts = item.timestamp ? new Date(item.timestamp).toLocaleString() : "";
	return (
		<div className="my-3 flex items-center justify-center gap-2 text-[11px] text-muted">
			<span className="h-px flex-1 bg-border/60" />
			<span className="rounded-full border border-border bg-surface px-2.5 py-0.5">
				{item.title}
			</span>
			{ts && <span className="text-muted/70">{ts}</span>}
			<span className="h-px flex-1 bg-border/60" />
		</div>
	);
});

const AssistantMessage = memo(function AssistantMessage({
	item,
	showActions = false,
	highlight,
	highlightActive,
}: {
	item: TimelineItem;
	showActions?: boolean;
	highlight?: string;
	highlightActive?: boolean;
}) {
	const { t } = useTranslation();
	const [hover, setHover] = useState(false);
	return (
		<div
			className="my-4 flex justify-start"
			onMouseEnter={() => setHover(true)}
			onMouseLeave={() => setHover(false)}
		>
			<div className="w-full max-w-full">
				{item.thinking && <Thinking text={item.thinking} streaming={item.streaming} highlight={highlight} highlightActive={highlightActive} />}
				{item.images && item.images.length > 0 && (
					<div className="mb-2 flex flex-wrap gap-2">
						{item.images.map((src, i) => (
							<img
								key={i}
								src={src}
								alt={t("conversation.attachment")}
								className="max-h-48 rounded-md border border-border object-contain"
							/>
						))}
					</div>
				)}
				{item.files && item.files.length > 0 && (
					<div className="mb-2 flex flex-wrap gap-2">
						{item.files.map((f) => (
							<div
								key={f.absolutePath}
								className="flex h-9 w-48 items-center gap-2 overflow-hidden rounded-lg border border-border bg-surface-2 px-2.5 text-xs"
								title={f.absolutePath}
							>
								<FileAttachmentIcon name={f.name} mimeType={f.mimeType} />
								<div className="flex min-w-0 flex-1 flex-col">
									<span className="truncate text-fg">{f.name}</span>
									{f.size > 0 && (
										<span className="truncate text-[10px] text-muted">{formatFileSize(f.size)}</span>
									)}
								</div>
							</div>
						))}
					</div>
				)}
				{item.text ? (
					<Markdown streaming={item.streaming} highlight={highlight} highlightActive={highlightActive}>{item.text}</Markdown>
				) : item.streaming && !item.thinking ? (
					<span className="inline-flex items-center gap-2 text-sm text-muted">
						<Loader2 className="h-3.5 w-3.5 animate-spin text-accent" />
					</span>
				) : null}
				{item.streaming && item.text && (
					<span className="ml-0.5 animate-pulse text-accent">▋</span>
				)}
				{showActions && !item.streaming && item.text && (
					<AssistantActions text={item.text} visible={hover} timestamp={item.timestamp} />
				)}
			</div>
		</div>
	);
});

/**
 * Progressive rendering: when a large history is loaded (e.g. switching to a
 * workspace with 1000+ messages), rendering all items at once blocks the main
 * thread for seconds. Instead, render the last BATCH_SIZE items first (so the
 * user sees the most recent conversation immediately), then progressively add
 * older items one batch per animation frame until everything is visible.
 */
const PROGRESSIVE_BATCH_SIZE = 50;
const PROGRESSIVE_INITIAL = 50;
/** Distance from the bottom (px) within which scrolling down re-pins follow mode. */
const FOLLOW_BOTTOM_THRESHOLD_PX = 80;
/** Minimum distance from bottom (px) before floating the "Back to bottom" pill. */
const BACK_TO_BOTTOM_SHOW_PX = 160;

export function Conversation({
	items,
	interactions = [],
	onInteractionResponse,
	isStreaming = false,
	onResolveApproval,
	searchQuery,
	activeMatchId,
	workspace,
}: {
	items: TimelineItem[];
	interactions?: InteractionRecord[];
	onInteractionResponse?: (record: InteractionRecord, answer: InteractionAnswer) => Promise<void>;
	sidecarReady: boolean;
	sidecarExitCode: number | null;
	/** True while the active agent turn is streaming. */
	isStreaming?: boolean;
	onResolveApproval?: ResolveApproval;
	/** Active chat-search query (empty/undefined when search is off). */
	searchQuery?: string;
	/** Item id of the currently-focused search match, for highlight + scroll. */
	activeMatchId?: string | null;
	/** Active workspace, used by file-change cards for "Open in editor". */
	workspace?: string | null;
}) {
	const { t } = useTranslation();
	const searching = !!searchQuery && searchQuery.length > 0;

	const [renderCount, setRenderCount] = useState(Math.min(PROGRESSIVE_INITIAL, items.length));
	const prevItemsRef = useRef(items);
	const fullRenderRef = useRef(items.length <= PROGRESSIVE_INITIAL);

	useEffect(() => {
		const prev = prevItemsRef.current;
		const prevLastId = prev[prev.length - 1]?.id;
		const currLastId = items[items.length - 1]?.id;
		// Distinguish an earlier-history prepend (head changed, tail stayed the
		// same) from a genuine conversation reload (session/workspace switch).
		const isPrepend =
			prev.length > 0 &&
			items.length > prev.length &&
			prev[0]?.id !== items[0]?.id &&
			prevLastId === currLastId;
		const isFullReload =
			!isPrepend && (prev.length === 0 || items.length === 0 || prev[0]?.id !== items[0]?.id);
		if (isFullReload) {
			fullRenderRef.current = items.length <= PROGRESSIVE_INITIAL;
			setRenderCount(Math.min(PROGRESSIVE_INITIAL, items.length));
		} else if (items.length > prev.length) {
			if (fullRenderRef.current || isPrepend) {
				fullRenderRef.current = true;
				setRenderCount(items.length);
			}
		}
		prevItemsRef.current = items;
	}, [items]);

	const bottomAnchorRef = useRef<HTMLDivElement>(null);
	const contentColumnRef = useRef<HTMLDivElement>(null);
	const getScrollContainer = (): HTMLElement | null => {
		const anchor = bottomAnchorRef.current;
		if (!anchor) return null;
		let el: HTMLElement | null = anchor.parentElement;
		while (el) {
			const style = getComputedStyle(el);
			if (style.overflowY === "auto" || style.overflowY === "scroll") return el;
			el = el.parentElement;
		}
		return null;
	};

	// Direction- and height-aware bottom-follow tracker:
	// - Ignores passive `scrollTop` clamping caused when an ActivityGroup
	//   collapses (scrollHeight shrinks) so auto-collapse never falsely flips
	//   `atBottom` off or flashes the "Back to bottom" pill.
	// - Actively scrolling upward away from the bottom immediately releases
	//   follow mode so reading history is never interrupted.
	const atBottomRef = useRef(true);
	const lastScrollTopRef = useRef(0);
	const lastScrollHeightRef = useRef(0);
	const [showBackToBottom, setShowBackToBottom] = useState(false);

	const scrollToBottomNow = useCallback((el: HTMLElement) => {
		el.scrollTop = el.scrollHeight;
		lastScrollTopRef.current = el.scrollTop;
		lastScrollHeightRef.current = el.scrollHeight;
		atBottomRef.current = true;
		setShowBackToBottom(false);
	}, []);

	useEffect(() => {
		const anchor = bottomAnchorRef.current;
		if (!anchor) return;
		let el: HTMLElement | null = anchor.parentElement;
		while (el) {
			const style = getComputedStyle(el);
			if (style.overflowY === "auto" || style.overflowY === "scroll") break;
			el = el.parentElement;
		}
		if (!el) return;
		el.style.overflowAnchor = "none";
		lastScrollTopRef.current = el.scrollTop;
		lastScrollHeightRef.current = el.scrollHeight;
		const onScroll = () => {
			const top = el.scrollTop;
			const height = el.scrollHeight;
			const dist = height - top - el.clientHeight;
			const heightShrank = height < lastScrollHeightRef.current - 2;
			const scrolledUp = !heightShrank && top < lastScrollTopRef.current - 6;
			lastScrollTopRef.current = top;
			lastScrollHeightRef.current = height;

			if (dist <= 24) {
				atBottomRef.current = true;
				setShowBackToBottom(false);
			} else if (scrolledUp) {
				atBottomRef.current = false;
				setShowBackToBottom(dist > BACK_TO_BOTTOM_SHOW_PX);
			} else if (dist <= FOLLOW_BOTTOM_THRESHOLD_PX) {
				atBottomRef.current = true;
				setShowBackToBottom(false);
			} else if (!atBottomRef.current) {
				setShowBackToBottom(dist > BACK_TO_BOTTOM_SHOW_PX);
			}
		};
		el.addEventListener("scroll", onScroll, { passive: true });
		return () => el.removeEventListener("scroll", onScroll);
	}, []);

	const preBatchScrollHeightRef = useRef<number | null>(null);

	// Keep the viewport pinned while internal children resize (live streaming
	// tail previews, async syntax highlight, group collapse/expand) as long as
	// the user is already following the bottom and no earlier-batch prepend is
	// in flight.
	useEffect(() => {
		const content = contentColumnRef.current;
		if (!content) return;
		const observer = new ResizeObserver(() => {
			if (!atBottomRef.current || preBatchScrollHeightRef.current !== null) return;
			const container = getScrollContainer();
			if (!container) return;
			scrollToBottomNow(container);
		});
		observer.observe(content);
		return () => observer.disconnect();
	}, [scrollToBottomNow]);

	useEffect(() => {
		if (searching) {
			fullRenderRef.current = true;
			return;
		}
		if (renderCount >= items.length) {
			fullRenderRef.current = true;
			return;
		}
		const raf = requestAnimationFrame(() => {
			const container = getScrollContainer();
			preBatchScrollHeightRef.current = container ? container.scrollHeight : null;
			setRenderCount((prev) => Math.min(prev + PROGRESSIVE_BATCH_SIZE, items.length));
		});
		return () => cancelAnimationFrame(raf);
	}, [renderCount, items.length, searching]);

	const firstItemId = items[0]?.id ?? "";
	const lastItemId = items[items.length - 1]?.id ?? "";
	const previousFirstIdRef = useRef(firstItemId);
	const isFirstRenderRef = useRef(true);
	const prevLenRef = useRef(items.length);
	const prevLastIdRef = useRef("");
	useLayoutEffect(() => {
		const container = getScrollContainer();
		if (!container) return;

		// Ignore earlier-page prepends where the tail message stayed identical.
		const isPrepend =
			previousFirstIdRef.current !== "" &&
			previousFirstIdRef.current !== firstItemId &&
			prevLastIdRef.current !== "" &&
			prevLastIdRef.current === lastItemId &&
			items.length > prevLenRef.current;

		if (previousFirstIdRef.current !== firstItemId) {
			previousFirstIdRef.current = firstItemId;
			if (!isPrepend) {
				isFirstRenderRef.current = true;
				atBottomRef.current = true;
				setShowBackToBottom(false);
			}
		}
		if (isFirstRenderRef.current) {
			isFirstRenderRef.current = false;
			preBatchScrollHeightRef.current = null;
			scrollToBottomNow(container);
			prevLenRef.current = items.length;
			prevLastIdRef.current = lastItemId;
			return;
		}

		const before = preBatchScrollHeightRef.current;
		preBatchScrollHeightRef.current = null;
		if (before !== null) {
			const delta = container.scrollHeight - before;
			if (delta > 0) {
				container.scrollTop += delta;
				lastScrollTopRef.current = container.scrollTop;
				lastScrollHeightRef.current = container.scrollHeight;
			}
		}

		const lastItem = items[items.length - 1];
		const appended = !isPrepend && (items.length !== prevLenRef.current || lastItemId !== prevLastIdRef.current);
		if (!isPrepend && (atBottomRef.current || (appended && lastItem?.role === "user" && !lastItem.agentMessage))) {
			scrollToBottomNow(container);
		}
		prevLenRef.current = items.length;
		prevLastIdRef.current = lastItemId;
	}, [items, renderCount, firstItemId, lastItemId, interactions, scrollToBottomNow]);

	// Refs to each rendered item wrapper, keyed by item id. Used for turn nav
	// and search-match centering.
	const itemRefs = useRef<Map<string, HTMLDivElement>>(new Map());
	const registerItemRef = useCallback((id: string, el: HTMLDivElement | null) => {
		if (el) itemRefs.current.set(id, el);
		else itemRefs.current.delete(id);
	}, []);

	const [navigationTarget, setNavigationTarget] = useState<string | null>(null);
	useLayoutEffect(() => {
		if (!navigationTarget) return;
		const element = itemRefs.current.get(navigationTarget);
		const container = getScrollContainer();
		if (element && container) {
			element.scrollIntoView({ block: "start" });
			container.scrollTop -= 24;
			let attempts = 0;
			const align = () => {
				const delta = element.getBoundingClientRect().top - container.getBoundingClientRect().top - 24;
				container.scrollTop += delta;
				if (++attempts < 8) frame = requestAnimationFrame(align);
				else setNavigationTarget(null);
			};
			let frame = requestAnimationFrame(align);
			return () => cancelAnimationFrame(frame);
		}
	}, [navigationTarget, renderCount]);

	// Scroll the active search match into view after any collapsed ActivityGroup
	// or ToolRow finishes expanding in response to `activeMatchId`.
	useEffect(() => {
		if (!activeMatchId) return;
		const frame = requestAnimationFrame(() => {
			const el = itemRefs.current.get(activeMatchId);
			if (el) {
				el.scrollIntoView({ block: "center" });
			}
		});
		return () => cancelAnimationFrame(frame);
	}, [activeMatchId]);

	const visibleItems = useMemo(
		() => (searching || renderCount >= items.length ? items : items.slice(items.length - renderCount)),
		[items, renderCount, searching],
	);

	const blocks = useMemo(
		() => buildConversationBlocks(visibleItems, interactions, Boolean(onInteractionResponse)),
		[visibleItems, interactions, onInteractionResponse],
	);

	const finalAssistantIds = useMemo(
		() => findFinalAssistantItemIds(blocks, isStreaming),
		[blocks, isStreaming],
	);

	const { byMessageId: tellsByMessageId, cancel: cancelTell } = useGatewayTells();

	// Bidirectional links between outbound `_tell send` delegation cards and
	// their auto-relayed `inReplyTo` reply cards in the same conversation.
	const { originItemByMsgId, replyItemByOriginMsgId } = useMemo(() => {
		const origin = new Map<string, string>();
		const reply = new Map<string, string>();
		for (const item of items) {
			if (item.role === "tool") {
				const msgId = extractTellDeliveryMessageId(item.toolResult);
				if (msgId) origin.set(msgId, item.id);
			} else if (item.role === "user" && item.agentMessage?.inReplyTo) {
				reply.set(item.agentMessage.inReplyTo, item.id);
			}
		}
		return { originItemByMsgId: origin, replyItemByOriginMsgId: reply };
	}, [items]);

	const jumpToItem = useCallback((id: string) => {
		atBottomRef.current = false;
		setShowBackToBottom(true);
		preBatchScrollHeightRef.current = null;
		setRenderCount(items.length);
		setNavigationTarget(id);
	}, [items.length]);

	if (items.length === 0 && !interactions.some((record) => record.status === "pending" || record.delivery === "pending")) {
		return <div className="flex min-h-[calc(100vh-200px)] flex-col items-center justify-center gap-4 text-center text-muted" />;
	}

	return (
		<div>
			<ConversationNav
				items={items}
				itemRefs={itemRefs}
				anchorRef={bottomAnchorRef}
				renderCount={renderCount}
				onNavigate={jumpToItem}
			/>
			<div ref={contentColumnRef} className="chat-column pb-32 pt-4">
				{blocks.map((block, index) => {
					const isLastBlock = index === blocks.length - 1;

					if (block.kind === "activity") {
						return (
							<div key={block.id}>
								<ActivityGroup
									entries={block.entries}
									waitingNext={block.waitingNext}
									isLastBlock={isLastBlock}
									turnStreaming={isStreaming}
									onResolveApproval={onResolveApproval}
									highlight={searchQuery}
									highlightActiveId={activeMatchId}
									workspace={workspace}
									registerItemRef={registerItemRef}
								/>
							</div>
						);
					}

					if (block.kind === "delegation") {
						const item = block.item;
						const isActive = item.id === activeMatchId;
						const msgId = extractTellDeliveryMessageId(item.toolResult);
						const ledgerEntry = msgId ? tellsByMessageId.get(msgId) : undefined;
						const replyItemId = msgId ? replyItemByOriginMsgId.get(msgId) : undefined;
						return (
							<div
								key={item.id}
								ref={(el) => registerItemRef(item.id, el)}
							>
								<DelegationCallCard
									item={item}
									tellInfo={block.tellInfo}
									ledgerEntry={ledgerEntry}
									onCancel={cancelTell}
									replyItemId={replyItemId}
									onJumpToItem={jumpToItem}
									workspace={workspace}
									highlight={searchQuery}
									highlightActive={isActive}
									forceExpanded={isActive}
								/>
							</div>
						);
					}

					if (block.kind === "interaction") {
						return (
							<div
								key={block.item.id}
								ref={(el) => registerItemRef(block.item.id, el)}
							>
								<InteractionCard record={block.record} onRespond={onInteractionResponse!} />
							</div>
						);
					}

					const item = block.item;
					const isActive = item.id === activeMatchId;
					let content: React.ReactNode;
					if (item.role === "user") {
						const originItemId = item.agentMessage?.inReplyTo
							? originItemByMsgId.get(item.agentMessage.inReplyTo)
							: undefined;
						content = item.agentMessage ? (
							<AgentMessageCard
								item={item}
								workspace={workspace}
								originItemId={originItemId}
								onJumpToItem={jumpToItem}
								highlight={searchQuery}
								highlightActive={isActive}
							/>
						) : (
							<UserBubble item={item} highlight={searchQuery} highlightActive={isActive} />
						);
					} else if (item.role === "system") {
						content = item.radar ? <PullNotice {...item.radar} /> : <SystemNotice item={item} />;
					} else if (item.role === "tool" && item.pendingApproval?.status === "pending") {
						content = (
							<ApprovalCard
								item={item}
								onResolveApproval={onResolveApproval}
								highlight={searchQuery}
								highlightActive={isActive}
							/>
						);
					} else {
						content = (
							<AssistantMessage
								item={item}
								showActions={finalAssistantIds.has(item.id)}
								highlight={searchQuery}
								highlightActive={isActive}
							/>
						);
					}

					return (
						<div
							key={item.id}
							ref={(el) => registerItemRef(item.id, el)}
						>
							{content}
						</div>
					);
				})}
				{onInteractionResponse &&
					interactions
						.filter(
							(record) =>
								(record.status === "pending" || record.delivery === "pending") &&
								!visibleItems.some((item) => item.id === record.toolCallId),
						)
						.map((record) => <InteractionCard key={record.id} record={record} onRespond={onInteractionResponse} />)}
				{showBackToBottom && (
					<div className="pointer-events-none sticky bottom-4 z-10 -mb-9 flex justify-center">
						<button
							type="button"
							onClick={() => {
								const container = getScrollContainer();
								if (container) {
									atBottomRef.current = true;
									setShowBackToBottom(false);
									container.scrollTo({ top: container.scrollHeight, behavior: "smooth" });
								}
							}}
							className="pointer-events-auto flex items-center gap-1.5 rounded-full border border-border bg-surface px-3 py-1.5 text-xs text-muted shadow-md transition-colors hover:text-fg"
							title={t("conversation.backToBottom")}
						>
							<ArrowDown className="h-3.5 w-3.5" />
							{t("conversation.backToBottom")}
						</button>
					</div>
				)}
				<div ref={bottomAnchorRef} />
			</div>
		</div>
	);
}

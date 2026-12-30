import { useInteractions } from "@/lib/interactions";
import { isMainGreetingText } from "@/lib/interaction-presentation";
import { useEffect, useLayoutEffect, useRef, useState, useCallback, useMemo } from "react";
import { useOutletContext } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { getEvents, sendCommandAwait, sendCommandRaw, subscribeEvents, subscribeSidecarExit } from "@/lib/transport";
import {
	fileChangeFromMutationEvent,
	fileChangesForThread,
	fileChangesFromToolEnd,
	mergeFileChanges,
	type FileChange,
} from "@/lib/file-changes";
import type { RpcSessionState, TypedEvent } from "@/lib/types";
import { parseProcessFollowUp, type MainGreetResult } from "@tomsun28/pizza-protocol";
import { Conversation, type TimelineItem } from "@/components/Conversation";
import { Tooltip } from "@/components/Tooltip";
import { ChatSearch } from "@/components/ChatSearch";
import { ArrowLeft, ArrowUp, AtSign, Search, X } from "lucide-react";
import {
	clearWorkspaceFileDragData,
	getActiveDraggedWorkspaceFile,
	hasWorkspaceFileDrag,
	readWorkspaceFileDragData,
	referenceWorkspaceFileInChat,
} from "@/lib/workspace-file-drag";
import { ActiveDelegationsBar } from "@/components/ActiveDelegationsBar";
import { textMatches } from "@/lib/highlight";
import { Composer, type ComposerImage, type LoadedFileAttachment } from "@/components/Composer";
import { ContextInspector } from "@/components/ContextInspector";
import { ExtensionUiHost } from "@/components/ExtensionUiHost";
import { EmptyState, Spinner } from "@/components/ui";
import { approveToolCall, rejectToolCall } from "@/lib/transport";
import { cn, isRemoteWorkspaceKey, samePath } from "@/lib/utils";
import { StreamDeltaBuffer } from "@/lib/stream-deltas";
import { pullTimeline, type RadarFeed } from "@/lib/radar-pulls";
import { chatEventMatchesSession, chatSessionTransition, type ChatSessionIdentity } from "@/lib/session-events";
import { parseAgentMessage } from "@/lib/agent-messages";
import { mergeWindowBoundary } from "@/lib/timeline-windows";
import type { LayoutOutletContext } from "@/components/Layout";

function blockToDataUrl(block: Record<string, unknown>): string | null {
	const data = block.data;
	if (typeof data !== "string" || !data) return null;
	const mime = (block.mime_type ?? block.mimeType ?? "image/png") as string;
	// Already a data URL?
	if (data.startsWith("data:")) return data;
	return `data:${mime};base64,${data}`;
}

/** A follow-up queued behind the running turn, shown in the pending strip. */
interface QueuedMsg {
	/** USER_FOLLOWUP_QUEUED event id — the cancel handle (sourceEventId). */
	id: string;
	text: string;
	images?: string[];
}

/** Per-session live timeline cache so switching away from a streaming session
 *  and back restores every chunk, tool card, and queued item instantaneously. */
interface SessionCacheEntry {
	key: string;
	workspace: string;
	sessionId: string;
	threadId?: string;
	items: TimelineItem[];
	pageState: { start: number; token: string };
	seenIds: Set<string>;
	activeAssistant: string | null;
	queuedMsgs: QueuedMsg[];
}

const MAX_CACHED_SESSIONS = 24;

function sessionScopeKey(ws: string, sessionId?: string): string {
	return sessionId ? `${ws}\0${sessionId}` : ws;
}

const CHAT_RENDER_EVENT_TYPES = new Set<string>([
	"USER_MESSAGE",
	"USER_FOLLOWUP_QUEUED",
	"USER_FOLLOWUP_DROPPED",
	"AGENT_MESSAGE_START",
	"AGENT_MESSAGE_CHUNK",
	"AGENT_MESSAGE_END",
	"AGENT_TURN_COMPLETED",
	"INTENT_TOOL_CALL",
	"TOOL_EXECUTION_START",
	"TOOL_EXECUTION_UPDATE",
	"TOOL_EXECUTION_END",
	"FILE_MUTATION_APPLIED",
	"SESSION_BOUNDARY_INFERRED",
	"SCHEDULED_TASK_FIRED",
	"COMPACTION_START",
	"COMPACTION_END",
	"COMPACTION_ABORTED",
]);

/** Extract image data URLs from a message payload (content blocks + images array). */
function messageImages(message: unknown): string[] {
	if (!message || typeof message !== "object") return [];
	const msg = message as Record<string, unknown>;
	const out: string[] = [];
	if (Array.isArray(msg.content)) {
		for (const block of msg.content as Array<Record<string, unknown>>) {
			if (block && typeof block === "object" && block.type === "image") {
				const url = blockToDataUrl(block);
				if (url) out.push(url);
			}
		}
	}
	if (Array.isArray(msg.images)) {
		for (const img of msg.images as Array<Record<string, unknown>>) {
			const url = blockToDataUrl(img);
			if (url) out.push(url);
		}
	}
	return out;
}

interface ExtractedToolCall {
	id: string;
	name: string;
	args: string;
}

/**
 * Extract file attachments from a user message payload. The agent receives
 * these as discrete `files` objects (not inlined into the text), so we
 * surface them on the agent row so the user can see what was attached.
 */
function messageFiles(message: unknown): Array<{
	absolutePath: string;
	mimeType: string;
	name: string;
	size: number;
}> {
	if (!message || typeof message !== "object") return [];
	const msg = message as Record<string, unknown>;
	const out: Array<{ absolutePath: string; mimeType: string; name: string; size: number }> = [];
	if (Array.isArray(msg.files)) {
		for (const f of msg.files as Array<Record<string, unknown>>) {
			if (!f || typeof f !== "object") continue;
			const absolutePath = typeof f.absolutePath === "string" ? f.absolutePath : "";
			const name = typeof f.name === "string" ? f.name : absolutePath.split("/").pop() ?? "file";
			const mimeType = typeof f.mimeType === "string" ? f.mimeType : "";
			const size = typeof f.size === "number" ? f.size : 0;
			if (absolutePath) out.push({ absolutePath, mimeType, name, size });
		}
	}
	const content = typeof msg.content === "string" ? msg.content : "";
	for (const match of content.matchAll(/<file\s+path="([^"]+)"\s*\/?>/g)) {
		const absolutePath = match[1];
		if (!absolutePath || out.some((file) => file.absolutePath === absolutePath)) continue;
		out.push({
			absolutePath,
			mimeType: "",
			name: absolutePath.split("/").pop() ?? "file",
			size: 0,
		});
	}
	return out;
}

function hideFileRefs(text: string): string {
	return text
		.replace(/^\s*<file\s+path="[^"]+"\s*\/?>\s*$/gm, "")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}

/** Extract toolCall blocks (id, name, JSON args) from an assistant message. */
function messageToolCalls(message: unknown): ExtractedToolCall[] {
	if (!message || typeof message !== "object") return [];
	const msg = message as Record<string, unknown>;
	if (!Array.isArray(msg.content)) return [];
	const out: ExtractedToolCall[] = [];
	for (const block of msg.content as Array<Record<string, unknown>>) {
		if (block && typeof block === "object" && (block.type === "toolCall" || block.type === "tool_call")) {
			const args = (block.arguments ?? {}) as unknown;
			out.push({
				id: String(block.id ?? block.tool_call_id ?? ""),
				name: String(block.name ?? block.tool_name ?? "tool"),
				args: args && typeof args === "object" ? JSON.stringify(args) : String(args ?? ""),
			});
		}
	}
	return out;
}

/** Only execution metadata is kept for _code. The tool output stays copyable on its own. */
function codeCalls(details: unknown): TimelineItem["codeCalls"] {
	const command = (details as { command?: { name?: string; details?: { calls?: unknown } } } | null)?.command;
	const calls = command?.details?.calls;
	if (command?.name !== "_code" || !Array.isArray(calls) || !calls.length) return undefined;
	return calls.filter((call) => call && typeof call.id === "number" && (call.command === undefined || typeof call.command === "string") &&
		typeof call.tool === "string" && typeof call.durationMs === "number" && typeof call.status === "string");
}

function toolResultText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((r) => {
			const b = r as Record<string, unknown>;
			return b?.type === "text" ? String(b.text ?? "") : "";
		})
		.filter(Boolean)
		.join("\n");
}

function messageThinking(message: unknown): string {
	if (!message || typeof message !== "object") return "";
	const msg = message as Record<string, unknown>;
	if (!Array.isArray(msg.content)) return "";
	return (msg.content as Array<Record<string, unknown>>)
		.map((block) => {
			if (!block || typeof block !== "object") return "";
			if (block.type === "thinking") return String(block.thinking ?? block.text ?? "");
			return "";
		})
		.filter(Boolean)
		.join("\n");
}

function messageText(message: unknown): string {
	if (!message || typeof message !== "object") return "";
	const msg = message as Record<string, unknown>;
	if (typeof msg.content === "string") return hideFileRefs(msg.content);
	if (Array.isArray(msg.content)) {
		return (msg.content as Array<Record<string, unknown>>)
			.map((block) => {
				if (!block || typeof block !== "object") return "";
				if (block.type === "text") return String(block.text ?? "");
				if (block.type === "thinking") return "";
				if (block.type === "toolCall") return "";
				if (block.type === "image") return "";
				return "";
			})
			.filter(Boolean)
			.join("\n");
	}
	return "";
}

/**
 * Detect a gateway cross-workspace message envelope in a user turn and return
 * the TimelineItem fields that make Conversation render it as a dedicated
 * "workspace message" card. Returns {} for ordinary user messages.
 */
function agentMessageFields(text: string): Pick<TimelineItem, "agentMessage"> {
	const parsed = parseAgentMessage(text);
	if (!parsed) return {};
	return { agentMessage: parsed };
}

/** Render automated follow-ups as status notices in both live and restored chats. */
function userTimelineItem(
	id: string, message: unknown, text: string, timestamp: number | undefined,
	t: (key: string, options?: Record<string, unknown>) => string,
): TimelineItem {
	const images = messageImages(message);
	const files = messageFiles(message);
	const content = (message as { content?: unknown } | null)?.content;
	const task = typeof content === "string" && !images.length && !files.length ? parseProcessFollowUp(content) : undefined;
	if (task) {
		const title = task.state === "succeeded" ? t("processes.completedNotice")
			: task.exitCode === undefined ? t("processes.failedNotice") : t("processes.exitNotice", { code: task.exitCode });
		return { id, role: "system", title, text: "", status: "", timestamp };
	}
	return {
		id, role: "user", title: t("common.you"), text, status: "", timestamp,
		images: images.length ? images : undefined, files: files.length ? files : undefined, ...agentMessageFields(text),
	};
}

/** Messages per history page. Large enough that scrolling up feels continuous,
 *  small enough that opening a long session transfers KBs instead of MBs. */
const HISTORY_PAGE_SIZE = 150;

/** Build a TimelineItem[] from a get_messages response, matching tool cards to results. */
function buildTimelineFromMessages(
	messages: Array<Record<string, unknown>>,
	t: (key: string, options?: Record<string, unknown>) => string,
	indexOffset = 0,
): TimelineItem[] {
	const history: TimelineItem[] = [];
	// Track tool cards by tool_call_id so toolResult messages can fill them.
	const toolCardById = new Map<string, TimelineItem>();
	for (let mi = 0; mi < messages.length; mi++) {
		const msg = messages[mi];
		// Absolute position of this message in the projection array — stable
		// across pagination windows (append-only), so React keys survive
		// prepends and remounts keep collapse/streaming state.
		const abs = indexOffset + mi;
		const role = msg.role as string;
		const ts = typeof msg.timestamp === "number" ? msg.timestamp : undefined;
		if (role === "user") {
			const text = messageText(msg);
			if (isMainGreetingText(text)) continue;
			history.push(userTimelineItem(`hist-${abs}`, msg, text, ts, t));
		} else if (role === "assistant") {
			const text = messageText(msg);
			const thinking = messageThinking(msg);
			const images = messageImages(msg);
			if (text || thinking || images.length > 0) {
				history.push({ id: `hist-${abs}`, role: "assistant", title: t("common.pizza"), text, status: "DONE", streaming: false, thinking: thinking || undefined, images: images.length > 0 ? images : undefined, timestamp: ts });
			}
			// Emit a tool card for each tool call in the assistant message.
			for (const call of messageToolCalls(msg)) {
				const card: TimelineItem = {
					id: call.id || `hist-tool-${abs}-${history.length}`,
					role: "tool",
					title: call.name,
					text: "",
					status: "DONE",
					streaming: false,
					toolName: call.name,
					toolArgs: call.args,
					// Rehydrate timing from message timestamps: the call carries the
					// assistant message's ts (≈ dispatch time); when the matching
					// toolResult arrives, result.ts − call.ts gives the duration.
					// Without this, history cards show no start time/duration.
					toolStartedAt: ts,
					timestamp: ts,
				};
				history.push(card);
				if (call.id) toolCardById.set(call.id, card);
			}
		} else if (role === "compactionSummary") {
			// Compaction boundary marker in replayed history — keeps the
			// "context was compacted here" notice visible after reload.
			const before = typeof msg.tokensBefore === "number" ? msg.tokensBefore : typeof msg.tokens_before === "number" ? msg.tokens_before : undefined;
			const fmt = (n?: number): string => (n === undefined ? "?" : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : `${n}`);
			history.push({
				id: `hist-${abs}`,
				role: "system",
				title: t("slash.compactBoundary", { before: fmt(before) }),
				text: typeof msg.summary === "string" ? msg.summary : "",
				status: "",
				timestamp: ts,
			});
		} else if (role === "toolResult" || role === "tool") {
			const toolCallId = String(msg.toolCallId ?? msg.tool_call_id ?? "");
			const resultText = toolResultText(msg.content);
			const isError = msg.isError === true || msg.is_error === true;
			const existing = toolCallId ? toolCardById.get(toolCallId) : undefined;
			const resultImages = messageImages(msg);
			if (existing) {
				existing.toolResult = resultText;
				existing.codeCalls = codeCalls(msg.details);
				if (typeof msg.timestamp === "number" && existing.toolStartedAt !== undefined && existing.toolDurationMs === undefined) {
					existing.toolDurationMs = Math.max(0, msg.timestamp - existing.toolStartedAt);
				}
				if (resultImages.length > 0) existing.toolImages = resultImages;
				existing.isError = isError;
				existing.status = isError ? "ERROR" : "DONE";
			} else {
				// Orphan result (no matching call) — still show it.
				history.push({ id: toolCallId ? `orphan-${toolCallId}` : `hist-orphan-${abs}`, role: "tool", title: String(msg.toolName ?? msg.name ?? "tool"), text: "", status: isError ? "ERROR" : "DONE", streaming: false, toolName: String(msg.toolName ?? msg.name ?? "tool"), toolResult: resultText, codeCalls: codeCalls(msg.details), ...(resultImages.length > 0 ? { toolImages: resultImages } : {}), isError, timestamp: ts });
				// (title intentionally uses raw tool name, not translated)
			}
		}
	}
	return history;
}

/**
 * Attach file mutations to their tool cards. `FILE_MUTATION_APPLIED` and
 * `TOOL_EXECUTION_END.file_mutations` can both describe the same edit, so the
 * merge is deduped by tool call + path + diff.
 */
function attachFileChanges(items: TimelineItem[], changes: FileChange[], options?: { deferUnmatched?: boolean; skipWithoutToolCall?: boolean }): TimelineItem[] {
	if (changes.length === 0) return items;
	const byToolCall = new Map<string, FileChange[]>();
	const withoutToolCall: FileChange[] = [];
	for (const change of changes) {
		if (change.toolCallId) {
			const group = byToolCall.get(change.toolCallId) ?? [];
			group.push(change);
			byToolCall.set(change.toolCallId, group);
		} else {
			withoutToolCall.push(change);
		}
	}

	let next = items;
	for (const [toolCallId, group] of byToolCall) {
		const index = next.findIndex((item) => item.id === toolCallId && item.role === "tool");
		// Pagination: with only a window of history loaded, an unmatched
		// toolCallId usually means its card lives in an earlier, not-yet-loaded
		// page. Synthesizing an orphan card here would duplicate it when that
		// page loads — defer instead. Once everything is loaded (start=0) the
		// caller drops the flag and genuinely orphaned changes render as before.
		if (index < 0 && options?.deferUnmatched) continue;
		if (index >= 0) {
			const current = next[index];
			next = next.map((item, i) =>
				i === index
					? { ...current, fileChanges: mergeFileChanges(current.fileChanges, group) }
					: item,
			);
		} else {
			next = [
				...next,
				{
					id: toolCallId,
					role: "tool",
					title: group[0]?.toolName ?? "file change",
					text: "",
					status: "DONE",
					streaming: false,
					toolName: group[0]?.toolName,
					fileChanges: group,
				},
			];
		}
	}

	// Prepend windows pass skipWithoutToolCall: these changes have no owning
	// card anywhere, so they live at the tail end of the timeline — attached
	// once, when the latest window is built. Rendering them in an earlier
	// window would strand them mid-conversation.
	if (withoutToolCall.length > 0 && !options?.skipWithoutToolCall) {
		const existing = next.find((item) => item.id === "__file_changes");
		if (existing) {
			next = next.map((item) =>
				item.id === "__file_changes"
					? { ...item, fileChanges: mergeFileChanges(item.fileChanges, withoutToolCall) }
					: item,
			);
		} else {
			next = [
				...next,
				{
					id: "__file_changes",
					role: "tool",
					title: "file change",
					text: "",
					status: "DONE",
					streaming: false,
					fileChanges: withoutToolCall,
				},
			];
		}
	}
	return next;
}

/**
 * Best-effort historical mutations for the current session, filtered to the
 * active thread. Session event ranges can overlap with another thread's
 * HEAD, so payload-only attachment would leak other conversations' paths.
 */
async function loadHistoricalFileChanges(threadId: string | undefined): Promise<FileChange[]> {
	if (!threadId) return [];
	try {
		const events = await getEvents({ eventTypes: ["FILE_MUTATION_APPLIED"], limit: 1000, sessionScoped: true });
		return fileChangesForThread(events, threadId);
	} catch {
		return [];
	}
}

/**
 * Does a timeline item contain the (case-insensitive) search query in any of
 * its textual fields? Used to build the match list for the chat search bar.
 */
function itemMatchesQuery(item: TimelineItem, query: string): boolean {
	return [
		item.text,
		item.thinking,
		item.title,
		item.toolName,
		item.toolArgs,
		item.toolResult,
		...(item.fileChanges?.map((change) => change.path) ?? []),
	].some((f) => textMatches(f, query));
}

export default function AgentView({
	state,
	sidecarReady,
	sidecarExitCode,
	workspace,
	workspaces,
	waitingForWorkspace,
	switchEpoch,
	onRefreshState,
	returnWorkspace,
	onReturnWorkspace,
	onDismissReturn,
}: {
	state: RpcSessionState | null;
	sidecarReady: boolean;
	sidecarExitCode: number | null;
	workspace?: string | null;
	workspaces?: import("@/lib/types").WorkspaceMeta[];
	waitingForWorkspace?: boolean;
	/** Bumped once per COMPLETED user-visible workspace switch. */
	switchEpoch?: number;
	onRefreshState?: () => void;
	returnWorkspace?: { cwd: string; label: string } | null;
	onReturnWorkspace?: () => void;
	onDismissReturn?: () => void;
}) {
	const interactions = useInteractions(workspace, state?.sessionId, sidecarReady && !!state?.capabilities?.interactions);
	const { sidebarCollapsed, isMainAgent = false } = useOutletContext<LayoutOutletContext>() ?? { sidebarCollapsed: false };
	const { t, i18n } = useTranslation();
	const [items, setItems] = useState<TimelineItem[]>([]);
	const [radarFeed, setRadarFeed] = useState<RadarFeed>();
	const timeline = useMemo(() => pullTimeline(items, radarFeed?.workspace === workspace ? radarFeed : undefined, state?.sessionId),
		[items, radarFeed, workspace, state?.sessionId]);
	const [error, setError] = useState("");
	const [contextInspectorOpen, setContextInspectorOpen] = useState(false);
	const [fileDropActive, setFileDropActive] = useState(false);
	const [fileDropLabel, setFileDropLabel] = useState("");
	const fileDropDepthRef = useRef(0);

	const handleWorkspaceFileDragEnter = useCallback((e: React.DragEvent<HTMLDivElement>) => {
		if (!sidecarReady || !hasWorkspaceFileDrag(e.dataTransfer)) return;
		e.preventDefault();
		fileDropDepthRef.current += 1;
		if (fileDropDepthRef.current === 1) {
			const dragged = getActiveDraggedWorkspaceFile();
			setFileDropLabel(dragged?.relativePath ?? "");
			setFileDropActive(true);
		}
	}, [sidecarReady]);

	const handleWorkspaceFileDragOver = useCallback((e: React.DragEvent<HTMLDivElement>) => {
		if (!sidecarReady || !hasWorkspaceFileDrag(e.dataTransfer)) return;
		e.preventDefault();
		e.dataTransfer.dropEffect = "copy";
		if (!fileDropActive) {
			const dragged = getActiveDraggedWorkspaceFile();
			setFileDropLabel(dragged?.relativePath ?? "");
			setFileDropActive(true);
		}
	}, [sidecarReady, fileDropActive]);

	const handleWorkspaceFileDragLeave = useCallback((e: React.DragEvent<HTMLDivElement>) => {
		if (!fileDropActive) return;
		e.preventDefault();
		fileDropDepthRef.current = Math.max(0, fileDropDepthRef.current - 1);
		if (fileDropDepthRef.current === 0) {
			setFileDropActive(false);
			setFileDropLabel("");
		}
	}, [fileDropActive]);

	const handleWorkspaceFileDrop = useCallback((e: React.DragEvent<HTMLDivElement>) => {
		if (!hasWorkspaceFileDrag(e.dataTransfer)) return;
		e.preventDefault();
		fileDropDepthRef.current = 0;
		setFileDropActive(false);
		setFileDropLabel("");
		const ref = readWorkspaceFileDragData(e.dataTransfer);
		clearWorkspaceFileDragData();
		if (ref) {
			referenceWorkspaceFileInChat({
				...ref,
				workspace: ref.workspace || (workspace ?? ""),
			});
		}
	}, [workspace]);
	// Follow-ups queued while the agent is streaming. These are NOT part of
	// the conversation yet — they render in a pending strip above the composer
	// (with a per-item cancel), not as timeline bubbles. An entry leaves the
	// strip when its USER_MESSAGE arrives (delivered) or when a
	// USER_FOLLOWUP_DROPPED lists it (cancelled/cleared).
	const [queuedMsgs, setQueuedMsgs] = useState<QueuedMsg[]>([]);
	// True while history is being fetched from the sidecar (get_messages).
	// Shows a loading indicator instead of the empty state so the user gets
	// visual feedback that data is loading, which is especially important on
	// first visit to a workspace with a long conversation history.
	const [loadingHistory, setLoadingHistory] = useState(false);
	const loadingHistoryRef = useRef(false);
	loadingHistoryRef.current = loadingHistory;
	const sessionLoadedRef = useRef(false);
	const activeAssistantRef = useRef<string | null>(null);
	const seenIdsRef = useRef<Set<string>>(new Set());
	const scrollRef = useRef<HTMLDivElement>(null);
	// History pagination state for the currently displayed conversation:
	// `start` is the absolute projection-array index of the oldest loaded
	// message (0 = everything loaded), `token` pins the session structure
	// (compaction/rewind reshape detection). Cached per workspace alongside
	// the items themselves.
	const pageStateRef = useRef<{ start: number; token: string }>({ start: 0, token: "" });
	const pageStateByWs = useRef<Map<string, { start: number; token: string }>>(new Map());
	const [loadingEarlier, setLoadingEarlier] = useState(false);
	const pendingScrollAnchorRef = useRef<{ prevHeight: number; prevTop: number } | null>(null);

	// Build the timeline from a get_messages response window and adopt the
	// pagination metadata it carries. Shared by both history-load paths and
	// the structural-reset branch of loadEarlierHistory.
	const adoptHistoryWindow = useCallback(async (
		data: Record<string, unknown> | undefined,
		inflightKey: string,
		targetSessionId?: string,
	): Promise<TimelineItem[]> => {
		const messages = (data?.messages as Array<Record<string, unknown>> | undefined) ?? [];
		const start = typeof data?.start === "number" ? data.start : 0;
		const token = typeof data?.structureToken === "string" ? data.structureToken : "";
		let history = buildTimelineFromMessages(messages, tRef.current, start);
		const historicalChanges = await loadHistoricalFileChanges(sessionRef.current.threadId ?? stateRef.current?.threadId);
		if (historicalChanges.length > 0) history = attachFileChanges(history, historicalChanges, { deferUnmatched: start > 0 });
		// Mid-turn load: persisted history has no trace of an in-flight
		// message, so append a streaming placeholder ONLY when this specific
		// session is still streaming — chunks adopt it, turn-end finalizes it.
		const effectiveSessionId = targetSessionId ?? sessionRef.current.sessionId ?? stateRef.current?.sessionId;
		const isTargetStreaming = effectiveSessionId
			? Boolean(
				stateRef.current?.runningSessionIds?.includes(effectiveSessionId) ||
				(stateRef.current?.sessionId === effectiveSessionId && stateRef.current?.isStreaming),
			)
			: Boolean(stateRef.current?.isStreaming);
		if (isTargetStreaming && !history.some((it) => it.streaming)) {
			history = [...history, { id: inflightKey, role: "assistant" as const, title: tRef.current("common.pizza"), text: "", status: "STREAMING", streaming: true, timestamp: Date.now() }];
			activeAssistantRef.current = inflightKey;
		}
		pageStateRef.current = { start, token };
		return history;
	}, []);

	// Load the next earlier page of history and prepend it, keeping the
	// scroll position anchored on the message the user was reading.
	const loadEarlierHistory = useCallback(async () => {
		const ws = workspace ?? "";
		const { start, token } = pageStateRef.current;
		if (start <= 0 || loadingEarlier) return;
		const generation = historyGenerationRef.current;
		setLoadingEarlier(true);
		const el = scrollRef.current;
		if (el) pendingScrollAnchorRef.current = { prevHeight: el.scrollHeight, prevTop: el.scrollTop };
		const cancelAnchor = () => { pendingScrollAnchorRef.current = null; };
		try {
			const r = await sendCommandAwait({ type: "get_messages", before: start, limit: HISTORY_PAGE_SIZE, structureToken: token }, 30000);
			if (generation !== historyGenerationRef.current) { cancelAnchor(); return; }
			const data = (r as unknown as Record<string, unknown>)?.data as Record<string, unknown> | undefined;
			if (data?.reset === true) {
				// Compaction/rewind reshaped the projection since the first page
				// was loaded — absolute indexes no longer line up. Replace the
				// whole timeline with the fresh tail window instead of stitching
				// misaligned pages together.
				const history = await adoptHistoryWindow(data, `inflight-${ws}`);
				if (generation !== historyGenerationRef.current) return;
				cancelAnchor();
				setItems(history);
				return;
			}
			const messages = (data?.messages as Array<Record<string, unknown>> | undefined) ?? [];
			const newStart = typeof data?.start === "number" ? data.start : 0;
			if (messages.length === 0) {
				pageStateRef.current = { start: 0, token };
				cancelAnchor();
				return;
			}
			let window_ = buildTimelineFromMessages(messages, tRef.current, newStart);
			const historicalChanges = await loadHistoricalFileChanges(stateRef.current?.threadId);
			if (generation !== historyGenerationRef.current) { cancelAnchor(); return; }
			// Always defer unmatched in prepend windows: a change whose card
			// lives in the already-loaded tail must not synthesize a duplicate
			// orphan card up here. (Genuinely orphaned changes only render when
			// the full history fits in the tail window — acceptable trade-off.)
			if (historicalChanges.length > 0) window_ = attachFileChanges(window_, historicalChanges, { deferUnmatched: true, skipWithoutToolCall: true });
			setItems((current) => mergeWindowBoundary(window_, current));
			pageStateRef.current = { start: newStart, token };
		} catch {
			cancelAnchor();
		} finally {
			setLoadingEarlier(false);
		}
	}, [workspace, loadingEarlier, adoptHistoryWindow]);

	// Restore the scroll anchor after a prepended page renders: the user
	// should see the same message in the same spot, not get jumped around.
	useLayoutEffect(() => {
		const anchor = pendingScrollAnchorRef.current;
		if (!anchor) return;
		pendingScrollAnchorRef.current = null;
		const el = scrollRef.current;
		if (el) el.scrollTop = el.scrollHeight - anchor.prevHeight + anchor.prevTop;
	}, [items]);

	// Mirror the loader into a ref so the scroll listener (registered once,
	// empty deps) always invokes the current closure, and throttle auto-loads
	// so a fast upward fling doesn't fire overlapping page requests.
	const loadEarlierRef = useRef(() => {});
	loadEarlierRef.current = () => { void loadEarlierHistory(); };
	const lastAutoLoadAtRef = useRef(0);

	// Per-workspace and per-session conversation persistence.
	const itemsByWs = useRef<Map<string, TimelineItem[]>>(new Map());
	const seenIdsByWs = useRef<Map<string, Set<string>>>(new Map());
	const activeAssistantByWs = useRef<Map<string, string | null>>(new Map());
	const queuedMsgsByWs = useRef<Map<string, QueuedMsg[]>>(new Map());
	const sessionCacheRef = useRef<Map<string, SessionCacheEntry>>(new Map());
	const queuedMsgsRef = useRef<QueuedMsg[]>([]);
	const itemsRef = useRef<TimelineItem[]>([]);
	const stateRef = useRef<RpcSessionState | null>(state);
	// Events can arrive back-to-back before React commits a state snapshot.
	const sessionRef = useRef<ChatSessionIdentity>({ sessionId: state?.sessionId, threadId: state?.threadId });
	const sessionSnapshotRef = useRef({ workspace, sessionId: state?.sessionId, threadId: state?.threadId });
	if (sessionSnapshotRef.current.workspace !== workspace || sessionSnapshotRef.current.sessionId !== state?.sessionId || sessionSnapshotRef.current.threadId !== state?.threadId) {
		sessionSnapshotRef.current = { workspace, sessionId: state?.sessionId, threadId: state?.threadId };
		sessionRef.current = { sessionId: state?.sessionId, threadId: state?.threadId };
	}
	const historyGenerationRef = useRef(0);
	itemsRef.current = items;
	stateRef.current = state;
	queuedMsgsRef.current = queuedMsgs;
	const prevWsRef = useRef<string | null>(null);
	const activeScopeRef = useRef<string>(sessionScopeKey(workspace ?? "", sessionRef.current.sessionId));
	activeScopeRef.current = sessionScopeKey(workspace ?? "", sessionRef.current.sessionId);

	const saveSessionToCache = useCallback((ws: string, sessionId: string | undefined, threadId: string | undefined) => {
		if (!sessionId) return;
		// Never cache an unloaded / mid-load empty view — returning to it later
		// would restore a blank screen instead of fetching persisted history.
		if ((loadingHistoryRef.current || !sessionLoadedRef.current) && itemsRef.current.length === 0) return;
		const key = sessionScopeKey(ws, sessionId);
		const cache = sessionCacheRef.current;
		cache.delete(key);
		cache.set(key, {
			key,
			workspace: ws,
			sessionId,
			threadId,
			items: itemsRef.current,
			pageState: { ...pageStateRef.current },
			seenIds: new Set(seenIdsRef.current),
			activeAssistant: activeAssistantRef.current,
			queuedMsgs: queuedMsgsRef.current,
		});
		while (cache.size > MAX_CACHED_SESSIONS) {
			const oldestKey = cache.keys().next().value;
			if (!oldestKey) break;
			cache.delete(oldestKey);
		}
	}, []);

	const findCachedSession = useCallback((ws: string, sessionId?: string, threadId?: string): SessionCacheEntry | undefined => {
		const cache = sessionCacheRef.current;
		if (sessionId) {
			const exact = cache.get(sessionScopeKey(ws, sessionId));
			if (exact) return exact;
		}
		if (!sessionId && threadId) {
			let match: SessionCacheEntry | undefined;
			for (const entry of cache.values()) {
				if (samePath(entry.workspace, ws) && entry.threadId === threadId) {
					if (match) return undefined; // ambiguous: multiple cached sessions share this thread
					match = entry;
				}
			}
			return match;
		}
		return undefined;
	}, []);

	const deltaBufferRef = useRef<StreamDeltaBuffer<TimelineItem> | null>(null);
	if (!deltaBufferRef.current) {
		deltaBufferRef.current = new StreamDeltaBuffer((scope, update) => {
			if (scope === activeScopeRef.current) {
				setItems(update);
				return;
			}
			const cachedSession = sessionCacheRef.current.get(scope);
			if (cachedSession) {
				cachedSession.items = update(cachedSession.items);
				return;
			}
			if (samePath(scope, prevWsRef.current ?? "")) setItems(update);
			else itemsByWs.current.set(scope, update(itemsByWs.current.get(scope) ?? []));
		});
	}
	useEffect(() => () => deltaBufferRef.current?.clear(), []);

	// Keep latest t in a ref so closures created in effects can read it
	// without re-subscribing on every language change.
	const tRef = useRef(t);
	useEffect(() => { tRef.current = t; }, [t]);

	// Hydrate the pending strip from the sidecar (runtime queue is the source
	// of truth — live events keep it in sync afterwards). Called on history
	// load so a reload/workspace revisit doesn't lose queued messages.
	const refreshQueued = useCallback(async () => {
		const generation = historyGenerationRef.current;
		try {
			const r = await sendCommandAwait<{ entries: Array<{ kind: string; text: string; sourceEventId?: string }> }>({ type: "get_queued_messages" }, 10000);
			if (generation !== historyGenerationRef.current) return;
			const entries = r.data?.entries ?? [];
			setQueuedMsgs(
				entries
					.filter((e) => e.kind === "followUp" && typeof e.sourceEventId === "string")
					.map((e) => ({ id: e.sourceEventId as string, text: e.text })),
			);
		} catch {
			// Older sidecar without the command — leave the strip as-is.
		}
	}, []);

	// --- Session-switch reload (jump/fork from BranchTreeExplorer) ---
	// When the active session changes via SESSION_FORKED or SESSION_JUMPED,
	// the AgentView's current items belong to the OLD session. We clear them
	// and re-fetch get_messages for the NEW active session. Debounced so a
	// fork (which emits both SESSION_CREATED + SESSION_FORKED) only reloads
	// once. A session_split emits SESSION_BOUNDARY_INFERRED instead, handled
	// separately below (a lightweight trim, not a full reload, so an
	// in-flight streaming turn isn't interrupted).
	const sessionSwitchTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
	const reloadForSessionSwitch = useCallback((targetSessionId?: string) => {
		const generation = ++historyGenerationRef.current;
		const ws = workspace ?? "";
		const effectiveSessionId = targetSessionId ?? sessionRef.current.sessionId;
		// Clear only the workspace-level fallback cache (keep per-session cache entries
		// intact so switching back to a still-streaming session restores its live state).
		itemsByWs.current.delete(ws);
		pageStateByWs.current.delete(ws);
		seenIdsByWs.current.delete(ws);
		activeAssistantByWs.current.delete(ws);
		queuedMsgsByWs.current.delete(ws);
		// Reset current state — the new active session's messages will
		// replace whatever we were showing.
		sessionLoadedRef.current = false;
		itemsRef.current = [];
		setItems([]);
		seenIdsRef.current = new Set();
		activeAssistantRef.current = null;
		setQueuedMsgs([]);
		setError("");
		// Re-fetch the new active session's messages.
		setLoadingHistory(true);
		const isCurrent = () => generation === historyGenerationRef.current;
		(async () => {
			try {
				const r = await sendCommandAwait({ type: "get_messages", limit: HISTORY_PAGE_SIZE }, 30000);
				if (!isCurrent()) return;
				const data = (r as unknown as Record<string, unknown>)?.data as Record<string, unknown> | undefined;
				const inflightKey = effectiveSessionId ? `inflight-${ws}-${effectiveSessionId}` : `inflight-${ws}`;
				const history = await adoptHistoryWindow(data, inflightKey, effectiveSessionId);
				if (!isCurrent()) return;
				sessionLoadedRef.current = true;
				itemsRef.current = history;
				setItems(history);
				void refreshQueued();
				onRefreshState?.();
			} catch (e) {
				if (isCurrent()) setError(e instanceof Error ? e.message : String(e));
			} finally {
				if (isCurrent()) setLoadingHistory(false);
			}
		})();
	}, [workspace, onRefreshState, refreshQueued, adoptHistoryWindow]);

	// Save/restore conversation on workspace switch.
	useEffect(() => {
		const prevWs = prevWsRef.current;
		const newWs = workspace ?? "";
		if (prevWs !== newWs) {
			++historyGenerationRef.current;
			if (sessionSwitchTimer.current) clearTimeout(sessionSwitchTimer.current);
			setLoadingHistory(false);
			// Save current conversation under the old workspace (and its session cache).
			if (prevWs !== null) {
				saveSessionToCache(prevWs, sessionRef.current.sessionId, sessionRef.current.threadId);
				itemsByWs.current.set(prevWs, itemsRef.current);
				pageStateByWs.current.set(prevWs, pageStateRef.current);
				seenIdsByWs.current.set(prevWs, seenIdsRef.current);
				activeAssistantByWs.current.set(prevWs, activeAssistantRef.current);
				queuedMsgsByWs.current.set(prevWs, queuedMsgsRef.current);
			}
			// Restore conversation for the new workspace.
			const restoredItems = itemsByWs.current.get(newWs) ?? [];
			pageStateRef.current = pageStateByWs.current.get(newWs) ?? { start: 0, token: "" };
			itemsRef.current = restoredItems;
			sessionLoadedRef.current = restoredItems.length > 0;
			setItems(restoredItems);
			seenIdsRef.current = seenIdsByWs.current.get(newWs) ?? new Set();
			activeAssistantRef.current = activeAssistantByWs.current.get(newWs) ?? null;
			setQueuedMsgs(queuedMsgsByWs.current.get(newWs) ?? []);
			setError("");
			prevWsRef.current = newWs;
		}
	}, [workspace, saveSessionToCache]);

	// Load history from sidecar when sidecar becomes ready or workspace changes.
	// Keyed on switchEpoch (bumped once per completed switch) rather than
	// waitingForWorkspace/sidecarReady: silent gateway reconnects must NOT
	// re-run this — reloading the conversation on every channel drop is the
	// flicker/"session re-initialized" regression. A full crash-restart still
	// re-runs it via the sidecarReady flip.
	useEffect(() => {
		// Don't issue workspace-scoped RPCs while a workspace switch is in
		// flight — the routing target hasn't switched yet and the response
		// would be the previous workspace's data.
		if (!sidecarReady || !workspace || waitingForWorkspace) return;
		// If we already have cached items for this workspace (from a previous
		// visit this session), don't reload — the save/restore mechanism already
		// restored them. Otherwise, fetch from sidecar.
		const cached = itemsByWs.current.get(workspace);
		if (cached && cached.length > 0) return;
		const generation = ++historyGenerationRef.current;
		setLoadingHistory(true);
		let cancelled = false;
		(async () => {
			try {
				const r = await sendCommandAwait({ type: "get_messages", limit: HISTORY_PAGE_SIZE }, 30000);
				if (cancelled || generation !== historyGenerationRef.current) return;
				const data = (r as unknown as Record<string, unknown>)?.data as Record<string, unknown> | undefined;
				const history = await adoptHistoryWindow(data, `inflight-${workspace}`);
				if (cancelled || generation !== historyGenerationRef.current) return;
				sessionLoadedRef.current = true;
				if (!cancelled && history.length > 0) {
					itemsRef.current = history;
					setItems(history);
				}
				if (!cancelled) void refreshQueued();
			} catch {
				// Silently ignore — history will load on next workspace switch.
			} finally {
				if (!cancelled && generation === historyGenerationRef.current) setLoadingHistory(false);
			}
		})();
		return () => { cancelled = true; };
		// eslint-disable-next-line react-hooks/exhaustive-deps -- waitingForWorkspace intentionally gates WITHOUT re-triggering: silent reconnects must not reload history
	}, [sidecarReady, workspace, switchEpoch, refreshQueued]);

	// Infinite-scroll history: scrolling up near the top with earlier pages
	// still unloaded fetches the previous window automatically. The scroll
	// anchor in `pendingScrollAnchorRef` shifts scrollTop down by the prepended
	// height so this naturally re-arms instead of chain-firing. Bottom-follow
	// behavior is owned exclusively by `Conversation`.
	const lastScrollTopRef = useRef(0);
	useEffect(() => {
		const el = scrollRef.current;
		if (!el) return;
		const onScroll = () => {
			const scrollingUp = el.scrollTop < lastScrollTopRef.current - 2;
			if (scrollingUp && el.scrollTop < 200 && pageStateRef.current.start > 0) {
				const now = Date.now();
				if (now - lastAutoLoadAtRef.current > 300) {
					lastAutoLoadAtRef.current = now;
					loadEarlierRef.current();
				}
			}
			lastScrollTopRef.current = el.scrollTop;
		};
		el.addEventListener("scroll", onScroll, { passive: true });
		return () => el.removeEventListener("scroll", onScroll);
	}, []);

	useEffect(() => {
		lastScrollTopRef.current = 0;
	}, [workspace]);

	const handleEvent = useCallback((event: TypedEvent & { _cwd?: string }) => {
		const eventCwd = event._cwd ?? "";
		const currentWs = workspace ?? "";
		const isForCurrent = samePath(eventCwd, currentWs);
		const prevSession = sessionRef.current;
		const transition = isForCurrent ? chatSessionTransition(event, prevSession) : undefined;
		if (transition) {
			sessionRef.current = transition;
			if (transition.preserveHistory && prevSession.sessionId && prevSession.sessionId !== transition.sessionId) {
				// Internal continuation adopted the same visible chat: keep its scope key aligned.
				const oldScope = sessionScopeKey(currentWs, prevSession.sessionId);
				const newScope = sessionScopeKey(currentWs, transition.sessionId);
				deltaBufferRef.current?.flush(oldScope);
				activeScopeRef.current = newScope;
			}
		}
		const activeState = sessionRef.current;
		const payloadSessionId = typeof (event.payload as Record<string, unknown> | undefined)?.sessionId === "string"
			? (event.payload as Record<string, unknown>).sessionId as string
			: undefined;
		const eventSessionId = (event as { session_id?: string }).session_id ?? payloadSessionId;
		const isRenderEvent = CHAT_RENDER_EVENT_TYPES.has(event.type);
		const isScheduledCompletionForCurrent =
			event.type === "SCHEDULED_TASK_COMPLETED" &&
			payloadSessionId === activeState?.sessionId;
		const isScheduledFiredForCurrent =
			event.type === "SCHEDULED_TASK_FIRED" &&
			payloadSessionId === activeState?.sessionId;
		const belongsToCurrentSession =
			!isRenderEvent ||
			isScheduledCompletionForCurrent ||
			isScheduledFiredForCurrent ||
			chatEventMatchesSession(event, activeState);

		// Route events for background sessions in the current workspace into their
		// cached timeline so switching back mid-stream preserves every chunk and tool card.
		let bgSessionEntry: SessionCacheEntry | undefined;
		if (isForCurrent && !belongsToCurrentSession) {
			if (!isRenderEvent) return;
			const eventThreadId = typeof event.thread_id === "string" ? event.thread_id : undefined;
			bgSessionEntry = findCachedSession(currentWs, eventSessionId, eventThreadId);
			if (!bgSessionEntry) return;
		}
		const isVisibleActive = isForCurrent && !bgSessionEntry;

		const seenSet = isVisibleActive
			? seenIdsRef.current
			: bgSessionEntry
				? bgSessionEntry.seenIds
				: (seenIdsByWs.current.get(eventCwd) ?? new Set<string>());
		if (seenSet.has(event.event_id)) return;
		seenSet.add(event.event_id);
		if (!isForCurrent) {
			seenIdsByWs.current.set(eventCwd, seenSet);
		}

		const deltaScope = isVisibleActive
			? activeScopeRef.current
			: bgSessionEntry
				? bgSessionEntry.key
				: eventCwd;

		const getActiveAssistant = (): string | null => {
			if (isVisibleActive) return activeAssistantRef.current;
			if (bgSessionEntry) return bgSessionEntry.activeAssistant;
			return activeAssistantByWs.current.get(eventCwd) ?? null;
		};
		const setActiveAssistant = (id: string | null) => {
			if (isVisibleActive) {
				activeAssistantRef.current = id;
			} else if (bgSessionEntry) {
				bgSessionEntry.activeAssistant = id;
			} else {
				activeAssistantByWs.current.set(eventCwd, id);
			}
		};

		// Streaming-pointer fallback for events that arrive without their
		// AGENT_MESSAGE_START having been seen (the view joined mid-turn:
		// workspace switch, history reload, missed event). Chunks and the
		// end/turn events resolve to the same deterministic id so an
		// in-flight message still renders instead of being dropped.
		const inflightId = bgSessionEntry
			? `inflight-${eventCwd}-${bgSessionEntry.sessionId}`
			: activeState.sessionId && isVisibleActive
				? `inflight-${eventCwd}-${activeState.sessionId}`
				: `inflight-${eventCwd}`;
		const adoptInflightId = (): string => {
			const existing = getActiveAssistant();
			if (existing) return existing;
			setActiveAssistant(inflightId);
			return inflightId;
		};

		const ensureStreamingBubble = (id: string) => {
			updateItems((prev) =>
				prev.some((it) => it.id === id)
					? prev
					: [...prev, { id, role: "assistant", title: tRef.current("common.pizza"), text: "", status: "STREAMING", streaming: true, timestamp: Date.now() }],
			);
		};

		const updateItems = (fn: (prev: TimelineItem[]) => TimelineItem[]) => {
			if (isVisibleActive) {
				sessionLoadedRef.current = true;
				setItems((prev) => {
					const next = fn(prev);
					itemsRef.current = next;
					return next;
				});
			} else if (bgSessionEntry) {
				bgSessionEntry.items = fn(bgSessionEntry.items);
			} else {
				const cached = itemsByWs.current.get(eventCwd) ?? [];
				itemsByWs.current.set(eventCwd, fn(cached));
			}
		};

		const updateQueued = (fn: (prev: QueuedMsg[]) => QueuedMsg[]) => {
			if (isVisibleActive) {
				setQueuedMsgs(fn);
			} else if (bgSessionEntry) {
				bgSessionEntry.queuedMsgs = fn(bgSessionEntry.queuedMsgs);
			} else {
				const cached = queuedMsgsByWs.current.get(eventCwd) ?? [];
				queuedMsgsByWs.current.set(eventCwd, fn(cached));
			}
		};

		// INTENT_TOOL_CALL and TOOL_EXECUTION_START share the same tool_call_id.
		// Upsert so we don't create duplicate cards / clashing React keys.
		const toolCardUpsert = (
			toolCallId: string,
			toolName: string,
			argsStr: string,
			approval?: TimelineItem["pendingApproval"],
		) => {
			updateItems((prev) => {
				const existing = prev.find((it) => it.id === toolCallId);
				if (existing) {
					return prev.map((it) =>
						it.id === toolCallId
							? {
									...it,
									title: toolName,
									toolName,
									toolArgs: argsStr || it.toolArgs,
									...(approval ? { pendingApproval: approval } : {}),
								}
							: it,
					);
				}
				return [
					...prev,
					{
						id: toolCallId,
						role: "tool",
						title: toolName,
						text: "",
						status: approval ? "PENDING" : "RUNNING",
						streaming: !approval,
						toolName,
						toolArgs: argsStr,
						...(!approval ? { toolStartedAt: Date.now() } : {}),
						...(approval ? { pendingApproval: approval } : {}),
					},
				];
			});
		};

		switch (event.type) {
			case "USER_MESSAGE": {
				const text = messageText(event.payload);
				if (isMainGreetingText(text)) break;
				// When a queued follow-up is drained, the reactor emits a real
				// USER_MESSAGE whose caused_by points at the USER_FOLLOWUP_QUEUED
				// event sitting in the pending strip. Remove it from the strip —
				// the message now enters the conversation as a normal bubble.
				const causedBy = typeof event.caused_by === "string" ? event.caused_by : undefined;
				const ts = typeof event.timestamp === "number" ? event.timestamp : undefined;
				if (causedBy) {
					updateQueued((prev) => prev.filter((q) => q.id !== causedBy));
				}
				const item = userTimelineItem(event.event_id, event.payload, text, ts, tRef.current);
				updateItems((prev) => [...prev, item]);
				break;
			}
			case "USER_FOLLOWUP_QUEUED": {
				// A follow-up sent while the agent is running is queued and only
				// delivered (as a real USER_MESSAGE) after the current turn ends.
				// It is NOT part of the conversation yet — show it in the pending
				// strip above the composer where it can still be cancelled. It
				// moves into the timeline when the drained USER_MESSAGE arrives
				// (matched via caused_by above).
				const text = messageText(event.payload);
				const images = messageImages(event.payload);
				updateQueued((prev) => [
					...prev,
					{ id: event.event_id, text, images: images.length > 0 ? images : undefined },
				]);
				break;
			}
			case "USER_FOLLOWUP_DROPPED": {
				// Queue entries were cancelled (per-item) or cleared (bulk) —
				// remove them from the pending strip.
				const dropped = (event.payload as { dropped_event_ids?: unknown })?.dropped_event_ids;
				if (Array.isArray(dropped)) {
					const ids = new Set(dropped.filter((d): d is string => typeof d === "string"));
					if (ids.size > 0) updateQueued((prev) => prev.filter((q) => !ids.has(q.id)));
				}
				break;
			}
			case "AGENT_MESSAGE_START": {
				const id = event.event_id;
				setActiveAssistant(id);
				const ts = typeof event.timestamp === "number" ? event.timestamp : undefined;
				updateItems((prev) => [
					...prev,
					{ id, role: "assistant", title: tRef.current("common.pizza"), text: "", status: "STREAMING", streaming: true, timestamp: ts },
				]);
				break;
			}
			case "AGENT_MESSAGE_CHUNK": {
				const chunk = (event.payload as Record<string, unknown>)?.chunk as Record<string, unknown> | undefined;
				if (!chunk) break;
				// No pointer → we joined mid-message (missed AGENT_MESSAGE_START).
				// Adopt the inflight id so the chunk still renders.
				const currentActive = getActiveAssistant();
				const hadPointer = Boolean(currentActive);
				const id = currentActive ?? adoptInflightId();
				if (!hadPointer) ensureStreamingBubble(id);
				if (chunk.kind === "text_delta" && typeof chunk.delta === "string") {
					deltaBufferRef.current!.queue(deltaScope, id, "text", chunk.delta);
				} else if (chunk.kind === "thinking_delta" && typeof chunk.delta === "string") {
					deltaBufferRef.current!.queue(deltaScope, id, "thinking", chunk.delta);
				}
				break;
			}
			case "AGENT_MESSAGE_END": {
				// Drain and cancel this session's batch before finalizing,
				// including thinking-only or partial error responses.
				deltaBufferRef.current!.flush(deltaScope);
				// Fall back to the inflight id when the matching START wasn't
				// seen, so a message we joined mid-stream still gets finalized.
				const id = getActiveAssistant() ?? adoptInflightId();
				if (id) {
					const payload = event.payload as Record<string, unknown> | undefined;
					const content = payload?.content;
					const text = content ? messageText({ content }) : "";
					const thinking = content ? messageThinking({ content }) : "";
					const images = content ? messageImages({ content }) : [];
					const stopReason = String(payload?.stop_reason ?? "");
					const errorMessage = payload?.error_message
						? String(payload.error_message)
						: "";
					const isError = stopReason === "error" || Boolean(errorMessage);
					const fallbackText = isError && !text
					? errorMessage || tRef.current("agent.agentError", { reason: stopReason || "no response" })
						: text;
					updateItems((prev) =>
						prev.map((it) =>
							it.id === id
								? {
										...it,
										...(fallbackText ? { text: fallbackText } : {}),
										...(thinking ? { thinking } : {}),
										...(images.length > 0 ? { images } : {}),
										status: isError ? "ERROR" : "DONE",
										streaming: false,
										isError: isError || undefined,
									}
								: it,
						),
					);
					if (isVisibleActive && isError && errorMessage) {
						setError(errorMessage);
					}
				}
				break;
			}
				case "SCHEDULED_TASK_FIRED": {
					// Render a non-intrusive system notice in the timeline so the user
					// can see "your scheduled task just fired" inline. The follow-up
					// USER_MESSAGE will arrive as a regular event right after.
					if (!isVisibleActive) break;
					const payload = event.payload as Record<string, unknown> | undefined;
					const taskId = (payload?.taskId as string) ?? "";
					const firedAt = typeof payload?.at === "number" ? (payload.at as number) : Date.now();
					updateItems((prev) => [
						...prev,
						{
							id: event.event_id,
							role: "system",
							title: tRef.current("schedule.triggeredNotice", { name: taskId }),
							text: "",
							status: "",
							timestamp: firedAt,
						},
					]);
					break;
				}
				case "SCHEDULED_TASK_COMPLETED": {
					if (isScheduledCompletionForCurrent) {
						reloadForSessionSwitch();
					}
					break;
				}
				case "AGENT_TURN_COMPLETED": {
				deltaBufferRef.current!.flush(deltaScope);
				// Adopt the inflight id if the START wasn't seen, so the
				// turn-end also finalizes a message we joined mid-stream.
				const id = getActiveAssistant() ?? adoptInflightId();
				const payload = event.payload as Record<string, unknown> | undefined;
				const reason = String(payload?.reason ?? "");
				const errorMessage = payload?.error_message
					? String(payload.error_message)
					: "";
				const isError = reason === "error" || Boolean(errorMessage);
				if (id) {
					updateItems((prev) =>
						prev.map((it) => {
							if (it.id === id) {
								return {
									...it,
									status: isError ? "ERROR" : "DONE",
									streaming: false,
									isError: isError || undefined,
								};
							}
							// A tool card still RUNNING when the turn ends never got
							// its TOOL_EXECUTION_END (aborted mid-exec, gateway stop,
							// missed event). Settle it so the card doesn't spin
							// forever; freeze the elapsed timer at turn end.
							if (it.role === "tool" && it.streaming && !it.toolResult) {
								return {
									...it,
									status: "INTERRUPTED",
									streaming: false,
									toolDurationMs:
										it.toolDurationMs ??
										(it.toolStartedAt !== undefined ? Date.now() - it.toolStartedAt : undefined),
								};
							}
							return it;
						}),
					);
					setActiveAssistant(null);
				}
				if (isVisibleActive && isError && errorMessage) {
					setError(errorMessage);
				}
				break;
			}
			case "INTENT_TOOL_CALL": {
				const payload = event.payload as Record<string, unknown>;
				const toolCallId = payload.tool_call_id as string;
				const toolName = payload.tool_name as string;
				const args = (payload.arguments as Record<string, unknown> | undefined) ?? {};
				const argsStr = JSON.stringify(args, null, 2);
				const classification = payload.classification as Record<string, unknown> | undefined;
				// When safe mode is on, risky tool calls require explicit approval
				// before they execute. Render the approval inline on the tool card
				// (only for the active workspace; background ones just block).
				const requiresApproval = payload.requires_approval === true && isForCurrent;
				const approval = requiresApproval
					? {
							intentEventId: event.event_id,
							risk: classification?.risk as string | undefined,
							category: classification?.category as string | undefined,
							description: classification?.description as string | undefined,
							affectedFiles: classification?.affected_files as string[] | undefined,
							status: "pending" as const,
						}
					: undefined;
				toolCardUpsert(toolCallId, toolName, argsStr, approval);
				break;
			}
			case "TOOL_EXECUTION_START": {
				const payload = event.payload as Record<string, unknown>;
				const toolCallId = payload.tool_call_id as string;
				// The store timestamp is the real start instant — accurate even
				// when replaying history (Date.now() would say "just now").
				const startedAt = typeof event.timestamp === "number" ? event.timestamp : Date.now();
				// Execution started -> the tool was approved (or did not need approval).
				// Transition the card out of pending-approval into running.
				updateItems((prev) =>
					prev.map((it) =>
						it.id === toolCallId && it.role === "tool"
							? { ...it, pendingApproval: undefined, status: "RUNNING", streaming: true, toolStartedAt: startedAt }
							: it,
					),
				);
				toolCardUpsert(
					toolCallId,
					payload.tool_name as string,
					payload.arguments ? JSON.stringify(payload.arguments, null, 2) : "",
				);
				break;
			}
			case "TOOL_EXECUTION_UPDATE": {
				const payload = event.payload as Record<string, unknown>;
				const toolCallId = payload.tool_call_id as string;
				const update = payload.update as string | undefined;
				if (update) {
					updateItems((prev) =>
						prev.map((it) =>
							it.id === toolCallId && it.role === "tool"
								? { ...it, toolResult: (it.toolResult ?? "") + update }
								: it,
						),
					);
				}
				break;
			}
			case "TOOL_EXECUTION_END": {
				const payload = event.payload as Record<string, unknown>;
				const toolCallId = payload.tool_call_id as string;
				const result = payload.result as Array<Record<string, unknown>> | undefined;
				// Image blocks are rendered as thumbnails (toolImages), never
				// serialized into the text — a raw base64 dump would flood the card.
				const resultText = result
					? result
							.map((r) =>
								r.type === "text"
									? String(r.text ?? "")
									: r.type === "image"
										? `[image ${String(r.mime_type ?? r.mimeType ?? "image/png")}]`
										: "",
							)
							.filter(Boolean)
							.join("\n")
					: "";
				const resultImages = result ? result.flatMap((r) => (r.type === "image" ? messageImages({ content: [r] }) : [])) : [];
				const isError = payload.is_error === true;
				const durationMs = typeof payload.duration_ms === "number" ? payload.duration_ms : undefined;
				const fileChanges = fileChangesFromToolEnd(payload);
				updateItems((prev) =>
					prev.map((it) =>
						it.id === toolCallId && it.role === "tool"
							? {
									...it,
									...(durationMs !== undefined ? { toolDurationMs: durationMs } : {}),
									status: isError ? "ERROR" : "DONE",
									streaming: false,
									toolResult: resultText || it.toolResult,
									codeCalls: codeCalls(payload.details),
									...(resultImages.length > 0 ? { toolImages: resultImages } : {}),
									...(fileChanges.length > 0
										? { fileChanges: mergeFileChanges(it.fileChanges, fileChanges) }
										: {}),
									isError,
								}
							: it,
					),
				);
				break;
			}
			case "FILE_MUTATION_APPLIED": {
				const change = fileChangeFromMutationEvent(event.payload);
				if (change) updateItems((prev) => attachFileChanges(prev, [change]));
				break;
			}
			case "COMPACTION_START": {
				// In-flight chip: replaced by the END/ABORTED notice below.
				if (!isForCurrent) break;
				updateItems((prev) => [
					...prev.filter((item) => item.id !== "__compacting"),
					{
						id: "__compacting",
						role: "system",
						title: tRef.current("slash.compacting"),
						text: "",
						status: "",
						timestamp: (event as { timestamp?: number }).timestamp ?? Date.now(),
					},
				]);
				break;
			}
			case "COMPACTION_END": {
				if (!isForCurrent) break;
				const payload = event.payload as {
					mode?: string;
					summary?: string;
					masked_count?: number;
					tokens_before?: number;
					tokens_after?: number;
				};
				const fmt = (n?: number): string => (n === undefined ? "?" : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : `${n}`);
				const title =
					payload.mode === "mask"
						? tRef.current("slash.compactMasked", { count: payload.masked_count ?? 0 })
						: tRef.current("slash.compactDone", {
								before: fmt(payload.tokens_before),
								after: fmt(payload.tokens_after),
							});
				updateItems((prev) => [
					...prev.filter((item) => item.id !== "__compacting"),
					{
						id: event.event_id,
						role: "system",
						title,
						text: "",
						status: "",
						timestamp: (event as { timestamp?: number }).timestamp ?? Date.now(),
					},
				]);
				break;
			}
			case "COMPACTION_ABORTED": {
				if (!isForCurrent) break;
				const payload = event.payload as { message?: string; reason?: string };
				updateItems((prev) => [
					...prev.filter((item) => item.id !== "__compacting"),
					{
						id: event.event_id,
						role: "system",
						title: tRef.current("slash.compactAborted", {
							message: payload.message ?? payload.reason ?? "",
						}),
						text: "",
						status: "",
						timestamp: (event as { timestamp?: number }).timestamp ?? Date.now(),
					},
				]);
				break;
			}
			case "SESSION_BOUNDARY_INFERRED": {
				// A session_split created a new active session mid-turn. The new
				// session's start boundary is the most recent USER_MESSAGE, so
				// trim items to keep only that message onward. This refreshes the
				// header title (first user message) to reflect the new session
				// WITHOUT a full reload (which would clear the streaming pointer
				// and drop in-flight assistant chunks). Any assistant item after
				// the boundary is preserved so streaming continues uninterrupted.
				if (!isForCurrent) break;
				updateItems((prev) => {
					let idx = -1;
					for (let i = prev.length - 1; i >= 0; i--) {
						if (prev[i].role === "user" && prev[i].text.trim()) { idx = i; break; }
					}
					if (idx <= 0) return prev; // nothing to trim
					return prev.slice(idx);
				});
				break;
			}
			case "SESSION_CREATED":
			case "SESSION_FORKED":
			case "SESSION_JUMPED": {
				if (!transition || transition.preserveHistory) break;
				if (!isForCurrent) break;
				// Preserve the outgoing session's live items/streaming state in the
				// session cache before switching so background chunks keep updating it
				// and returning to it is instantaneous with zero lost tokens.
				if (prevSession.sessionId && prevSession.sessionId !== transition.sessionId) {
					const oldScope = sessionScopeKey(currentWs, prevSession.sessionId);
					saveSessionToCache(currentWs, prevSession.sessionId, prevSession.threadId);
					activeScopeRef.current = sessionScopeKey(currentWs, transition.sessionId);
					deltaBufferRef.current?.flush(oldScope);
				} else {
					activeScopeRef.current = sessionScopeKey(currentWs, transition.sessionId);
				}

				// Fast path 1: returning to a populated session already in our live cache (e.g.
				// switching back to an in-flight streaming session or recent chat).
				const nextKey = sessionScopeKey(currentWs, transition.sessionId);
				const cachedTarget = event.type === "SESSION_JUMPED" ? sessionCacheRef.current.get(nextKey) : undefined;
				if (cachedTarget && cachedTarget.items.length > 0) {
					++historyGenerationRef.current;
					if (sessionSwitchTimer.current) {
						clearTimeout(sessionSwitchTimer.current);
						sessionSwitchTimer.current = null;
					}
					// Refresh LRU recency.
					sessionCacheRef.current.delete(nextKey);
					sessionCacheRef.current.set(nextKey, cachedTarget);
					pageStateRef.current = { ...cachedTarget.pageState };
					seenIdsRef.current = cachedTarget.seenIds;
					activeAssistantRef.current = cachedTarget.activeAssistant;
					sessionLoadedRef.current = true;
					itemsRef.current = cachedTarget.items;
					setItems(cachedTarget.items);
					setQueuedMsgs(cachedTarget.queuedMsgs);
					setError("");
					setLoadingHistory(false);
					void refreshQueued();
					onRefreshState?.();
					break;
				}

				// Fast path 2: brand-new empty session (`new_session`) — show empty
				// state immediately with zero loading flash.
				const p = event.payload as { created_by?: string; parent_session_id?: string; source_ref?: unknown } | undefined;
				if (event.type === "SESSION_CREATED" && p?.created_by === "user_explicit" && !p.parent_session_id && !p.source_ref) {
					++historyGenerationRef.current;
					if (sessionSwitchTimer.current) {
						clearTimeout(sessionSwitchTimer.current);
						sessionSwitchTimer.current = null;
					}
					pageStateRef.current = { start: 0, token: "" };
					seenIdsRef.current = new Set();
					activeAssistantRef.current = null;
					sessionLoadedRef.current = true;
					itemsRef.current = [];
					setItems([]);
					setQueuedMsgs([]);
					setError("");
					setLoadingHistory(false);
					onRefreshState?.();
					break;
				}

				// Uncached session switch or fork: coalesce rapid SESSION_CREATED +
				// SESSION_FORKED pairs briefly, then load history from the backend.
				++historyGenerationRef.current;
				setLoadingHistory(true);
				if (sessionSwitchTimer.current) clearTimeout(sessionSwitchTimer.current);
				const targetSid = transition.sessionId;
				sessionSwitchTimer.current = setTimeout(() => {
					sessionSwitchTimer.current = null;
					reloadForSessionSwitch(targetSid);
				}, 30);
				break;
			}
			default:
				break;
		}
	}, [workspace, reloadForSessionSwitch, saveSessionToCache, findCachedSession, refreshQueued, onRefreshState]);

	useEffect(() => {
		if (!sidecarReady) return;
		let cancelled = false;
		const unlisteners: Array<() => void> = [];
		(async () => {
			const un1 = await subscribeEvents((event) => handleEvent(event as TypedEvent));
			if (cancelled) { un1(); return; }
			unlisteners.push(un1);
			const un2 = await subscribeSidecarExit((code) => {
				if (code !== null) {
					setError(tRef.current("agent.sidecarExited", { code }));
				}
			});
			if (cancelled) { un2(); return; }
			unlisteners.push(un2);
		})();
		return () => {
			cancelled = true;
			unlisteners.forEach((fn) => fn());
		};
	}, [sidecarReady, handleEvent]);

	// Safety net: a streaming bubble can outlive its turn when the finalizing
	// events never arrive — e.g. the gateway crashed mid-stream, the agent
	// aborted the turn during shutdown, and the completion events were emitted
	// while this window's channel was down (silent reconnects re-fetch state
	// but do not replay missed events). Once the sidecar reports idle, settle
	// every streaming item: drop an empty spinner bubble, finalize one that
	// already accumulated text, and interrupt tool cards that never got their
	// TOOL_EXECUTION_END. Mirrors the AGENT_TURN_COMPLETED settling logic.
	useEffect(() => {
		if (!state || state.isStreaming) return;
		// Grace period before settling: a freshly started turn can briefly
		// race a stale get_state snapshot (taken before AGENT_TURN_START).
		// The turn-start event triggers a fresh fetchState well within this
		// window, so a still-idle state after the delay is trustworthy. In the
		// missed-events case the bubbles were already stuck, so the delay is
		// invisible to the user.
		const timer = setTimeout(() => {
			deltaBufferRef.current?.flush(activeScopeRef.current);
			setItems((prev) => {
				let changed = false;
				const next = prev
					.map((it) => {
						if (!it.streaming) return it;
						if (it.role === "assistant") {
							changed = true;
							return !it.text && !it.thinking ? null : { ...it, status: "DONE", streaming: false };
						}
						if (it.role === "tool" && !it.toolResult && !it.pendingApproval) {
							changed = true;
							return {
								...it,
								status: "INTERRUPTED",
								streaming: false,
								toolDurationMs:
									it.toolDurationMs ??
									(it.toolStartedAt !== undefined ? Date.now() - it.toolStartedAt : undefined),
							};
						}
						return it;
					})
					.filter((it): it is TimelineItem => it !== null);
				return changed ? next : prev;
			});
			activeAssistantRef.current = null;
		}, 1500);
		return () => clearTimeout(timer);
	}, [state]);

	// Cancel any pending session-switch reload on unmount.
	useEffect(() => {
		const requestGeneration = historyGenerationRef;
		return () => {
			++requestGeneration.current;
			if (sessionSwitchTimer.current) clearTimeout(sessionSwitchTimer.current);
		};
	}, []);

	const handleSend = useCallback(
		(message: string, images?: ComposerImage[], files?: LoadedFileAttachment[]) => {
			setError("");
			const payloadImages = images?.map((img) => ({ data: img.data, mimeType: img.mimeType }));
			// prompt/follow_up responses only arrive after the entire agent turn
			// completes (incl. all tool calls). All streaming content arrives via
			// the event subscription independently, so we fire-and-forget the command
			// and only catch immediate send errors (e.g. sidecar not running).
			try {
				const payloadFiles = files?.map((f) => ({
					absolutePath: f.absolutePath,
					mimeType: f.mimeType,
					name: f.name,
					size: f.size,
				}));
				const cmd = state?.isStreaming
					? { type: "follow_up", message, images: payloadImages, files: payloadFiles }
					: { type: "prompt", message, images: payloadImages, files: payloadFiles };
				sendCommandRaw(cmd).catch((e) => {
					setError(e instanceof Error ? e.message : String(e));
				});
			} catch (e) {
				setError(e instanceof Error ? e.message : String(e));
			}
		},
		[state?.isStreaming],
	);

	const handleSteerQueued = useCallback(async (id: string) => {
		// Optimistic removal from the strip — on success the content re-enters
		// the flow as a steer (interrupts the turn, delivered right after it
		// settles, rendered as a normal user bubble by its USER_MESSAGE).
		setQueuedMsgs((prev) => prev.filter((q) => q.id !== id));
		try {
			const r = await sendCommandAwait<{ promoted: boolean }>({ type: "steer_queued_message", sourceEventId: id }, 10000);
			if (!r.data?.promoted) void refreshQueued();
		} catch {
			void refreshQueued();
		}
	}, [refreshQueued]);

	const handleCancelQueued = useCallback(async (id: string) => {
		// Optimistic removal — the USER_FOLLOWUP_DROPPED event confirms it, and
		// refreshQueued() re-syncs on any mismatch (e.g. the entry was already
		// drained into the turn before the cancel reached the agent).
		setQueuedMsgs((prev) => prev.filter((q) => q.id !== id));
		try {
			const r = await sendCommandAwait<{ removed: boolean }>({ type: "cancel_queued_message", sourceEventId: id }, 10000);
			if (!r.data?.removed) void refreshQueued();
		} catch {
			void refreshQueued();
		}
	}, [refreshQueued]);

	const handleAbort = useCallback(async () => {
		try {
			await sendCommandAwait({ type: "abort" }, 5000);
			// Abort may not always emit AGENT_TURN_COMPLETED, so proactively
			// refresh state to update isStreaming and flip the button back.
			void sendCommandAwait<RpcSessionState>({ type: "get_state" })
				.then((_r) => {
					// setState lives in App.tsx — we can't call it directly, but
					// the App-level event listener will also catch any turn-completed
					// event. As a fallback, mark the active assistant item as done.
					deltaBufferRef.current?.flush(activeScopeRef.current);
					setItems((prev) =>
						prev.map((it) =>
							it.role === "assistant" && it.streaming
								? { ...it, status: "DONE", streaming: false }
								: it,
						),
					);
				})
				.catch(() => {});
		} catch (e) {
			setError(e instanceof Error ? e.message : String(e));
		}
	}, []);

	// Resolve an inline tool-call approval (approve/reject). Optimistically
	// updates the card, then fires the RPC; reverts on failure.
	const handleResolveApproval = useCallback(
		(intentEventId: string, toolCallId: string, approved: boolean) => {
			setItems((prev) =>
				prev.map((it) =>
					it.id === toolCallId && it.pendingApproval
						? {
								...it,
								pendingApproval: { ...it.pendingApproval, status: approved ? "approved" : "rejected" },
								status: approved ? it.status : "REJECTED",
								streaming: approved ? it.streaming : false,
							}
						: it,
				),
			);
			(async () => {
				try {
					if (approved) {
						await approveToolCall(intentEventId);
					} else {
						await rejectToolCall(intentEventId);
					}
				} catch (e) {
					// Revert the optimistic update on failure.
					setItems((prev) =>
						prev.map((it) =>
							it.id === toolCallId && it.pendingApproval
								? { ...it, pendingApproval: { ...it.pendingApproval, status: "pending" }, status: "PENDING", streaming: false }
								: it,
						),
					);
					setError(e instanceof Error ? e.message : String(e));
				}
			})();
		},
		[],
	);

	// --- Chat search (⌘/Ctrl+F) ---
	const [searchOpen, setSearchOpen] = useState(false);
	const [searchQuery, setSearchQuery] = useState("");
	const [matchIndex, setMatchIndex] = useState(0);
	// Incremented to imperatively (re)focus the search input — bumped on every
	// ⌘/Ctrl+F and on open via the header button so the bar re-selects its text
	// even when it was already open.
	const [focusSignal, setFocusSignal] = useState(0);
	const trimmedQuery = searchQuery.trim();

	// Ordered list of item ids that contain the current query.
	const matchIds = useMemo(() => {
		if (!searchOpen || !trimmedQuery) return [];
		return items.filter((it) => itemMatchesQuery(it, trimmedQuery)).map((it) => it.id);
	}, [items, searchOpen, trimmedQuery]);

	// Keep matchIndex in range when the match list shrinks (typing narrows
	// results). Clamp to 0 rather than the last valid index so the highlight
	// always lands on a real match.
	useEffect(() => {
		if (matchIndex > 0 && matchIndex >= matchIds.length) {
			setMatchIndex(0);
		}
	}, [matchIndex, matchIds.length]);

	const activeMatchId = matchIds.length > 0 ? matchIds[Math.min(matchIndex, matchIds.length - 1)] : null;
	const goNextMatch = useCallback(() => {
		setMatchIndex((i) => (matchIds.length ? (i + 1) % matchIds.length : 0));
	}, [matchIds.length]);
	const goPrevMatch = useCallback(() => {
		setMatchIndex((i) => (matchIds.length ? (i - 1 + matchIds.length) % matchIds.length : 0));
	}, [matchIds.length]);

	// Global shortcut: ⌘/Ctrl+F opens (or re-focuses) the search bar and
	// prevents the browser/webview native find bar. The bar is never toggled
	// closed by the shortcut (matches editors/browsers); use Escape or the
	// header button to dismiss. Escape is only handled here while open so we
	// never swallow it from other controls.
	useEffect(() => {
		const onKey = (e: KeyboardEvent) => {
			const mod = e.metaKey || e.ctrlKey;
			if (mod && (e.key === "f" || e.key === "F")) {
				e.preventDefault();
				setSearchOpen(true);
				setFocusSignal((s) => s + 1);
			} else if (e.key === "Escape" && searchOpen) {
				setSearchOpen(false);
			}
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [searchOpen]);

	// Only pass a query to the conversation while the bar is open; this also
	// clears highlights the instant the bar is dismissed.
	const activeQuery = searchOpen ? trimmedQuery : "";

	const isRunning = state?.isStreaming ?? false;

	// Session title comes from the backend (get_state.sessionTitle): the same
	// stable event-log derivation the history sidebar uses. Deriving it here
	// from the first loaded chat item diverged in the wild — items shift with
	// compaction, session trims and workspace-switch caching, so the header
	// and sidebar ended up showing different titles for one session.
	// Fall back to the first chat item only for older backends without the field.
	const rawBackendTitle = (state?.sessionTitle ?? "").trim();
	const backendTitle = rawBackendTitle.startsWith("<message ") ? "" : rawBackendTitle;
	const firstUser = items.find((it) => it.role === "user" && it.text.trim());
	const firstUserText = (firstUser?.agentMessage?.body ?? firstUser?.text ?? "").trim();
	const fallbackTitle = firstUserText
		? (firstUserText.length > 60 ? firstUserText.slice(0, 60).trimEnd() + "…" : firstUserText)
		: "";
	const sessionTitle = backendTitle
		? (backendTitle.length > 60 ? backendTitle.slice(0, 60).trimEnd() + "…" : backendTitle)
		: fallbackTitle;
	// Clicking the title copies it; the tooltip swaps to a "copied" hint briefly.
	const [titleCopied, setTitleCopied] = useState(false);
	const titleCopyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	useEffect(() => () => {
		if (titleCopyTimerRef.current) clearTimeout(titleCopyTimerRef.current);
	}, []);
	const copyTitle = useCallback(() => {
		if (!sessionTitle) return;
		void navigator.clipboard.writeText(sessionTitle);
		setTitleCopied(true);
		if (titleCopyTimerRef.current) clearTimeout(titleCopyTimerRef.current);
		titleCopyTimerRef.current = setTimeout(() => setTitleCopied(false), 1500);
	}, [sessionTitle]);

	// Fade only content passing above the viewport. At the beginning of history,
	// keep the first message fully readable. No React renders on scroll.
	useEffect(() => {
		const element = scrollRef.current;
		if (!element) return;
		let frame = 0;
		const update = () => {
			cancelAnimationFrame(frame);
			frame = requestAnimationFrame(() => {
				element.style.setProperty("--chat-top-fade", `${Math.min(isMainAgent ? 40 : 24, Math.max(0, element.scrollTop))}px`);
			});
		};
		const observer = new ResizeObserver(update);
		observer.observe(element);
		element.addEventListener("scroll", update, { passive: true });
		update();
		return () => { cancelAnimationFrame(frame); observer.disconnect(); element.removeEventListener("scroll", update); };
	}, [isMainAgent, workspace, items.length]);

	// Empty-state greeting — one of the readyPrompts strings, re-rolled each
	// time the conversation becomes empty (mount counts via the ref seed).
	const [greetingIdx, setGreetingIdx] = useState(() => Math.floor(Math.random() * 10));
	const emptyRef = useRef(true);
	useEffect(() => {
		const empty = items.length === 0;
		if (empty && !emptyRef.current) setGreetingIdx(Math.floor(Math.random() * 10));
		emptyRef.current = empty;
	}, [items.length]);
	const readyPrompts = t("agent.readyPrompts", { returnObjects: true }) as unknown;
	const greeting =
		Array.isArray(readyPrompts) && typeof readyPrompts[greetingIdx] === "string"
			? (readyPrompts[greetingIdx] as string)
			: t("agent.readyPrompt");
	const remoteProviderMissing =
		isRemoteWorkspaceKey(workspace) && state !== null && state.model === undefined;

	// First-run greeting: whenever the main agent is idle, ask the backend
	// whether the agent should open with a hello and guided choice cards. The
	// backend decides — only after SOUL.md was (re)created from the template
	// (first run, or the user deleted it), with a model and _interact ready.
	// Fresh session state (incl. silent sidecar reconnects) and window focus
	// re-check, so deleting SOUL.md while the app is open works. Throttled:
	// state frames can arrive in bursts.
	const greetInFlightRef = useRef(false);
	const greetCheckedAtRef = useRef(0);
	const [greetingStarted, setGreetingStarted] = useState(false);
	const canGreet =
		isMainAgent && sidecarReady && !waitingForWorkspace && !loadingHistory && !!state?.sessionId &&
		!!state.capabilities?.interactions && !!state.model && !state.isStreaming;
	const tryGreet = useCallback(() => {
		if (greetInFlightRef.current || stateRef.current?.isStreaming || Date.now() - greetCheckedAtRef.current < 3000) return;
		greetInFlightRef.current = true;
		greetCheckedAtRef.current = Date.now();
		void sendCommandAwait<MainGreetResult>({ type: "main_greet", locale: i18n.language }, 10000)
			.then((r) => { if (r.data?.started) setGreetingStarted(true); })
			.catch(() => { /* Older sidecar or not eligible — keep the normal empty state. */ })
			.finally(() => { greetInFlightRef.current = false; });
	}, [i18n.language]);
	useEffect(() => {
		if (canGreet) tryGreet();
	}, [canGreet, state, tryGreet]);
	useEffect(() => {
		if (!canGreet) return;
		window.addEventListener("focus", tryGreet);
		return () => window.removeEventListener("focus", tryGreet);
	}, [canGreet, tryGreet]);
	const greetingInFlight = isMainAgent && greetingStarted && items.length === 0 && !error;

	return (
		<div
			className="relative flex h-full flex-col"
			onDragEnter={handleWorkspaceFileDragEnter}
			onDragOver={handleWorkspaceFileDragOver}
			onDragLeave={handleWorkspaceFileDragLeave}
			onDrop={handleWorkspaceFileDrop}
		>
			{fileDropActive && (
				<div className="pointer-events-none absolute inset-2 z-30 flex items-center justify-center rounded-2xl border-2 border-dashed border-accent bg-accent/10 backdrop-blur-[2px]">
					<div className="flex max-w-md items-center gap-2 rounded-full border border-accent/40 bg-surface px-4 py-2 text-xs font-medium text-accent shadow-lg">
						<AtSign className="h-3.5 w-3.5 shrink-0" />
						<span className="truncate">
							{fileDropLabel
								? t("composer.dropFileRefNamed", { path: fileDropLabel })
								: t("composer.dropFileRef")}
						</span>
					</div>
				</div>
			)}
			<div
				data-tauri-drag-region="deep"
				className={cn(
					"relative flex h-11 shrink-0 items-center transition-[padding] duration-150",
					isMainAgent
						? "pr-20"
						: "pr-[120px] bg-surface/80 backdrop-blur after:pointer-events-none after:absolute after:inset-x-4 after:bottom-0 after:h-px after:bg-border/50",
					sidebarCollapsed ? "pl-[120px]" : "pl-6",
				)}
			>
				{/* Title: capped at 2/5 of the bar so a long first message never
				    crowds it; hover raises it (shadow) and shows the full text; a
				    click copies it. Kept as a plain span — a button would mark the
				    area non-draggable in Tauri's drag-region handling, so a span lets
				    the title stay both clickable and draggable. */}
				{!isMainAgent && sessionTitle ? (
					<Tooltip label={titleCopied ? t("common.copied") : sessionTitle} align="start" className="min-w-0 max-w-[40%]">
						<span
							onClick={copyTitle}
							className="block min-w-0 max-w-full cursor-pointer truncate rounded-md px-1.5 py-0.5 text-sm font-medium text-fg transition-all hover:bg-surface-2 hover:shadow-md"
						>
							{sessionTitle}
						</span>
					</Tooltip>
				) : (
					<span className="min-w-0 flex-1" />
				)}
				{!isMainAgent && (
					<button
						type="button"
						onClick={() => setSearchOpen((o) => { if (!o) setFocusSignal((s) => s + 1); return !o; })}
						title={t("search.toggleHint")}
						aria-label={t("search.toggleHint")}
						aria-pressed={searchOpen}
						className={cn(
							"absolute right-[84px] top-2 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg transition-colors hover:bg-surface-2",
							searchOpen ? "text-accent" : "text-muted/60 hover:text-muted",
						)}
					>
						{searchOpen ? <X className="h-4 w-4" /> : <Search className="h-4 w-4" />}
					</button>
				)}
				{searchOpen && (
					<ChatSearch
						query={searchQuery}
						onQueryChange={(q) => { setSearchQuery(q); setMatchIndex(0); }}
						matchIndex={matchIds.length > 0 ? Math.min(matchIndex, matchIds.length - 1) : 0}
						matchCount={matchIds.length}
						onPrev={goPrevMatch}
						onNext={goNextMatch}
						onClose={() => setSearchOpen(false)}
						focusSignal={focusSignal}
					/>
				)}
			</div>
			{returnWorkspace && onReturnWorkspace && (
				<div className="shrink-0 border-b border-border/60 bg-surface/60 px-4 py-1.5">
					<div className="mx-auto flex max-w-3xl items-center justify-between gap-2 text-xs">
						<div className="flex min-w-0 items-center gap-2">
							<button
								type="button"
								onClick={onReturnWorkspace}
								className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 font-medium text-accent transition-colors hover:bg-accent/10"
							>
								<ArrowLeft className="h-3.5 w-3.5" />
								<span>{t("mainAgent.delegationReturnTo", { name: returnWorkspace.label })}</span>
							</button>
							<span className="truncate text-[11px] text-muted">
								· {t("mainAgent.delegationViewingHint")}
							</span>
						</div>
						{onDismissReturn && (
							<button
								type="button"
								onClick={onDismissReturn}
								className="rounded p-0.5 text-muted transition-colors hover:bg-surface-2 hover:text-fg"
								aria-label={t("common.dismiss")}
								title={t("common.dismiss")}
							>
								<X className="h-3.5 w-3.5" />
							</button>
						)}
					</div>
				</div>
			)}
			<ActiveDelegationsBar workspace={workspace} isMainAgent={isMainAgent} />
			{remoteProviderMissing && (
				<div className="border-b border-warning/30 bg-warning/10 px-6 py-2 text-xs leading-relaxed text-warning">
					{t("agent.remoteProviderMissing")}
				</div>
			)}
			<div ref={scrollRef} data-chat-scroll className="chat-scroll-fade scrollbar-hide min-h-0 flex-1 overflow-y-auto">
				{timeline.length === 0 ? (
					<div className="flex min-h-[calc(100vh-200px)] items-center justify-center">
						{loadingHistory || waitingForWorkspace || greetingInFlight ? (
							<div className="flex flex-col items-center gap-3">
								<Spinner />
								<p className="text-xs text-muted">
									{t(
										waitingForWorkspace
											? "common.switchingWorkspace"
											: greetingInFlight
												? "agent.mainGreeting"
												: "common.loadingHistory",
									)}
								</p>
							</div>
						) : (
							<EmptyState
								title={
									sidecarReady
										? greeting
										: sidecarExitCode !== null
											? t("agent.sidecarExited", { code: sidecarExitCode })
											: t("common.starting")
								}
							/>
						)}
					</div>
				) : (
				<>
				{loadingEarlier && (
					<div className="chat-column flex justify-center pb-1 pt-2" role="status">
						<span className="inline-flex items-center gap-1.5 px-3 py-1 text-[11px] text-muted">
							<Spinner />{t("conversation.loadingEarlier")}
						</span>
					</div>
				)}
				<Conversation
					items={timeline}
					interactions={interactions.records}
					onInteractionResponse={interactions.respond}
					sidecarReady={sidecarReady}
					sidecarExitCode={sidecarExitCode}
					isStreaming={isRunning}
					onResolveApproval={handleResolveApproval}
					searchQuery={activeQuery}
					activeMatchId={activeMatchId}
					workspace={workspace}
				/>
				</>
				)}
			</div>
			{error && (
				<div className="chat-column pb-2">
					<div className="relative select-text rounded-md border border-danger/30 bg-danger/5 px-4 py-2 pr-10 text-sm text-danger">
						{error.split("\n").map((line, i) => (
							<div key={i} className={i === 0 ? "" : "mt-0.5 text-xs opacity-70"}>
								{line}
							</div>
						))}
						<button
							type="button"
							onClick={() => setError("")}
							className="absolute right-1.5 top-1.5 rounded p-1 text-danger/60 transition-colors hover:bg-danger/10 hover:text-danger"
							aria-label={t("common.dismiss")}
							title={t("common.dismiss")}
						>
							<X size={14} />
						</button>
					</div>
				</div>
			)}
			{queuedMsgs.length > 0 && (
				<div className="chat-column pb-1.5">
					<div className="flex flex-col gap-1">
						{queuedMsgs.map((q) => (
							<div
								key={q.id}
								className="group flex items-center gap-2 rounded-md border border-border/60 bg-surface-2/60 px-3 py-1.5"
							>
								<span className="shrink-0 rounded-md bg-surface-2 px-1.5 py-0.5 text-[10px] font-medium text-muted">
									{t("conversation.queued")}
								</span>
								<span className="min-w-0 flex-1 select-text truncate text-sm text-muted" title={q.text}>
									{q.text}
								</span>
								<Tooltip label={t("conversation.steerQueued")}>
									<button
										type="button"
										onClick={() => handleSteerQueued(q.id)}
										className="shrink-0 rounded p-0.5 text-muted opacity-60 transition-opacity hover:bg-surface-2 hover:text-accent group-hover:opacity-100"
										aria-label={t("conversation.steerQueued")}
									>
										<ArrowUp size={14} />
									</button>
								</Tooltip>
								<Tooltip label={t("conversation.cancelQueued")}>
									<button
										type="button"
										onClick={() => handleCancelQueued(q.id)}
										className="shrink-0 rounded p-0.5 text-muted opacity-60 transition-opacity hover:bg-surface-2 hover:text-fg group-hover:opacity-100"
										aria-label={t("conversation.cancelQueued")}
									>
										<X size={14} />
									</button>
								</Tooltip>
							</div>
						))}
					</div>
				</div>
			)}
			{workspace && <ExtensionUiHost key={workspace} workspace={workspace} />}
			<Composer
				onRadarFeed={setRadarFeed}
				state={state}
				sendDisabled={loadingHistory || waitingForWorkspace}
				workspace={workspace}
				workspaces={workspaces}
				sidecarReady={sidecarReady}
				isRunning={isRunning}
				onSend={handleSend}
				onAbort={handleAbort}
				onRefreshState={onRefreshState}
				onContextClick={() => setContextInspectorOpen(true)}
			/>
			<ContextInspector
				open={contextInspectorOpen}
				onClose={() => setContextInspectorOpen(false)}
				threadId={state?.threadId}
			/>
		</div>
	);
}

/**
 * Pure presentation & grouping helpers for the conversation timeline.
 *
 * Keeps the underlying `TimelineItem[]` and EventStore projections untouched
 * while turning noisy runs of consecutive tool calls (and intermediate
 * thinking-only turns) into calm, scannable activity groups.
 */

import type { TimelineItem } from "../components/Conversation";
import type { FileChange, FileChangeOperation } from "./file-changes";
import { parseTellCommand, type TellCommandInfo } from "./agent-messages";
import { interactionResponseId } from "./interaction-presentation";
import type { InteractionRecord } from "./interactions";

export type ToolCategory =
	| "read"
	| "edit"
	| "search"
	| "command"
	| "tell"
	| "skill"
	| "cron"
	| "session"
	| "desktop"
	| "browser"
	| "tool";

export interface ToolCallPresentation {
	/** Semantic category used for icons and activity-group summary counts. */
	category: ToolCategory;
	/** Raw formatted command / JSON args string. */
	command: string;
	/** First line of the command, trimmed. */
	firstLine: string;
	/** i18n verb key under `conversation.toolVerbs.*` when known. */
	verbKey?: string;
	/** Fallback custom label (e.g. extension `_cmd` or MCP tool name). */
	customLabel?: string;
	/** Primary target / preview text shown alongside the verb. */
	subject: string;
	/** Full unshortened target for hover tooltips when different from subject. */
	fullSubject?: string;
	/** Secondary compact tag (e.g. `L1–200` for `_read`). */
	detail?: string;
	/** Parsed `_tell` metadata when this call routes a cross-workspace message. */
	tellInfo?: TellCommandInfo;
}

export type ActivityEntry =
	| { kind: "tool"; item: TimelineItem }
	| { kind: "thinking"; item: TimelineItem };

export type ConversationBlock =
	| { kind: "item"; item: TimelineItem }
	| { kind: "interaction"; item: TimelineItem; record: InteractionRecord }
	| { kind: "delegation"; item: TimelineItem; tellInfo: TellCommandInfo }
	| { kind: "activity"; id: string; entries: ActivityEntry[]; waitingNext?: boolean };

export interface ActivityGroupSummary {
	toolItems: TimelineItem[];
	thinkingItems: TimelineItem[];
	toolCount: number;
	thinkingCount: number;
	running: boolean;
	/** Most recent in-flight entry (tool or thinking), if any. */
	activeEntry?: ActivityEntry;
	errorItems: TimelineItem[];
	interruptedCount: number;
	counts: Record<ToolCategory, number>;
	/** Wall-clock span when timestamps exist, otherwise sum of durations. */
	totalDurationMs?: number;
	earliestStartedAt?: number;
	/** Deduplicated file changes produced across all tools in the group. */
	fileChanges: FileChange[];
	/** Tool-returned images (screenshots, etc.) kept visible even when collapsed. */
	images: Array<{ src: string; toolId: string }>;
	/** Every TimelineItem id inside this group (for search-match expansion). */
	itemIds: Set<string>;
}

/** Extract a displayable command / JSON string from `TimelineItem.toolArgs`. */
export function formatToolArgs(toolArgs?: string): string {
	if (!toolArgs) return "";
	try {
		const obj = JSON.parse(toolArgs);
		if (obj && typeof obj === "object" && typeof obj.command === "string") {
			return obj.command;
		}
		return JSON.stringify(obj, null, 2);
	} catch {
		return toolArgs;
	}
}

/** Tokenize a single shell line respecting single/double quotes (best-effort). */
function splitShellTokens(line: string): string[] {
	const tokens: string[] = [];
	const re = /"((?:[^"\\]|\\.)*)"|'([^']*)'|(\S+)/g;
	for (const m of line.matchAll(re)) {
		tokens.push(m[1] ?? m[2] ?? m[3] ?? "");
	}
	return tokens;
}

/**
 * Strip leading `cd <dir> &&` / env assignments (`FOO=bar`) so shell command
 * classification sees the actual primary command being executed.
 */
function primaryShellTokens(firstLine: string): { tokens: string[]; hasRedirect: boolean } {
	const hasRedirect = /(?:^|\s)\d?>>?(?:\s|$)/.test(firstLine);
	let segment = firstLine.trim();
	// Peel off leading `cd <path> &&` prefixes common in workspace commands.
	segment = segment.replace(/^cd\s+(?:"[^"]*"|'[^']*'|\S+)\s*&&\s*/, "");
	// Inspect the first command before a chain/pipe operator.
	const headSegment = segment.split(/\s*(?:&&|\|\||;|\|)\s*/, 1)[0] ?? segment;
	const tokens = splitShellTokens(headSegment);
	let i = 0;
	while (i < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i])) {
		i++;
	}
	return { tokens: tokens.slice(i), hasRedirect };
}

const SEARCH_COMMANDS = new Set([
	"rg",
	"grep",
	"egrep",
	"fgrep",
	"ag",
	"ack",
	"fd",
	"fdfind",
	"find",
	"ls",
	"ll",
	"la",
	"tree",
	"locate",
	"which",
	"where",
	"wc",
	"file",
	"stat",
]);

const READ_COMMANDS = new Set(["cat", "head", "tail", "bat", "nl"]);

const READONLY_GIT_SUBCOMMANDS = new Set([
	"status",
	"log",
	"diff",
	"show",
	"branch",
	"rev-parse",
	"describe",
	"ls-files",
	"blame",
	"shortlog",
]);

function parsePositiveInt(raw?: string): number | undefined {
	if (!raw || !/^\d+$/.test(raw)) return undefined;
	const n = Number.parseInt(raw, 10);
	return Number.isFinite(n) && n > 0 ? n : undefined;
}

/** Shorten deeply nested paths to the last 3 segments for compact inline display. */
export function compactDisplayPath(rawPath: string): string {
	const normalized = rawPath.replace(/\\/g, "/").replace(/^\.\//, "");
	const parts = normalized.split("/").filter(Boolean);
	if (parts.length <= 3) return normalized;
	return `…/${parts.slice(-3).join("/")}`;
}

function parseReadLineRange(tokens: string[]): string | undefined {
	let offset: number | undefined;
	let limit: number | undefined;
	const positional: string[] = [];
	for (let i = 1; i < tokens.length; i++) {
		const tok = tokens[i];
		if ((tok === "--offset" || tok === "-o") && tokens[i + 1]) {
			offset = parsePositiveInt(tokens[++i]);
		} else if ((tok === "--limit" || tok === "-l") && tokens[i + 1]) {
			limit = parsePositiveInt(tokens[++i]);
		} else if (tok.startsWith("--offset=")) {
			offset = parsePositiveInt(tok.slice("--offset=".length));
		} else if (tok.startsWith("--limit=")) {
			limit = parsePositiveInt(tok.slice("--limit=".length));
		} else if (!tok.startsWith("-")) {
			positional.push(tok);
		}
	}
	if (offset === undefined) offset = parsePositiveInt(positional[1]);
	if (limit === undefined) limit = parsePositiveInt(positional[2]);
	if (offset !== undefined && limit !== undefined) {
		return `L${offset}–${offset + limit - 1}`;
	}
	if (offset !== undefined) return `L${offset}+`;
	if (limit !== undefined) return `L1–${limit}`;
	return undefined;
}

function firstPositionalArg(tokens: string[]): string {
	for (let i = 1; i < tokens.length; i++) {
		const tok = tokens[i];
		if (tok === "--") return tokens[i + 1] ?? "";
		if (!tok.startsWith("-")) return tok;
	}
	return "";
}

function parseFlagValue(tokens: string[], names: string[]): string | undefined {
	for (let i = 1; i < tokens.length; i++) {
		const tok = tokens[i];
		for (const name of names) {
			if (tok === name && tokens[i + 1]) return tokens[i + 1];
			if (tok.startsWith(`${name}=`)) return tok.slice(name.length + 1);
		}
	}
	return undefined;
}

function classifyShellCommand(firstLine: string): ToolCategory {
	const { tokens, hasRedirect } = primaryShellTokens(firstLine);
	if (hasRedirect || tokens.length === 0) return "command";
	const cmd = tokens[0].split("/").pop() ?? tokens[0];
	if (SEARCH_COMMANDS.has(cmd)) return "search";
	if (READ_COMMANDS.has(cmd)) return "read";
	if (cmd === "sed" && tokens.includes("-n") && !tokens.includes("-i")) return "read";
	if (cmd === "git" && tokens[1] && READONLY_GIT_SUBCOMMANDS.has(tokens[1])) return "search";
	return "command";
}

/**
 * Turn a raw `TimelineItem` tool call into a clean semantic presentation:
 * category (for icons & group counts), localized verb key, concise target,
 * and optional detail badge (e.g. line range).
 */
export function describeToolCall(item: TimelineItem): ToolCallPresentation {
	const command = formatToolArgs(item.toolArgs);
	const firstLine = command.split("\n", 1)[0]?.trim() ?? "";

	if (item.toolName === "cli") {
		const tokens = splitShellTokens(firstLine);
		const head = tokens[0] ?? "";
		const rest = firstLine.slice(head.length).trim();

		if (head === "_tell") {
			const tellInfo = parseTellCommand(command) ?? undefined;
			const verbKey = tellInfo
				? tellInfo.action === "list"
					? "tellList"
					: tellInfo.action === "status"
						? "tellStatus"
						: "tellSend"
				: "tell";
			return {
				category: "tell",
				command,
				firstLine,
				verbKey,
				subject: tellInfo?.to ?? (tellInfo ? "" : rest),
				tellInfo,
			};
		}

		if (head === "_read") {
			const rawPath = parseFlagValue(tokens, ["--path", "-p"]) ?? firstPositionalArg(tokens);
			const subject = rawPath ? compactDisplayPath(rawPath) : rest;
			return {
				category: "read",
				command,
				firstLine,
				verbKey: "read",
				subject,
				fullSubject: rawPath && rawPath !== subject ? rawPath : undefined,
				detail: parseReadLineRange(tokens),
			};
		}

		if (head === "_edit" || head === "_write") {
			const rawPath =
				parseFlagValue(tokens, ["--path", "-p"]) ??
				firstPositionalArg(tokens) ??
				item.fileChanges?.[0]?.path ??
				"";
			const subject = rawPath ? compactDisplayPath(rawPath) : rest;
			return {
				category: "edit",
				command,
				firstLine,
				verbKey: head === "_write" ? "write" : "edit",
				subject,
				fullSubject: rawPath && rawPath !== subject ? rawPath : undefined,
			};
		}

		if (head === "_skill") {
			const action = tokens[1] ?? "";
			const name = parseFlagValue(tokens, ["--name", "-n"]) ?? tokens[2];
			const file = parseFlagValue(tokens, ["--file", "-f"]);
			const subject = [name, file].filter(Boolean).join(" · ") || rest;
			return {
				category: "skill",
				command,
				firstLine,
				verbKey: action === "load" ? "skillLoad" : action === "list" ? "skillList" : "skill",
				subject: action === "list" ? "" : subject,
			};
		}

		if (head === "_cron") {
			const action = tokens[1] ?? "";
			return {
				category: "cron",
				command,
				firstLine,
				verbKey: "cron",
				subject: [action, ...tokens.slice(2)].filter(Boolean).join(" ") || rest,
			};
		}

		if (head === "_session_split" || head === "_history_tree") {
			return {
				category: "session",
				command,
				firstLine,
				verbKey: head === "_session_split" ? "sessionSplit" : "historyTree",
				subject: rest,
			};
		}

		if (head === "_worktree") {
			const action = tokens[1] ?? "";
			const verbKey =
				action === "create"
					? "worktreeCreate"
					: action === "list"
						? "worktreeList"
						: action === "status"
							? "worktreeStatus"
							: action === "remove"
								? "worktreeRemove"
								: "worktree";
			return {
				category: "session",
				command,
				firstLine,
				verbKey,
				subject: tokens.slice(2).join(" "),
			};
		}

		if (head === "_desktop") {
			return {
				category: "desktop",
				command,
				firstLine,
				verbKey: "desktop",
				subject: rest,
			};
		}

		if (head === "_browser") {
			return {
				category: "browser",
				command,
				firstLine,
				verbKey: "browser",
				subject: rest,
			};
		}

		if (head.startsWith("_")) {
			return {
				category: "tool",
				command,
				firstLine,
				customLabel: head.slice(1),
				subject: rest,
			};
		}

		const category = classifyShellCommand(firstLine);
		return {
			category,
			command,
			firstLine,
			verbKey: category === "search" ? "search" : category === "read" ? "read" : "run",
			subject: firstLine,
			fullSubject: firstLine.length > 60 ? firstLine : undefined,
		};
	}

	// Non-cli tools (legacy history, MCP tools, custom extension tools).
	const rawName = (item.toolName || item.title || "tool").trim();
	const lower = rawName.toLowerCase();
	if (lower === "read" || lower === "read_file") {
		return { category: "read", command, firstLine, verbKey: "read", subject: firstLine };
	}
	if (lower === "edit" || lower === "write" || lower === "write_file" || lower === "file change") {
		const path = item.fileChanges?.[0]?.path;
		return {
			category: "edit",
			command,
			firstLine,
			verbKey: lower.startsWith("write") ? "write" : "edit",
			subject: path ? compactDisplayPath(path) : firstLine,
			fullSubject: path,
		};
	}
	if (lower === "bash" || lower === "shell") {
		const category = classifyShellCommand(firstLine);
		return { category, command, firstLine, verbKey: category === "search" ? "search" : "run", subject: firstLine };
	}
	return {
		category: "tool",
		command,
		firstLine,
		customLabel: rawName,
		subject: firstLine,
	};
}

function mergeOperations(prev: FileChangeOperation, next: FileChangeOperation): FileChangeOperation {
	if (next === "delete") return "delete";
	if (prev === "create" && next === "modify") return "create";
	if (prev === "delete" && next === "create") return "modify";
	return next;
}

/**
 * Combine file changes produced across multiple tool calls inside one activity
 * group into a single per-file summary list (no duplicate cards for repeated
 * edits to the same file).
 */
export function aggregateGroupFileChanges(items: TimelineItem[]): FileChange[] {
	const byPath = new Map<string, FileChange>();
	const diffsByPath = new Map<string, string[]>();
	for (const item of items) {
		if (!item.fileChanges || item.fileChanges.length === 0) continue;
		for (const change of item.fileChanges) {
			const existing = byPath.get(change.path);
			if (!existing) {
				byPath.set(change.path, { ...change });
				diffsByPath.set(change.path, change.diff ? [change.diff] : []);
				continue;
			}
			const diffs = diffsByPath.get(change.path)!;
			if (change.diff && !diffs.includes(change.diff)) {
				diffs.push(change.diff);
			}
			const hasAdditions = existing.additions !== undefined || change.additions !== undefined;
			const hasDeletions = existing.deletions !== undefined || change.deletions !== undefined;
			byPath.set(change.path, {
				...existing,
				operation: mergeOperations(existing.operation, change.operation),
				diff: diffs.length > 0 ? diffs.join("\n") : undefined,
				additions: hasAdditions ? (existing.additions ?? 0) + (change.additions ?? 0) : undefined,
				deletions: hasDeletions ? (existing.deletions ?? 0) + (change.deletions ?? 0) : undefined,
				toolCallId: change.toolCallId ?? existing.toolCallId,
				toolName: change.toolName ?? existing.toolName,
			});
		}
	}
	return Array.from(byPath.values());
}

/** True for an assistant turn that holds only reasoning (no visible reply body). */
function isThinkingOnlyAssistant(item: TimelineItem): boolean {
	return (
		item.role === "assistant" &&
		Boolean(item.thinking) &&
		!item.text &&
		!(item.images && item.images.length > 0) &&
		!(item.files && item.files.length > 0)
	);
}

/** True for an in-flight empty assistant placeholder waiting for the next token or tool call. */
function isEmptyStreamingAssistant(item: TimelineItem): boolean {
	return (
		item.role === "assistant" &&
		Boolean(item.streaming) &&
		!item.text &&
		!item.thinking &&
		!(item.images && item.images.length > 0) &&
		!(item.files && item.files.length > 0)
	);
}

/**
 * Partition a flat `TimelineItem[]` into high-level conversation blocks:
 * - User bubbles, system notices, final assistant replies, interaction cards,
 *   and pending tool approvals remain standalone top-level blocks.
 * - Consecutive tool calls and intermediate thinking-only turns collapse into
 *   one `activity` block.
 * - An empty streaming assistant placeholder immediately following a tool run
 *   keeps the activity block alive (`waitingNext: true`) instead of flashing a
 *   detached spinner and collapsing/re-expanding the group between serial calls.
 * - Isolated thinking-only turns (no adjacent tools) stay standalone so a
 *   streaming model thinking before its reply does not flicker into a group.
 */
export function buildConversationBlocks(
	items: TimelineItem[],
	interactions: InteractionRecord[],
	hasInteractionHandler: boolean,
): ConversationBlock[] {
	const blocks: ConversationBlock[] = [];
	const interactionByToolId = new Map<string, InteractionRecord>();
	const interactionById = new Map<string, InteractionRecord>();
	for (const record of interactions) {
		interactionById.set(record.id, record);
		if (record.toolCallId) interactionByToolId.set(record.toolCallId, record);
	}
	const visibleToolIds = new Set<string>();
	for (const item of items) {
		if (item.role === "tool") visibleToolIds.add(item.id);
	}

	let pending: ActivityEntry[] = [];
	let pendingWaitingNext = false;
	const flushPending = () => {
		if (pending.length === 0) {
			pendingWaitingNext = false;
			return;
		}
		const hasTool = pending.some((entry) => entry.kind === "tool");
		if (!hasTool) {
			for (const entry of pending) {
				blocks.push({ kind: "item", item: entry.item });
			}
		} else {
			blocks.push({
				kind: "activity",
				id: `activity-${pending[0].item.id}`,
				entries: pending,
				...(pendingWaitingNext ? { waitingNext: true } : {}),
			});
		}
		pending = [];
		pendingWaitingNext = false;
	};

	for (const item of items) {
		if (item.role === "user") {
			const responseId = interactionResponseId(item.text);
			const card = responseId ? interactionById.get(responseId) : undefined;
			if (
				card &&
				!item.agentMessage &&
				hasInteractionHandler &&
				(card.delivery === "pending" || (card.toolCallId ? visibleToolIds.has(card.toolCallId) : false))
			) {
				continue;
			}
			flushPending();
			blocks.push({ kind: "item", item });
			continue;
		}

		if (item.role === "system") {
			flushPending();
			blocks.push({ kind: "item", item });
			continue;
		}

		if (item.role === "tool") {
			const interaction = interactionByToolId.get(item.id);
			if (interaction && hasInteractionHandler) {
				flushPending();
				blocks.push({ kind: "interaction", item, record: interaction });
				continue;
			}
			// Pending approvals demand user action — never tuck them into a collapsed group.
			if (item.pendingApproval?.status === "pending") {
				flushPending();
				blocks.push({ kind: "item", item });
				continue;
			}
			// Outbound `_tell send` delegations are high-signal milestones (with
			// live status, clickable destination, and reply anchor) — keep them
			// standalone rather than burying them inside a collapsed tool group.
			const described = describeToolCall(item);
			if (described.tellInfo?.action === "send") {
				flushPending();
				blocks.push({ kind: "delegation", item, tellInfo: described.tellInfo });
				continue;
			}
			pendingWaitingNext = false;
			pending.push({ kind: "tool", item });
			continue;
		}

		// Assistant item
		if (
			!item.streaming &&
			!item.text &&
			!item.thinking &&
			!(item.images && item.images.length > 0) &&
			!(item.files && item.files.length > 0)
		) {
			// Empty assistant placeholder (turn that only emitted tool calls).
			continue;
		}

		// Between serial tool calls, the runtime opens a new streaming assistant
		// message before the next thinking/tool/text chunk arrives. Fold it into
		// the active tool group as `waitingNext` so the group stays open smoothly.
		if (isEmptyStreamingAssistant(item) && pending.some((entry) => entry.kind === "tool")) {
			pendingWaitingNext = true;
			continue;
		}

		if (isThinkingOnlyAssistant(item)) {
			pendingWaitingNext = false;
			pending.push({ kind: "thinking", item });
			continue;
		}

		flushPending();
		blocks.push({ kind: "item", item });
	}

	flushPending();
	return blocks;
}

export function createEmptyCategoryCounts(): Record<ToolCategory, number> {
	return {
		read: 0,
		edit: 0,
		search: 0,
		command: 0,
		tell: 0,
		skill: 0,
		cron: 0,
		session: 0,
		desktop: 0,
		browser: 0,
		tool: 0,
	};
}

/** Aggregate status, semantic counts, timing, diffs, and images for one activity group. */
export function summarizeActivityGroup(entries: ActivityEntry[]): ActivityGroupSummary {
	const toolItems: TimelineItem[] = [];
	const thinkingItems: TimelineItem[] = [];
	const errorItems: TimelineItem[] = [];
	const counts = createEmptyCategoryCounts();
	const images: Array<{ src: string; toolId: string }> = [];
	const itemIds = new Set<string>();

	let running = false;
	let activeEntry: ActivityEntry | undefined;
	let interruptedCount = 0;
	let earliestStartedAt: number | undefined;
	let latestEndedAt: number | undefined;
	let sumDurationMs = 0;
	let hasAnyDuration = false;

	for (const entry of entries) {
		itemIds.add(entry.item.id);
		if (entry.kind === "thinking") {
			thinkingItems.push(entry.item);
			if (entry.item.streaming) {
				running = true;
				activeEntry = entry;
			}
			continue;
		}

		const item = entry.item;
		toolItems.push(item);
		const info = describeToolCall(item);
		counts[info.category]++;

		const isRunning = Boolean(item.streaming && !item.toolResult);
		if (isRunning) {
			running = true;
			activeEntry = entry;
		}
		if (item.isError) errorItems.push(item);
		if (item.status === "INTERRUPTED") interruptedCount++;

		if (item.toolStartedAt !== undefined) {
			earliestStartedAt =
				earliestStartedAt === undefined ? item.toolStartedAt : Math.min(earliestStartedAt, item.toolStartedAt);
			if (item.toolDurationMs !== undefined) {
				const end = item.toolStartedAt + item.toolDurationMs;
				latestEndedAt = latestEndedAt === undefined ? end : Math.max(latestEndedAt, end);
			}
		}
		if (item.toolDurationMs !== undefined) {
			sumDurationMs += item.toolDurationMs;
			hasAnyDuration = true;
		}

		if (item.toolImages && item.toolImages.length > 0) {
			for (const src of item.toolImages) {
				images.push({ src, toolId: item.id });
			}
		}
	}

	let totalDurationMs: number | undefined;
	if (!running) {
		if (earliestStartedAt !== undefined && latestEndedAt !== undefined && latestEndedAt >= earliestStartedAt) {
			totalDurationMs = latestEndedAt - earliestStartedAt;
		} else if (hasAnyDuration) {
			totalDurationMs = sumDurationMs;
		}
	}

	return {
		toolItems,
		thinkingItems,
		toolCount: toolItems.length,
		thinkingCount: thinkingItems.length,
		running,
		activeEntry,
		errorItems,
		interruptedCount,
		counts,
		totalDurationMs,
		earliestStartedAt,
		fileChanges: aggregateGroupFileChanges(toolItems),
		images,
		itemIds,
	};
}

/** A phone decision and a desktop acknowledgement can arrive in either order. */
export function settleToolApproval(
	items: TimelineItem[],
	intentEventId: string,
	outcome: "approved" | "rejected" | "stale",
): TimelineItem[] {
	return items.map((item) => {
		const approval = item.pendingApproval;
		if (approval?.intentEventId !== intentEventId || approval.status === "approved" || approval.status === "rejected") return item;
		return {
			...item,
			pendingApproval: { ...approval, status: outcome },
			...(outcome === "rejected" && { status: "REJECTED", streaming: false }),
		};
	});
}

/** Keep partially generated answers interrupted in both live and restored timelines. */
export function assistantEndStatus(reason: unknown, hasError = false): TimelineItem["status"] {
	if (reason === "aborted") return "INTERRUPTED";
	return reason === "error" || hasError ? "ERROR" : "DONE";
}

/**
 * Return the IDs of assistant text items that should show the footer action bar
 * (copy / thumbs up / thumbs down / timestamp): only the final assistant text
 * reply of each completed turn (bounded by user/system items). Intermediate
 * assistant messages before tools or later assistant segments are omitted, and
 * the trailing turn omits actions while it is still streaming.
 */
export function findFinalAssistantItemIds(blocks: ConversationBlock[], isStreaming: boolean): Set<string> {
	const result = new Set<string>();
	let lastAssistantId: string | undefined;

	const flushTurn = (isTrailingTurn: boolean) => {
		if (!lastAssistantId) return;
		if (isTrailingTurn && isStreaming) {
			lastAssistantId = undefined;
			return;
		}
		result.add(lastAssistantId);
		lastAssistantId = undefined;
	};

	for (const block of blocks) {
		if (block.kind === "item" && (block.item.role === "user" || block.item.role === "system")) {
			flushTurn(false);
			continue;
		}
		if (block.kind !== "item" || block.item.role === "tool") {
			// Includes standalone approvals and questions that pause the turn.
			lastAssistantId = undefined;
			continue;
		}
		if (block.item.role === "assistant") {
			if (block.item.text?.trim() && !block.item.streaming && block.item.status !== "INTERRUPTED") {
				lastAssistantId = block.item.id;
			} else {
				lastAssistantId = undefined;
			}
		}
	}
	flushTurn(true);
	return result;
}

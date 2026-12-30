/**
 * History Tree
 *
 * Organizes SessionDescriptors into a tree by parent_session_id.
 * Nodes are sessions; messages and stats are queried directly from the
 * EventStore by `session_id`.
 */

import { isMainGreetingMessage } from "../agent/main-agent.js";
import type { EventStore } from "../event-store/store.js";
import type { SessionDescriptor } from "./types.js";

// ============================================================================
// Types
// ============================================================================

/** Flattened history tree node for tool/UI consumption. */
export interface HistoryTreeNodeInfo {
	session_id: string;
	name?: string;
	created_at: number;
	created_by: SessionDescriptor["created_by"];
	status?: SessionDescriptor["status"];
	parent_session_id?: string;
	depth: number;
	child_count: number;
	is_active: boolean;
	/** Whether this session is currently streaming/running an agent turn. */
	is_streaming?: boolean;
	/**
	 * Human-meaningful label for the session, always present when a store is
	 * provided: the user/agent-given `name`, else a title derived from the first
	 * user message.
	 */
	title?: string;
	/** Whether `title` was derived from content rather than an explicit name. */
	title_is_derived?: boolean;
	/** First user message in the session (truncated), for orientation/search. */
	snippet?: string;
	/** Number of user messages in the session (conversation size at a glance). */
	message_count?: number;
	/** Timestamp of the latest user message or completed model response. */
	last_activity_at?: number;
	/** Event id this branch was forked at (when forked). */
	fork_at_event_id?: string;
}

// ============================================================================
// Tree Building
// ============================================================================

/**
 * Build the history tree as a flattened, depth-annotated node list
 * (depth-first order, siblings sorted by created_at ascending).
 */
export function buildHistoryTreeNodes(
	sessions: SessionDescriptor[],
	activeSessionId: string | undefined,
	store?: EventStore,
): HistoryTreeNodeInfo[] {
	const visibleIds = new Set(sessions.map((s) => s.session_id));
	const children = new Map<string, SessionDescriptor[]>();
	const roots: SessionDescriptor[] = [];

	for (const session of sessions) {
		const parentId = session.parent_session_id;
		if (parentId && visibleIds.has(parentId)) {
			const list = children.get(parentId) ?? [];
			list.push(session);
			children.set(parentId, list);
		} else {
			roots.push(session);
		}
	}

	const byCreatedAt = (a: SessionDescriptor, b: SessionDescriptor) => a.created_at - b.created_at;
	roots.sort(byCreatedAt);
	for (const list of children.values()) list.sort(byCreatedAt);

	const forkPoints = new Map<string, string>();
	if (store) {
		for (const event of store.query({ types: ["SESSION_FORKED"] })) {
			const payload = event.payload as { new_session_id?: string; fork_at_event_id?: string };
			if (payload.new_session_id && payload.fork_at_event_id) {
				forkPoints.set(payload.new_session_id, payload.fork_at_event_id);
			}
		}
	}

	const nodes: HistoryTreeNodeInfo[] = [];
	const visit = (session: SessionDescriptor, depth: number): void => {
		const childList = children.get(session.session_id) ?? [];
		const stats = store ? summarizeSession(store, session) : undefined;
		nodes.push({
			session_id: session.session_id,
			name: session.name,
			created_at: session.created_at,
			created_by: session.created_by,
			status: session.status,
			parent_session_id: session.parent_session_id,
			depth,
			child_count: childList.length,
			is_active: session.session_id === activeSessionId,
			title: deriveTitle(session, stats?.snippet),
			title_is_derived: !session.name?.trim(),
			snippet: stats?.snippet,
			message_count: stats?.message_count,
			last_activity_at: stats?.last_activity_at,
			fork_at_event_id: session.fork_at_event_id ?? forkPoints.get(session.session_id),
		});
		for (const child of childList) visit(child, depth + 1);
	};
	for (const root of roots) visit(root, 0);

	return nodes;
}

/** Render the history tree as a compact ASCII listing (one line per node). */
export function renderHistoryTreeText(nodes: HistoryTreeNodeInfo[]): string {
	if (nodes.length === 0) return "(no sessions)";
	const lines = nodes.map((node) => {
		const indent = "  ".repeat(node.depth);
		const marker = node.is_active ? "*" : "-";
		const status = node.is_active ? " [active]" : "";
		const date = new Date(node.created_at).toISOString().replace("T", " ").slice(0, 16);
		const title = node.title ?? node.name;
		if (title) {
			const snippet = node.snippet && !node.snippet.startsWith(title.replace(/…$/, "")) ? ` — ${node.snippet}` : "";
			const count = node.message_count ? ` ${node.message_count}msg` : "";
			return `${indent}${marker} ${title} · ${node.session_id} (${date})${status}${count}${snippet}`;
		}
		return `${indent}${marker} ${node.session_id} (${date})${status}`;
	});
	return lines.join("\n");
}

// ============================================================================
// Breadcrumb (compact session-position line for system prompt)
// ============================================================================

export function buildSessionBreadcrumb(
	sessions: SessionDescriptor[],
	activeSessionId: string | undefined,
): string {
	if (!activeSessionId || sessions.length === 0) return "";

	const byId = new Map(sessions.map((s) => [s.session_id, s]));
	const active = byId.get(activeSessionId);
	if (!active) return "";

	const chain: string[] = [];
	let cur: SessionDescriptor | undefined = active;
	while (cur) {
		chain.unshift(cur.session_id);
		const parentId: string | undefined = cur.parent_session_id;
		cur = parentId ? byId.get(parentId) : undefined;
	}

	if (chain.length === 1) {
		const hasChildren = sessions.some((s) => s.parent_session_id === activeSessionId);
		if (!hasChildren) return "";
	}

	const depth = chain.length - 1;
	const branch = chain.join(" → ");
	const depthLabel = depth === 0 ? "root" : `depth ${depth}`;
	return `Session position: you are in ${activeSessionId} (${depthLabel}, branch: ${branch}). Use \`_history_tree list\` to see all branches.`;
}

// ============================================================================
// Helpers
// ============================================================================

interface SessionStats {
	snippet?: string;
	message_count: number;
	last_activity_at?: number;
}

export function deriveTitle(session: SessionDescriptor, snippet?: string): string | undefined {
	const name = session.name?.trim();
	if (name) return name;
	return snippet ? titleFromText(snippet) : undefined;
}

function titleFromText(text: string): string | undefined {
	const flat = text.replace(/```[\s\S]*?```/g, " ").replace(/\s+/g, " ").trim();
	if (!flat) return undefined;
	const firstClause = flat.split(/(?<=[.!?。！？])\s|[\n\r]|(?<=[，,;；])\s?/)[0]?.trim() || flat;
	const candidate = (firstClause.length >= 8 ? firstClause : flat).replace(/[\s,，.。;；:：!！?？]+$/, "");
	if (candidate.length <= TITLE_MAX) return candidate;
	const cut = candidate.slice(0, TITLE_MAX);
	const lastSpace = cut.lastIndexOf(" ");
	return `${(lastSpace > TITLE_MAX * 0.6 ? cut.slice(0, lastSpace) : cut).trimEnd()}…`;
}

const TITLE_MAX = 48;
const SNIPPET_MAX = 100;
const MAX_SCANNED_MESSAGES = 200;

/**
 * Collect labelling stats for one session directly by `session_id`.
 */
export function summarizeSession(store: EventStore, session: SessionDescriptor): SessionStats {
	const userEvents = store.query({
		session_id: session.session_id,
		types: ["USER_MESSAGE"],
		limit: MAX_SCANNED_MESSAGES,
	});
	let snippet: string | undefined;
	let message_count = 0;
	for (const event of userEvents) {
		message_count++;
		if (snippet) continue;
		const text = extractText(event.payload);
		if (text && !isMainGreetingMessage(text)) {
			snippet = text.length > SNIPPET_MAX ? `${text.slice(0, SNIPPET_MAX)}...` : text;
		}
	}

	const latest = store.query({
		session_id: session.session_id,
		types: ["USER_MESSAGE", "AGENT_MESSAGE_END"],
		limit: 1,
		reverse: true,
	})[0];
	return { snippet, message_count, last_activity_at: latest?.timestamp };
}

function extractText(payload: unknown): string {
	const content = (payload as { content?: string | unknown[] } | undefined)?.content;
	const raw =
		typeof content === "string"
			? content
			: Array.isArray(content)
				? content
						.map((block) =>
							block && typeof block === "object" && "text" in block ? String((block as { text: unknown }).text) : "",
						)
						.join(" ")
				: "";
	const trimmed = raw.trim();
	const unwrapped = trimmed.startsWith("<message ") && trimmed.endsWith("</message>")
		? trimmed.replace(/^<message\b[^>]*>/, "").replace(/<\/message>$/, "")
		: trimmed;
	return unwrapped.replace(/\s+/g, " ").trim();
}

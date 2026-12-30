/**
 * Session index reducer — the session tree as a pure projection of the log.
 *
 * Applies SESSION_* events to a mutable index state (sessions map + activeSessionId).
 * The SQLite snapshot is a cache with a sequence watermark: loading = snapshot +
 * replay of SESSION_* events after the watermark.
 */

import type { EventBase } from "../event-store/types.js";
import type {
	SessionCreatedEvent,
	SessionForkedEvent,
	SessionJumpedEvent,
	SessionRenamedEvent,
	SessionStatusChangedEvent,
} from "../event-store/events.js";
import type { SessionDescriptor } from "./types.js";

export interface SessionIndexState {
	sessions: Map<string, SessionDescriptor>;
	activeSessionId?: string;
}

/** Event types that mutate the session index. Used for replay queries. */
export const SESSION_INDEX_EVENT_TYPES = [
	"SESSION_CREATED",
	"SESSION_FORKED",
	"SESSION_JUMPED",
	"SESSION_RENAMED",
	"SESSION_STATUS_CHANGED",
] as const;

function applySessionCreated(state: SessionIndexState, event: SessionCreatedEvent): void {
	const p = event.payload;
	const status = p.status ?? (p.created_by === "schedule" ? "background" : "active");
	if (!state.sessions.has(p.session_id)) {
		state.sessions.set(p.session_id, {
			session_id: p.session_id,
			workspace_id: event.workspace_id,
			name: p.name,
			created_by: p.created_by,
			status,
			parent_session_id: p.parent_session_id,
			fork_at_event_id: p.fork_at_event_id,
			summary_event_id: p.summary_event_id,
			source_ref: p.source_ref,
			created_at: p.created_at ?? event.timestamp,
		});
	}
	if (status !== "background") {
		state.activeSessionId = p.session_id;
	}
}

function applySessionForked(state: SessionIndexState, event: SessionForkedEvent): void {
	const p = event.payload;
	if (!state.sessions.has(p.new_session_id)) {
		state.sessions.set(p.new_session_id, {
			session_id: p.new_session_id,
			workspace_id: event.workspace_id,
			name: p.name,
			created_by: "fork",
			status: "active",
			parent_session_id: p.parent_session_id,
			fork_at_event_id: p.fork_at_event_id,
			summary_event_id: p.summary_event_id,
			source_ref: p.source_ref,
			created_at: p.created_at ?? event.timestamp,
		});
	}
	state.activeSessionId = p.new_session_id;
}

function applySessionJumped(state: SessionIndexState, event: SessionJumpedEvent): void {
	if (event.payload.background !== true) {
		state.activeSessionId = event.payload.target_session_id;
	}
}

function applySessionRenamed(state: SessionIndexState, event: SessionRenamedEvent): void {
	const session = state.sessions.get(event.payload.session_id);
	if (session) {
		session.name = event.payload.name;
	}
}

function applySessionStatusChanged(state: SessionIndexState, event: SessionStatusChangedEvent): void {
	const session = state.sessions.get(event.payload.session_id);
	if (session) {
		session.status = event.payload.status;
	}
}

/**
 * Apply a single event to the index state. Unknown/unrelated event types are
 * ignored so callers can feed a raw event stream.
 */
export function applyIndexEvent(state: SessionIndexState, event: EventBase): void {
	switch (event.type) {
		case "SESSION_CREATED":
			applySessionCreated(state, event as SessionCreatedEvent);
			break;
		case "SESSION_FORKED":
			applySessionForked(state, event as SessionForkedEvent);
			break;
		case "SESSION_JUMPED":
			applySessionJumped(state, event as SessionJumpedEvent);
			break;
		case "SESSION_RENAMED":
			applySessionRenamed(state, event as SessionRenamedEvent);
			break;
		case "SESSION_STATUS_CHANGED":
			applySessionStatusChanged(state, event as SessionStatusChangedEvent);
			break;
		default:
			break;
	}
}

/** Query surface the replay helpers need (subset of EventStore). */
export interface IndexEventSource {
	query(filter: {
		types?: string[];
		after_sequence?: number;
	}): EventBase[];
}

/**
 * Rebuild the full session index from the log (no snapshot).
 */
export function rebuildSessionIndex(store: IndexEventSource): SessionIndexState {
	const state: SessionIndexState = { sessions: new Map() };
	for (const event of store.query({ types: [...SESSION_INDEX_EVENT_TYPES] })) {
		applyIndexEvent(state, event);
	}
	return state;
}

/**
 * Replay index events after a snapshot watermark onto snapshot state.
 */
export function replayIndexEventsAfter(
	state: SessionIndexState,
	store: IndexEventSource,
	afterSequence: number,
): void {
	for (const event of store.query({ types: [...SESSION_INDEX_EVENT_TYPES], after_sequence: afterSequence })) {
		applyIndexEvent(state, event);
	}
}

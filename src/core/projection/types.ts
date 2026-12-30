/**
 * Session Projection Types
 *
 * Session is a query view over the EventStore, not a data holder.
 * Every event carries `session_id`; forks reference a parent session cutoff
 * (`parent_session_id` + `fork_at_event_id`, or cross-workspace `source_ref`)
 * for zero-copy history inheritance.
 */

import type { EventBase } from "../event-store/types.js";

// ============================================================================
// Session Descriptor
// ============================================================================

/** Session lifecycle status */
export type SessionStatus = "active" | "background" | "closed";

/** Session definition — pure metadata/provenance structure */
export interface SessionDescriptor {
	session_id: string;
	workspace_id: string;
	/** User-defined name */
	name?: string;
	/** Creation method */
	created_by: "user_explicit" | "fork" | "schedule";
	/**
	 * Lifecycle status.
	 * active = interactive session;
	 * background = scheduler/automation session (never auto-selected on reload);
	 * closed = archived.
	 */
	status: SessionStatus;
	/** Parent session (fork source in history tree) */
	parent_session_id?: string;
	/**
	 * Same-workspace zero-copy fork cutoff (inclusive). When set alongside
	 * `parent_session_id`, buildContext() prepends the parent session's context
	 * up to AND INCLUDING this event_id before this session's own events.
	 */
	fork_at_event_id?: string;
	/**
	 * Cross-workspace fork provenance (zero-copy fork). When set, buildContext
	 * opens the SOURCE workspace's event store read-only and prepends the
	 * source session's context up to `fork_at_event_id` instead of cloning events.
	 * If the source store is gone (workspace deleted), context degrades to
	 * starting at this session's own events — never an error.
	 */
	source_ref?: SessionSourceRef;
	/** Summary reference (compaction event_id) */
	summary_event_id?: string;
	/** Boundary inference reason */
	boundary_reason?: "intent_shift" | "file_drift" | "user_explicit";
	/** Creation timestamp */
	created_at: number;
}

/** Reference to a fork source in another workspace (see SessionDescriptor.source_ref). */
export interface SessionSourceRef {
	workspace_id: string;
	session_id: string;
	/** Source events up to AND INCLUDING this event id participate in context. */
	fork_at_event_id: string;
}

/** Session index storage (sessions + replay watermark + last active session) */
export interface SessionIndex {
	sessions: SessionDescriptor[];
	/**
	 * Log sequence watermark: the highest event sequence whose effects are
	 * reflected in this snapshot. Loaders replay SESSION_* events after this
	 * sequence to self-heal a snapshot that missed a persist.
	 */
	watermark_sequence?: number;
	/** Last active session as projected from SESSION_* events. */
	active_session_id?: string;
}

// ============================================================================
// Build Context
// ============================================================================

/** Options for building LLM context */
export interface BuildContextOptions {
	/** Token budget */
	max_tokens?: number;
	/** Include tool execution details */
	include_tool_details?: boolean;
	/** Include file mutations */
	include_file_mutations?: boolean;
	/** Include own events up to AND INCLUDING this event_id (used by zero-copy forks). */
	up_to_event_id?: string;
}

/** Built context result */
export interface BuiltContext {
	/** Messages for LLM consumption */
	messages: import("../agent/types.js").AgentMessage[];
	/** Raw events used to build context */
	events: EventBase[];
	/** Session descriptor */
	descriptor: SessionDescriptor;
	/**
	 * Number of leading entries in `events` that belong to the source/parent
	 * context (fork prefixes), not to this session's own events. Compaction
	 * uses this to never "summarize away" prefix events — they are always
	 * injected verbatim by buildContext regardless of the compaction boundary —
	 * while still counting them in token accounting.
	 */
	contextPrefixEventCount: number;
}

/**
 * Session Manager (Event-Sourced)
 *
 * Manages session descriptors, not session data.
 * Data lives in EventStore, tagged directly with `session_id`.
 * Sessions are independent concurrent units; forks inherit parent history
 * zero-copy via `parent_session_id` + `fork_at_event_id` (or `source_ref`).
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import type { EventStore } from "../event-store/store.js";
import { isSessionStore, type SessionStore } from "../event-store/session-store.js";
import type { SessionDescriptor, SessionIndex, SessionSourceRef, SessionStatus, BuiltContext } from "./types.js";
import { SessionProjection, type ResolveSourceContext } from "./session-projection.js";
import { getAgentDir } from "../../config.js";
import { SqliteEventStore } from "../event-store/sqlite-store.js";
import {
	rebuildSessionIndex,
	replayIndexEventsAfter,
	type SessionIndexState,
} from "./session-index-reducer.js";

function cryptoRandomSuffix(): string {
	return randomBytes(6).toString("base64url").slice(0, 8).replace(/[-_]/g, "0");
}

export interface CreateProjectionSessionOptions {
	/** Adopt a caller-supplied session_id verbatim instead of generating one. */
	explicitSessionId?: string;
	parentSessionId?: string;
	forkAtEventId?: string;
	summaryEventId?: string;
	status?: SessionStatus;
	/** Cross-workspace fork provenance (zero-copy fork). */
	sourceRef?: SessionSourceRef;
	/** Whether to make the created session active immediately (default: true). */
	activate?: boolean;
}

export interface SwitchToExistingSessionOptions {
	background?: boolean;
	/** Preserve any in-flight reactor turn's projection when switching from UI/RPC. */
	preserveRunningTurn?: boolean;
}

export interface ForkFromSessionOptions {
	preserveHistory?: boolean;
	/** Explicit cutoff event in the source session (defaults to latest source event). */
	forkAtEventId?: string;
	preserveRunningTurn?: boolean;
}

export interface JumpToSessionOptions {
	preserveRunningTurn?: boolean;
}

export class SessionManager {
	private sessions: Map<string, SessionDescriptor> = new Map();
	private activeSessionId: string | undefined;
	private sessionStore: SessionStore | undefined;
	private externalSources: Map<string, { store: EventStore & { close(): void }; manager: SessionManager } | null> = new Map();
	private _activeProjection: SessionProjection | undefined;

	constructor(
		private store: EventStore,
		sessionStore?: SessionStore,
	) {
		this.sessionStore = sessionStore ?? (isSessionStore(store) ? store : undefined);
		this._loadIndex();
	}

	// =========================================================================
	// Session Operations
	// =========================================================================

	/** Get or create the active session projection. */
	getActiveSession(): SessionProjection {
		if (!this.activeSessionId || !this.sessions.has(this.activeSessionId)) {
			this.createSession("user_explicit");
		}
		const desc = this.sessions.get(this.activeSessionId!)!;
		if (this._activeProjection?.descriptor !== desc) {
			this._activeProjection = new SessionProjection(
				this.store,
				desc,
				(sessionId) => this.sessions.get(sessionId),
				this._resolveSourceContext,
			);
		}
		return this._activeProjection;
	}

	/**
	 * Create a new independent session.
	 *
	 * Because events carry `session_id`, creating a new session never closes or
	 * interrupts any other session — concurrent sessions coexist cleanly.
	 */
	createSession(
		created_by: SessionDescriptor["created_by"],
		name?: string,
		options: CreateProjectionSessionOptions = {},
	): SessionDescriptor {
		const status: SessionStatus = options.status ?? (created_by === "schedule" ? "background" : "active");
		const desc: SessionDescriptor = {
			session_id: options.explicitSessionId ?? this._generateSessionId(),
			workspace_id: this.store.workspace_id,
			name,
			created_by,
			status,
			parent_session_id: options.parentSessionId,
			fork_at_event_id: options.forkAtEventId,
			source_ref: options.sourceRef,
			summary_event_id: options.summaryEventId,
			created_at: Date.now(),
		};

		this.sessions.set(desc.session_id, desc);
		if (options.activate !== false) {
			this.activeSessionId = desc.session_id;
		}

		this.store.append({
			actor_id: "runtime",
			type: "SESSION_CREATED",
			payload: {
				session_id: desc.session_id,
				name,
				created_by,
				status,
				parent_session_id: desc.parent_session_id,
				fork_at_event_id: desc.fork_at_event_id,
				summary_event_id: desc.summary_event_id,
				created_at: desc.created_at,
				source_ref: desc.source_ref,
			},
			session_id: desc.session_id,
		});
		this._persistIndex();

		return desc;
	}

	/**
	 * Adopt a caller-supplied session_id idempotently (SDK convenience).
	 * - Unknown id → creates a session with that exact id.
	 * - Known id → activates it (promoting background → active).
	 */
	useSession(sessionId: string, name?: string): SessionDescriptor {
		const existing = this.sessions.get(sessionId);
		if (existing) {
			this.activeSessionId = existing.session_id;
			this._promoteSessionToActive(existing.session_id);
			this._persistIndex();
			return existing;
		}
		return this.createSession("user_explicit", name, { explicitSessionId: sessionId });
	}

	/**
	 * Fork the current active session at a specific event (inclusive cutoff).
	 * True zero-copy rewind/branch: the forked session inherits events up to
	 * `event_id` and ignores any events appended to the parent after `event_id`.
	 */
	forkAt(event_id: string): SessionDescriptor {
		const active = this.getActiveSession();
		const forked = active.fork(event_id);
		this.sessions.set(forked.session_id, forked);
		this.activeSessionId = forked.session_id;

		this.store.append({
			actor_id: "runtime",
			type: "SESSION_FORKED",
			payload: {
				new_session_id: forked.session_id,
				parent_session_id: forked.parent_session_id,
				fork_at_event_id: event_id,
				name: forked.name,
				summary_event_id: forked.summary_event_id,
				created_at: forked.created_at,
			},
			session_id: forked.session_id,
		});
		this._persistIndex();

		return forked;
	}

	/**
	 * Fork an existing session, optionally preserving its history up to its latest
	 * event (or an explicit `forkAtEventId`).
	 */
	forkFromSession(session_id: string, options?: ForkFromSessionOptions): SessionDescriptor {
		const source = this.sessions.get(session_id);
		if (!source) {
			throw new Error(`Session not found: ${session_id}`);
		}

		const preserveHistory = options?.preserveHistory ?? true;
		let forkAtEventId: string | undefined;
		let inheritedSourceRef: SessionSourceRef | undefined;
		if (preserveHistory) {
			const latestOwn = this.store.query({ session_id: source.session_id, reverse: true, limit: 1 })[0];
			forkAtEventId = options?.forkAtEventId ?? latestOwn?.event_id ?? source.fork_at_event_id;
			if (!latestOwn && !source.fork_at_event_id && source.source_ref) {
				inheritedSourceRef = source.source_ref;
			}
		}

		const forked = this.createSession("fork", source.name, {
			parentSessionId: source.session_id,
			forkAtEventId,
			sourceRef: inheritedSourceRef,
		});

		this.store.append({
			actor_id: "runtime",
			type: "SESSION_FORKED",
			payload: {
				new_session_id: forked.session_id,
				parent_session_id: source.session_id,
				fork_at_event_id: forkAtEventId,
				name: forked.name,
				summary_event_id: forked.summary_event_id,
				created_at: forked.created_at,
				source_ref: forked.source_ref,
				...(options?.preserveRunningTurn ? { preserve_running_turn: true } : {}),
			},
			session_id: forked.session_id,
		});
		this._persistIndex();

		return forked;
	}

	/**
	 * Jump to a session in the history tree.
	 * Because sessions are never sealed, jumping always switches directly without
	 * reopening or creating hidden continuations.
	 */
	jumpToSession(
		session_id: string,
		reason?: string,
		options?: JumpToSessionOptions,
	): { descriptor: SessionDescriptor; reopened: boolean } {
		const target = this.sessions.get(session_id);
		if (!target) {
			throw new Error(`Session not found: ${session_id}`);
		}
		if (session_id === this.activeSessionId) {
			if (this._promoteSessionToActive(target.session_id)) {
				this._persistIndex();
			}
			return { descriptor: target, reopened: false };
		}
		this.switchToExistingSession(target.session_id, reason, {
			preserveRunningTurn: options?.preserveRunningTurn,
		});
		return { descriptor: target, reopened: false };
	}

	/** List all sessions, newest first. */
	listSessions(): SessionDescriptor[] {
		return Array.from(this.sessions.values()).sort((a, b) => b.created_at - a.created_at);
	}

	/** Switch directly to a different session. */
	switchTo(session_id: string): void {
		const target = this.sessions.get(session_id);
		if (!target) {
			throw new Error(`Session not found: ${session_id}`);
		}
		this.activeSessionId = target.session_id;
		this._promoteSessionToActive(target.session_id);
		this._persistIndex();
	}

	/** Switch to an existing session and emit SESSION_JUMPED. */
	switchToExistingSession(
		session_id: string,
		reason?: string,
		options: SwitchToExistingSessionOptions = {},
	): SessionDescriptor {
		const target = this.sessions.get(session_id);
		if (!target) {
			throw new Error(`Session not found: ${session_id}`);
		}
		const userInitiated = options.background !== true;
		if (session_id === this.activeSessionId) {
			if (userInitiated && this._promoteSessionToActive(target.session_id)) {
				this._persistIndex();
			}
			return target;
		}
		this.activeSessionId = target.session_id;
		if (userInitiated) this._promoteSessionToActive(target.session_id);

		this.store.append({
			actor_id: "runtime",
			type: "SESSION_JUMPED",
			payload: {
				target_session_id: target.session_id,
				reason,
				direct: true,
				background: options.background,
				...(options.preserveRunningTurn ? { preserve_running_turn: true } : {}),
			},
			session_id: target.session_id,
		});
		this._persistIndex();
		return target;
	}

	/** Get a session by ID. */
	getSession(session_id: string): SessionDescriptor | undefined {
		return this.sessions.get(session_id);
	}

	/** Get session projection by ID. */
	getSessionProjection(session_id: string): SessionProjection | undefined {
		const desc = this.sessions.get(session_id);
		if (!desc) return undefined;
		return new SessionProjection(
			this.store,
			desc,
			(id) => this.sessions.get(id),
			this._resolveSourceContext,
		);
	}

	/** Update session name. */
	renameSession(session_id: string, name: string): void {
		const desc = this.sessions.get(session_id);
		if (!desc) return;
		desc.name = name;
		this.store.append({
			actor_id: "runtime",
			type: "SESSION_RENAMED",
			payload: { session_id, name },
			session_id: desc.session_id,
		});
		this._persistIndex();
	}

	/** Get the active session ID. */
	getActiveSessionId(): string | undefined {
		return this.activeSessionId;
	}

	/** Dispose the session manager and any read-only external fork sources. */
	dispose(): void {
		for (const entry of this.externalSources.values()) {
			if (!entry) continue;
			try {
				entry.manager.dispose();
				entry.store.close();
			} catch {
				/* best-effort */
			}
		}
		this.externalSources.clear();
	}

	/**
	 * Resolve a cross-workspace fork source into a built context (zero-copy fork).
	 */
	private _resolveSourceContext: ResolveSourceContext = (ref: SessionSourceRef): BuiltContext | undefined => {
		if (ref.workspace_id === this.store.workspace_id) {
			const desc = this.sessions.get(ref.session_id);
			if (!desc) return undefined;
			return new SessionProjection(
				this.store,
				desc,
				(id) => this.sessions.get(id),
				this._resolveSourceContext,
			).buildContext({ up_to_event_id: ref.fork_at_event_id });
		}

		let entry = this.externalSources.get(ref.workspace_id);
		if (entry === undefined) {
			entry = this._openExternalSource(ref.workspace_id);
			this.externalSources.set(ref.workspace_id, entry);
		}
		if (entry === null) return undefined;

		const sourceDesc = entry.manager.sessions.get(ref.session_id);
		if (!sourceDesc) return undefined;
		try {
			return new SessionProjection(
				entry.store,
				sourceDesc,
				(id) => entry!.manager.sessions.get(id),
				entry.manager._resolveSourceContext,
			).buildContext({ up_to_event_id: ref.fork_at_event_id });
		} catch {
			return undefined;
		}
	};

	private _openExternalSource(workspaceId: string): { store: EventStore & { close(): void }; manager: SessionManager } | null {
		try {
			const dbPath = join(getAgentDir(), "workspaces", workspaceId, "events.sqlite");
			if (!existsSync(dbPath)) return null;
			const store = new SqliteEventStore(workspaceId, dbPath, "fork_source_reader");
			const manager = new SessionManager(store, store);
			return { store, manager };
		} catch {
			return null;
		}
	}

	// =========================================================================
	// Internal Methods
	// =========================================================================

	private _loadIndex(): void {
		const index = this.sessionStore?.getSessionIndex();
		if (!index) {
			const rebuilt = rebuildSessionIndex(this.store);
			if (rebuilt.sessions.size === 0) return;
			this.sessions = rebuilt.sessions;
			this._selectActiveFromIndex(rebuilt);
			return;
		}

		for (const session of index.sessions) {
			this.sessions.set(session.session_id, session);
		}

		const state: SessionIndexState = {
			sessions: this.sessions,
			activeSessionId: index.active_session_id,
		};
		replayIndexEventsAfter(state, this.store, index.watermark_sequence ?? 0);
		this._selectActiveFromIndex(state);
	}

	private _selectActiveFromIndex(state: SessionIndexState): void {
		const storedSession = state.activeSessionId ? state.sessions.get(state.activeSessionId) : undefined;
		if (storedSession && storedSession.status !== "background") {
			this.activeSessionId = storedSession.session_id;
			return;
		}

		// Background scheduled sessions never hijack interactive selection on reload.
		let best: SessionDescriptor | undefined;
		for (const session of state.sessions.values()) {
			if (session.status !== "active") continue;
			if (!best || session.created_at > best.created_at) {
				best = session;
			}
		}
		if (best) {
			this.activeSessionId = best.session_id;
		}
	}

	private _persistIndex(): void {
		if (!this.sessionStore) return;
		const index: SessionIndex = {
			sessions: Array.from(this.sessions.values()),
			watermark_sequence: this.store.head_sequence,
			active_session_id: this.activeSessionId,
		};
		this.sessionStore.saveSessionIndex(index);
	}

	private _promoteSessionToActive(sessionId: string | undefined): boolean {
		if (!sessionId) return false;
		const session = this.sessions.get(sessionId);
		if (session?.status !== "background") return false;
		session.status = "active";
		this.store.append({
			actor_id: "runtime",
			type: "SESSION_STATUS_CHANGED",
			payload: { session_id: sessionId, status: "active" },
			session_id: sessionId,
		});
		return true;
	}

	private _generateSessionId(): string {
		const timestamp = Date.now().toString(36);
		return `sess_${timestamp}_${cryptoRandomSuffix()}`;
	}
}

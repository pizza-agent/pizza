/**
 * SessionScopedStore
 *
 * Wraps an EventStore to automatically tag every appended event with a
 * `session_id`. Every session's events share one workspace event log, tagged
 * with `session_id` so `SessionProjection.buildContext()` and concurrent turns
 * stay strictly isolated without closing or locking other sessions.
 *
 * Read operations (query, get, subscribe, etc.) delegate to the inner store
 * unchanged — callers add `session_id` to their own queries when needed.
 */

import type { EventBase } from "./types.js";
import type { EventAppendInput, EventQuery, EventStore, SubscribeOptions } from "./store.js";

export class SessionScopedStore implements EventStore {
	constructor(
		private readonly inner: EventStore,
		private readonly sessionId: string | (() => string | undefined),
	) {
		if (inner.flush) this.flush = () => inner.flush!();
		if (inner.onPersistenceError) this.onPersistenceError = (handler) => inner.onPersistenceError!(handler);
	}
	readonly flush?: () => Promise<void>;
	readonly onPersistenceError?: (handler: (error: Error) => void) => () => void;

	private _sessionId(): string | undefined {
		return typeof this.sessionId === "function" ? this.sessionId() : this.sessionId;
	}

	get workspace_id(): string {
		return this.inner.workspace_id;
	}

	append(event: EventAppendInput): EventBase {
		const sessionId = this._sessionId();
		return this.inner.append(sessionId ? { ...event, session_id: sessionId } : event);
	}

	appendBatch(events: EventAppendInput[]): EventBase[] {
		const sessionId = this._sessionId();
		return this.inner.appendBatch(sessionId ? events.map((e) => ({ ...e, session_id: sessionId })) : events);
	}

	query(filter: EventQuery): EventBase[] {
		return this.inner.query(filter);
	}

	get(event_id: string): EventBase | undefined {
		return this.inner.get(event_id);
	}

	latest(count: number): EventBase[] {
		return this.inner.latest(count);
	}

	getCausalChain(event_id: string): EventBase[] {
		return this.inner.getCausalChain(event_id);
	}

	subscribe(handler: (event: EventBase) => void, options?: SubscribeOptions): () => void {
		return this.inner.subscribe(handler, options);
	}

	get size(): number {
		return this.inner.size;
	}

	get head(): string | undefined {
		return this.inner.head;
	}

	get head_sequence(): number {
		return this.inner.head_sequence;
	}
}

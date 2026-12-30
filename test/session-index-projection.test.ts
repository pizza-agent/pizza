/**
 * Session index as a pure projection of the log.
 *
 * Verifies:
 *   1. Convergence: rebuilding the index from SESSION_* events alone (no
 *      snapshot) yields the same tree the live path produced.
 *   2. Self-healing: a snapshot that missed the last persist (crash between
 *      append and persist) is healed by replaying events after the watermark.
 */

import { describe, expect, it } from "vitest";
import { SqliteEventStore } from "../src/core/event-store/sqlite-store.js";
import { SessionManager } from "../src/core/projection/session-manager.js";
import { rebuildSessionIndex } from "../src/core/projection/session-index-reducer.js";
import type { SessionDescriptor } from "../src/core/projection/types.js";

function normalize(sessions: Iterable<SessionDescriptor>): Array<Record<string, unknown>> {
	return Array.from(sessions)
		.map((s) => ({
			session_id: s.session_id,
			name: s.name,
			created_by: s.created_by,
			status: s.status,
			parent: s.parent_session_id,
			fork_at: s.fork_at_event_id,
		}))
		.sort((a, b) => (a.session_id as string).localeCompare(b.session_id as string));
}

function seedTurn(store: SqliteEventStore, sessionId: string, text: string): void {
	store.append({ actor_id: "user", type: "USER_MESSAGE", payload: { text }, session_id: sessionId });
}

describe("session index projection", () => {
	it("live index converges with a pure rebuild from the log", () => {
		const store = new SqliteEventStore("ws_test", ":memory:");
		const manager = new SessionManager(store, store);

		const first = manager.getActiveSession().getDescriptor();
		seedTurn(store, first.session_id, "hello");
		const second = manager.createSession("user_explicit", "second");
		seedTurn(store, second.session_id, "more work");
		const forked = manager.forkAt(store.head!);
		seedTurn(store, forked.session_id, "forked work");
		manager.renameSession(forked.session_id, "renamed fork");
		const bgSession = manager.createSession("schedule", "scheduled");
		seedTurn(store, bgSession.session_id, "background turn");
		// Promote the background session via explicit navigation.
		manager.switchToExistingSession(bgSession.session_id, "user clicked");

		const rebuilt = rebuildSessionIndex(store);

		expect(normalize(rebuilt.sessions.values())).toEqual(normalize(manager.listSessions()));
		expect(rebuilt.sessions.get(bgSession.session_id)?.status).toBe("active");
		store.close();
	});

	it("a fresh manager rebuilds the index from the log when the snapshot is missing", () => {
		const store = new SqliteEventStore("ws_test", ":memory:");
		const manager = new SessionManager(store);
		const first = manager.getActiveSession().getDescriptor();
		seedTurn(store, first.session_id, "hello");
		manager.createSession("user_explicit", "second");
		const expected = normalize(manager.listSessions());

		const recovered = new SessionManager(store);
		expect(normalize(recovered.listSessions())).toEqual(expected);
		expect(recovered.getActiveSessionId()).toBe(manager.getActiveSessionId());
		expect(rebuildSessionIndex(store).activeSessionId).toBe(manager.getActiveSessionId());
		store.close();
	});

	it("self-heals a snapshot that missed the latest mutations", () => {
		const store = new SqliteEventStore("ws_test", ":memory:");
		const manager = new SessionManager(store, store);
		const first = manager.getActiveSession().getDescriptor();
		seedTurn(store, first.session_id, "hello");

		store.append({
			actor_id: "runtime",
			type: "SESSION_CREATED",
			payload: {
				session_id: "sess_crashed_0001",
				name: "crashed",
				created_by: "user_explicit",
				status: "active",
				created_at: Date.now(),
			},
			session_id: "sess_crashed_0001",
		});

		const healed = new SessionManager(store, store);
		expect(healed.getSession(first.session_id)).toBeDefined();
		const crashed = healed.getSession("sess_crashed_0001")!;
		expect(crashed).toBeDefined();
		expect(healed.getActiveSessionId()).toBe("sess_crashed_0001");
		store.close();
	});

	it("renames are replayable from the log", () => {
		const store = new SqliteEventStore("ws_test", ":memory:");
		const manager = new SessionManager(store, store);
		const first = manager.getActiveSession().getDescriptor();
		manager.renameSession(first.session_id, "my name");

		const rebuilt = rebuildSessionIndex(store);
		expect(rebuilt.sessions.get(first.session_id)?.name).toBe("my name");
		store.close();
	});
});

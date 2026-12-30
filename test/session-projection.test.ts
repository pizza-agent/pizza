/**
 * Session Projection & SessionManager tests
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { join } from "node:path";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { SqliteEventStore } from "../src/core/event-store/sqlite-store.js";
import { SessionProjection } from "../src/core/projection/session-projection.js";
import { SessionManager } from "../src/core/projection/session-manager.js";
import type { SessionDescriptor } from "../src/core/projection/types.js";

describe("SessionProjection", () => {
	const testDir = join(tmpdir(), ".test-pizza-projection", String(Date.now()));
	let store: SqliteEventStore;

	beforeEach(() => {
		mkdirSync(testDir, { recursive: true });
		store = new SqliteEventStore("test-ws", join(testDir, "projection-events.sqlite"));
	});

	afterEach(() => {
		store.close();
		if (existsSync(testDir)) {
			rmSync(testDir, { recursive: true });
		}
	});

	function createDescriptor(overrides?: Partial<SessionDescriptor>): SessionDescriptor {
		return {
			session_id: "sess_test",
			workspace_id: "test-ws",
			created_by: "user_explicit",
			status: "active",
			created_at: Date.now(),
			...overrides,
		};
	}

	it("should build empty context from empty store", () => {
		const projection = new SessionProjection(store, createDescriptor());
		const context = projection.buildContext();

		expect(context.messages).toHaveLength(0);
		expect(context.events).toHaveLength(0);
		expect(context.descriptor.session_id).toBe("sess_test");
	});

	it("should build context with user and agent messages", () => {
		store.append({
			actor_id: "user",
			type: "USER_MESSAGE",
			session_id: "sess_test",
			payload: { content: "Hello agent" },
		});
		store.append({
			actor_id: "coder_agent",
			type: "AGENT_MESSAGE_END",
			session_id: "sess_test",
			payload: {
				content: [{ type: "text", text: "Hello user" }],
				model: { provider: "anthropic", model_id: "claude-sonnet" },
				usage: { input: 10, output: 20, cache_read: 0, cache_write: 0, total: 30, cost: 0.001 },
				stop_reason: "stop",
			},
		});

		const projection = new SessionProjection(store, createDescriptor());
		const context = projection.buildContext();

		expect(context.messages).toHaveLength(2);
		expect(context.messages[0].role).toBe("user");
		expect(context.messages[1].role).toBe("assistant");
	});

	it("should build context with tool results", () => {
		store.append({
			actor_id: "user",
			type: "USER_MESSAGE",
			session_id: "sess_test",
			payload: { content: "Read file.ts" },
		});
		store.append({
			actor_id: "runtime",
			type: "AGENT_MESSAGE_END",
			session_id: "sess_test",
			payload: {
				content: [{ type: "tool_call", id: "call_1", name: "read", arguments: { path: "file.ts" } }],
				model: { provider: "anthropic", model_id: "claude-sonnet" },
				usage: { input: 10, output: 20, cache_read: 0, cache_write: 0, total: 30, cost: 0.001 },
				stop_reason: "tool_use",
			},
		});
		store.append({
			actor_id: "runtime",
			type: "TOOL_EXECUTION_END",
			session_id: "sess_test",
			payload: {
				tool_call_id: "call_1",
				tool_name: "read",
				result: [{ type: "text", text: "file contents here" }],
				is_error: false,
				duration_ms: 50,
			},
		});

		const projection = new SessionProjection(store, createDescriptor());
		const context = projection.buildContext();

		expect(context.messages).toHaveLength(3);
		expect(context.messages[1].role).toBe("assistant");
		expect(context.messages[2].role).toBe("toolResult");
	});

	it("should include compaction events once when building context", () => {
		const summary = store.append({
			actor_id: "compactor",
			type: "COMPACTION_END",
			session_id: "sess_test",
			payload: {
				summary: "Compacted context",
				first_kept_event_id: "evt-keep",
				tokens_before: 12000,
				tokens_after: 900,
			},
		});

		const projection = new SessionProjection(
			store,
			createDescriptor({ summary_event_id: summary.event_id }),
		);
		const context = projection.buildContext();

		expect(context.messages).toHaveLength(1);
		expect(context.messages[0].role).toBe("compactionSummary");
		expect((context.messages[0] as any).summary).toBe("Compacted context");
	});

	it("should treat COMPACTION_END first_kept_event_id as a context boundary", () => {
		store.append({ actor_id: "user", type: "USER_MESSAGE", session_id: "sess_test", payload: { content: "old request" } });
		store.append({
			actor_id: "coder_agent",
			type: "AGENT_MESSAGE_END",
			session_id: "sess_test",
			payload: {
				content: [{ type: "text", text: "old response" }],
				model: { provider: "anthropic", model_id: "claude" },
				usage: { input: 5, output: 10, cache_read: 0, cache_write: 0, total: 15, cost: 0 },
				stop_reason: "stop",
			},
		});
		const kept = store.append({ actor_id: "user", type: "USER_MESSAGE", session_id: "sess_test", payload: { content: "kept request" } });
		store.append({
			actor_id: "compactor",
			type: "COMPACTION_END",
			session_id: "sess_test",
			payload: {
				summary: "Old request and response were summarized",
				first_kept_event_id: kept.event_id,
				tokens_before: 9000,
				tokens_after: 1000,
			},
		});

		const projection = new SessionProjection(store, createDescriptor());
		const context = projection.buildContext();

		expect(context.messages).toHaveLength(2);
		expect(context.messages[0].role).toBe("compactionSummary");
		expect((context.messages[1] as any).content).toBe("kept request");
		expect(context.messages.some((message) => JSON.stringify(message).includes("old request"))).toBe(false);
	});

	it("should skip non-context events like AGENT_THINKING_START", () => {
		store.append({ actor_id: "user", type: "USER_MESSAGE", session_id: "sess_test", payload: { content: "Hi" } });
		store.append({ actor_id: "coder_agent", type: "AGENT_THINKING_START", session_id: "sess_test", payload: {} });
		store.append({ actor_id: "coder_agent", type: "AGENT_TURN_START", session_id: "sess_test", payload: { message_count: 1 } });
		store.append({
			actor_id: "coder_agent",
			type: "AGENT_MESSAGE_END",
			session_id: "sess_test",
			payload: {
				content: [{ type: "text", text: "response" }],
				model: { provider: "anthropic", model_id: "claude" },
				usage: { input: 5, output: 10, cache_read: 0, cache_write: 0, total: 15, cost: 0 },
				stop_reason: "stop",
			},
		});
		store.append({ actor_id: "coder_agent", type: "AGENT_TURN_END", session_id: "sess_test", payload: { tool_calls_count: 0 } });
		store.append({ actor_id: "coder_agent", type: "AGENT_THINKING_END", session_id: "sess_test", payload: {} });

		const projection = new SessionProjection(store, createDescriptor());
		const context = projection.buildContext();

		expect(context.messages).toHaveLength(2);
		expect(context.messages[0].role).toBe("user");
		expect(context.messages[1].role).toBe("assistant");
	});

	it("should apply token budget truncation", () => {
		for (let i = 0; i < 100; i++) {
			store.append({ actor_id: "user", type: "USER_MESSAGE", session_id: "sess_test", payload: { content: `Message ${i}` } });
		}

		const projection = new SessionProjection(store, createDescriptor());
		const context = projection.buildContext({ max_tokens: 50 });

		expect(context.messages.length).toBeLessThan(100);
		expect(context.messages.length).toBeGreaterThan(0);
	});

	it("should return timeline entries", () => {
		store.append({ actor_id: "user", type: "USER_MESSAGE", session_id: "sess_test", payload: { content: "Hello" } });
		store.append({ actor_id: "coder_agent", type: "AGENT_THINKING_START", session_id: "sess_test", payload: {} });
		store.append({
			actor_id: "coder_agent",
			type: "AGENT_MESSAGE_END",
			session_id: "sess_test",
			payload: {
				content: [{ type: "text", text: "Hi" }],
				model: { provider: "anthropic", model_id: "claude" },
				usage: { input: 5, output: 10, cache_read: 0, cache_write: 0, total: 15, cost: 0 },
				stop_reason: "stop",
			},
		});

		const projection = new SessionProjection(store, createDescriptor());
		const timeline = projection.getTimeline();

		expect(timeline).toHaveLength(3);
		expect(timeline[0].kind).toBe("user_message");
		expect(timeline[0].summary).toBe("Hello");
		expect(timeline[2].kind).toBe("agent_message");
		expect(timeline[2].summary).toBe("Hi");
	});

	it("should truly zero-copy fork/rewind from a midpoint event (excluding later parent events)", () => {
		const mgr = new SessionManager(store, store);
		const parent = mgr.createSession("user_explicit", "parent");
		store.append({ actor_id: "user", type: "USER_MESSAGE", session_id: parent.session_id, payload: { content: "A" } });
		const e2 = store.append({ actor_id: "user", type: "USER_MESSAGE", session_id: parent.session_id, payload: { content: "B" } });
		store.append({ actor_id: "user", type: "USER_MESSAGE", session_id: parent.session_id, payload: { content: "C (discarded in fork)" } });

		const forked = mgr.forkAt(e2.event_id);
		store.append({ actor_id: "user", type: "USER_MESSAGE", session_id: forked.session_id, payload: { content: "D (new branch)" } });

		expect(forked.fork_at_event_id).toBe(e2.event_id);
		expect(forked.created_by).toBe("fork");
		expect(forked.parent_session_id).toBe(parent.session_id);

		const forkMsgs = mgr.getSessionProjection(forked.session_id)!.buildContext().messages.map((m: any) => m.content);
		expect(forkMsgs).toEqual(["A", "B", "D (new branch)"]);

		const parentMsgs = mgr.getSessionProjection(parent.session_id)!.buildContext().messages.map((m: any) => m.content);
		expect(parentMsgs).toEqual(["A", "B", "C (discarded in fork)"]);
		mgr.dispose();
	});
});

describe("SessionManager", () => {
	const testDir = join(tmpdir(), ".test-pizza-session-mgr", String(Date.now()));
	let store: SqliteEventStore;

	beforeEach(() => {
		mkdirSync(testDir, { recursive: true });
		store = new SqliteEventStore("test-ws", join(testDir, "session-events.sqlite"));
	});

	afterEach(() => {
		store.close();
		if (existsSync(testDir)) {
			rmSync(testDir, { recursive: true });
		}
	});

	it("should create a session on first access", () => {
		const mgr = new SessionManager(store, store);
		const session = mgr.getActiveSession();

		expect(session).toBeDefined();
		expect(mgr.getActiveSessionId()).toBeDefined();
	});

	it("should create named sessions", () => {
		const mgr = new SessionManager(store, store);
		const desc = mgr.createSession("user_explicit", "My Session");

		expect(desc.name).toBe("My Session");
		expect(desc.created_by).toBe("user_explicit");
		expect(mgr.getActiveSessionId()).toBe(desc.session_id);
	});

	it("should list sessions", () => {
		const mgr = new SessionManager(store, store);
		mgr.createSession("user_explicit", "Session A");
		mgr.createSession("user_explicit", "Session B");

		const list = mgr.listSessions();
		expect(list.length).toBe(2);
	});

	it("should switch sessions and keep events strictly isolated by session_id", () => {
		const mgr = new SessionManager(store, store);
		const s1 = mgr.createSession("user_explicit", "Session 1");
		store.append({ actor_id: "user", type: "USER_MESSAGE", session_id: s1.session_id, payload: { content: "before switch" } });
		const s2 = mgr.createSession("user_explicit", "Session 2");
		store.append({ actor_id: "user", type: "USER_MESSAGE", session_id: s2.session_id, payload: { content: "in s2" } });

		mgr.switchToExistingSession(s1.session_id, "return");
		store.append({ actor_id: "user", type: "USER_MESSAGE", session_id: s1.session_id, payload: { content: "after switch" } });

		const s1Text = mgr.getSessionProjection(s1.session_id)!.buildContext().messages.map((m: any) => m.content);
		const s2Text = mgr.getSessionProjection(s2.session_id)!.buildContext().messages.map((m: any) => m.content);
		expect(s1Text).toEqual(["before switch", "after switch"]);
		expect(s2Text).toEqual(["in s2"]);
	});

	it("marks scheduler-created sessions as background", () => {
		const mgr = new SessionManager(store, store);
		mgr.createSession("user_explicit", "User");
		const bg = mgr.createSession("schedule", "Scheduled task");
		expect(bg.status).toBe("background");
		const normal = mgr.createSession("user_explicit", "Chat");
		expect(normal.status).toBe("active");
	});

	it("does not auto-select a leftover background session as active on reload", () => {
		let userSessionId = "";
		{
			const mgr = new SessionManager(store, store);
			const user = mgr.createSession("user_explicit", "User");
			userSessionId = user.session_id;
			mgr.createSession("schedule", "Scheduled task");
			mgr.switchToExistingSession(user.session_id, "schedule complete", { background: true });
			expect(mgr.getActiveSessionId()).toBe(userSessionId);
			mgr.dispose();
		}
		const mgr2 = new SessionManager(store, store);
		expect(mgr2.getActiveSessionId()).toBe(userSessionId);
		mgr2.dispose();
	});

	it("restores the switched-to session as active on reload", () => {
		vi.useFakeTimers();
		try {
			let sessionA = "";
			{
				const mgr = new SessionManager(store, store);
				vi.setSystemTime(new Date("2026-08-10T10:00:00Z"));
				sessionA = mgr.createSession("user_explicit", "A").session_id;
				vi.setSystemTime(new Date("2026-08-10T11:00:00Z"));
				mgr.createSession("user_explicit", "B");
				mgr.switchToExistingSession(sessionA, "history tree switch");
				mgr.dispose();
			}

			const reloaded = new SessionManager(store, store);
			expect(reloaded.getActiveSessionId()).toBe(sessionA);
			reloaded.dispose();
		} finally {
			vi.useRealTimers();
		}
	});

	it("rebuilds the switched-to session as active when the snapshot is missing", () => {
		vi.useFakeTimers();
		try {
			let sessionA = "";
			{
				const mgr = new SessionManager(store, store);
				vi.setSystemTime(new Date("2026-08-10T10:00:00Z"));
				sessionA = mgr.createSession("user_explicit", "A").session_id;
				vi.setSystemTime(new Date("2026-08-10T11:00:00Z"));
				mgr.createSession("user_explicit", "B");
				mgr.switchToExistingSession(sessionA, "history tree switch");
				mgr.dispose();
			}

			store.clearSessionIndex();
			const rebuilt = new SessionManager(store, store);
			expect(rebuilt.getActiveSessionId()).toBe(sessionA);
			rebuilt.dispose();
		} finally {
			vi.useRealTimers();
		}
	});

	it("promotes a background session to active only on user-initiated navigation", () => {
		const mgr = new SessionManager(store, store);
		const user = mgr.createSession("user_explicit", "User");
		const bg = mgr.createSession("schedule", "Scheduled task");
		expect(bg.status).toBe("background");
		mgr.switchToExistingSession(user.session_id, "schedule complete", { background: true });
		mgr.switchToExistingSession(bg.session_id, "scheduled task", { background: true });
		expect(mgr.getSession(bg.session_id)?.status).toBe("background");
		mgr.switchToExistingSession(bg.session_id, "history tree row click");
		expect(mgr.getSession(bg.session_id)?.status).toBe("active");
	});

	it("should throw when switching to non-existent session", () => {
		const mgr = new SessionManager(store, store);
		mgr.createSession("user_explicit");

		expect(() => mgr.switchTo("non-existent")).toThrow("Session not found");
	});

	it("should rename sessions", () => {
		const mgr = new SessionManager(store, store);
		const desc = mgr.createSession("user_explicit", "Old Name");

		mgr.renameSession(desc.session_id, "New Name");
		expect(mgr.getSession(desc.session_id)?.name).toBe("New Name");
	});

	it("should fork a session while preserving history without freezing the source", () => {
		const mgr = new SessionManager(store, store);
		const source = mgr.createSession("user_explicit", "Original");
		store.append({ actor_id: "user", type: "USER_MESSAGE", session_id: source.session_id, payload: { content: "source message" } });

		const forked = mgr.forkFromSession(source.session_id);
		store.append({ actor_id: "user", type: "USER_MESSAGE", session_id: forked.session_id, payload: { content: "fork message" } });
		// Source remains independently writable without leaking into the fork!
		store.append({ actor_id: "user", type: "USER_MESSAGE", session_id: source.session_id, payload: { content: "post-fork source" } });

		const sourceText = mgr.getSessionProjection(source.session_id)!.buildContext().messages.map((m: any) => m.content);
		const forkText = mgr.getSessionProjection(forked.session_id)!.buildContext().messages.map((m: any) => m.content);
		expect(sourceText).toEqual(["source message", "post-fork source"]);
		expect(forkText).toEqual(["source message", "fork message"]);
	});

	it("should fork without preserving history when preserveHistory is false", () => {
		const mgr = new SessionManager(store, store);
		const source = mgr.createSession("user_explicit", "Original");
		store.append({ actor_id: "user", type: "USER_MESSAGE", session_id: source.session_id, payload: { content: "source message" } });

		const forked = mgr.forkFromSession(source.session_id, { preserveHistory: false });
		store.append({ actor_id: "user", type: "USER_MESSAGE", session_id: forked.session_id, payload: { content: "fork message" } });

		const forkText = mgr.getSessionProjection(forked.session_id)!.buildContext().messages.map((m: any) => m.content);
		expect(forked.fork_at_event_id).toBeUndefined();
		expect(forkText).toEqual(["fork message"]);
	});

	it("should persist sessions to disk", () => {
		{
			const mgr = new SessionManager(store, store);
			mgr.createSession("user_explicit", "Persisted");
			mgr.dispose();
		}

		{
			const mgr = new SessionManager(store, store);
			const list = mgr.listSessions();
			expect(list.length).toBe(1);
			expect(list[0].name).toBe("Persisted");
			mgr.dispose();
		}
	});
});

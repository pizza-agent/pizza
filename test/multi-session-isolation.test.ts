import { describe, expect, it } from "vitest";
import { SqliteEventStore } from "../src/core/event-store/sqlite-store.js";
import { SessionScopedStore } from "../src/core/event-store/session-scoped-store.js";
import { SessionManager } from "../src/core/projection/session-manager.js";
import { SessionProjection } from "../src/core/projection/session-projection.js";
import type { AgentMessage } from "../src/core/agent/types.js";

/**
 * Prove that two sessions sharing one EventStore are strictly isolated:
 * each session's buildContext() only sees its own events (tagged by session_id).
 */
describe("multi-session isolation", () => {
	function setup() {
		const store = new SqliteEventStore("ws_test", ":memory:");
		const sessionManager = new SessionManager(store, store);
		return { store, sessionManager };
	}

	function appendUserMessage(scopedStore: SessionScopedStore, text: string) {
		scopedStore.append({
			actor_id: "user",
			type: "USER_MESSAGE",
			payload: { content: text },
		});
	}

	function appendAssistantMessage(scopedStore: SessionScopedStore, text: string) {
		scopedStore.append({
			actor_id: "coder_agent",
			type: "AGENT_MESSAGE_END",
			payload: {
				content: [{ type: "text", text }],
				model: { provider: "test", model_id: "test-model" },
				usage: { input: 10, output: 5, cache_read: 0, cache_write: 0, total: 15, cost: 0 },
				stop_reason: "stop",
			},
		});
	}

	function textOf(messages: AgentMessage[]): string[] {
		return messages.map((m) => {
			const c = (m as any).content;
			if (typeof c === "string") return c;
			return Array.isArray(c)
				? c.filter((b: { type: string }) => b.type === "text").map((b: { text: string }) => b.text).join("")
				: "";
		});
	}

	it("session A does not see session B's events", () => {
		const { store, sessionManager } = setup();

		const descA = sessionManager.createSession("user_explicit", "A");
		const descB = sessionManager.createSession("user_explicit", "B");

		const scopedA = new SessionScopedStore(store, descA.session_id);
		const scopedB = new SessionScopedStore(store, descB.session_id);

		appendUserMessage(scopedA, "hello from A");
		appendAssistantMessage(scopedA, "response A");

		appendUserMessage(scopedB, "hello from B");
		appendAssistantMessage(scopedB, "response B");

		const textsA = textOf(new SessionProjection(store, descA).buildContext().messages);
		expect(textsA).toContain("hello from A");
		expect(textsA).toContain("response A");
		expect(textsA).not.toContain("hello from B");
		expect(textsA).not.toContain("response B");

		const textsB = textOf(new SessionProjection(store, descB).buildContext().messages);
		expect(textsB).toContain("hello from B");
		expect(textsB).toContain("response B");
		expect(textsB).not.toContain("hello from A");
		expect(textsB).not.toContain("response A");
	});

	it("sessions share the same SQLite store with independent event counts", () => {
		const { store, sessionManager } = setup();

		const descA = sessionManager.createSession("user_explicit", "A");
		const descB = sessionManager.createSession("user_explicit", "B");

		const scopedA = new SessionScopedStore(store, descA.session_id);
		const scopedB = new SessionScopedStore(store, descB.session_id);

		appendUserMessage(scopedA, "a1");
		appendAssistantMessage(scopedA, "a1-resp");
		appendUserMessage(scopedA, "a2");
		appendAssistantMessage(scopedA, "a2-resp");

		appendUserMessage(scopedB, "b1");
		appendAssistantMessage(scopedB, "b1-resp");

		expect(new SessionProjection(store, descA).buildContext().messages.length).toBe(4);
		expect(new SessionProjection(store, descB).buildContext().messages.length).toBe(2);
	});
});

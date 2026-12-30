import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chatEventMatchesSession, chatSessionTransition, type ChatSessionIdentity } from "../apps/web/src/lib/session-events";
import { SqliteEventStore } from "../src/core/event-store/sqlite-store.js";
import { SessionManager } from "../src/core/projection/session-manager.js";
import { EventSourcedRuntime } from "../src/core/runtime/runtime.js";
import type { EventBase } from "../src/core/event-store/types.js";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

describe("chat session event routing", () => {
	const current = { sessionId: "old" };

	it("transitions on SESSION_CREATED and isolates render events by session_id", () => {
		const next = chatSessionTransition({ type: "SESSION_CREATED", session_id: "new", payload: { session_id: "new" } }, current)!;
		expect(next).toEqual({ sessionId: "new", preserveHistory: false });
		for (const type of ["USER_MESSAGE", "AGENT_MESSAGE_START", "AGENT_MESSAGE_CHUNK", "TOOL_EXECUTION_START", "AGENT_TURN_COMPLETED"]) {
			expect(chatEventMatchesSession({ type, session_id: "new" }, next)).toBe(true);
			expect(chatEventMatchesSession({ type, session_id: "old" }, next)).toBe(false);
		}
	});

	it("ignores scheduled session creation and background jumps", () => {
		for (const event of [
			{ type: "SESSION_CREATED", payload: { session_id: "task", created_by: "schedule" } },
			{ type: "SESSION_JUMPED", payload: { target_session_id: "task", background: true } },
		]) expect(chatSessionTransition(event, current)).toBeUndefined();
		expect(chatSessionTransition({ type: "SESSION_JUMPED", payload: { target_session_id: "task", background: true } }, {})).toBeUndefined();
	});

	it("reloads explicit navigation via SESSION_JUMPED and SESSION_FORKED", () => {
		expect(chatSessionTransition({ type: "SESSION_JUMPED", session_id: "new", payload: { target_session_id: "new", direct: true } }, current)).toEqual({ sessionId: "new", preserveHistory: false });
		expect(chatSessionTransition({ type: "SESSION_FORKED", session_id: "fork", payload: { new_session_id: "fork" } }, current)).toEqual({ sessionId: "fork", preserveHistory: false });
	});

	it("updates mid-turn session boundaries without dropping the streaming bubble", () => {
		expect(chatSessionTransition({ type: "SESSION_BOUNDARY_INFERRED", session_id: current.sessionId, payload: { new_session_id: "split" } }, current)).toEqual({ sessionId: "split", preserveHistory: true });
		expect(chatSessionTransition({ type: "SESSION_BOUNDARY_INFERRED", session_id: "other", payload: { new_session_id: "bg-split" } }, current)).toBeUndefined();
	});

	it("matches events tagged by session_id or payload sessionId", () => {
		expect(chatEventMatchesSession({ type: "USER_MESSAGE", session_id: "elsewhere" }, current)).toBe(false);
		expect(chatEventMatchesSession({ type: "USER_MESSAGE", payload: { sessionId: current.sessionId } }, current)).toBe(true);
	});

	it("routes every turn after historical navigation directly on the historical session", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "pizza-history-chat-"));
		cleanups.push(() => rmSync(cwd, { recursive: true, force: true }));
		const store = new SqliteEventStore("history-chat", ":memory:");
		cleanups.push(() => store.close());
		const manager = new SessionManager(store, store);
		const first = manager.createSession("user_explicit", "first");
		const runtime = new EventSourcedRuntime({ cwd, agentDir: cwd, store, sessionManager: manager,
			toolRegistry: { get: () => undefined, list: () => [] }, tools: [], systemPrompt: "test",
			model: { provider: "test", model_id: "test" },
			llmClient: { async complete() { return { content: [{ type: "text", text: "reply" }], provider: "test", model: "test", usage: { input: 0, output: 0, cache_read: 0, cache_write: 0, total: 0, cost: 0 }, stopReason: "stop" }; } },
		});
		cleanups.push(() => runtime.dispose());
		await runtime.prompt("first context");
		const second = runtime.createSession()!;
		await runtime.prompt("second context");
		let visible: ChatSessionIdentity = { sessionId: second.session_id };
		const accepted: EventBase[] = [];
		cleanups.push(store.subscribe((event) => {
			visible = chatSessionTransition(event, visible) ?? visible;
			if (chatEventMatchesSession(event, visible)) accepted.push(event);
		}));
		manager.switchToExistingSession(first.session_id, "history row click");
		await runtime.prompt("continue first");
		// Continuing a historical session appends directly to it — no hidden continuation session.
		expect(manager.getActiveSessionId()).toBe(first.session_id);
		expect(visible.sessionId).toBe(first.session_id);
		await runtime.prompt("another turn");
		manager.switchToExistingSession(second.session_id);
		manager.switchToExistingSession(first.session_id);
		await runtime.prompt("returned again");
		expect(accepted.filter((e) => e.type === "USER_MESSAGE").map((e) => (e.payload as { content: string }).content)).toEqual(["continue first", "another turn", "returned again"]);
		expect(accepted.filter((e) => e.type === "AGENT_MESSAGE_END")).toHaveLength(3);
		expect(accepted.filter((e) => e.type === "AGENT_TURN_COMPLETED")).toHaveLength(3);
		const history = JSON.stringify(runtime.getProjection().buildContext().messages);
		for (const text of ["first context", "continue first", "another turn", "returned again"]) expect(history).toContain(text);
		expect(history).not.toContain("second context");
	});
});

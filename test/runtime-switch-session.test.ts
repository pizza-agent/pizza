import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteEventStore } from "../src/core/event-store/sqlite-store.js";
import { SessionManager } from "../src/core/projection/session-manager.js";
import { EventSourcedRuntime } from "../src/core/runtime/runtime.js";
import { makeSessionRef } from "../src/core/session/session-ref.js";

const cleanups: Array<() => void> = [];
afterEach(() => {
	for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function createRuntime() {
	const cwd = mkdtempSync(join(tmpdir(), "pizza-switch-session-"));
	cleanups.push(() => rmSync(cwd, { recursive: true, force: true }));
	const store = new SqliteEventStore("switch-ws", ":memory:");
	cleanups.push(() => store.close());
	const manager = new SessionManager(store, store);
	const runtime = new EventSourcedRuntime({
		cwd,
		agentDir: cwd,
		store,
		sessionManager: manager,
		toolRegistry: { get: () => undefined, list: () => [] },
		tools: [],
		systemPrompt: "test",
		model: { provider: "test", model_id: "test" },
		llmClient: {
			async complete() {
				return {
					content: [{ type: "text", text: "reply" }],
					provider: "test",
					model: "test",
					usage: { input: 0, output: 0, cache_read: 0, cache_write: 0, total: 0, cost: 0 },
					stopReason: "stop",
				};
			},
		},
	});
	cleanups.push(() => runtime.dispose());
	return { store, manager, runtime };
}

describe("EventSourcedRuntime.switchSession", () => {
	it("accepts an event-session ref and switches to that session", () => {
		const { store, manager, runtime } = createRuntime();
		const first = manager.createSession("user_explicit", "first");
		const second = manager.createSession("user_explicit", "second");
		expect(manager.getActiveSessionId()).toBe(second.session_id);

		runtime.switchSession(makeSessionRef(store.workspace_id, first.session_id));

		expect(manager.getActiveSessionId()).toBe(first.session_id);
	});

	it("rejects a session ref from another workspace", () => {
		const { manager, runtime } = createRuntime();
		const first = manager.createSession("user_explicit", "first");

		expect(() => runtime.switchSession(makeSessionRef("other-ws", first.session_id))).toThrow(
			/different workspace: other-ws/,
		);
		expect(manager.getActiveSessionId()).toBe(first.session_id);
	});
});

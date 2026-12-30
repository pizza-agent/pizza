import { describe, expect, it } from "vitest";
import { SqliteEventStore } from "../src/core/event-store/sqlite-store.js";
import { SessionScopedStore } from "../src/core/event-store/session-scoped-store.js";
import { SessionManager } from "../src/core/projection/session-manager.js";

/**
 * Caller-supplied session ids — idempotent session adoption & isolation.
 */
describe("SDK caller-supplied sessionId (useSession)", () => {
	function setup() {
		const store = new SqliteEventStore("ws_tenancy", ":memory:");
		return { store, sessionManager: new SessionManager(store, store) };
	}

	function say(store: SqliteEventStore, sessionId: string, text: string) {
		new SessionScopedStore(store, sessionId).append({
			actor_id: "user",
			type: "USER_MESSAGE",
			payload: { content: text },
		});
	}

	it("adopts the caller's id verbatim", () => {
		const { sessionManager } = setup();
		const session = sessionManager.useSession("user-1024");
		expect(session.session_id).toBe("user-1024");
		expect(sessionManager.getActiveSessionId()).toBe("user-1024");
	});

	it("resumes the same session when reconnecting with the same id", () => {
		const { sessionManager } = setup();
		sessionManager.useSession("user-a");
		const first = sessionManager.getActiveSessionId();

		sessionManager.useSession("user-b");
		expect(sessionManager.getActiveSessionId()).not.toBe(first);

		sessionManager.useSession("user-a");
		expect(sessionManager.getActiveSessionId()).toBe(first);
	});

	it("isolates context between sessions", () => {
		const { store, sessionManager } = setup();
		sessionManager.useSession("user-a");
		say(store, "user-a", "my salary is 100k");
		sessionManager.useSession("user-b");
		say(store, "user-b", "hello from b");

		const texts = JSON.stringify(sessionManager.getActiveSession().buildContext().messages);
		expect(texts).toContain("hello from b");
		expect(texts).not.toContain("100k");
	});

	it("survives a restart: index reload keeps sessions separate", () => {
		const { store, sessionManager } = setup();
		sessionManager.useSession("user-a");
		say(store, "user-a", "from a");
		sessionManager.useSession("user-b");
		say(store, "user-b", "from b");

		const reloaded = new SessionManager(store, store);
		reloaded.useSession("user-a");
		const texts = JSON.stringify(reloaded.getActiveSession().buildContext().messages);
		expect(texts).toContain("from a");
		expect(texts).not.toContain("from b");
	});
});

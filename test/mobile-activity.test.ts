import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { mobileActivity, mobileOverview } from "../packages/rpc/mobile-activity.js";
import { handleMobile, type MobileMain } from "../src/core/account/mobile-session.js";
import { SqliteEventStore } from "../src/core/event-store/sqlite-store.js";
import type { EventSourcedRuntime } from "../src/core/runtime/runtime.js";

it("limits activity to active local sessions and projects file stats without file contents", () => {
	const dir = mkdtempSync(join(tmpdir(), "pizza-mobile-"));
	const path = join(dir, "events.sqlite");
	const store = new SqliteEventStore("project", path);
	try {
		const missing = join(dir, "missing.sqlite");
		expect(mobileOverview(missing, "missing")).toEqual([]);
		expect(existsSync(missing)).toBe(false);
		store.saveSessionIndex({ sessions: ["active", "background", "closed"].map(status => ({
			session_id: status, workspace_id: "project", created_at: 1, created_by: "user_explicit",
			status: status as "active" | "background" | "closed", name: status + " title",
		})) });
		for (const session_id of ["active", "background", "closed"]) {
			const meta = { actor_id: "runtime", session_id };
			store.append({ ...meta, type: "USER_MESSAGE", payload: { content: "private prompt" } });
			store.append({ ...meta, type: "USER_REJECTION", payload: { intent_event_id: "intent", reason: "private" } });
			store.append({ ...meta, type: "FILE_MUTATION_APPLIED", payload: { path: "C:\\private\\file.ts", diff: "-old\n+private\n+words" } });
			store.append({ ...meta, type: "FILE_MUTATION_APPLIED", payload: { path: "/private/.env" } });
			store.append({ ...meta, type: "TOOL_EXECUTION_END", payload: { result: ["private"], is_error: true } });
			store.append({ ...meta, type: "AGENT_TURN_COMPLETED", payload: { reason: "error", error_message: "private" } });
		}
		const before = store.query({}).length;
		const runtime = { store } as EventSourcedRuntime;
		const events = mobileActivity(runtime, "active", []);
		expect(events.map(e => e.kind)).toEqual(["failed", "toolFailed", "file", "file", "denied", "started"]);
		expect(events[2].file).toBeUndefined();
		expect(events[3]).toMatchObject({ file: "file.ts", added: 2, removed: 1 });
		expect(JSON.stringify(events)).not.toMatch(/private|background|closed|\.env/);
		const overview = mobileOverview(path, "project");
		expect(overview.map(e => e.kind)).toEqual(["failed", "denied"]);
		expect(overview[0]).toMatchObject({ title: "active title", sessionId: "active", workspaceId: "project" });
		expect(JSON.stringify(overview)).not.toMatch(/private|background|closed|file.ts/);
		expect(mobileOverview(path, "other")).toEqual([]);
		expect(store.query({})).toHaveLength(before);
		expect(mobileActivity(runtime, "another", [])).toEqual([]);
		store.append({ actor_id: "runtime", session_id: "active", type: "AGENT_TURN_COMPLETED", payload: { reason: "stop" } });
		expect(mobileActivity(runtime, "active", [])[0].kind).toBe("finished");
	} finally {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("only branches at a visible user message in the idle foreground session", () => {
	const main: MobileMain = {
		session: () => ({ sessionId: "current", running: false }),
		messages: () => [{ role: "user", text: "request", id: "u" }, { role: "assistant", text: "answer", id: "a" }],
		prompt: vi.fn(), stop: vi.fn(), fork: vi.fn(),
	};
	const request = { type: "fork", eventId: "u", sessionId: "current" } as const;
	for (const change of [{ sessionId: "other" }, { eventId: "a" }, { eventId: "expired" }]) {
		expect(handleMobile(main, { ...request, ...change }, vi.fn()).error).toBe("stale");
	}
	expect(handleMobile({ ...main, session: () => ({ sessionId: "current", running: true }) }, request, vi.fn()).error).toBe("busy");
	expect(main.fork).not.toHaveBeenCalled();
	expect(handleMobile(main, request, vi.fn())).toEqual({});
	expect(main.fork).toHaveBeenCalledExactlyOnceWith("u");
});

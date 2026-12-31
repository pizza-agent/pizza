import { describe, expect, it, vi } from "vitest";
import { handleMobile, type MobileMain } from "../src/core/account/mobile-session.js";
import { mobileApprovals } from "../packages/rpc/mobile.js";
import type { EventSourcedRuntime } from "../src/core/runtime/runtime.js";

describe("workspace mobile permissions", () => {
	const decision = { type: "decision", sessionId: "s", turnId: "t", decision: "allow", intentId: "i" } as const;
	function session() {
		let live = true;
		return {
			session: () => ({ sessionId: "s", running: true, turnId: "t" }),
			messages: () => [],
			details: vi.fn(() => ({ approvals: [], sessions: [] })),
			prompt: vi.fn(async () => {}), stop: vi.fn(),
			activate: vi.fn(() => true),
			decide: vi.fn((_session, id, _allow) => {
				if (!live || id !== "i") return false;
				live = false;
				return true;
			}),
		} satisfies MobileMain;
	}
	it("exposes conversations, workspace actions and approvals under one mobile grant", () => {
		const main = session();
		const { snapshot } = handleMobile(main, { type: "snapshot" }, vi.fn());
		expect(snapshot).toMatchObject({ sessions: [], approvals: [] });
		for (const request of [decision, { type: "activate", sessionId: "s", targetId: "x" }, { type: "create", sessionId: "s" }] as const) {
			expect(handleMobile(main, request, vi.fn()).error).toBeUndefined();
		}
		expect(main.decide).toHaveBeenCalledExactlyOnceWith("s", "i", true);
		expect(main.activate).toHaveBeenCalledTimes(2);
	});
	it("rejects stale session, turn, intent and already resolved decisions", () => {
		const main = session();
		for (const diff of [{ sessionId: "wrong" }, { turnId: "old" }, { intentId: "expired" }]) {
			expect(handleMobile(main, { ...decision, ...diff }, vi.fn()).error).toBe("stale");
		}
		expect(handleMobile(main, decision, vi.fn()).error).toBeUndefined();
		expect(main.decide).toHaveBeenCalledWith("s", "i", true);
		expect(handleMobile(main, { ...decision, decision: "deny" }, vi.fn()).error).toBe("stale");
	});
	it.each(["x".repeat(4097), "token=fixture", "a\u202eb", "[REDACTED]"])("withholds unsafe or incomplete operation details", command => {
		const runtime = {
			pendingApprovalIds: () => ["i"],
			store: { get: () => ({ type: "INTENT_TOOL_CALL", session_id: "s", payload: { tool_name: "cli", arguments: { command } } }) },
		} as unknown as EventSourcedRuntime;
		expect(mobileApprovals(runtime, "s")).toMatchObject([{ desktopOnly: true, detail: "" }]);
	});
});

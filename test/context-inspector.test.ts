import { describe, expect, it } from "vitest";
import {
	selectInspectorTab,
	toInspectorEvents,
	toMemoryItems,
} from "../apps/web/src/lib/context-inspector";

const rows = [
	{
		event_id: "e1",
		sequence: 1,
		type: "USER_MESSAGE",
		session_id: "s1",
		payload: { content: "We need to keep the public API stable." },
	},
	{
		event_id: "e2",
		sequence: 2,
		type: "TOOL_EXECUTION_END",
		session_id: "s1",
		payload: { result: [{ type: "text", text: "tool output" }], is_error: false },
	},
	{
		event_id: "e3",
		sequence: 3,
		type: "USER_MESSAGE",
		session_id: "s1",
		payload: { content: "Create a branch named refactor." },
	},
];

describe("context inspector adapter", () => {
	it("preserves real sequence and filters sessions", () => {
		const events = toInspectorEvents(rows as never, "s1");
		expect(events.map((event) => event.sequence)).toEqual([1, 2, 3]);
		expect(events.map((event) => event.event_id)).toEqual(["e1", "e2", "e3"]);
	});

	it("falls back to chronological position for older servers", () => {
		const events = toInspectorEvents(
			[
				{ event_id: "a", type: "USER_MESSAGE", session_id: "s1", payload: { content: "first constraint" } },
				{ event_id: "b", type: "USER_MESSAGE", session_id: "s1", payload: { content: "second constraint" } },
			] as never,
			"s1",
		);
		expect(events.map((event) => event.sequence)).toEqual([1, 2]);
	});

	it("keeps early constraints in pins even when the recent page has only later events", () => {
		const allUsers = toInspectorEvents(rows.filter((row) => row.type === "USER_MESSAGE") as never, "s1");
		const recentPage = toInspectorEvents(rows.slice(1) as never, "s1");
		const pins = selectInspectorTab("pins", recentPage, allUsers, "");
		expect(pins?.evidence.some((item) => item.summary.includes("public API stable"))).toBe(true);
	});

	it("returns no path selection without a path", () => {
		expect(selectInspectorTab("path", toInspectorEvents(rows as never, "s1"), [], "")).toBeNull();
	});

	it("merges saved memories into pins like the CLI does", () => {
		const memories = toMemoryItems([
			{
				id: "mem_1",
				kind: "constraint",
				text: "never change the public API",
				scope: "project",
				confidence: 1,
				createdAt: 0,
				updatedAt: 0,
			},
		]);
		const pins = selectInspectorTab("pins", toInspectorEvents(rows as never, "s1"), toInspectorEvents(rows as never, "s1"), "", memories);
		expect(pins?.evidence.some((item) => item.type === "MEMORY" && item.summary.includes("never change the public API"))).toBe(true);
	});

	it("sanitizes unknown memory kind/scope from the wire", () => {
		const items = toMemoryItems([
			{ id: "mem_x", kind: "bogus", text: "note", scope: "nowhere", confidence: 1, createdAt: 0, updatedAt: 0 },
		]);
		expect(items[0].kind).toBe("fact");
		expect(items[0].scope).toBe("project");
		expect(items[0].createdBy).toBe("user_explicit");
	});
});

import { describe, it, expect } from "vitest";
import { mergeWindowBoundary } from "../apps/web/src/lib/timeline-windows";
import type { TimelineItem } from "../apps/web/src/components/Conversation";

function toolCard(id: string, extra: Partial<TimelineItem> = {}): TimelineItem {
	return { id, role: "tool", title: "bash", text: "", status: "DONE", toolName: "bash", toolArgs: "ls", ...extra };
}

function orphanResult(callId: string, extra: Partial<TimelineItem> = {}): TimelineItem {
	return { id: `orphan-${callId}`, role: "tool", title: "bash", text: "", status: "DONE", toolName: "bash", toolResult: "output text", ...extra };
}

function userMsg(id: string): TimelineItem {
	return { id, role: "user", title: "You", text: "hi", status: "" };
}

describe("mergeWindowBoundary", () => {
	it("concatenates when no pair is split", () => {
		const prepend = [userMsg("hist-1"), toolCard("call_a", { toolResult: "done" })];
		const existing = [userMsg("hist-5")];
		const merged = mergeWindowBoundary(prepend, existing);
		expect(merged.map((i) => i.id)).toEqual(["hist-1", "call_a", "hist-5"]);
	});

	it("merges a split tool pair across the boundary", () => {
		const prepend = [userMsg("hist-1"), toolCard("call_b", { toolStartedAt: 1000 })];
		const existing = [orphanResult("call_b", { timestamp: 2500 }), userMsg("hist-6")];
		const merged = mergeWindowBoundary(prepend, existing);
		expect(merged).toHaveLength(3);
		const card = merged[1];
		expect(card.id).toBe("call_b");
		expect(card.toolResult).toBe("output text");
		expect(card.toolDurationMs).toBe(1500);
		// The orphan is consumed, not duplicated.
		expect(merged.filter((i) => i.id === "orphan-call_b")).toHaveLength(0);
	});

	it("merges multiple consecutive split pairs in order", () => {
		const prepend = [toolCard("call_1"), toolCard("call_2")];
		const existing = [orphanResult("call_1"), orphanResult("call_2"), userMsg("hist-9")];
		const merged = mergeWindowBoundary(prepend, existing);
		expect(merged).toHaveLength(3);
		expect(merged[0].toolResult).toBe("output text");
		expect(merged[1].toolResult).toBe("output text");
	});

	it("leaves orphans whose call is in a still-unloaded earlier window", () => {
		const prepend = [userMsg("hist-2")];
		const existing = [orphanResult("call_missing"), userMsg("hist-6")];
		const merged = mergeWindowBoundary(prepend, existing);
		expect(merged.map((i) => i.id)).toEqual(["hist-2", "orphan-call_missing", "hist-6"]);
	});

	it("handles empty sides", () => {
		expect(mergeWindowBoundary([], [userMsg("a")])).toHaveLength(1);
		expect(mergeWindowBoundary([userMsg("a")], [])).toHaveLength(1);
	});
});

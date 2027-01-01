import { describe, it, expect } from "vitest";
import {
	aggregateGroupFileChanges,
	assistantEndStatus,
	buildConversationBlocks,
	compactDisplayPath,
	describeToolCall,
	findFinalAssistantItemIds,
	settleToolApproval,
	summarizeActivityGroup,
} from "../apps/web/src/lib/conversation-groups";
import type { TimelineItem } from "../apps/web/src/components/Conversation";
import type { InteractionRecord } from "../apps/web/src/lib/interactions";

function user(id: string, text = "hello"): TimelineItem {
	return { id, role: "user", title: "You", text, status: "" };
}

function assistant(id: string, extra: Partial<TimelineItem> = {}): TimelineItem {
	return { id, role: "assistant", title: "Pizza", text: "", status: "DONE", streaming: false, ...extra };
}

function cliTool(id: string, command: string, extra: Partial<TimelineItem> = {}): TimelineItem {
	return {
		id,
		role: "tool",
		title: "cli",
		text: "",
		status: "DONE",
		streaming: false,
		toolName: "cli",
		toolArgs: JSON.stringify({ command }),
		...extra,
	};
}

describe("settleToolApproval", () => {
	it("keeps the phone decision in either delivery order and isolates reused tool call IDs", () => {
		const old = cliTool("call", "write", { status: "PENDING", pendingApproval: { intentEventId: "old", status: "pending" } });
		const next = cliTool("call", "write", { status: "PENDING", pendingApproval: { intentEventId: "next", status: "pending" } });
		const settled = settleToolApproval([old, next], "old", "rejected");
		expect(settled[0]).toMatchObject({ status: "REJECTED", pendingApproval: { status: "rejected" } });
		expect(settled[1]).toBe(next);
		expect(settleToolApproval(settled, "old", "stale")[0]).toBe(settled[0]);
		const stale = settleToolApproval([old], "old", "stale");
		expect(stale[0].pendingApproval?.status).toBe("stale");
		expect(settleToolApproval(stale, "old", "approved")[0].pendingApproval?.status).toBe("approved");
	});
});

describe("compactDisplayPath", () => {
	it("keeps short paths intact and trims deeply nested ones to 3 segments", () => {
		expect(compactDisplayPath("src/App.tsx")).toBe("src/App.tsx");
		expect(compactDisplayPath("./apps/web/src/components/Conversation.tsx")).toBe("…/src/components/Conversation.tsx");
	});
});

describe("describeToolCall", () => {
	it("parses _read with path and line range", () => {
		const info = describeToolCall(cliTool("t1", "_read apps/web/src/components/Conversation.tsx 10 90"));
		expect(info.category).toBe("read");
		expect(info.verbKey).toBe("read");
		expect(info.subject).toBe("…/src/components/Conversation.tsx");
		expect(info.fullSubject).toBe("apps/web/src/components/Conversation.tsx");
		expect(info.detail).toBe("L10–99");
	});

	it("parses _edit and _write with semantic verbs", () => {
		const editInfo = describeToolCall(cliTool("t2", "_edit src/index.ts replace 1:2"));
		expect(editInfo.category).toBe("edit");
		expect(editInfo.verbKey).toBe("edit");
		expect(editInfo.subject).toBe("src/index.ts");

		const writeInfo = describeToolCall(cliTool("t3", "_write docs/notes.md <<EOF\nhi\nEOF"));
		expect(writeInfo.category).toBe("edit");
		expect(writeInfo.verbKey).toBe("write");
		expect(writeInfo.subject).toBe("docs/notes.md");
	});

	it("classifies read-only shell commands vs mutating/execution commands", () => {
		expect(describeToolCall(cliTool("s1", "rg -n ToolCard apps/web/src")).category).toBe("search");
		expect(describeToolCall(cliTool("s2", "cd apps/web && git status")).category).toBe("search");
		expect(describeToolCall(cliTool("s3", "npm test")).category).toBe("command");
		expect(describeToolCall(cliTool("s4", "ls > out.txt")).category).toBe("command");
	});

	it("parses _skill and _tell commands", () => {
		const skillInfo = describeToolCall(cliTool("k1", "_skill load --name design-taste"));
		expect(skillInfo.category).toBe("skill");
		expect(skillInfo.verbKey).toBe("skillLoad");
		expect(skillInfo.subject).toBe("design-taste");

		const tellInfo = describeToolCall(cliTool("m1", "_tell send --to backend 'please deploy'"));
		expect(tellInfo.category).toBe("tell");
		expect(tellInfo.tellInfo).toEqual({ action: "send", to: "backend" });

		const statusTell = describeToolCall(cliTool("m2", "_tell status"));
		expect(statusTell.category).toBe("tell");
		expect(statusTell.verbKey).toBe("tellStatus");
		expect(statusTell.tellInfo).toEqual({ action: "status" });

		const badTell = describeToolCall(cliTool("m3", "_tell unknown"));
		expect(badTell.category).toBe("tell");
		expect(badTell.verbKey).toBe("tell");
		expect(badTell.subject).toBe("unknown");

		const wtCreate = describeToolCall(cliTool("w1", "_worktree create feat/auth --from main"));
		expect(wtCreate.category).toBe("session");
		expect(wtCreate.verbKey).toBe("worktreeCreate");
		expect(wtCreate.subject).toBe("feat/auth --from main");
	});
});

describe("buildConversationBlocks", () => {
	it("groups consecutive tools and intermediate thinking-only turns into one activity block", () => {
		const items: TimelineItem[] = [
			user("u1", "fix bug"),
			assistant("a1", { thinking: "Let me inspect the files first." }),
			cliTool("t1", "_read src/a.ts"),
			assistant("a2", { thinking: "Found the issue, now editing." }),
			cliTool("t2", "_edit src/a.ts replace 1:2"),
			cliTool("t3", "npm test"),
			assistant("a3", { text: "All fixed!" }),
		];
		const blocks = buildConversationBlocks(items, [], false);
		expect(blocks.map((b) => b.kind)).toEqual(["item", "activity", "item"]);
		const activity = blocks[1];
		expect(activity.kind).toBe("activity");
		if (activity.kind === "activity") {
			expect(activity.entries.map((e) => `${e.kind}:${e.item.id}`)).toEqual([
				"thinking:a1",
				"tool:t1",
				"thinking:a2",
				"tool:t2",
				"tool:t3",
			]);
		}
	});

	it("keeps isolated thinking-only assistant turns standalone when no tools are adjacent", () => {
		const items: TimelineItem[] = [
			user("u1"),
			assistant("a1", { thinking: "Thinking before answering…", streaming: true }),
		];
		const blocks = buildConversationBlocks(items, [], false);
		expect(blocks.map((b) => b.kind)).toEqual(["item", "item"]);
	});

	it("keeps an active tool group open during inter-tool empty streaming placeholders", () => {
		const items: TimelineItem[] = [
			user("u1", "run multi-step task"),
			cliTool("t1", "git status"),
			assistant("a-wait", { streaming: true, status: "STREAMING", text: "" }),
		];
		const blocks = buildConversationBlocks(items, [], false);
		expect(blocks.map((b) => b.kind)).toEqual(["item", "activity"]);
		const activity = blocks[1];
		expect(activity.kind).toBe("activity");
		if (activity.kind === "activity") {
			expect(activity.waitingNext).toBe(true);
			expect(activity.entries.map((e) => e.item.id)).toEqual(["t1"]);
		}
	});

	it("never buries pending tool approvals or interaction cards inside an activity group", () => {
		const interaction: InteractionRecord = {
			id: "int-1",
			toolCallId: "t2",
			status: "pending",
			expiresAt: Date.now() + 60_000,
			card: { title: "Pick one" },
		} as InteractionRecord;

		const items: TimelineItem[] = [
			cliTool("t1", "_read src/a.ts"),
			cliTool("t2", "_interact"),
			cliTool("t3", "rm -rf build", {
				pendingApproval: { intentEventId: "ev-1", status: "pending", risk: "dangerous" },
			}),
			cliTool("t4", "_read src/b.ts"),
		];
		const blocks = buildConversationBlocks(items, [interaction], true);
		expect(blocks.map((b) => b.kind)).toEqual(["activity", "interaction", "item", "activity"]);
		expect(blocks[2].kind === "item" && blocks[2].item.id).toBe("t3");
	});

	it("promotes _tell send to standalone delegation blocks while keeping _tell list/status in activity groups", () => {
		const items: TimelineItem[] = [
			cliTool("t1", "_tell list"),
			cliTool("t2", '_tell send --to web --message "run tests"'),
			cliTool("t3", "_tell status"),
		];
		const blocks = buildConversationBlocks(items, [], false);
		expect(blocks.map((b) => b.kind)).toEqual(["activity", "delegation", "activity"]);
		if (blocks[1].kind === "delegation") {
			expect(blocks[1].item.id).toBe("t2");
			expect(blocks[1].tellInfo).toEqual({ action: "send", to: "web" });
		}
	});
});

describe("aggregateGroupFileChanges & summarizeActivityGroup", () => {
	it("merges repeated edits to the same file into a single summary entry", () => {
		const items: TimelineItem[] = [
			cliTool("t1", "_write src/new.ts", {
				fileChanges: [{ path: "src/new.ts", operation: "create", diff: "+1 a", additions: 1, deletions: 0, toolCallId: "t1" }],
			}),
			cliTool("t2", "_edit src/new.ts", {
				fileChanges: [{ path: "src/new.ts", operation: "modify", diff: "+2 b\n-1 a", additions: 1, deletions: 1, toolCallId: "t2" }],
			}),
			cliTool("t3", "_edit src/other.ts", {
				fileChanges: [{ path: "src/other.ts", operation: "modify", diff: "+5 c", additions: 1, deletions: 0, toolCallId: "t3" }],
			}),
		];
		const merged = aggregateGroupFileChanges(items);
		expect(merged).toHaveLength(2);
		expect(merged[0]).toMatchObject({
			path: "src/new.ts",
			operation: "create",
			additions: 2,
			deletions: 1,
		});
		expect(merged[0].diff).toBe("+1 a\n+2 b\n-1 a");
		expect(merged[1].path).toBe("src/other.ts");
	});

	it("summarizes counts, errors, wall-clock duration, and images accurately", () => {
		const blocks = buildConversationBlocks(
			[
				cliTool("t1", "_read src/a.ts", { toolStartedAt: 1000, toolDurationMs: 200 }),
				cliTool("t2", "_read src/b.ts", { toolStartedAt: 1050, toolDurationMs: 250 }),
				cliTool("t3", "rg foo src", { toolStartedAt: 1300, toolDurationMs: 100 }),
				cliTool("t4", "npm test", {
					toolStartedAt: 1400,
					toolDurationMs: 1200,
					isError: true,
					status: "ERROR",
					toolResult: "FAIL test/a.test.ts",
					toolImages: ["data:image/png;base64,abc"],
				}),
			],
			[],
			false,
		);
		expect(blocks).toHaveLength(1);
		const activity = blocks[0];
		if (activity.kind !== "activity") throw new Error("expected activity");
		const summary = summarizeActivityGroup(activity.entries);
		expect(summary.toolCount).toBe(4);
		expect(summary.counts.read).toBe(2);
		expect(summary.counts.search).toBe(1);
		expect(summary.counts.command).toBe(1);
		expect(summary.errorItems.map((i) => i.id)).toEqual(["t4"]);
		// Wall-clock span: (1400 + 1200) - 1000 = 1600ms (not 1750ms sum).
		expect(summary.totalDurationMs).toBe(1600);
		expect(summary.images).toEqual([{ src: "data:image/png;base64,abc", toolId: "t4" }]);
		expect(summary.running).toBe(false);
	});
});

describe("findFinalAssistantItemIds", () => {
	it("keeps actions off partial answers after an abort and a subsequent turn", () => {
		const blocks = buildConversationBlocks([
			user("u1"),
			assistant("a1", { text: "Still working", status: assistantEndStatus("aborted", true) }),
			user("u2"),
			assistant("a2", { text: "Done", status: assistantEndStatus("stop") }),
		], [], false);
		expect([...findFinalAssistantItemIds(blocks, false)]).toEqual(["a2"]);
	});

	it("hides narration before an interaction, standalone approval, or interrupted tool", () => {
		const interaction = { id: "int-1", toolCallId: "ask", status: "pending" } as InteractionRecord;
		for (const card of [
			cliTool("ask", "_interact"),
			cliTool("approve", "_write file", { pendingApproval: { intentEventId: "ev-1", status: "pending", risk: "moderate" } }),
			cliTool("cancelled", "_read file", { status: "INTERRUPTED" }),
		]) {
			const items = [user("u1"), assistant("a1", { text: "Done" }), user("u2"), assistant("a2", { text: "Checking" }), card];
			const blocks = buildConversationBlocks(items, [interaction], true);
			expect([...findFinalAssistantItemIds(blocks, false)]).toEqual(["a1"]);
			items.push(assistant("a3", { text: "Finished" }));
			expect([...findFinalAssistantItemIds(buildConversationBlocks(items, [interaction], true), false)]).toEqual(["a1", "a3"]);
		}
	});
	it("marks only the final assistant text reply per turn and hides actions on intermediate narration", () => {
		const blocks = buildConversationBlocks(
			[
				user("u1", "fix bug"),
				assistant("a1", { text: "Let me inspect the code first." }),
				cliTool("t1", "_read src/a.ts"),
				assistant("a2", { text: "Found it, applying patch now." }),
				cliTool("t2", "_edit src/a.ts replace 1:2"),
				assistant("a3", { text: "Fixed the bug and verified tests." }),
				user("u2", "next question"),
				assistant("a4", { text: "Part 1" }),
				assistant("a5", { text: "Part 2 (final)" }),
			],
			[],
			false,
		);

		const completed = findFinalAssistantItemIds(blocks, false);
		expect([...completed]).toEqual(["a3", "a5"]);

		// While the trailing turn is still streaming, only prior completed turns show actions.
		const streaming = findFinalAssistantItemIds(blocks, true);
		expect([...streaming]).toEqual(["a3"]);
	});

	it("omits actions on intermediate narration followed by a tool activity with no final reply", () => {
		const blocks = buildConversationBlocks(
			[
				user("u1", "run check"),
				assistant("a1", { text: "Running check..." }),
				cliTool("t1", "npm test"),
			],
			[],
			false,
		);
		expect([...findFinalAssistantItemIds(blocks, false)]).toEqual([]);
	});
});

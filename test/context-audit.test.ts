import { beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteEventStore } from "../src/core/event-store/sqlite-store.js";
import { auditContext } from "../src/core/context/context-audit.js";
import type { PersonalMemoryItem } from "../src/core/context/personal-memory.js";
import { contextCommand } from "../src/builtin-extensions/context-router/index.js";
import type { ExtensionContext } from "../src/core/extensions/types.js";

describe("context audit", () => {
	let store: SqliteEventStore;
	let ctx: ExtensionContext;

	beforeEach(() => {
		store = new SqliteEventStore("context-audit", ":memory:");
		store.append({
			actor_id: "user",
			type: "USER_MESSAGE",
			payload: { content: "We need to keep the public API stable and only edit source files." },
			thread_id: "thread-a",
		});
		store.append({
			actor_id: "runtime",
			type: "TOOL_EXECUTION_END",
			payload: { tool_call_id: "tc1", tool_name: "read", result: [{ type: "text", text: "latest observation" }], is_error: false },
			thread_id: "thread-a",
		});
		ctx = {
			cwd: "/workspace",
			sessionManager: {
				eventStore: store,
				projection: {
					getDescriptor: () => ({
						session_id: "s1",
						thread_id: "thread-a",
						workspace_id: "ws1",
						event_range: { start_event_id: "ORIGIN", end_event_id: "HEAD" },
						created_by: "user_explicit",
						created_at: 0,
					}),
				},
			},
		} as unknown as ExtensionContext;
	});

	it("flags early constraints absent from the recent window", () => {
		for (let i = 0; i < 20; i++) {
			store.append({
				actor_id: "runtime",
				type: "TOOL_EXECUTION_END",
				payload: {
					tool_call_id: `recent_${i}`,
					tool_name: "read",
					result: [{ type: "text", text: `recent observation ${i} ` + "x".repeat(800) }],
					is_error: false,
				},
				thread_id: "thread-a",
			});
		}
		const audit = auditContext(store.query({}), { pinsBudget: 2000, recentBudget: 100 });
		expect(audit.pinsOnly.some((item) => item.type === "USER_MESSAGE")).toBe(true);
		expect(audit.recentOnly.some((item) => item.type === "TOOL_EXECUTION_END")).toBe(true);
		expect(audit.risk).toBe("high");
		expect(audit.markdown).toContain("GoalPins");
		expect(audit.recommendation).toContain("GoalPins");
	});

	it("does not flag when the recent window contains the pin", () => {
		const audit = auditContext(store.query({}), { pinsBudget: 100, recentBudget: 2000 });
		expect(audit.pinsOnly).toHaveLength(0);
		expect(audit.risk).toBe("low");
	});

	it("reports saved memories as structural pins outside the pins-only risk analysis", () => {
		const memory: PersonalMemoryItem = {
			id: "mem_stable",
			kind: "constraint",
			text: "never change the public API",
			scope: "project",
			sourceEventId: "not-in-recent",
			workspaceId: "ws1",
			confidence: 1,
			createdAt: 0,
			updatedAt: 0,
			createdBy: "user_explicit",
		};
		const audit = auditContext(store.query({}), {
			pinsBudget: 2000,
			recentBudget: 2000,
			memories: [memory],
		});
		const pinned = audit.memoryEvidence.find((item) => item.type === "MEMORY");
		expect(pinned?.eventId).toBe("memory:mem_stable");
		expect(pinned?.summary).toContain("never change the public API");
		expect(audit.pinsOnly.some((item) => item.type === "MEMORY")).toBe(false);
		expect(audit.recent.evidence.some((item) => item.eventId === "memory:mem_stable")).toBe(false);
		// Memories alone must not escalate risk: they can never be in the recent
		// window by design, so counting them would make every audit high-risk.
		expect(audit.risk).not.toBe("high");
		expect(audit.markdown).toContain("Memories: 1");
	});

	it("parses and executes _context audit", async () => {
		expect(contextCommand.parseArguments?.(["audit", "--budget", "1000", "--json"], undefined, {})).toMatchObject({
			subcommand: "audit",
			budget: 1000,
			json: true,
		});
		expect(
			contextCommand.parseArguments?.(["audit", "--pins-budget", "800", "--recent-budget", "3000"], undefined, {}),
		).toMatchObject({
			subcommand: "audit",
			pinsBudget: 800,
			recentBudget: 3000,
		});
		expect(contextCommand.classify?.({ subcommand: "audit" })).toMatchObject({ category: "file_read" });
		const result = await contextCommand.execute("ctx-audit", { subcommand: "audit" }, undefined, undefined, ctx);
		expect((result.content[0] as { text: string }).text).toContain("Context audit");
	});

	it("merges saved memories into _context audit the same way pins does", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pizza-context-audit-"));
		const previous = process.env.PIZZA_CODING_AGENT_DIR;
		process.env.PIZZA_CODING_AGENT_DIR = dir;
		try {
			const eventId = store.query({})[0]?.event_id;
			await contextCommand.execute(
				"ctx-remember",
				{ subcommand: "remember", eventId, scope: "project", kind: "constraint" },
				undefined,
				undefined,
				ctx,
			);
			const result = await contextCommand.execute(
				"ctx-audit-memory",
				{ subcommand: "audit", budget: 2000 },
				undefined,
				undefined,
				ctx,
			);
			const audit = result.details as {
				memoryEvidence: Array<{ type: string; summary: string }>;
				pinsOnly: Array<{ type: string; summary: string }>;
				risk: string;
			};
			expect(audit.memoryEvidence.some((item) => item.type === "MEMORY" && item.summary.includes("public API stable"))).toBe(true);
			expect(audit.pinsOnly.some((item) => item.type === "MEMORY")).toBe(false);
			expect(contextCommand.classify?.({ subcommand: "audit" })?.category).toBe("file_read");
		} finally {
			if (previous === undefined) delete process.env.PIZZA_CODING_AGENT_DIR;
			else process.env.PIZZA_CODING_AGENT_DIR = previous;
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

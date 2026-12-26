import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GatewayTellState } from "../packages/gateway/protocol.js";
import type { ScheduledTaskSummary } from "../packages/protocol/index.js";
import { SqliteEventStore } from "../src/core/event-store/sqlite-store.js";
import { createInteraction, answerInteraction } from "../src/core/interaction/store.js";
import { projectOpenTasks } from "../src/core/projection/open-tasks.js";
import { createOpenTasksCommand } from "../src/core/tools/open-tasks.js";

describe("Main open tasks", () => {
	let store: SqliteEventStore;
	beforeEach(() => { store = new SqliteEventStore("main", ":memory:"); });
	afterEach(() => {
		store.close();
		vi.unstubAllEnvs();
	});

	const schedulerTask: ScheduledTaskSummary = {
		id: "daily", name: "Briefing", scope: "main", prompt: "private prompt", enabled: true,
		schedule: { mode: "daily", times: [{ hour: 12, minute: 0 }] }, nextRunAt: Date.now() + 86400000,
		createdBy: "user", createdAt: 1, updatedAt: 1, sessionTarget: { kind: "pinned", sessionId: "A" },
	};
	const tell: GatewayTellState = {
		messageId: "out", from: "agent:/main", to: "/project", preview: "progress", state: "delivered",
		origin: { workspaceId: "main", threadId: "a", sessionId: "A" }, createdAt: 2, updatedAt: 2,
	};
	const question = { title: "Destination?", fields: [{ id: "city", type: "text", label: "City" }] };

	it("projects active Main work across threads and excludes finished, expired or foreign items", () => {
		store.append({ type: "GOAL_CREATED", actor_id: "user", payload: { goal_id: "g", title: "work" } });
		for (const id of ["waiting", "done"]) {
			store.append({ type: "TASK_CREATED", actor_id: "agent", thread_id: "a",
				payload: { task_id: id, goal_id: "g", title: id, priority: "high" } });
		}
		store.append({ type: "TASK_COMPLETED", actor_id: "agent", payload: { task_id: "done", summary: "ok" } });
		const skipped = createInteraction(store, "a", "1", question);
		answerInteraction(store, "a", skipped.id, { kind: "skip" });
		createInteraction(store, "a", "2", { ...question, expiresInMinutes: 1 });
		const pending = createInteraction(store, "b", "3", question);
		const head = store.head_sequence;
		const items = projectOpenTasks(store, "/main", [
			schedulerTask, { ...schedulerTask, scope: "workspace" }, { ...schedulerTask, maxRuns: 1, runCount: 1 },
			{ ...schedulerTask, enabled: false }, { ...schedulerTask, nextRunAt: null },
		], [
			tell, { ...tell, state: "replied" }, { ...tell, from: "agent:/other" },
			{ ...tell, origin: { ...tell.origin!, workspaceId: "other" } },
		], Date.now() + 120000);
		expect(items.map((item) => item.id).sort()).toEqual(["daily", "out", pending.id, "waiting"].sort());
		expect(items).toContainEqual(expect.objectContaining({ source: "question", threadId: "b" }));
		expect(items).toContainEqual(expect.objectContaining({ source: "delegation", sessionId: "A" }));
		expect(JSON.stringify(items)).not.toContain("private prompt");
		expect(store.head_sequence).toBe(head);
	});

	it("paginates without starting a gateway and reports incomplete coverage", async () => {
		vi.stubEnv("PIZZA_GATEWAY_SOCKET", "/nonexistent/pizza-task-test.sock");
		for (let i = 0; i < 21; i++) createInteraction(store, String(i), String(i), question);
		const command = createOpenTasksCommand(store, "/main", "/nonexistent", () => ({ list: () => [] }) as never);
		expect(() => command.parseArguments!(["--offset", "-1"])).toThrow("Usage");
		expect(command.parseArguments!(["--offset", "20"])).toEqual({ offset: 20 });
		const page = async (offset: number) => {
			const result = await command.execute("call", { offset }, undefined, undefined, {} as never);
			return result.details;
		};
		expect(await page(0)).toMatchObject({ total: 21, nextOffset: 20, warnings: [expect.stringMatching(/Gateway/)] });
		expect(await page(20)).toMatchObject({ total: 21, items: [expect.objectContaining({ source: "question" })] });
	});
});

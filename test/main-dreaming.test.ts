import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { initializeMainAgent, loadLongTermMemory } from "../src/core/agent/main-agent.js";
import { DREAM_NOTES, loadMainProfile } from "../src/core/agent/main-profile.js";
import { SqliteEventStore } from "../src/core/event-store/sqlite-store.js";
import type { LLMClient, LLMResponse } from "../src/core/runtime/llm-types.js";
import { pendingDream } from "../src/core/scheduler/dream-state.js";
import { MainDreaming } from "../src/core/scheduler/dreaming.js";

const at = (day: number, hour: number, minute = 0) => new Date(2026, 0, day, hour, minute).getTime();
const night = at(1, 3);
const yesterday = at(0, 18);
const date = "2025-12-31";
const usage = { input: 400, output: 60, cache_read: 0, cache_write: 0, total: 460, cost: 0.001 };
const report = {
	summary: "今天整理了笔记。", lessons: ["先核对原文。"], open: ["复查草稿。"], conflicts: [],
	memories: [{ turn: 0, quote: "我喜欢中文回答" }],
};
function response(value: unknown = report): LLMResponse {
	return {
		content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value) }],
		provider: "fake", model: "fake", usage, stopReason: "stop",
	};
}

describe("Main nightly dreams", () => {
	let dir: string;
	let roots: { mainDir: string; memoryDir: string };
	let journal: string;
	let notes: string;
	let store: SqliteEventStore;
	let busy: boolean;
	let dreaming: MainDreaming;
	const complete = vi.fn<LLMClient["complete"]>();
	function create() {
		return new MainDreaming({
			roots, store, busy: () => busy, client: () => ({ complete }),
			model: () => ({ provider: "fake", model_id: "fake" }),
		});
	}
	function user(content = "我喜欢中文回答", thread = "chat", timestamp = yesterday, background = false) {
		store.append({ type: "USER_MESSAGE", actor_id: "user", thread_id: thread, timestamp,
			payload: { content, interaction_origin: background ? "background" : "direct" } });
	}
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "pizza-night-"));
		roots = { mainDir: join(dir, "main"), memoryDir: join(dir, "main", "memory") };
		initializeMainAgent(roots.mainDir);
		journal = join(roots.memoryDir, "journal", date + ".md");
		notes = join(roots.mainDir, DREAM_NOTES);
		store = new SqliteEventStore("main", ":memory:");
		complete.mockReset().mockResolvedValue(response());
		busy = false;
		dreaming = create();
	});
	afterEach(() => {
		dreaming.dispose();
		store.close();
		rmSync(dir, { recursive: true, force: true });
	});

	it("uses the previous local calendar day across year boundaries and the half-open morning window", () => {
		expect(pendingDream(roots.mainDir, at(1, 2, 59))).toBeUndefined();
		expect(pendingDream(roots.mainDir, night)).toEqual({ date, start: at(0, 0), end: at(1, 0) });
		expect(pendingDream(roots.mainDir, at(1, 5, 59))?.date).toBe(date);
		expect(pendingDream(roots.mainDir, at(1, 6))).toBeUndefined();
	});
	it("waits for idle time, persists opt-out and claims a night once even across restarts", async () => {
		user();
		user("今天聊的事", "new", at(1, 2, 55));
		dreaming.setEnabled(false);
		expect(create().state.enabled).toBe(false);
		await create().tick(at(1, 4));
		dreaming.setEnabled(true);
		await dreaming.tick(at(1, 3, 24));
		busy = true;
		await dreaming.tick(at(1, 3, 25));
		expect(complete).not.toHaveBeenCalled();
		busy = false;
		await Promise.all([dreaming.tick(at(1, 3, 25)), dreaming.tick(at(1, 3, 25)), create().tick(at(1, 4))]);
		expect(dreaming.state).toMatchObject({ enabled: true, status: "completed", noteCount: 1, date });
		expect(complete.mock.calls[0][0].messages[0].content).not.toContain("今天聊的事");
		dreaming.setEnabled(false);
		dreaming.setEnabled(true);
		await create().tick(at(1, 5));
		rmSync(join(roots.mainDir, ".dreaming.json"));
		await create().tick(at(1, 5));
		expect(complete).toHaveBeenCalledTimes(1);
		expect(create().state.status).toBe("completed");
	});
	it("reviews only direct turns, keeps thread replies paired and preserves manual files and prompt budgets", async () => {
		const profile = join(roots.memoryDir, "user-profile.md");
		writeFileSync(profile, "# Profile\n\n我住在香港");
		writeFileSync(journal, "手写日记");
		const before = loadLongTermMemory(roots.memoryDir);
		user("too old", "a", at(-1, 23, 59));
		user("我住在香港", "a", at(0, 0));
		user("我喜欢中文回答", "b");
		store.append({ type: "AGENT_MESSAGE_END", actor_id: "coder_agent", thread_id: "a", timestamp: yesterday,
			payload: { stop_reason: "stop", content: [{ type: "thinking", thinking: "hidden reasoning" }, { type: "text", text: "收到" }] } });
		store.append({ type: "AGENT_TURN_COMPLETED", actor_id: "runtime", thread_id: "a", timestamp: yesterday, payload: { reason: "stop" } });
		store.append({ type: "AGENT_TURN_COMPLETED", actor_id: "runtime", thread_id: "b", timestamp: yesterday, payload: { reason: "error", error_message: "private error" } });
		store.append({ type: "TOOL_EXECUTION_END", actor_id: "runtime", timestamp: yesterday, payload: { result: "private file" } });
		user("scheduled work", "c", yesterday, true);
		user("[interaction_response]\nprivate fields");
		user("password: hidden");
		user("不要记录这一段对话");
		for (const title of ["pending", "done"]) {
			store.append({ type: "TASK_CREATED", actor_id: "agent", timestamp: yesterday,
				payload: { task_id: title, goal_id: "g", title, description: "private details", priority: "high" } });
		}
		store.append({ type: "TASK_COMPLETED", actor_id: "agent", timestamp: yesterday, payload: { task_id: "done" } });
		complete.mockResolvedValue(response({ ...report, memories: [
			...report.memories, ...report.memories, { turn: 1, quote: "我住在香港" }, { turn: 1, quote: "臆想内容" },
		] }));
		const size = store.size;
		await dreaming.tick(night);
		expect(complete).toHaveBeenCalledTimes(1);
		const request = complete.mock.calls[0][0];
		expect(request).toMatchObject({ tools: [], maxTokens: 2048, disableThinking: true });
		expect(request.messages).toHaveLength(1);
		const input = JSON.parse(request.messages[0].content as string);
		expect(input.turns).toEqual([
			{ conversation: 1, user: "我喜欢中文回答", outcome: "error" },
			{ conversation: 2, user: "我住在香港", reply: "收到", outcome: "stop" },
		]);
		expect(input.openTasks).toEqual([{ title: "pending", status: "created" }]);
		expect(readFileSync(profile, "utf8")).toBe("# Profile\n\n我住在香港");
		expect(readFileSync(journal, "utf8")).toMatch(/^手写日记[\s\S]*梦境[\s\S]*先核对原文。[\s\S]*复查草稿。/);
		expect(readFileSync(notes, "utf8")).toBe("# 梦境笔记\n\n## 2025-12-31\n\n- 我喜欢中文回答\n");
		expect(loadLongTermMemory(roots.memoryDir)).toEqual(before);
		expect(store.query({ after_sequence: size }).map(e => e.type)).toEqual(["DREAM_RUN", "DREAM_RUN"]);
		expect(store.latest(1)[0].payload).toEqual({ date, status: "completed", noteCount: 1, usage });
		const profileView = await loadMainProfile(roots);
		expect(profileView.memories.map(m => m.sourceId)).toContain(DREAM_NOTES);
		expect(profileView.journal.entries[0].date).toBe(date);
	});
	it("skips the model and all Markdown writes when no new eligible conversation exists", async () => {
		user("older", "a", at(-1, 23, 59));
		user("[main_greeting]\ngreeting");
		user("private", "sched", yesterday, true);
		user("new day", "b", at(1, 0));
		await dreaming.tick(night);
		expect(dreaming.state.status).toBe("empty");
		expect(complete).not.toHaveBeenCalled();
		expect(existsSync(journal)).toBe(false);
		expect(existsSync(notes)).toBe(false);
	});
	it("does not turn a negated statement into a lasting preference via a partial quote", async () => {
		user("I am not a fan of tea.");
		complete.mockResolvedValue(response({ ...report, memories: [{ turn: 0, quote: "a fan of tea" }] }));
		await dreaming.tick(night);
		expect(dreaming.state.noteCount).toBe(0);
		expect(existsSync(notes)).toBe(false);
	});
	it("checks the dispatch lease again before saving and never runs after shutdown", async () => {
		user();
		let owner = false;
		dreaming.start(() => owner);
		await dreaming.tick(night);
		expect(complete).not.toHaveBeenCalled();
		owner = true;
		complete.mockImplementation(async () => { owner = false; return response(); });
		await dreaming.tick(night);
		expect(dreaming.state.status).toBe("interrupted");
		expect(existsSync(journal)).toBe(false);
		dreaming.dispose();
		owner = true;
		user(undefined, "a", at(1, 16));
		await dreaming.tick(at(2, 3));
		expect(complete).toHaveBeenCalledOnce();
	});
	it("deduplicates on subsequent days and records suspected contradictions for review", async () => {
		user();
		await dreaming.tick(night);
		const saved = readFileSync(notes, "utf8");
		user(undefined, "other", at(1, 18));
		await dreaming.tick(at(2, 3));
		expect(dreaming.state.noteCount).toBe(0);
		user("我喜欢英文回答", "new", at(2, 20));
		complete.mockResolvedValue(response({ ...report, conflicts: ["语言偏好有变化"], memories: [{ turn: 0, quote: "我喜欢英文回答" }] }));
		await dreaming.tick(at(3, 3));
		expect(complete).toHaveBeenCalledTimes(3);
		expect(readFileSync(notes, "utf8")).toBe(saved);
		expect(readFileSync(join(roots.memoryDir, "journal", "2026-01-02.md"), "utf8")).toContain("语言偏好有变化");
	});
	it.each(["prompt", "disable", "dispose"])("interrupts the private call on %s without writing its late response", async reason => {
		user();
		complete.mockImplementation(async ({ signal }) => {
			if (reason === "prompt") user("new foreground message", "live", night);
			if (reason === "disable") dreaming.setEnabled(false);
			if (reason === "dispose") dreaming.dispose();
			expect(signal?.aborted).toBe(true);
			return response();
		});
		await dreaming.tick(night);
		expect(complete).toHaveBeenCalledOnce();
		expect(create().state).toMatchObject({ enabled: reason !== "disable", status: "interrupted" });
		expect(existsSync(journal)).toBe(false);
		expect(existsSync(notes)).toBe(false);
	});
	it.each(["bad JSON", { ...report, summary: "<img src=x>" }, { ...report, summary: "api_key=not-for-journals" }])("rejects invalid or sensitive output and never retries in the same window", async output => {
		user();
		complete.mockResolvedValue(response(output));
		await dreaming.tick(night);
		await create().tick(night);
		expect(dreaming.state.status).toBe("failed");
		expect(complete).toHaveBeenCalledOnce();
		expect(existsSync(journal)).toBe(false);
		expect(existsSync(notes)).toBe(false);
	});
	it("preserves a journal edited while the model is running", async () => {
		user();
		writeFileSync(journal, "before");
		complete.mockImplementation(async () => { writeFileSync(journal, "after"); return response(); });
		await dreaming.tick(night);
		expect(dreaming.state.status).toBe("failed");
		expect(readFileSync(journal, "utf8")).toBe("after");
		expect(existsSync(notes)).toBe(false);
	});
	it("refuses to write through directory aliases, including aliases inside memory", async () => {
		user();
		const target = join(roots.memoryDir, "manual");
		mkdirSync(target);
		rmSync(join(roots.memoryDir, "journal"), { recursive: true });
		symlinkSync(target, join(roots.memoryDir, "journal"), "dir");
		await dreaming.tick(night);
		expect(dreaming.state.status).toBe("failed");
		expect(existsSync(join(target, date + ".md"))).toBe(false);
		expect(existsSync(notes)).toBe(false);
	});
});

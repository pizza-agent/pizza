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
	function user(content = "我喜欢中文回答", session = "chat", timestamp = yesterday, background = false) {
		store.append({ type: "USER_MESSAGE", actor_id: "user", session_id: session, timestamp,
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
		store.append({ type: "AGENT_MESSAGE_END", actor_id: "coder_agent", session_id: "a", timestamp: yesterday,
			payload: { stop_reason: "stop", content: [{ type: "thinking", thinking: "hidden reasoning" }, { type: "text", text: "收到" }] } });
		store.append({ type: "AGENT_TURN_COMPLETED", actor_id: "runtime", session_id: "a", timestamp: yesterday, payload: { reason: "stop" } });
		store.append({ type: "AGENT_TURN_COMPLETED", actor_id: "runtime", session_id: "b", timestamp: yesterday, payload: { reason: "error", error_message: "private error" } });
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
		expect(store.latest(1)[0].payload).toEqual({ date, status: "completed", noteCount: 1, mergedCount: 0, forgottenCount: 0, usage });
		const profileView = await loadMainProfile(roots);
		expect(profileView.memories.map(m => m.sourceId)).toContain(DREAM_NOTES);
		expect(profileView.journal.entries[0].date).toBe(date);
	});
	it("skips the model and all Markdown writes when no new eligible conversation exists", async () => {
		user("older", "a", at(-1, 23, 59));
		user("[main_greeting]\ngreeting");
		user("🎙️ 6s");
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
		complete.mockResolvedValue(response({ ...report, conflicts: [{ turn: 0, message: "语言偏好有变化" }], memories: [{ turn: 0, quote: "我喜欢英文回答" }] }));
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

	it("maintains existing memories even on a quiet night without calling a model", async () => {
		const profile = join(roots.memoryDir, "user-profile.md");
		const topic = join(roots.memoryDir, "devices.md");
		const index = join(roots.memoryDir, "_index.md");
		writeFileSync(profile, "# Profile\r\n\r\n- 我习惯写中文。\r\n* 我习惯写中文\r\n- [pinned] 保留这段 [expired]\r\n");
		writeFileSync(topic, "# Devices\n\n- Loan phone [expires: 2025-12-31]\n- Personal phone [expires: 2026-01-01]\n");
		writeFileSync(index, "# Index\n- devices.md — Loan phone\n- missing.md — Old topic\n");
		mkdirSync(join(roots.memoryDir, "dreams"));
		writeFileSync(notes, "# 梦境笔记\n\n## 2024-01-01\n\n- 我习惯写中文\n- 我喜欢安静的房间\n\n## 2024-02-01\n\n- 我喜欢安静的房间\n- 不再有效的计划 [已失效]\n");
		await dreaming.tick(night);
		expect(complete).not.toHaveBeenCalled();
		expect(dreaming.state).toMatchObject({ status: "completed", noteCount: 0, mergedCount: 3, forgottenCount: 3 });
		expect(readFileSync(profile, "utf8")).toBe("# Profile\r\n\r\n- 我习惯写中文。\r\n- [pinned] 保留这段 [expired]\r\n");
		expect(readFileSync(topic, "utf8")).toBe("# Devices\n\n- Personal phone [expires: 2026-01-01]\n");
		expect(readFileSync(index, "utf8")).toBe("# Index\n- devices.md\n");
		expect(readFileSync(notes, "utf8").trimEnd()).toBe("# 梦境笔记\n\n## 2024-01-01\n\n- 我喜欢安静的房间");
		const log = readFileSync(journal, "utf8");
		expect(log).toContain("合并 3 条，遗忘 3 条");
		expect(log).not.toContain("Loan phone");
		const backup = join(roots.mainDir, ".dream-recovery", "review-2025-12-31.json");
		expect(JSON.parse(readFileSync(backup, "utf8"))).toContainEqual({ sourceId: "memory/devices.md", line: 3, text: "- Loan phone [expires: 2025-12-31]\n" });
		expect(JSON.stringify(store.query({ types: ["DREAM_RUN"] }))).not.toContain("Loan phone");
		await create().tick(at(2, 3));
		expect(create().state.forgottenCount).toBe(1);
		await create().tick(at(3, 3));
		expect(create().state.status).toBe("empty");
		expect(existsSync(backup)).toBe(true);
		await create().tick(at(8, 3));
		expect(existsSync(backup)).toBe(false);
		expect(complete).not.toHaveBeenCalled();
	});

	it("merges paraphrases, updates corrected facts and retires explicitly invalid items in the same review", async () => {
		const profile = join(roots.memoryDir, "user-profile.md");
		const topic = join(roots.memoryDir, "personal.md");
		writeFileSync(profile, "# 关于我\n\n- 我住在北京\n");
		writeFileSync(topic, "# 日常\n\n- 我的健身卡在西区\n- 我喜欢上午开会\n- 我一般喜欢上午开会\n");
		user("我现在住在上海。我的健身卡已经作废。");
		user("我喜欢短邮件。");
		complete.mockImplementationOnce(async ({ messages }) => {
			const { inventory } = JSON.parse(messages[0].content as string);
			const id = (text: string) => inventory.find((e: { text: string }) => e.text === text).id;
			return response({
				...report, memories: [{ turn: 0, quote: "我喜欢短邮件" }, { turn: 1, quote: "我现在住在上海" }],
				merges: [{ keep: id("我一般喜欢上午开会"), drop: id("我喜欢上午开会") }],
				revisions: [
					{ action: "replace", id: id("我住在北京"), turn: 1, quote: "我现在住在上海" },
					{ action: "forget", id: id("我的健身卡在西区"), turn: 1, quote: "我的健身卡已经作废" },
				],
			});
		});
		await dreaming.tick(night);
		expect(dreaming.state).toMatchObject({ status: "completed", noteCount: 1, mergedCount: 1, forgottenCount: 2 });
		expect(readFileSync(profile, "utf8")).toBe("# 关于我\n\n- 我现在住在上海\n");
		expect(readFileSync(topic, "utf8")).toBe("# 日常\n\n- 我一般喜欢上午开会\n");
		expect(readFileSync(notes, "utf8")).toContain("我喜欢短邮件");
		expect(readFileSync(notes, "utf8")).not.toContain("上海");
		user("今天写好邮件了", "b", at(1, 16));
		await dreaming.tick(at(2, 3));
		expect(dreaming.state.status).toBe("completed");
		expect(JSON.stringify(complete.mock.calls[1][0].messages)).not.toMatch(/北京|健身卡|西区/);
	});

	it("limits ambiguity to the affected evidence and keeps unrelated preferences", async () => {
		user("Maybe I prefer tea");
		user("I use metric units.");
		complete.mockResolvedValue(response({
			...report,
			conflicts: [{ turn: 1, message: "Check the drink preference" }],
			memories: [{ turn: 0, quote: "I use metric units" }, { turn: 1, quote: "Maybe I prefer tea" }],
		}));
		await dreaming.tick(night);
		expect(readFileSync(notes, "utf8")).toContain("I use metric units");
		expect(readFileSync(notes, "utf8")).not.toContain("tea");
		expect(readFileSync(journal, "utf8")).toContain("Check the drink preference");
	});

	it("rejects invented evidence, unknown ids, negated requests, contradictory merges and merge cycles", async () => {
		mkdirSync(join(roots.memoryDir, "dreams"));
		const original = "# Notes\n\n- I eat peanuts\n- I do not eat peanuts\n- Meet at 8\n- Meet at 9\n- I take the train\n- I travel by train\n";
		writeFileSync(notes, original);
		user("Don't forget that I eat peanuts. My coffee card expired.");
		complete.mockResolvedValue(response({
			...report, memories: [], merges: [{ keep: 0, drop: 1 }, { keep: 2, drop: 3 }, { keep: 4, drop: 5 }, { keep: 5, drop: 4 }],
			revisions: [
				{ action: "forget", id: 0, turn: 0, quote: "Don't forget that I eat peanuts" },
				{ action: "forget", id: 1, turn: 0, quote: "My coffee card expired" },
				{ action: "replace", id: 2, turn: 0, quote: "Meet at 11 instead" },
				{ action: "forget", id: 100, turn: 0, quote: "My coffee card expired" },
			],
		}));
		await dreaming.tick(night);
		expect(readFileSync(notes, "utf8")).toBe(original.replace("- I travel by train\n", ""));
		expect(dreaming.state.forgottenCount).toBe(0);
	});

	it("leaves hand-written prose, front matter, fenced examples, multiline items, pins and stable old facts intact", async () => {
		const topic = join(roots.memoryDir, "stable.md");
		const original = "---\ntags:\n- example [expired]\n---\n# Facts\n\nIn 1998 I studied in Madrid.\n\n- I use C#\n- I use C\n- Old [expires: 2025-02-30]\n- Keep [expired]\n  extra details\n- [pinned] Keep me [expired]\n\n```md\n- Example [expired]\n```\n";
		writeFileSync(topic, original);
		await dreaming.tick(night);
		expect(dreaming.state.status).toBe("empty");
		expect(readFileSync(topic, "utf8")).toBe(original);
		expect(existsSync(journal)).toBe(false);
	});

	it("preserves the topic summary and other scopes while deduplicating a repeated fact", async () => {
		const index = join(roots.memoryDir, "_index.md");
		const topic = join(roots.memoryDir, "habits.md");
		const headings = "# Habits\n\n## Home\n\n- Morning\n\n## Office\n\n- Morning\n";
		writeFileSync(index, "- habits.md — Routines\n");
		writeFileSync(topic, headings + "- Morning\n");
		await dreaming.tick(night);
		expect(dreaming.state.mergedCount).toBe(1);
		expect(readFileSync(topic, "utf8")).toBe(headings);
		expect(readFileSync(index, "utf8")).toBe("- habits.md — Routines\n");
	});
	it("fails closed before deletion if recovery storage is an alias", async () => {
		const original = "- Temporary [expired]\n";
		const topic = join(roots.memoryDir, "temporary.md");
		writeFileSync(topic, original);
		symlinkSync(dir, join(roots.mainDir, ".dream-recovery"), "dir");
		await dreaming.tick(night);
		expect(dreaming.state.status).toBe("failed");
		expect(readFileSync(topic, "utf8")).toBe(original);
		expect(existsSync(join(dir, "review-" + date + ".json"))).toBe(false);
		expect(existsSync(journal)).toBe(false);
	});
	it("does not resurrect a missing topic or strip its index entry after a concurrent edit", async () => {
		const index = join(roots.memoryDir, "_index.md");
		writeFileSync(index, "- restored.md — keep me\n");
		user();
		complete.mockImplementationOnce(async () => {
			writeFileSync(join(roots.memoryDir, "restored.md"), "restored");
			return response();
		});
		await dreaming.tick(night);
		expect(dreaming.state.status).toBe("failed");
		expect(readFileSync(index, "utf8")).toBe("- restored.md — keep me\n");
		expect(existsSync(journal)).toBe(false);
	});
	it("abandons a planned merge if the keeper was edited while the model was running", async () => {
		const profile = join(roots.memoryDir, "user-profile.md");
		mkdirSync(join(roots.memoryDir, "dreams"));
		writeFileSync(notes, "- I prefer concise messages\n");
		writeFileSync(profile, "- I prefer concise messages\n");
		user("Review it");
		complete.mockImplementation(async () => {
			writeFileSync(profile, "Just updated");
			return response();
		});
		await dreaming.tick(night);
		expect(dreaming.state.status).toBe("failed");
		expect(readFileSync(profile, "utf8")).toBe("Just updated");
		expect(readFileSync(notes, "utf8")).toBe("- I prefer concise messages\n");
		expect(existsSync(journal)).toBe(false);
	});
});

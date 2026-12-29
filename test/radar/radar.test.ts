import { repositoryInput, searchHistory, suggestedSpec } from "../../apps/web/src/lib/radar.js";
import { radarSuggestions } from "../../src/core/radar/suggestions.js";
import { execFileSync } from "node:child_process";
import { repairPlan } from "../../apps/web/src/lib/radar-repair.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventSourcedRuntime } from "../../src/core/runtime/runtime.js";
import type { githubPull } from "../../src/core/radar/pulls.js";
import { pullDraft, pullTimeline } from "../../apps/web/src/lib/radar-pulls.js";
import { RadarEngine } from "../../src/core/radar/engine.js";
import { DAY, evaluate, reconcile, simulate, validateSpec } from "../../src/core/radar/rules.js";
import { github } from "../../src/core/radar/github.js";
import type { RadarRun } from "../../packages/protocol/radar.js";
import { parseBuiltinToolInput } from "../../src/core/tools/builtin-commands.js";

const spec = { repo: "pizza-agent/pizza", workflow: "ci.yaml", branch: "main", waitMinutes: 5 };
const rule = { ...spec, id: "test", since: 0, revision: 1, enabled: true };
const sha = "a".repeat(40);
const failure: RadarRun = { id: 1, attempt: 1, at: 1000, sha, result: "failure" };
const success: RadarRun = { ...failure, attempt: 2, at: 2000, result: "success" };
const cleanup: (() => void)[] = [];
afterEach(() => {
	while (cleanup.length) cleanup.pop()!();
});

function fixture() {
	const cwd = mkdtempSync(join(tmpdir(), "pizza-radar-"));
	const marker = join(cwd, "radar.active");
	cleanup.push(() => rmSync(cwd, { recursive: true, force: true }));
	const runtime = new EventSourcedRuntime({
		cwd, agentDir: cwd, threadId: "foreground", storagePath: join(cwd, "db.sqlite"),
		toolRegistry: { get: () => undefined, list: () => [] },
		llmClient: { complete: async () => { throw new Error("Must not call model"); } },
		systemPrompt: "", model: { provider: "test", model_id: "test" }, tools: [],
	});
	cleanup.push(() => runtime.dispose());
	const log = runtime.getRadarLog()!;
	const clock = { now: 1000, owner: true, offline: false };
	const source = vi.fn(async () => ({ head: sha, runs: [failure], truncated: false }));
	function start(pullSource?: typeof githubPull) {
		const engine = new RadarEngine(log, marker, () => clock.owner, source, () => clock.now, () => clock.offline, async () => ({ key: "step", job: 123, step: 4 }), pullSource);
		cleanup.push(() => engine.dispose());
		return engine;
	}
	return { cwd, marker, log, clock, source, start };
}

async function enable(engine: RadarEngine) {
	const preview = await engine.handle({ op: "preview", spec });
	if (!("ticket" in preview)) throw new Error("Expected preview");
	await engine.handle({ op: "enable", ticket: preview.ticket });
	await expect(engine.handle({ op: "enable", ticket: preview.ticket })).rejects.toThrow();
	return engine.snapshot().rules[0];
}

describe("Radar", () => {
	it("links real workspace commands to the original chat and restores the watch from SQLite", async () => {
		const { cwd, marker, start, clock, log } = fixture();
		execFileSync("git", ["init", "-q"], { cwd });
		execFileSync("git", ["remote", "add", "origin", "git@github.com:pizza-agent/pizza.git"], { cwd });
		const id = spec.repo + "#195";
		const url = "https://github.com/pizza-agent/pizza/pull/195";
		const source = vi.fn(async () => ({
			id, repo: spec.repo, number: 195, sha, baseSha: "b".repeat(40), branch: "work", base: "main",
			state: "open" as const, merge: "conflict" as const, ci: "passed" as const,
			attempt: "test", total: 1, pending: 0, failed: 0, failures: [],
		}));
		const engine = start(source);
		const create = () => engine.observeCommand(cwd, "first", "gh pr create --title 'private title'", "sensitive output\n" + url);
		clock.offline = true;
		await create();
		clock.offline = false;
		await engine.observeCommand(cwd, "first", "gh pr create", url.replace("pizza-agent/", "another/"));
		await engine.handle({ op: "autoTrack", enabled: false });
		await create();
		expect(source).not.toHaveBeenCalled();
		await engine.handle({ op: "autoTrack", enabled: true });
		await create();
		expect(existsSync(marker)).toBe(true);
		clock.now += 100;
		await engine.observeCommand(cwd, "second", "git push", "To github.com:pizza-agent/pizza.git\n   bbbbbbb..aaaaaaa HEAD -> work");
		expect(source).toHaveBeenLastCalledWith({ repo: spec.repo, branch: "work", prefix: "aaaaaaa" }, expect.anything());
		await engine.handle({ op: "autoTrack", enabled: false });
		engine.dispose();
		const restored = start(source);
		const before = log.read(0);
		await restored.poll();
		expect(log.read(0)).toHaveLength(before.length);
		expect(JSON.stringify(before)).not.toMatch(/private title|sensitive output/);
		const { pulls, autoTrack } = restored.snapshot();
		expect(autoTrack).toBe(false);
		expect(pulls).toHaveLength(1);
		expect(pulls[0].links.map(l => l.source)).toEqual(["create", "push"]);
		const feed = { workspace: cwd, pulls, open: vi.fn() };
		const user = { id: "user", role: "user" as const, text: "", title: "", status: "", timestamp: 800 };
		const items = [user, { ...user, id: "tool", role: "tool" as const, timestamp: 1050 }, { ...user, id: "next", timestamp: 1080 }];
		expect(pullTimeline(items, feed, "third")).toBe(items);
		expect(pullTimeline(items, feed, "first").map(i => i.id)).toEqual(["user", "tool", "radar:" + id, "next"]);
		expect(pullTimeline(items, feed, "second").at(-1)?.radar?.pull.id).toBe(id);
		const draft = pullDraft(pulls[0], true, true);
		expect(draft).toContain("合并冲突");
		expect(draft).not.toContain("失败的检查");
		expect(draft).toContain(pulls[0].baseSha);
		await restored.handle({ op: "stopPull", id });
		expect(existsSync(marker)).toBe(false);
		await restored.handle({ op: "autoTrack", enabled: true });
		await restored.observeCommand(cwd, "another", "gh pr create", url);
		expect(restored.snapshot().pulls[0].stopped).toBe(true);
		expect(existsSync(marker)).toBe(false);
	});

	it("only stages CLI proposals and validates the source before network access", () => {
		expect(parseBuiltinToolInput("_radar", ["list"])).toEqual({ command: "radar", input: { args: ["list"] } });
		const { start, source, marker } = fixture();
		const engine = start();
		engine.propose(spec);
		expect(source).not.toHaveBeenCalled();
		expect(existsSync(marker)).toBe(false);
		for (const bad of [{ repo: "a/.." }, { workflow: "../x.yml" }, { branch: "x?token" }, { waitMinutes: 0 }, { action: "shell" }]) {
			expect(() => validateSpec({ ...spec, ...bad })).toThrow();
		}
	});

	it("waits until the exact deadline and suppresses duplicate, stale or pending attempts", () => {
		const [item] = evaluate(rule, undefined, sha, failure, 300999);
		expect(item.state).toBe("observing");
		expect(evaluate(rule, item, sha, { ...failure, result: "pending" }, 301000)).toEqual([]);
		const [open] = evaluate(rule, item, sha, failure, 301000);
		expect(open.state).toBe("open");
		expect(evaluate(rule, open, sha, failure, 302000)).toEqual([]);
		const [again] = evaluate(rule, open, sha, { ...failure, attempt: 3 }, 302000);
		expect(again.failures).toBe(2);
		expect(evaluate(rule, again, sha, success, 302000)).toEqual([]);
		expect(evaluate(rule, again, "b", undefined, 302000)[0].state).toBe("superseded");
		expect(evaluate(rule, open, sha, failure, DAY + 1000)[0].state).toBe("expired");
		expect(simulate(spec, [success, failure], 400000).alerts).toBe(0);
		expect(simulate(spec, [failure], 400000).alerts).toBe(1);
	});

	it("accounts for reruns that straddle the deadline when estimating alerts", () => {
		const pending = { ...success, result: "pending" as const };
		const failedAgain = { ...success, at: 320000, result: "failure" as const };
		expect(simulate(spec, [failure, pending, failedAgain], 400000).alerts).toBe(1);
		expect(simulate(spec, [failure, { ...success, at: 301000 }], 400000).alerts).toBe(0);
		expect(simulate(spec, [failure], 301000).alerts).toBe(1);
	});

	it("shares a scan between scheduled and manual checks for the same rule revision", async () => {
		const { start, source } = fixture();
		const engine = start();
		const saved = await enable(engine);
		source.mockClear();
		const scheduled = engine.poll();
		const manual = engine.handle({ op: "check", ruleId: saved.id, revision: saved.revision });
		await expect(manual).resolves.toMatchObject({ health: { [saved.id]: { run: failure } } });
		await scheduled;
		expect(source).toHaveBeenCalledTimes(1);
	});

	it("resets mute and deadline when recovery and relapse arrive in one scan", () => {
		const [old] = evaluate(rule, undefined, sha, failure, 301000);
		const relapse = { ...failure, id: 3, at: 330000 };
		const recovered = { ...success, id: 2, at: 320000 };
		const changes = reconcile(rule, { ...old, state: "muted" }, sha, [relapse, failure, recovered], 350000);
		expect(changes).toMatchObject([{ state: "resolved" }, { state: "observing", due: 630000, failures: 1 }]);
		expect(reconcile(rule, changes[1], sha, [relapse, recovered], 630000, recovered)[0].state).toBe("open");
	});

	it("combines distinct failures and defers notification while a newer run is pending", () => {
		const later = { ...failure, id: 2, at: 2000 };
		const pending = { ...later, id: 3, result: "pending" as const };
		const [item] = reconcile(rule, undefined, sha, [later, pending, failure, later], 400000);
		expect(item).toMatchObject({ state: "observing", failures: 2, due: 301000 });
		expect(reconcile(rule, item, sha, [failure, later, pending], 500000)).toEqual([]);
	});

	it("backs off on errors and resets after a successful check", async () => {
		const { start, clock, source } = fixture();
		const engine = start();
		const saved = await enable(engine);
		source.mockRejectedValueOnce(new Error("offline")).mockRejectedValueOnce(new Error("offline"));
		await engine.poll();
		expect(engine.snapshot().health[saved.id]).toMatchObject({ failures: 1, next: 61000 });
		clock.now = 61000;
		await engine.poll();
		expect(engine.snapshot().health[saved.id]).toMatchObject({ failures: 2, next: 181000 });
		clock.now = 181000;
		await engine.poll();
		expect(engine.snapshot().health[saved.id]).toEqual({ checked: 181000, next: 301000, run: failure });
	});

	it("replays workspace events after restart and closes a muted incident on recovery", async () => {
		const { marker, start, log, clock, source } = fixture();
		const first = start();
		const saved = await enable(first);
		expect(existsSync(marker)).toBe(true);
		await first.poll();
		first.dispose();
		clock.now += 300000;
		const second = start();
		await second.poll();
		const [item] = second.snapshot().items;
		expect(item.state).toBe("open");
		expect(item).toMatchObject({ failedJob: 123, failedStep: 4 });
		expect(repairPlan(item, false)).toMatchObject({ baseRef: sha, runSetup: false, branch: "radar/ci-1-1" });
		expect(() => repairPlan({ ...item, state: "resolved" }, true)).toThrow();
		await second.handle({ op: "read", incidentId: item.id });
		await second.handle({ op: "mute", incidentId: item.id });
		clock.now += 120000;
		source.mockResolvedValue({ head: sha, runs: [success], truncated: false });
		await second.poll();
		expect(second.snapshot().items).toMatchObject([{ state: "resolved", read: true }]);
		clock.now += 120000;
		source.mockResolvedValue({ head: sha, runs: [failure], truncated: false });
		await second.poll();
		expect(second.snapshot().items).toMatchObject([{ state: "resolved" }]);
		expect(log.read(0).every(e => !e.thread_id)).toBe(true);
		expect(() => log.append({ items: [] }, 0)).toThrow("stream changed");
		await second.handle({ op: "delete", ruleId: saved.id, revision: 1 });
		expect(existsSync(marker)).toBe(false);
	});

	it("links a later failure to a matching step even after successful recovery", async () => {
		const { start, clock, source } = fixture();
		const engine = start();
		await enable(engine);
		clock.now += 300000;
		await engine.poll();
		source.mockResolvedValue({ head: sha, runs: [success], truncated: false });
		clock.now += 120000;
		await engine.poll();
		const next = { ...failure, id: 3, at: clock.now };
		source.mockResolvedValue({ head: sha, runs: [next], truncated: false });
		clock.now += 300000;
		await engine.poll();
		expect(engine.snapshot().items[0]).toMatchObject({ state: "open", previousRunId: failure.id });
	});

	it("discards responses received after pause and refuses stale modifications", async () => {
		const { start, source } = fixture();
		const engine = start();
		const saved = await enable(engine);
		const pending = engine.poll();
		await engine.handle({ op: "pause", ruleId: saved.id, revision: 1 });
		await pending;
		expect(source).toHaveBeenCalledTimes(2);
		expect(engine.snapshot().items).toHaveLength(0);
		await expect(engine.handle({ op: "resume", ruleId: saved.id, revision: 1 })).rejects.toThrow("Rule changed");
	});

	it("derives safe local suggestions, skips watched files and keeps remote credentials private", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "radar-source-"));
		cleanup.push(() => rmSync(cwd, { recursive: true, force: true }));
		const git = (...args: string[]) => execFileSync("git", args, { cwd, stdio: "ignore" });
		git("init");
		git("remote", "add", "origin", "https://user:example@github.com/Pizza-agent/Pizza.git");
		git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk");
		const dir = join(cwd, ".github/workflows");
		mkdirSync(dir, { recursive: true });
		for (const name of ["ci.yaml", "release.yml", "unrelated.txt"]) writeFileSync(join(dir, name), "");
		git("add", ".github");
		const info = await radarSuggestions(dir);
		expect(info).toEqual({ repo: spec.repo, branch: "trunk", workflows: ["ci.yaml", "release.yml"] });
		expect(suggestedSpec(info).workflow).toBe("ci.yaml");
		expect(suggestedSpec(info, [{ ...rule, branch: "trunk" }]).workflow).toBe("release.yml");
		expect(repositoryInput(" git@github.com:Pizza-agent/Pizza.git ")).toBe(spec.repo);
		expect(repositoryInput("https://github.com/pizza-agent/pizza/")).toBe(spec.repo);
		git("remote", "set-url", "origin", "https://github.com.example.org/other/repo.git");
		expect((await radarSuggestions(dir)).repo).toBeUndefined();
	});

	it("confirms a different wait preset with one fetch and preserves observation on edit", async () => {
		const { start, source, clock } = fixture();
		const engine = start();
		const result = await engine.handle({ op: "preview", spec });
		if (!("ticket" in result)) throw new Error("Missing preview");
		const option = result.options.find(o => o.waitMinutes === 15)!;
		await engine.handle({ op: "enable", ticket: option.ticket });
		expect(source).toHaveBeenCalledTimes(1);
		const saved = engine.snapshot().rules[0];
		expect(saved.waitMinutes).toBe(15);
		await expect(engine.handle({ op: "enable", ticket: result.ticket })).rejects.toThrow("expired");
		await engine.poll();
		const [watching] = engine.snapshot().items;
		expect(watching.due).toBe(901000);
		clock.now = 320000;
		const preview = await engine.handle({ op: "preview", spec });
		if (!("ticket" in preview)) throw new Error("Missing preview");
		expect(preview.alerts).toBe(1);
		expect(preview.options.find(o => o.waitMinutes === 15)?.alerts).toBe(0);
		await engine.handle({ op: "updateDelay", ticket: preview.ticket, ruleId: saved.id, revision: 1 });
		expect(engine.snapshot().items[0]).toMatchObject({ id: watching.id, due: 301000 });
		await engine.poll();
		expect(engine.snapshot().items[0]).toMatchObject({ state: "open", openedAt: clock.now });
	});

	it("supports immediate rechecks, history filters, bulk read and undo mute", async () => {
		const { start, source, clock } = fixture();
		const engine = start();
		const saved = await enable(engine);
		clock.now = 302000;
		await engine.poll();
		const [item] = engine.snapshot().items;
		expect(searchHistory([item], "CI.YAML", "open")).toHaveLength(1);
		expect(searchHistory([item], "MAIN", "resolved")).toHaveLength(0);
		await engine.handle({ op: "readAll" });
		expect(engine.snapshot().items[0].read).toBe(true);
		await engine.handle({ op: "mute", incidentId: item.id });
		await engine.handle({ op: "unmute", incidentId: item.id });
		expect(engine.snapshot().items[0]).toMatchObject({ read: false, state: "open" });
		source.mockResolvedValue({ head: sha, runs: [success], truncated: false });
		await engine.handle({ op: "check", ruleId: saved.id, revision: 1 });
		expect(engine.snapshot().items[0]).toMatchObject({ state: "resolved", closedAt: clock.now });
		await expect(engine.handle({ op: "unmute", incidentId: item.id })).rejects.toThrow();
	});

	it("never fetches offline or when another process owns dispatch", async () => {
		const { start, clock, source } = fixture();
		const engine = start();
		await enable(engine);
		clock.owner = false;
		await engine.poll();
		clock.owner = true;
		clock.offline = true;
		await engine.poll();
		expect(source).toHaveBeenCalledTimes(1);
	});

	it("normalizes GitHub responses without retaining raw content", async () => {
		const request = vi.fn().mockResolvedValueOnce({ commit: { sha } }).mockResolvedValueOnce({
			workflow_runs: [{ id: 1, run_attempt: 1, head_sha: sha, updated_at: new Date(1000).toISOString(),
				status: "completed", conclusion: "failure", name: "untrusted" }], total_count: 1,
		});
		const data = await github(spec, new AbortController().signal, false, request);
		expect(data.runs).toEqual([failure]);
		expect(request.mock.calls[1][0]).toContain("head_sha=" + sha);
	});
});

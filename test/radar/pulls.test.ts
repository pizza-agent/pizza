import { describe, it, expect, vi } from "vitest";
import { githubPull, pullSignal, pullUrl } from "../../src/core/radar/pulls.js";
import { PullWatches, type PullChange } from "../../src/core/radar/pull-watches.js";
import { visiblePulls } from "../../apps/web/src/lib/radar-pulls.js";
import { DAY } from "../../src/core/radar/rules.js";

const repo = "pizza-agent/pizza";
const number = 195;
const url = "https://github.com/pizza-agent/pizza/pull/195";
const sha = "b".repeat(40);
const id = repo + "#195";
const target = { repo, number };
const signal = new AbortController().signal;
const pr = {
	number, state: "open", mergeable: false,
	head: { ref: "fix/it", sha, repo: { full_name: repo } },
	base: { ref: "main", sha: "a".repeat(40), repo: { full_name: repo } },
};
const check = { id: 13, name: "web/build", status: "completed", conclusion: "success" };
function mock() {
	const state = {
		pr: structuredClone(pr),
		runs: { total_count: 1, check_runs: [{ ...check }] },
		status: { total_count: 0, statuses: [] as { context: string; id: number; state: string }[] },
	};
	const request = vi.fn(async (path: string) => {
		if (path.includes("pulls?")) return [state.pr];
		if (path.endsWith("/branches/main")) return { commit: { sha: "c".repeat(40) } };
		if (path.endsWith("/pulls/195")) return state.pr;
		if (path.includes("/commits/" + state.pr.head.sha + "/check-runs?")) return state.runs;
		if (path.includes("/commits/" + state.pr.head.sha + "/status?")) return state.status;
		throw new Error("Unexpected request");
	});
	return { state, request };
}

describe("PR tracking menu", () => {
	async function fixture() {
		const { request } = mock();
		const watches = new PullWatches({ now: () => 1, signal, live: () => true, save: c => watches.project(c) },
			(t, s) => githubPull(t, s, request));
		await watches.track(url, "chat");
		return watches.snapshot().pulls[0];
	}
	it("keeps stopped, expired, merged and closed PRs in history, and preserves their chat links", async () => {
		const pull = await fixture();
		const history = [
			{ ...pull, id: "expired", until: 100 },
			{ ...pull, id: "closed", state: "closed" as const },
			{ ...pull, id: "stopped", stopped: true },
			{ ...pull, id: "merged", state: "merged" as const },
		];
		const pulls = [pull, ...history];
		expect(visiblePulls(pulls, false, undefined, 100)).toEqual([pull]);
		expect(visiblePulls(pulls, true, undefined, 100)).toEqual(history);
		expect(visiblePulls(pulls, true, "merged", 100)[0]).toEqual(history[3]);
	});
	it("puts the PR opened from chat above unread PRs without changing the original snapshot", async () => {
		const pull = await fixture();
		const pulls = [{ ...pull, id: "seen", read: true }, pull, { ...pull, id: "clicked", read: true }];
		expect(visiblePulls(pulls, false, undefined, 100).map(p => p.id)).toEqual([id, "seen", "clicked"]);
		expect(visiblePulls(pulls, false, "clicked", 100).map(p => p.id)).toEqual(["clicked", id, "seen"]);
		expect(pulls.map(p => p.id)).toEqual(["seen", id, "clicked"]);
	});
});

describe("PR signals", () => {
	it("requires the creation command and an unambiguous GitHub output URL", () => {
		expect(pullSignal("gh pr create --title 'hello world'", "\n" + url + "\n")).toEqual(target);
		expect(pullSignal("git push && gh pr create", url)).toEqual(target);
		for (const script of ["gh pr create --help", "gh pr create -w", "gh pr view 195", "echo 'gh pr create'", "gh pr create --dry-run", "cat README.md"]) {
			expect(pullSignal(script, url)).toBeUndefined();
		}
		expect(pullSignal("gh pr create", url + "\n" + url + "6")).toBeUndefined();
		for (const s of ["https://github.com.evil.com/a/b/pull/1", url + "?query", "https://github.com/a/../pull/1"]) {
			expect(pullUrl(s)).toBeUndefined();
		}
	});
	it("uses the actual pushed branch and remote, including forced and first pushes", () => {
		const remote = "To github.com:pizza-agent/pizza.git\n";
		expect(pullSignal("git push", remote + "   aaaaaaa..bbbbbbb  HEAD -> fix/it")).toMatchObject({ repo, branch: "fix/it", prefix: "bbbbbbb" });
		expect(pullSignal("git -C ../work push -u origin HEAD", remote + " * [new branch]      HEAD -> fix/it")).toMatchObject({ repo, branch: "fix/it" });
		expect(pullSignal("git push -f", remote + " + aaaaaaa...bbbbbbb HEAD -> fix/it (forced update)")).toMatchObject({ prefix: "bbbbbbb" });
		expect(pullSignal("git push --dry-run", remote + " aaaaaaa..bbbbbbb HEAD -> fix")).toBeUndefined();
		expect(pullSignal("git push", "Everything up-to-date")).toBeUndefined();
		expect(pullSignal("git push", "To other.example:a/b.git\n aaaaaaa..bbbbbbb HEAD -> fix")).toBeUndefined();
	});
	it("ignores obsolete pushes and mismatched repositories", async () => {
		const { request, state } = mock();
		const pushed = { repo, branch: "fix/it", prefix: "bbbbbbb" };
		expect(await githubPull(pushed, signal, request)).toMatchObject({ id });
		expect(await githubPull({ ...pushed, prefix: "fffffff" }, signal, request)).toBeUndefined();
		state.pr.head.repo.full_name = "other/pizza";
		expect(await githubPull(pushed, signal, request)).toBeUndefined();
	});
});

describe("CI and merge status", () => {
	it("keeps a merge conflict visible even when checks pass and handles partial observations", async () => {
		const { state, request } = mock();
		const read = () => githubPull(target, signal, request);
		expect(await read()).toMatchObject({ merge: "conflict", ci: "passed", total: 1, baseSha: "c".repeat(40) });
		state.runs.total_count = 101;
		expect(await read()).toMatchObject({ ci: "incomplete" });
		state.runs = { total_count: 0, check_runs: [] };
		expect(await read()).toMatchObject({ ci: "waiting" });
		state.status = { total_count: 1, statuses: [{ state: "pending", context: "build", id: 3 }] };
		expect(await read()).toMatchObject({ ci: "pending" });
		state.status.statuses[0].state = "error";
		expect(await read()).toMatchObject({ ci: "failed", failures: [{ name: "build" }] });
	});
	it("stops on a closed PR even if its old head is no longer readable", async () => {
		const { state, request } = mock();
		state.pr.state = "closed";
		expect(await githubPull(target, signal, request)).toMatchObject({ state: "closed" });
		expect(request).toHaveBeenCalledTimes(1);
	});
	it("never treats only cancelled or skipped jobs as a pass", async () => {
		const { state, request } = mock();
		for (const conclusion of ["skipped", "neutral", "cancelled"]) {
			state.runs.check_runs[0].conclusion = conclusion;
			expect(await githubPull(target, signal, request)).toMatchObject({ ci: "neutral" });
		}
	});
	it("shares a watch across chats, deduplicates checks and remembers reruns and recovery", async () => {
		const { state, request } = mock();
		let now = 1;
		const changes: PullChange[] = [];
		const watches = new PullWatches({
			now: () => now, signal, live: () => true,
			save: c => { changes.push(c); watches.project(c); },
		}, (t, s) => githubPull(t, s, request));
		await watches.track(url, "one");
		await watches.track(url, "two");
		watches.edit(id, false);
		expect(watches.snapshot().pulls[0].links.map(link => link.sessionId)).toEqual(["one", "two"]);
		await Promise.all([watches.check(id), watches.check(id)]);
		expect(request).toHaveBeenCalledTimes(12);
		expect(changes).toHaveLength(3);
		state.pr.mergeable = true;
		state.runs.check_runs[0].conclusion = "failure";
		await watches.check(id);
		expect(watches.snapshot().pulls[0]).toMatchObject({ read: false, ci: "failed", failures: [{ name: "web/build", job: 13 }] });
		watches.edit(id, false);
		state.runs.check_runs.push({ ...check, id: 42 });
		state.runs.total_count++;
		await watches.check(id);
		expect(watches.snapshot().pulls[0].read).toBe(true);
		state.runs.check_runs[0].id++;
		await watches.check(id);
		expect(watches.snapshot().pulls[0].read).toBe(false);
		state.runs.check_runs[0].conclusion = "success";
		await watches.check(id);
		expect(watches.snapshot().pulls[0].read).toBe(true);
		now += DAY * 14;
		expect(watches.due).toBe(Infinity);
	});
	it("cannot revive a stopped PR with a late refresh", async () => {
		const { request } = mock();
		const watches = new PullWatches({ now: Date.now, signal, live: () => true, save: c => watches.project(c) },
			(t, s) => githubPull(t, s, request));
		await watches.track(url, "one");
		const inFlight = watches.check(id);
		watches.edit(id, true);
		await inFlight;
		expect(watches.snapshot().pulls[0].stopped).toBe(true);
		expect(watches.due).toBe(Infinity);
	});
});

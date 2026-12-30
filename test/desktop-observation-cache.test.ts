import { describe, expect, it } from "vitest";
import { DesktopObservationCache } from "../src/builtin-extensions/agent-desktop/observation-cache.js";
import type { DesktopRunResult } from "../src/builtin-extensions/agent-desktop/runner.js";

function okSnapshot(id: string): DesktopRunResult {
	return {
		code: 0,
		stdout: `${JSON.stringify({ ok: true, command: "snapshot", data: { snapshot_id: id, app: "Notes", tree: { role: "window", name: "Notes" } } })}\n`,
		stderr: "",
	};
}

describe("DesktopObservationCache", () => {
	it("forces a new capture and ignores a late completion from a superseded read", async () => {
		const cache = new DesktopObservationCache({ now: () => 0 });
		const args = ["snapshot", "--session", "live"];
		let finish!: (value: DesktopRunResult) => void;
		const slow = cache.execute(args, () => new Promise((resolve) => { finish = resolve; }));
		const fresh = await cache.execute(args, async () => okSnapshot("fresh"), { cacheMaxAgeMs: 0 });
		finish(okSnapshot("stale"));
		await slow;
		const hit = await cache.execute(args, async () => okSnapshot("unexpected"));
		expect(fresh.stdout).toContain("fresh");
		expect(hit.cached).toBe(true);
		expect(hit.stdout).toEqual(fresh.stdout);
		cache.dispose();
	});

	it("serves fresh cached snapshots within TTL and refreshes after expiry or cacheMaxAgeMs=0", async () => {
		let nowMs = 1_000;
		let captures = 0;
		const cache = new DesktopObservationCache({
			defaultMaxAgeMs: 300,
			now: () => nowMs,
		});
		const exec = async () => {
			captures += 1;
			return okSnapshot(`s${captures}`);
		};

		const r1 = await cache.execute(["snapshot", "--app", "Notes", "-i", "--session", "sess-1"], exec);
		expect(r1.cached).toBe(false);
		expect(captures).toBe(1);

		// Within 300ms TTL (also normalizes -i vs --interactive-only).
		nowMs += 100;
		const r2 = await cache.execute(["snapshot", "--app", "Notes", "--interactive-only", "--session", "sess-1"], exec);
		expect(r2.cached).toBe(true);
		expect(captures).toBe(1);
		expect(r2.stdout).toBe(r1.stdout);

		// cacheMaxAgeMs: 0 forces a live capture.
		const r3 = await cache.execute(["snapshot", "--app", "Notes", "-i", "--session", "sess-1"], exec, { cacheMaxAgeMs: 0 });
		expect(r3.cached).toBe(false);
		expect(captures).toBe(2);

		// After TTL expires, refreshes automatically.
		nowMs += 400;
		const r4 = await cache.execute(["snapshot", "--app", "Notes", "-i", "--session", "sess-1"], exec);
		expect(r4.cached).toBe(false);
		expect(captures).toBe(3);

		cache.dispose();
	});

	it("coalesces concurrent identical snapshots (single-flight) and invalidates on mutations", async () => {
		let captures = 0;
		const cache = new DesktopObservationCache({ defaultMaxAgeMs: 500 });

		let resolveFirst!: (val: DesktopRunResult) => void;
		const slowExec = () =>
			new Promise<DesktopRunResult>((resolve) => {
				captures += 1;
				resolveFirst = resolve;
			});

		const p1 = cache.execute(["snapshot", "--app", "Notes", "--session", "sess-1"], slowExec);
		const p2 = cache.execute(["snapshot", "--app", "Notes", "--session", "sess-1"], slowExec);
		expect(captures).toBe(1);

		resolveFirst(okSnapshot("s1"));
		const [res1, res2] = await Promise.all([p1, p2]);
		expect(res1.stdout).toBe(res2.stdout);
		expect(captures).toBe(1);

		// Mutation invalidates cached snapshot for sess-1.
		await cache.execute(["click", "@s1:e1", "--session", "sess-1"], async () => ({
			code: 0,
			stdout: `${JSON.stringify({ ok: true, command: "click", data: { action: "click" } })}\n`,
			stderr: "",
		}));

		const afterClick = await cache.execute(["snapshot", "--app", "Notes", "--session", "sess-1"], async () => {
			captures += 1;
			return okSnapshot("s2");
		});
		expect(afterClick.cached).toBe(false);
		expect(captures).toBe(2);
		expect(afterClick.stdout).toContain("s2");

		cache.dispose();
	});

	it("discards a pre-mutation in-flight snapshot so it never poisons post-mutation cache", async () => {
		const cache = new DesktopObservationCache({ defaultMaxAgeMs: 1_000 });
		let resolvePreMutation!: (val: DesktopRunResult) => void;

		const preSnap = cache.execute(
			["snapshot", "--app", "Notes", "--session", "sess-race"],
			() => new Promise<DesktopRunResult>((resolve) => { resolvePreMutation = resolve; }),
		);

		// A mutating click runs while preSnap is still in flight.
		await cache.execute(["click", "@s0:e1", "--session", "sess-race"], async () => ({
			code: 0,
			stdout: `${JSON.stringify({ ok: true, command: "click", data: { action: "click" } })}\n`,
			stderr: "",
		}));

		// Now preSnap resolves with stale pre-click state.
		resolvePreMutation(okSnapshot("s_stale"));
		await preSnap;

		// Cache must NOT serve s_stale to a post-mutation snapshot request.
		let freshCalled = false;
		const postSnap = await cache.execute(["snapshot", "--app", "Notes", "--session", "sess-race"], async () => {
			freshCalled = true;
			return okSnapshot("s_fresh");
		});
		expect(freshCalled).toBe(true);
		expect(postSnap.cached).toBe(false);
		expect(postSnap.stdout).toContain("s_fresh");

		cache.dispose();
	});

	it("supports bounded background warm polling that stops automatically after idle TTL", async () => {
		let captures = 0;
		const cache = new DesktopObservationCache({
			defaultMaxAgeMs: 500,
			enableWarmPolling: true,
			warmIntervalMs: 30,
			idleTtlMs: 90,
		});

		const exec = async () => {
			captures += 1;
			return okSnapshot(`s${captures}`);
		};

		await cache.execute(["snapshot", "--app", "Notes", "--session", "sess-warm"], exec);
		expect(captures).toBe(1);

		// Wait long enough for warm polling to run at least once, then expire past idleTtlMs.
		await new Promise((r) => setTimeout(r, 140));
		const afterIdle = captures;
		expect(afterIdle).toBeGreaterThanOrEqual(2);

		// Once idle TTL elapsed, polling should have stopped (no further captures).
		await new Promise((r) => setTimeout(r, 100));
		expect(captures).toBe(afterIdle);

		cache.dispose();
	});
});

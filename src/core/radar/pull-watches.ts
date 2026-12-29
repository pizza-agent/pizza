import { isDeepStrictEqual } from "node:util";
import type { RadarPull, RadarSnapshot } from "../../../packages/protocol/radar.js";
import { githubPull, pullSignal, pullUrl, type PullTarget } from "./pulls.js";
import { DAY } from "./rules.js";
import { originRepository } from "./suggestions.js";

export type PullChange = { pull?: RadarPull; autoTrack?: boolean };
type Link = RadarPull["links"][number];
type Context = {
	now: () => number;
	live: () => boolean;
	signal: AbortSignal;
	save: (change: PullChange) => void;
};

const active = (pull: RadarPull, now: number) =>
	!pull.stopped && pull.until > now && (pull.state === "open" || pull.state === "draft");

// PR observations share the workspace's Radar log, owner lock and wake timer.
// Only transitions are durable. Refresh times and retry state stay in memory.
export class PullWatches {
	private pulls = new Map<string, RadarPull>();
	private next = new Map<string, number>();
	private health: RadarSnapshot["pullHealth"] = {};
	private inFlight = new Map<string, Promise<void>>();
	private auto = true;
	private observations = Promise.resolve();

	constructor(private context: Context, private source = githubPull) {}

	project({ pull, autoTrack }: PullChange) {
		if (pull) this.pulls.set(pull.id, pull);
		if (autoTrack !== undefined) this.auto = autoTrack;
	}

	snapshot() {
		return {
			autoTrack: this.auto,
			pulls: [...this.pulls.values()].sort((a, b) => b.updated - a.updated),
			pullHealth: this.health,
		};
	}

	get due() {
		let at = Infinity;
		for (const pull of this.pulls.values()) {
			if (active(pull, this.context.now())) at = Math.min(at, this.next.get(pull.id) ?? 0, pull.until);
		}
		return at;
	}

	async poll() {
		for (const pull of this.pulls.values()) {
			if (!this.context.live()) break;
			if (active(pull, this.context.now()) && (this.next.get(pull.id) ?? 0) <= this.context.now()) {
				await this.check(pull.id).catch(() => { /* exposed through pullHealth */ });
			}
		}
	}

	async observe(cwd: string, sessionId: string, command: string, output: string) {
		if (!this.auto || !this.context.live()) return;
		const target = pullSignal(command, output);
		if (!target || !sessionId) return;
		const at = this.context.now();
		// Preserve command order even if the first push is slow to resolve.
		const work = this.observations.then(async () => {
			if (await originRepository(cwd) !== target.repo) return;
			await this.follow(target, { sessionId, at, source: "branch" in target ? "push" : "create" });
		});
		this.observations = work.catch(() => {});
		await work;
	}

	async track(url: string, sessionId: string) {
		const target = typeof url === "string" && pullUrl(url);
		if (!target || !sessionId) throw new Error("Invalid PR link");
		await this.follow(target, { sessionId, at: this.context.now(), source: "manual" });
	}

	private async follow(target: PullTarget, link: Link) {
		const manual = link.source === "manual";
		if (!this.context.live() || (!manual && !this.auto)) return;
		const result = await this.source(target, this.context.signal);
		if (!result || !this.context.live() || (!manual && !this.auto)) return;
		const prior = this.pulls.get(result.id);
		if (!manual && prior?.stopped) return;
		const links = [...(prior?.links ?? []).filter(l => l.sessionId !== link.sessionId), link];
		const pull = { ...result, links, updated: this.context.now(), until: link.at + 14 * DAY, stopped: false, read: true };
		this.record(pull, prior);
	}

	edit(id: string, stop: boolean) {
		const pull = this.pulls.get(id);
		if (!pull) throw new Error("Unknown PR");
		if (!pull.read || (stop && !pull.stopped)) {
			this.context.save({ pull: { ...pull, stopped: stop || pull.stopped, read: true } });
		}
	}

	async check(id: string) {
		const pull = this.pulls.get(id);
		if (!pull || pull.stopped) throw new Error("Unknown PR");
		const pending = this.inFlight.get(id);
		if (pending) return pending;
		const task = this.refresh(pull).finally(() => this.inFlight.delete(id));
		this.inFlight.set(id, task);
		return task;
	}

	private async refresh(pull: RadarPull) {
		const { id, repo, number } = pull;
		try {
			const result = await this.source({ repo, number }, this.context.signal);
			if (!result || !this.context.live() || this.pulls.get(id) !== pull) return;
			this.record({ ...pull, ...result }, pull);
		} catch (error) {
			if (this.pulls.get(id) !== pull || !this.context.live()) return;
			this.next.set(id, this.context.now() + 300_000);
			this.health[id] = { checked: this.health[id]?.checked, error: error instanceof Error ? error.message : "Scan failed" };
			throw error;
		}
	}

	private record(pull: RadarPull, prior?: RadarPull) {
		const now = this.context.now();
		const needsAction = active(pull, now) && (pull.ci === "failed" || pull.merge === "conflict");
		const changed = !prior || prior.sha !== pull.sha || prior.stopped || prior.until <= now ||
			(pull.merge === "conflict" && prior.merge !== "conflict") ||
			(pull.ci === "failed" && prior.attempt !== pull.attempt);
		pull.read = !needsAction || (!changed && !!prior?.read);
		if (!isDeepStrictEqual(prior, pull)) {
			pull.updated = now;
			this.context.save({ pull });
		}
		this.health[pull.id] = { checked: now };
		const fast = pull.ci === "pending" || pull.merge === "unknown" || (pull.ci === "waiting" && now - pull.links.at(-1)!.at < 180_000);
		this.next.set(pull.id, now + (fast ? 30_000 : 120_000));
	}
}

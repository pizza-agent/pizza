import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { RADAR_WAIT_PRESETS } from "../../../packages/protocol/radar.js";
import type { RadarIncident, RadarRequest, RadarResponse, RadarRule, RadarSnapshot, RadarSpec } from "../../../packages/protocol/radar.js";
import type { EventBase } from "../event-store/types.js";
import { getSchedulerDir } from "../scheduler/store.js";
import { failureKey, github } from "./github.js";
import { active, DAY, reconcile, simulate, validateSpec } from "./rules.js";
import { PullWatches, type PullChange } from "./pull-watches.js";
import type { githubPull } from "./pulls.js";

export interface RadarChange extends PullChange {
	rule?: RadarRule;
	deleted?: string;
	items: RadarIncident[];
}

export interface RadarLog {
	read(after: number): EventBase[];
	append(change: RadarChange, expected: number): EventBase;
}

export function radarMarker(workspaceId: string) {
	return join(getSchedulerDir("workspace", workspaceId), "radar.active");
}

export class RadarEngine {
	private pulls: PullWatches;
	private rules = new Map<string, RadarRule>();
	private items = new Map<string, RadarIncident>();
	private health: RadarSnapshot["health"] = {};
	private next = new Map<string, number>();
	private draft?: RadarSpec;
	private preview?: { tickets: Map<string, RadarSpec>; expires: number };
	private seq = 0;
	private timer?: NodeJS.Timeout;
	private abort = new AbortController();
	private polling = false;
	private checks = new Map<string, Promise<void>>();
	private retryOwnership?: () => void;

	onPassive(retry: () => void) {
		this.retryOwnership = retry;
		this.schedule();
	}

	constructor(
		private log: RadarLog,
		private marker: string,
		private ownsScope: () => boolean,
		private source: typeof github = github,
		private now = Date.now,
		private offline = () => process.env.PIZZA_OFFLINE === "1",
		private fingerprint = failureKey,
		pullSource?: typeof githubPull,
	) {
		this.pulls = new PullWatches({
			now: this.now,
			live: () => this.owner && !this.offline(),
			signal: this.abort.signal,
			save: change => this.commit({ ...change, items: [] }),
		}, pullSource);
		this.refresh();
		if (this.owner) this.mark(this.enabled());
		this.schedule();
	}

	private get owner() { return !this.abort.signal.aborted && this.ownsScope(); }
	private enabled() { return this.pulls.due !== Infinity || [...this.rules.values()].some(r => r.enabled); }

	private project(event: EventBase) {
		const change = event.payload as RadarChange;
		this.pulls.project(change);
		const { rule, deleted, items } = change;
		if (rule) this.rules.set(rule.id, rule);
		if (deleted) this.rules.delete(deleted);
		for (const item of items) this.items.set(item.id, item);
		this.seq = event.sequence;
	}

	private refresh() {
		for (const event of this.log.read(this.seq)) this.project(event);
	}

	private mark(on: boolean) {
		if (on) {
			mkdirSync(dirname(this.marker), { recursive: true });
			writeFileSync(this.marker, "1");
		} else rmSync(this.marker, { force: true });
	}

	private commit(change: RadarChange) {
		if (!this.owner) throw new Error("Radar owner unavailable");
		if (change.rule?.enabled || (change.pull && !this.enabled())) this.mark(true);
		for (const item of change.items) {
			if (!active(item)) item.closedAt = this.now();
		}
		this.project(this.log.append(change, this.seq));
		if (!this.enabled()) this.mark(false);
	}

	private current(id: string) {
		return [...this.items.values()].find(i => i.ruleId === id && active(i));
	}

	snapshot(): RadarSnapshot {
		this.refresh();
		return {
			rules: [...this.rules.values()], items: [...this.items.values()].sort((a,b) => b.first - a.first),
			...this.pulls.snapshot(), health: this.health, draft: this.draft, owner: this.owner, offline: this.offline(),
		};
	}

	// The CLI can only stage a local draft. Polling requires a separate RPC preview and confirmation.
	propose(spec: RadarSpec) {
		this.draft = validateSpec(spec);
		return this.draft;
	}

	async observeCommand(cwd: string, sessionId: string, command: string, output: string) {
		await this.pulls.observe(cwd, sessionId, command, output);
		this.schedule();
	}

	async handle(request: Exclude<RadarRequest, { op: "suggest" }>, sessionId = ""): Promise<RadarResponse> {
		if (request.op === "list") return this.snapshot();
		this.refresh();
		if (!this.owner) throw new Error("Radar owner unavailable");
		switch (request.op) {
			case "autoTrack":
				if (typeof request.enabled !== "boolean") throw new Error("Invalid tracking preference");
				this.commit({ items: [], autoTrack: request.enabled });
				break;
			case "trackPull":
				if (this.offline()) throw new Error("Offline");
				await this.pulls.track(request.url, sessionId);
				break;
			case "refreshPull":
				if (this.offline()) throw new Error("Offline");
				await this.pulls.check(request.id);
				break;
			case "stopPull":
			case "readPull":
				this.pulls.edit(request.id, request.op === "stopPull");
				break;
			case "preview": {
				if (this.offline()) throw new Error("Offline");
				const spec = validateSpec(request.spec);
				const { runs, truncated } = await this.source(spec, this.abort.signal, true);
				const now = this.now();
				const sample = runs.filter(r => r.at >= now - 7 * DAY && r.at <= now);
				// Bind each selectable wait time to a distinct confirmation ticket.
				// Switching presets doesn't require fetching the same GitHub runs again.
				const tickets = new Map<string, RadarSpec>();
				const options = [...new Set([spec.waitMinutes, ...RADAR_WAIT_PRESETS])].map(waitMinutes => {
					const choice = { ...spec, waitMinutes };
					const ticket = randomUUID();
					tickets.set(ticket, choice);
					return { waitMinutes, ticket, alerts: simulate(choice, sample, now).alerts };
				});
				this.preview = { tickets, expires: now + 300_000 };
				const ordered = [...sample].sort((a, b) => a.at - b.at);
				return {
					spec, ticket: options[0].ticket, truncated, expires: this.preview.expires, options,
					recent: ordered.slice(-24), oldest: ordered[0]?.at, runs: sample.length,
					failures: sample.filter(r => r.result === "failure").length, alerts: options[0].alerts,
				};
			}
			case "updateDelay":
			case "enable": {
				const preview = this.preview;
				const spec = preview?.tickets.get(request.ticket);
				if (!preview || !spec || preview.expires <= this.now()) throw new Error("Preview expired");
				if (request.op === "updateDelay") {
					const rule = this.rules.get(request.ruleId);
					if (!rule || rule.revision !== request.revision || rule.repo !== spec.repo ||
						rule.branch !== spec.branch || rule.workflow !== spec.workflow) throw new Error("Rule changed. Refresh Radar");
					const item = this.current(rule.id);
					const items = item?.state === "observing"
						? [{ ...item, due: item.first + spec.waitMinutes * 60_000, spec }] : [];
					this.commit({ rule: { ...rule, ...spec, revision: rule.revision + 1 }, items });
					this.preview = undefined;
					this.next.delete(rule.id);
					delete this.health[rule.id];
					break;
				}
				if ([...this.rules.values()].some(r => r.repo === spec.repo && r.workflow === spec.workflow && r.branch === spec.branch)) {
					throw new Error("Workflow already watched on this branch");
				}
				this.commit({ rule: { ...spec, id: randomUUID(), enabled: true, since: this.now(), revision: 1 }, items: [] });
				this.preview = undefined;
				if (this.draft?.repo === spec.repo && this.draft.workflow === spec.workflow && this.draft.branch === spec.branch) {
					this.draft = undefined;
				}
				break;
			}
			case "check": {
				const rule = this.rules.get(request.ruleId);
				if (!rule?.enabled || rule.revision !== request.revision) throw new Error("Rule changed. Refresh Radar");
				if (this.offline()) throw new Error("Offline");
				await this.check(rule);
				break;
			}
			case "pause":
			case "resume":
			case "delete": {
				const rule = this.rules.get(request.ruleId);
				if (!rule || rule.revision !== request.revision) throw new Error("Rule changed. Refresh Radar");
				const item = this.current(rule.id);
				const items: RadarIncident[] = item ? [{ ...item, state: "cancelled" }] : [];
				this.commit(request.op === "delete" ? { deleted: rule.id, items } : {
					rule: { ...rule, enabled: request.op === "resume", since: this.now(), revision: rule.revision + 1 }, items,
				});
				this.next.delete(rule.id);
				delete this.health[rule.id];
				break;
			}
			case "readAll": {
				const items = [...this.items.values()].filter(i => i.state === "open" && !i.read)
					.map(i => ({ ...i, read: true }));
				if (items.length) this.commit({ items });
				break;
			}
			case "unmute":
			case "read":
			case "mute": {
				const item = this.items.get(request.incidentId);
				if (item?.state === "muted" && request.op === "unmute") {
					this.commit({ items: [{ ...item, read: false, state: "open" }] });
					break;
				}
				if (request.op === "unmute" || !item || item.state !== "open") throw new Error("Incident no longer open");
				if (!item.read || request.op === "mute") this.commit({ items: [{ ...item, read: true, state: request.op === "mute" ? "muted" : "open" }] });
				break;
			}
			default: throw new Error("Unknown Radar operation");
		}
		this.schedule();
		return this.snapshot();
	}

	private schedule() {
		clearTimeout(this.timer);
		if (this.abort.signal.aborted || this.offline() || !this.enabled() || this.polling) return;
		if (!this.owner) {
			if (this.retryOwnership) {
				this.timer = setTimeout(() => {
					this.retryOwnership?.();
					this.refresh();
					this.schedule();
				}, 60_000);
				this.timer.unref();
			}
			return;
		}
		const at = Math.min(this.pulls.due, ...[...this.rules.values()].filter(r => r.enabled).map(r => this.next.get(r.id) ?? 0));
		this.timer = setTimeout(() => void this.poll().catch(() => console.error("Radar scan failed")), Math.max(100, at - this.now()));
		this.timer.unref();
	}

	async poll() {
		if (this.polling || this.offline()) return;
		if (!this.owner) return this.schedule();
		this.polling = true;
		try {
			this.refresh();
			for (const rule of this.rules.values()) {
				if (!this.owner || !rule.enabled || (this.next.get(rule.id) ?? 0) > this.now()) continue;
				await this.check(rule);
			}
			await this.pulls.poll();
			if (this.owner && !this.enabled()) this.mark(false);
		} finally {
			this.polling = false;
			this.schedule();
		}
	}

	// Manual checks can join an automatic scan, but never reuse a response
	// from before a pause, resume or change to the alert delay.
	private check(rule: RadarRule) {
		const key = rule.id + ":" + rule.revision;
		const pending = this.checks.get(key);
		if (pending) return pending;
		const check = this.scan(rule).finally(() => this.checks.delete(key));
		this.checks.set(key, check);
		return check;
	}

	private async scan(rule: RadarRule) {
		const { repo, workflow, branch, waitMinutes } = rule;
		try {
			const { head, runs } = await this.source({ repo, workflow, branch, waitMinutes }, this.abort.signal, false);
			if (!this.owner) return;
			this.refresh();
			if (this.rules.get(rule.id)?.revision !== rule.revision) return;
			const now = this.now();
			const calculate = () => {
				const closed = [...this.items.values()].reverse().find(i =>
					i.ruleId === rule.id && !active(i) && i.last.sha === head);
				return reconcile(rule, this.current(rule.id), head, runs, now, closed?.last);
			};
			const current = this.current(rule.id);
			let items = calculate();
			const opened = items.find(i => i.state === "open" &&
				(i.id !== current?.id || current.state !== "open"));
			if (opened) {
				const evidence = await this.fingerprint(repo, opened.last, this.abort.signal).catch(() => undefined);
				if (!this.owner) return;
				this.refresh();
				if (this.rules.get(rule.id)?.revision !== rule.revision) return;
				items = calculate();
				const alert = items.find(i => i.id === opened.id && i.state === "open");
				if (evidence && alert) {
					const { key, job, step } = evidence;
					alert.failedJob = job;
					alert.failedStep = step;
					alert.failureKey = key;
					const previous = [...this.items.values()].reverse().find(i => i.id !== alert.id &&
						i.spec.repo === repo && i.spec.workflow === workflow && i.failureKey === key);
					alert.previousRunId = previous?.failureRunId;
					alert.failureRunId = alert.last.id;
				}
			}
			if (items.length) this.commit({ items });

			const due = this.current(rule.id)?.due;
			const next = due && due > now ? Math.min(due, now + 120_000) : now + 120_000;
			this.next.set(rule.id, next);
			this.health[rule.id] = { checked: now, next, run: runs.find(r => r.sha === head) };
		} catch (e) {
			if (this.rules.get(rule.id)?.revision !== rule.revision) return;
			const previous = this.health[rule.id];
			const failures = (previous?.failures ?? 0) + 1;
			const next = this.now() + Math.min(1_800_000, 60_000 * 2 ** (failures - 1));
			this.health[rule.id] = {
				checked: previous?.checked, run: previous?.run, failures, next,
				error: e instanceof Error ? e.message : "Scan failed",
			};
			this.next.set(rule.id, next);
		}
	}

	dispose() {
		clearTimeout(this.timer);
		this.abort.abort();
	}
}

import { randomUUID } from "node:crypto";
import type {
	WatchIncident,
	WatchPreview,
	WatchProbeResult,
	WatchRule,
	WatchSnapshotHealth,
	WatchSpec,
} from "./watch-types.js";
import { DAY } from "./rules.js";
import { runWatchProbe, validateWatchSpec, type WatchProbeRunner } from "./probes.js";

export type WatchChange = {
	watch?: WatchRule;
	deletedWatch?: string;
	watchEvents?: WatchIncident[];
};

const activeIncident = (item: WatchIncident) =>
	item.state === "observing" || item.state === "open" || item.state === "muted";

const isChangeCondition = (rule: WatchRule) =>
	(rule.source.kind === "command" && rule.source.condition === "output_change") ||
	(rule.source.kind === "http" && rule.source.condition === "body_change");

export function evaluateWatchProbe(
	rule: WatchRule,
	previous: WatchIncident | undefined,
	probe: WatchProbeResult,
	now: number,
): WatchIncident[] {
	const changes: WatchIncident[] = [];
	let item = previous;
	if (item && now - item.first >= DAY) {
		changes.push({ ...item, state: "expired" });
		item = undefined;
	}
	if (!probe.triggered) {
		if (item) {
			changes.push({ ...item, last: probe, state: "resolved" });
		}
		return changes;
	}
	const waitMs = rule.waitMinutes * 60_000;
	const next: WatchIncident = item
		? { ...item, watchName: rule.name, source: rule.source, last: probe, triggers: item.triggers + 1 }
		: {
			id: `${rule.id}-${rule.revision}-${probe.at}`,
			watchId: rule.id,
			watchName: rule.name,
			source: rule.source,
			state: "observing",
			first: probe.at,
			due: probe.at + waitMs,
			last: probe,
			triggers: 1,
			read: false,
		};
	if (next.state === "observing" && now >= next.due) {
		next.state = "open";
		next.openedAt = now;
	}
	changes.push(next);
	return changes;
}

interface WatchContext {
	cwd?: string;
	now: () => number;
	live: () => boolean;
	offline: () => boolean;
	signal: AbortSignal;
	save: (change: WatchChange) => void;
	onOpen?: (rule: WatchRule, incident: WatchIncident) => void;
}

export class WatchManager {
	private watches = new Map<string, WatchRule>();
	private events = new Map<string, WatchIncident>();
	private health: Record<string, WatchSnapshotHealth> = {};
	private next = new Map<string, number>();
	private checks = new Map<string, Promise<void>>();
	private draft?: WatchSpec;
	private preview?: { ticket: string; spec: WatchSpec; probe: WatchProbeResult; baseline?: string; expires: number };

	constructor(private ctx: WatchContext, private probe: WatchProbeRunner = runWatchProbe) {}

	project({ watch, deletedWatch, watchEvents }: WatchChange) {
		if (watch) this.watches.set(watch.id, watch);
		if (deletedWatch) this.watches.delete(deletedWatch);
		if (watchEvents) {
			for (const item of watchEvents) this.events.set(item.id, item);
		}
	}

	snapshot() {
		return {
			watches: [...this.watches.values()].sort((a, b) => b.since - a.since),
			watchEvents: [...this.events.values()].sort((a, b) => b.first - a.first),
			watchHealth: this.health,
			watchDraft: this.draft,
		};
	}

	get enabled() {
		for (const watch of this.watches.values()) {
			if (watch.enabled) return true;
		}
		return false;
	}

	get due() {
		const isOffline = this.ctx.offline();
		let at = Infinity;
		for (const watch of this.watches.values()) {
			if (!watch.enabled) continue;
			if (isOffline && watch.source.kind === "http") continue;
			at = Math.min(at, this.next.get(watch.id) ?? 0);
		}
		return at;
	}

	propose(spec: WatchSpec) {
		this.draft = validateWatchSpec(spec);
		return this.draft;
	}

	current(watchId: string) {
		return [...this.events.values()].find(i => i.watchId === watchId && activeIncident(i));
	}

	async test(rawSpec: WatchSpec): Promise<WatchPreview> {
		const spec = validateWatchSpec(rawSpec);
		const now = this.ctx.now();
		const ticket = randomUUID();
		const expires = now + 300_000;
		const probe = await this.probe(spec.source, {
			cwd: this.ctx.cwd,
			signal: this.ctx.signal,
			offline: this.ctx.offline(),
			now: this.ctx.now,
		});
		const baseline = (spec.source.kind === "command" && spec.source.condition === "output_change")
			|| (spec.source.kind === "http" && spec.source.condition === "body_change")
			? probe.fingerprint
			: undefined;
		this.preview = { ticket, spec, probe, baseline, expires };
		return { spec, ticket, expires, probe };
	}

	create(ticket: string) {
		const preview = this.preview;
		if (!preview || preview.ticket !== ticket || preview.expires <= this.ctx.now()) {
			throw new Error("Preview expired");
		}
		const now = this.ctx.now();
		const rule: WatchRule = {
			...preview.spec,
			id: randomUUID(),
			revision: 1,
			enabled: true,
			since: now,
			...(preview.baseline ? { baseline: preview.baseline } : {}),
		};
		this.ctx.save({ watch: rule });
		this.preview = undefined;
		if (this.draft?.name === rule.name && this.draft.source.kind === rule.source.kind) {
			this.draft = undefined;
		}
		const nextAt = now + rule.intervalSeconds * 1000;
		this.next.set(rule.id, nextAt);
		this.health[rule.id] = { checked: preview.probe.at, next: nextAt, last: preview.probe };
		return rule;
	}

	update(ticket: string, watchId: string, revision: number) {
		const preview = this.preview;
		if (!preview || preview.ticket !== ticket || preview.expires <= this.ctx.now()) {
			throw new Error("Preview expired");
		}
		const existing = this.watches.get(watchId);
		if (!existing || existing.revision !== revision) throw new Error("Rule changed. Refresh");
		const sourceChanged = JSON.stringify(existing.source) !== JSON.stringify(preview.spec.source);
		const updated: WatchRule = {
			...existing,
			...preview.spec,
			revision: existing.revision + 1,
			baseline: sourceChanged ? preview.baseline : (preview.baseline ?? existing.baseline),
		};
		const item = this.current(existing.id);
		const watchEvents: WatchIncident[] = item
			? sourceChanged
				? [{ ...item, state: "cancelled" }]
				: item.state === "observing"
					? [{ ...item, watchName: updated.name, source: updated.source, due: item.first + updated.waitMinutes * 60_000 }]
					: []
			: [];
		this.ctx.save({ watch: updated, watchEvents });
		this.preview = undefined;
		const nextAt = this.ctx.now() + updated.intervalSeconds * 1000;
		this.next.set(existing.id, nextAt);
		this.health[existing.id] = { checked: preview.probe.at, next: nextAt, last: preview.probe };
		return updated;
	}

	setState(op: "pauseWatch" | "resumeWatch" | "deleteWatch", watchId: string, revision: number) {
		const rule = this.watches.get(watchId);
		if (!rule || rule.revision !== revision) throw new Error("Rule changed. Refresh");
		const item = this.current(rule.id);
		const watchEvents: WatchIncident[] = item ? [{ ...item, state: "cancelled" }] : [];
		if (op === "deleteWatch") {
			this.ctx.save({ deletedWatch: rule.id, watchEvents });
		} else {
			this.ctx.save({
				watch: { ...rule, enabled: op === "resumeWatch", since: this.ctx.now(), revision: rule.revision + 1 },
				watchEvents,
			});
		}
		this.next.delete(rule.id);
		delete this.health[rule.id];
	}

	editEvent(op: "readWatchEvent" | "muteWatchEvent" | "unmuteWatchEvent" | "resolveWatchEvent", incidentId: string) {
		const item = this.events.get(incidentId);
		if (!item) throw new Error("Incident no longer open");
		if (op === "unmuteWatchEvent") {
			if (item.state !== "muted") throw new Error("Incident no longer open");
			this.ctx.save({ watchEvents: [{ ...item, read: false, state: "open" }] });
			return;
		}
		if (op === "resolveWatchEvent") {
			if (item.state !== "open" && item.state !== "observing" && item.state !== "muted") {
				throw new Error("Incident no longer open");
			}
			const rule = this.watches.get(item.watchId);
			const nextWatch = rule && isChangeCondition(rule)
				? { ...rule, baseline: item.last.fingerprint, revision: rule.revision + 1 }
				: undefined;
			this.ctx.save({
				...(nextWatch ? { watch: nextWatch } : {}),
				watchEvents: [{ ...item, read: true, state: "resolved" }],
			});
			return;
		}
		if (item.state !== "open") throw new Error("Incident no longer open");
		if (!item.read || op === "muteWatchEvent") {
			this.ctx.save({
				watchEvents: [{ ...item, read: true, state: op === "muteWatchEvent" ? "muted" : "open" }],
			});
		}
	}

	readAll(): WatchIncident[] {
		return [...this.events.values()]
			.filter(i => i.state === "open" && !i.read)
			.map(i => ({ ...i, read: true }));
	}

	recordDispatch(incidentId: string, result: { at: number; sessionId?: string; error?: string }) {
		const item = this.events.get(incidentId);
		if (!item) return;
		this.ctx.save({ watchEvents: [{ ...item, dispatch: result }] });
	}

	async check(watchId: string, revision?: number) {
		const rule = this.watches.get(watchId);
		if (!rule || !rule.enabled || (revision !== undefined && rule.revision !== revision)) {
			throw new Error("Rule changed. Refresh");
		}
		if (rule.source.kind === "http" && this.ctx.offline()) throw new Error("Offline");
		const key = rule.id + ":" + rule.revision;
		const pending = this.checks.get(key);
		if (pending) return pending;
		const work = this.scan(rule).finally(() => this.checks.delete(key));
		this.checks.set(key, work);
		return work;
	}

	async poll() {
		for (const watch of this.watches.values()) {
			if (!this.ctx.live() || !watch.enabled) continue;
			if (watch.source.kind === "http" && this.ctx.offline()) continue;
			if ((this.next.get(watch.id) ?? 0) > this.ctx.now()) continue;
			await this.check(watch.id).catch(() => { /* exposed in watchHealth */ });
		}
	}

	private async scan(rule: WatchRule) {
		try {
			const probe = await this.probe(rule.source, {
				cwd: this.ctx.cwd,
				signal: this.ctx.signal,
				baseline: rule.baseline,
				offline: this.ctx.offline(),
				now: this.ctx.now,
			});
			if (!this.ctx.live()) return;
			const latest = this.watches.get(rule.id);
			if (!latest || latest.revision !== rule.revision) return;
			const now = this.ctx.now();
			const prior = this.current(rule.id);
			const needsBaseline = isChangeCondition(latest) && !latest.baseline;
			const watchUpdate = needsBaseline ? { ...latest, baseline: probe.fingerprint } : undefined;
			const watchEvents = evaluateWatchProbe(watchUpdate ?? latest, prior, probe, now);
			if (watchUpdate || watchEvents.length) {
				this.ctx.save({ ...(watchUpdate ? { watch: watchUpdate } : {}), watchEvents });
			}
			const opened = watchEvents.find(i =>
				i.state === "open" && (i.id !== prior?.id || prior?.state !== "open"),
			);
			if (opened && !opened.dispatch && (watchUpdate ?? latest).action.kind === "agent") {
				this.ctx.onOpen?.(watchUpdate ?? latest, opened);
			}
			const active = this.current(rule.id);
			const intervalMs = latest.intervalSeconds * 1000;
			const nextAt = active?.state === "observing" && active.due > now
				? Math.min(active.due, now + intervalMs)
				: now + intervalMs;
			this.next.set(rule.id, nextAt);
			this.health[rule.id] = { checked: now, next: nextAt, last: probe };
		} catch (e) {
			if (this.watches.get(rule.id)?.revision !== rule.revision) return;
			const previous = this.health[rule.id];
			const failures = (previous?.failures ?? 0) + 1;
			const nextAt = this.ctx.now() + Math.min(1_800_000, Math.max(rule.intervalSeconds * 1000, 30_000) * 2 ** (failures - 1));
			this.health[rule.id] = {
				checked: previous?.checked,
				last: previous?.last,
				failures,
				next: nextAt,
				error: e instanceof Error ? e.message : "Probe failed",
			};
			this.next.set(rule.id, nextAt);
		}
	}
}

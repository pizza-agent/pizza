import { type Dirent, lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import type { AccountSnapshot, AccountUsage } from "../../../packages/protocol/account.js";
import type { AgentMessageEndEvent } from "../event-store/events.js";
import { loadDatabaseSync } from "../event-store/sqlite-store.js";
import { getEventDatabasePath } from "../event-store/workspace.js";

export const SLOT_MS = 15 * 60_000;
const PAGE = 250;
type Report = NonNullable<AccountSnapshot["localUsage"]>;
type Bucket = AccountUsage["rows"][number];
type Workspace = { sequence: number; eventId: string; buckets: Map<string, Bucket> };
type Payload = AgentMessageEndEvent["payload"];

export function usageCounters(model: Payload["model"], usage: Payload["usage"]) {
	const count = (value: number) => Number.isSafeInteger(value) && value >= 0 && value <= 1e9 ? value : 0;
	const name = (value: string) => typeof value === "string" && value ? value.slice(0, 128) : "unknown";
	return {
		provider: name(model.provider),
		model: name(model.model_id),
		input: count(usage.input), output: count(usage.output),
		cacheRead: count(usage.cache_read), cacheWrite: count(usage.cache_write),
		cost: Number.isFinite(usage.cost) && usage.cost >= 0 && usage.cost <= 1e6 ? usage.cost : 0,
	};
}

export function localDay(timestamp: number): string {
	const date = new Date(timestamp);
	return [date.getFullYear(), String(date.getMonth() + 1).padStart(2, "0"), String(date.getDate()).padStart(2, "0")].join("-");
}

// The cloud aggregates into UTC quarter hours. Calendar boundaries are applied
// here so changing time zones also works offline, without sharing the user's zone.
export type CloudUsage = { rows: Array<Bucket & { slot?: number | null }> };
export function localizeUsage(usage: CloudUsage): AccountUsage {
	const now = new Date(Date.now());
	const today = localDay(now.getTime());
	const first = localDay(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 29).getTime());
	const buckets = new Map<string, Bucket>();
	let legacyDates = false;
	for (const { slot, ...row } of usage.rows) {
		const day = slot == null ? row.day : localDay(Date.parse(row.day) + slot * SLOT_MS);
		if (day < first || day > today) continue;
		if (slot == null) legacyDates = true;
		add(buckets, { ...row, day });
	}
	return { today, rows: [...buckets.values()], ...(legacyDates && { legacyDates }) };
}

function add(buckets: Map<string, Bucket>, row: Bucket) {
	const key = JSON.stringify([row.day, row.provider, row.model]);
	const total = buckets.get(key);
	if (!total) return buckets.set(key, { ...row });
	total.calls += row.calls;
	total.input += row.input;
	total.output += row.output;
	total.cacheRead += row.cacheRead;
	total.cacheWrite += row.cacheWrite;
	total.cost += row.cost;
}

/** Read-only projection of saved events, independent of the signed-in user's outbox.
 * Cache only aggregates, and resume from the last processed call in each append-only log. */
export class LocalUsage {
	private cache = new Map<string, Workspace>();
	private calendar?: string;
	private reading?: Promise<Report>;

	constructor(private readonly agentDir: string) {}

	read(): Promise<Report> {
		return this.reading ??= this.scan().finally(() => { this.reading = undefined; });
	}

	private async scan(): Promise<Report> {
		const now = new Date(Date.now());
		const today = localDay(now.getTime());
		const calendar = today + "/" + Intl.DateTimeFormat().resolvedOptions().timeZone;
		// Construct both midnights independently. A DST day can be 23 or 25 hours.
		const first = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 29).getTime();
		const end = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).getTime();
		const buckets = new Map<string, Bucket>();
		const next = new Map<string, Workspace>();
		let partial = false;
		let entries: Dirent[];
		try {
			entries = readdirSync(join(this.agentDir, "workspaces"), { withFileTypes: true });
		} catch (e) {
			entries = [];
			partial = (e as NodeJS.ErrnoException).code !== "ENOENT";
		}
		for (const entry of entries) {
			if (!entry.isDirectory()) continue;
			await setImmediate();
			try {
				const path = getEventDatabasePath(entry.name, this.agentDir);
				if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) continue;
				const saved = this.calendar === calendar ? this.cache.get(entry.name) : undefined;
				const workspace = await this.workspace(path, entry.name, first, end, saved);
				if (!workspace) continue;
				next.set(entry.name, workspace);
				for (const row of workspace.buckets.values()) add(buckets, row);
			} catch {
				// An unavailable workspace should not hide the other workspaces or block login.
				partial = true;
			}
		}
		this.cache = next;
		this.calendar = calendar;
		return { today, rows: [...buckets.values()], ...(partial && { partial }) };
	}

	private async workspace(path: string, id: string, first: number, end: number, saved?: Workspace): Promise<Workspace | undefined> {
		// node:sqlite and the bun:sqlite fallback spell this option differently.
		const options = { readOnly: true, readonly: true };
		const db = new (loadDatabaseSync())(path, options);
		try {
			const latest = db.prepare(`SELECT sequence, event_id FROM events
				WHERE workspace_id = ? AND type = 'AGENT_MESSAGE_END' ORDER BY sequence DESC LIMIT 1`).get(id);
			if (!latest) return;
			const sequence = Number(latest.sequence);
			const eventId = String(latest.event_id);
			if (saved?.eventId === eventId) return saved;
			// A restored or replaced database may reuse sequence numbers.
			if (saved && db.prepare("SELECT event_id FROM events WHERE workspace_id = ? AND sequence = ?")
				.get(id, saved.sequence)?.event_id !== saved.eventId) saved = undefined;
			const buckets = saved?.buckets ?? new Map<string, Bucket>();
			const page = db.prepare(`SELECT sequence, timestamp, json_extract(payload_json, '$.model', '$.usage') AS counters
				FROM events WHERE workspace_id = ? AND type = 'AGENT_MESSAGE_END'
				AND sequence > ? AND sequence <= ? AND timestamp >= ? AND timestamp < ?
				ORDER BY sequence LIMIT ?`);
			let after = saved?.sequence ?? -1;
			while (after < sequence) {
				const rows = page.all(id, after, sequence, first, end, PAGE);
				for (const row of rows) {
					const [model, usage] = JSON.parse(String(row.counters));
					if (!model || !usage) continue;
					const day = localDay(Number(row.timestamp));
					add(buckets, { day, calls: 1, ...usageCounters(model, usage) });
				}
				if (rows.length < PAGE) break;
				after = Number(rows[rows.length - 1].sequence);
				await setImmediate();
			}
			return { sequence, eventId, buckets };
		} finally { db.close(); }
	}
}

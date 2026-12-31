import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { summarizeUsage, tokens } from "../apps/web/src/lib/account-usage.js";
import { localizeUsage } from "../src/core/account/local-usage.js";
import { CloudAccount } from "../src/core/account/cloud-account.js";
import { SqliteEventStore } from "../src/core/event-store/sqlite-store.js";
import { getEventDatabasePath } from "../src/core/event-store/workspace.js";

const day = 86_400_000;
const today = new Date(2026, 0, 1).getTime();
let home: string;
let sessions: string;
let account: CloudAccount;

function append(id: string, timestamps: number[], provider = "demo") {
	const store = new SqliteEventStore(id, getEventDatabasePath(id, sessions), "test", { touchWorkspaceMeta: false });
	try {
		store.append({ type: "AGENT_MESSAGE_START", actor_id: "agent", payload: {} });
		for (const timestamp of timestamps) {
			store.append({
				type: "AGENT_MESSAGE_END", timestamp, actor_id: "agent", session_id: "private session",
				payload: {
					model: { provider, model_id: "small" },
					usage: { input: 12, output: 3, cache_read: 5, cache_write: 2, cost: 0.25 },
					content: [{ type: "text", text: "private output" }],
				},
			});
		}
	} finally { store.close(); }
}

beforeEach(() => {
	vi.stubEnv("PIZZA_OFFLINE", "1");
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(today + 100);
	home = mkdtempSync(join(tmpdir(), "pizza-usage-"));
	sessions = join(home, "sessions-elsewhere");
	account = new CloudAccount(home, sessions);
});
afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllEnvs();
	rmSync(home, { recursive: true, force: true });
});

it("reads existing usage offline across workspaces and separates local calendar ranges, providers and private data", async () => {
	expect((await account.request({ op: "refresh" })).localUsage).toEqual({ today: "2026-01-01", rows: [] });
	expect(existsSync(sessions)).toBe(false);
	append("private-a", [today - 29 * day - 1, today - 29 * day, today - 7 * day, today, today + day]);
	append("private-b", [today, today - 6 * day]);
	append("private-c", [today], "second");
	const result = await account.request({ op: "refresh" });
	expect(result.user).toBeNull();
	expect(JSON.stringify(result)).not.toContain("private");
	expect(existsSync(join(home, "account-clerk.sqlite"))).toBe(false);
	const usage = result.localUsage!;
	expect(usage.rows).toContainEqual({ day: "2026-01-01", provider: "demo", model: "small",
		calls: 2, input: 24, output: 6, cacheRead: 10, cacheWrite: 4, cost: 0.5 });
	expect(usage.rows.reduce((n, row) => n + row.calls, 0)).toBe(6);
	const week = summarizeUsage(usage, 7);
	expect(week.models.map(m => m.calls)).toEqual([3, 1]);
	expect(tokens(week.total)).toBe(88);
	expect(summarizeUsage(usage, 30).total.cost).toBe(1.5);
	vi.setSystemTime(today + day);
	const tomorrow = (await account.request({ op: "refresh" })).localUsage!;
	expect(tomorrow.today).toBe("2026-01-02");
	expect(tomorrow.rows.map(r => r.day)).not.toContain("2025-12-03");
	expect(tomorrow.rows.map(r => r.day)).toContain("2026-01-02");
});

it("paginates, coalesces refreshes and invalidates deleted and replaced logs without double counting", async () => {
	append("first", Array(503).fill(today));
	const refresh = async () => (await account.request({ op: "refresh" })).localUsage!;
	const [a, b] = await Promise.all([refresh(), refresh()]);
	expect(a).toEqual(b);
	expect(a.rows[0].calls).toBe(503);
	append("first", [today]);
	expect((await refresh()).rows[0].calls).toBe(504);
	expect((await refresh()).rows[0].calls).toBe(504);
	expect(a.rows[0].calls).toBe(503);
	rmSync(dirname(getEventDatabasePath("first", sessions)), { recursive: true });
	append("first", [today], "replacement");
	expect((await refresh()).rows).toMatchObject([{ provider: "replacement", calls: 1 }]);
	rmSync(sessions, { recursive: true });
	expect((await refresh()).rows).toEqual([]);
});

it("retains readable totals when a workspace is damaged and retries on refresh", async () => {
	append("ok", [today]);
	const path = getEventDatabasePath("bad", sessions);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, "broken database");
	expect((await account.request({ op: "refresh" })).localUsage).toMatchObject({ partial: true, rows: [{ calls: 1 }] });
	rmSync(path);
	append("bad", [today]);
	const next = await account.request({ op: "refresh" });
	expect(next.localUsage?.partial).toBeUndefined();
	expect(next.localUsage?.rows).toMatchObject([{ calls: 2 }]);
});

it("splits calls at local midnight and reprojects UTC slots in the viewer’s time zone", async () => {
	append("local", [today - 1, today, today + 1]);
	const usage = (await account.request({ op: "refresh" })).localUsage!;
	const current = summarizeUsage(usage, 1);
	expect(current.days).toHaveLength(1);
	expect(current.total.calls).toBe(2);
	expect(tokens(current.total)).toBe(44);
	const row = { provider: "demo", model: "a", calls: 1, input: 2, output: 3, cost: 0, cacheRead: 0, cacheWrite: 0 };
	const cloud = localizeUsage({ rows: [today - 1, today, today + 1].map(at => ({
		...row, day: new Date(at).toISOString().slice(0, 10), slot: Math.floor((at % day) / 900_000),
	})) });
	expect(summarizeUsage(cloud, 1).total.calls).toBe(2);
	expect(summarizeUsage(cloud, 7).total.calls).toBe(3);
	expect(cloud.legacyDates).toBeUndefined();
	expect(localizeUsage({ rows: [{ ...row, day: usage.today }] }).legacyDates).toBe(true);
});

it.each([[2026, 2, 8], [2026, 10, 1]])("uses calendar boundaries around DST at %i-%i-%i", async (year, month, date) => {
	const midnight = (offset: number) => new Date(year, month, date + offset).getTime();
	vi.setSystemTime(midnight(1) - 1);
	append("dst", [midnight(-29) - 1, midnight(-29), midnight(-6) - 1, midnight(-6), midnight(0) - 1, midnight(0), midnight(1) - 1, midnight(1)]);
	const usage = (await account.request({ op: "refresh" })).localUsage!;
	expect(summarizeUsage(usage, 1).total.calls).toBe(2);
	expect(summarizeUsage(usage, 7).total.calls).toBe(4);
	expect(summarizeUsage(usage, 30).total.calls).toBe(6);
	vi.setSystemTime(midnight(1));
	expect(summarizeUsage((await account.request({ op: "refresh" })).localUsage!, 1).total.calls).toBe(1);
});

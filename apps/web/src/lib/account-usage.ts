import type { AccountUsage, UsageCounts } from "@tomsun28/pizza-protocol";

export function tokens(counts: UsageCounts): number {
	return counts.input + counts.output + counts.cacheRead + counts.cacheWrite;
}

function empty(): UsageCounts {
	return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, calls: 0 };
}

function add(counts: UsageCounts, row: UsageCounts): void {
	counts.input += row.input;
	counts.output += row.output;
	counts.cacheRead += row.cacheRead;
	counts.cacheWrite += row.cacheWrite;
	counts.calls += row.calls;
	counts.cost += row.cost;
}

export type UsageRange = 1 | 7 | 30;

/** Rows already carry local dates. Use UTC arithmetic only on the date labels
 * to enumerate consecutive calendar dates independent of daylight saving. */
export function summarizeUsage(usage: AccountUsage, range: UsageRange) {
	const total = empty();
	const byDay = new Map<string, UsageCounts>();
	const byModel = new Map<string, UsageCounts & { provider: string; model: string }>();
	for (let i = range - 1; i >= 0; i--) {
		const day = new Date(Date.parse(usage.today) - i * 86_400_000).toISOString().slice(0, 10);
		byDay.set(day, empty());
	}
	for (const row of usage.rows) {
		const day = byDay.get(row.day);
		if (!day) continue;
		add(total, row);
		add(day, row);
		const key = JSON.stringify([row.provider, row.model]);
		const model = byModel.get(key) ?? { ...empty(), provider: row.provider, model: row.model };
		add(model, row);
		byModel.set(key, model);
	}
	return {
		total,
		days: Array.from(byDay, ([day, counts]) => ({ day, ...counts })),
		models: Array.from(byModel.values()).sort((a, b) => tokens(b) - tokens(a) || b.calls - a.calls),
	};
}

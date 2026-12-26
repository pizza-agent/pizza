import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { MainDreamState } from "../../../packages/protocol/index.js";
import { atomicWriteJson } from "../event-store/workspace.js";

export interface DreamDay {
	date: string;
	start: number;
	end: number;
}

// The gateway can check this small projection without opening Main's SQLite
// database. Only the Main lock holder writes it.
export function readDreamState(mainDir: string): MainDreamState {
	try {
		const state = JSON.parse(readFileSync(join(mainDir, ".dreaming.json"), "utf8"));
		if (typeof state?.enabled !== "boolean") return { enabled: false };
		if (!state.date && !state.status) return { enabled: state.enabled };
		if (typeof state.date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(state.date) ||
			!["running", "completed", "empty", "failed", "interrupted"].includes(state.status)) return { enabled: false };
		const result: MainDreamState = { enabled: state.enabled, date: state.date, status: state.status };
		for (const key of ["noteCount", "mergedCount", "forgottenCount"] as const) {
			if (Number.isSafeInteger(state[key]) && state[key] >= 0) result[key] = state[key];
		}
		return result;
	} catch (error) {
		return { enabled: (error as NodeJS.ErrnoException).code === "ENOENT" };
	}
}

export function writeDreamState(mainDir: string, state: MainDreamState): void {
	atomicWriteJson(join(mainDir, ".dreaming.json"), state);
}

/** Review yesterday once before 06:00. Calendar arithmetic handles DST changes. */
export function pendingDream(mainDir: string, now = Date.now()): DreamDay | undefined {
	const local = new Date(now);
	if (local.getHours() < 3 || local.getHours() >= 6 || !existsSync(join(mainDir, "SOUL.md"))) return;
	const state = readDreamState(mainDir);
	if (!state.enabled) return;
	const end = local.setHours(0, 0, 0, 0);
	local.setDate(local.getDate() - 1);
	const date = [local.getFullYear(), local.getMonth() + 1, local.getDate()].map(n => String(n).padStart(2, "0")).join("-");
	if (state.date && state.date >= date) return;
	return { date, start: local.getTime(), end };
}

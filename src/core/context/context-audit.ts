/**
 * Context audit: compare GoalPins with the recent window before choosing a
 * routing strategy. This is a read-only diagnostic, not a context builder.
 */

import { estimateStringTokens } from "../compaction/token-estimation.js";
import {
	selectGoalPins,
	selectRecentContext,
	type ContextEvidence,
	type ContextEventInput,
	type ContextSelection,
} from "./goal-pins.js";
import type { PersonalMemoryItem } from "./personal-memory.js";

export interface ContextAuditOptions {
	pinsBudget?: number;
	recentBudget?: number;
	/** Saved memories merged into GoalPins, same as `_context pins`. */
	memories?: PersonalMemoryItem[];
}

export interface ContextAudit {
	pins: ContextSelection;
	recent: ContextSelection;
	overlap: number;
	/** Structural memory pins; never part of the event stream or recent window. */
	memoryEvidence: ContextEvidence[];
	pinsOnly: ContextEvidence[];
	recentOnly: ContextEvidence[];
	pinsTokens: number;
	recentTokens: number;
	risk: "low" | "medium" | "high";
	recommendation: string;
	markdown: string;
}

function ids(selection: ContextSelection): Set<string> {
	return new Set(selection.evidence.map((item) => item.eventId));
}

function renderEvidence(items: ContextEvidence[], limit = 3): string[] {
	return items.slice(0, limit).map((item) => `  - [${item.type}] ${item.summary}`);
}

export function auditContext(events: ContextEventInput[], options: ContextAuditOptions = {}): ContextAudit {
	const pins = selectGoalPins(events, {
		tokenBudget: options.pinsBudget ?? 1200,
		memories: options.memories,
	});
	const recent = selectRecentContext(events, { tokenBudget: options.recentBudget ?? 2000 });
	const pinIds = ids(pins);
	const recentIds = ids(recent);
	// Memories are structural pins: they are never part of the event stream, so
	// they can never appear in the recent window. Counting them as pins-only
	// evidence made every audit permanently high-risk once a single memory
	// existed; they are reported as their own category instead.
	const memoryEvidence = pins.evidence.filter((item) => item.type === "MEMORY");
	const pinEvents = pins.evidence.filter((item) => item.type !== "MEMORY");
	const pinsOnly = pinEvents.filter((item) => !recentIds.has(item.eventId));
	const recentOnly = recent.evidence.filter((item) => !pinIds.has(item.eventId));
	const overlap = pinEvents.filter((item) => recentIds.has(item.eventId)).length;
	const pinsTokens = estimateStringTokens(pins.markdown);
	const recentTokens = estimateStringTokens(recent.markdown);

	let risk: ContextAudit["risk"] = "low";
	if (pinsOnly.length > 0) risk = "medium";
	if (pinsOnly.some((item) => item.type === "USER_MESSAGE")) risk = "high";

	const recommendation = risk === "high"
		? "Early constraints are absent from the recent window. Use GoalPins for constraint/plan questions; do not rely on recent-only context."
		: risk === "medium"
			? "Some pinned evidence is outside the recent window. Keep GoalPins available for long-range questions."
			: "Recent context covers the pinned evidence. Use the recent window for next-action work.";

	const markdown = [
		"## Context audit",
		"",
		`- GoalPins: ${pins.evidence.length} event(s), ~${pinsTokens} tokens`,
		`- Recent: ${recent.evidence.length} event(s), ~${recentTokens} tokens`,
		`- Overlap: ${overlap}`,
		`- Memories: ${memoryEvidence.length} (structural; always in GoalPins, never in the recent window)`,
		`- Pins only: ${pinsOnly.length}`,
		...renderEvidence(pinsOnly),
		`- Recent only: ${recentOnly.length}`,
		...renderEvidence(recentOnly),
		"",
		`Risk: ${risk}`,
		`Recommendation: ${recommendation}`,
	].join("\n");

	return {
		pins,
		recent,
		overlap,
		memoryEvidence,
		pinsOnly,
		recentOnly,
		pinsTokens,
		recentTokens,
		risk,
		recommendation,
		markdown,
	};
}

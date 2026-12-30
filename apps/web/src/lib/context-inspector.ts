import type { RpcContextMemory, RpcForensicEvent } from "@/lib/types";
import {
	selectGoalPins,
	selectPathContext,
	selectRecentContext,
	type ContextEventInput,
	type ContextSelection,
} from "../../../../src/core/context/goal-pins";
import type { MemoryKind, MemoryScope, PersonalMemoryItem } from "../../../../src/core/context/personal-memory";

export type { ContextSelection };

export type InspectorTab = "pins" | "recent" | "path";

export interface InspectorEvent extends ContextEventInput {
	session_id?: string;
}

const MEMORY_KINDS: MemoryKind[] = ["constraint", "preference", "decision", "fact"];
const MEMORY_SCOPES: MemoryScope[] = ["session", "project", "global"];

/** Adapt RPC memories to the shape the core selectors merge into GoalPins. */
export function toMemoryItems(rows: RpcContextMemory[]): PersonalMemoryItem[] {
	return rows.map((row) => ({
		id: row.id,
		kind: (MEMORY_KINDS as string[]).includes(row.kind) ? (row.kind as MemoryKind) : "fact",
		text: row.text,
		scope: (MEMORY_SCOPES as string[]).includes(row.scope) ? (row.scope as MemoryScope) : "project",
		...(row.sourceEventId ? { sourceEventId: row.sourceEventId } : {}),
		confidence: row.confidence,
		createdAt: row.createdAt,
		updatedAt: row.updatedAt,
		...(row.expiresAt !== undefined ? { expiresAt: row.expiresAt } : {}),
		createdBy: "user_explicit" as const,
	}));
}

/**
 * Adapt RPC forensic events to the deterministic core selectors.
 *
 * `getEvents` returns chronological events; newer servers also include the
 * real workspace sequence. Fall back to array position for older servers,
 * but callers must fetch all USER_MESSAGE events for the pins tab (not just the
 * recent event page), otherwise early constraints would be invisible.
 */
export function toInspectorEvents(rows: RpcForensicEvent[], sessionId?: string): InspectorEvent[] {
	return rows
		.filter((row) => !sessionId || row.session_id === sessionId)
		.map((row, index) => ({
			event_id: row.event_id,
			type: row.type,
			sequence: row.sequence ?? index + 1,
			session_id: row.session_id,
			payload: row.payload,
		}));
}

export function selectInspectorTab(
	tab: InspectorTab,
	recent: InspectorEvent[],
	pins: InspectorEvent[],
	path: string,
	memories: PersonalMemoryItem[] = [],
): ContextSelection | null {
	const events = tab === "pins" ? pins : recent;
	// Memories are merged into pins exactly like `_context pins` does, so the
	// inspector stays consistent with the CLI view of the same context.
	if (tab === "pins") return selectGoalPins(events, { tokenBudget: 1200, memories });
	if (tab === "recent") return selectRecentContext(events, { tokenBudget: 2000 });
	return path.trim() ? selectPathContext(events, path.trim(), { tokenBudget: 2000 }) : null;
}

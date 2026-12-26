import type { GatewayTellState } from "../../../packages/gateway/protocol.js";
import type { ScheduledTaskSummary } from "../../../packages/protocol/index.js";
import type { EventStore } from "../event-store/store.js";
import { interactionProjection } from "../interaction/projection.js";
import { GoalProjection } from "./goal-projection.js";

export interface OpenTask {
	source: "task" | "delegation" | "schedule" | "question";
	id: string;
	title: string;
	status: string;
	updatedAt: number;
	sessionId?: string;
	threadId?: string;
	nextRunAt?: number;
}

/** Main's personal overview across its conversations. No generated TODO file
 * or inference from chat text. Project agents keep their own task histories. */
export function projectOpenTasks(
	store: EventStore,
	mainDir: string,
	schedules: ScheduledTaskSummary[],
	tells: GatewayTellState[],
	now = Date.now(),
): OpenTask[] {
	const items: OpenTask[] = [];
	const goals = new GoalProjection(store);
	goals.rebuild();
	for (const task of goals.listTasks()) {
		const goal = goals.getGoal(task.goal_id);
		if (goal?.status === "cancelled" || goal?.status === "completed") continue;
		if (["completed", "accepted", "cancelled"].includes(task.status)) continue;
		items.push({
			source: "task", id: task.task_id, title: task.title, status: task.status,
			updatedAt: task.updated_at, sessionId: task.session_id,
		});
	}
	for (const { threadId, record } of interactionProjection(store).records.values()) {
		if (record.status !== "pending" || record.expiresAt <= now) continue;
		items.push({
			source: "question", id: record.id, title: record.card.title, status: "awaiting_answer",
			updatedAt: record.createdAt, threadId,
		});
	}
	for (const task of schedules) {
		if (task.scope !== "main" || !task.enabled || task.nextRunAt == null) continue;
		if (task.maxRuns && (task.runCount ?? 0) >= task.maxRuns) continue;
		items.push({
			source: "schedule", id: task.id, title: task.name, status: "scheduled", updatedAt: task.updatedAt,
			nextRunAt: task.nextRunAt, sessionId: task.sessionTarget?.kind === "pinned" ? task.sessionTarget.sessionId : undefined,
		});
	}
	for (const tell of tells) {
		if (tell.from !== `agent:${mainDir}` || (tell.origin && tell.origin.workspaceId !== store.workspace_id)) continue;
		if (!["queued", "delivering", "delivered"].includes(tell.state)) continue;
		items.push({
			source: "delegation", id: tell.messageId, title: `${tell.toDisplayName ?? tell.to} — ${tell.preview}`,
			status: tell.state, updatedAt: tell.updatedAt, threadId: tell.origin?.threadId, sessionId: tell.origin?.sessionId,
		});
	}
	return items.sort((a, b) => b.updatedAt - a.updatedAt);
}

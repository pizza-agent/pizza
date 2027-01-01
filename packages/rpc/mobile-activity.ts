import { createRequire } from "node:module";
import { basename } from "node:path";
import type { EventBase } from "../../src/core/event-store/types.js";
import type { EventSourcedRuntime } from "../../src/core/runtime/runtime.js";
import type { MobileActivity, MobileSnapshot } from "../protocol/mobile.js";

function completed(reason: unknown): MobileActivity["kind"] | undefined {
	switch (reason) {
		case "stop": return "finished";
		case "aborted": return "stopped";
		case "length":
		case "error":
		case "loop_detected": return "failed";
	}
}

function status(type: string, reason?: unknown): MobileActivity["kind"] | undefined {
	switch (type) {
		case "USER_APPROVAL": return "approved";
		case "USER_REJECTION": return "denied";
		case "AGENT_TURN_COMPLETED": return completed(reason);
	}
}

// Only project state and explicit titles outside the selected workspace. Limit
// the scan even on old logs with no suitable index. No read may migrate a DB.
export function mobileOverview(path: string, workspaceId: string) {
	const result: (MobileActivity & { workspaceId: string; title: string })[] = [];
	try {
		const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
		const db = new DatabaseSync(path, { readOnly: true });
		try {
			const rows = db.prepare(`SELECT e.event_id, e.session_id, e.timestamp, e.type, s.name,
				CASE WHEN e.type = 'AGENT_TURN_COMPLETED' THEN json_extract(e.payload_json, '$.reason') END AS reason
				FROM events e JOIN sessions s ON s.session_id=e.session_id AND s.workspace_id=e.workspace_id
				WHERE e.workspace_id=? AND e.sequence > (SELECT coalesce(max(sequence), 0) - 4096 FROM events)
				AND s.status='active' AND e.type IN ('USER_APPROVAL','USER_REJECTION','AGENT_TURN_COMPLETED')
				ORDER BY e.sequence DESC LIMIT 8`).all(workspaceId);
			for (const row of rows) {
				const kind = status(String(row.type), row.reason);
				if (kind) result.push({ workspaceId, kind, title: String(row.name ?? "").slice(0, 100),
					sessionId: String(row.session_id), id: String(row.event_id), at: Number(row.timestamp) });
			}
		} finally { db.close(); }
	} catch { /* Absent, busy, or non-SQLite logs do not block device discovery. */ }
	return result;
}

function project(event: EventBase): MobileActivity | undefined {
	if (!event.session_id) return;
	const base = { id: event.event_id, at: event.timestamp, sessionId: event.session_id };
	const data = event.payload as { reason?: unknown; is_error?: boolean; path?: string; diff?: string; interaction_origin?: string };
	const kind = status(event.type, data.reason);
	if (kind) return { ...base, kind };
	if (event.type === "USER_MESSAGE" && data.interaction_origin !== "background") return { ...base, kind: "started" };
	if (event.type === "SESSION_FORKED") return { ...base, kind: "branch" };
	if (event.type === "TOOL_EXECUTION_END") return { ...base, kind: data.is_error ? "toolFailed" : "tool" };
	if (event.type !== "FILE_MUTATION_APPLIED") return;
	const item: MobileActivity = { ...base, kind: "file" };
	const name = typeof data.path === "string" ? basename(data.path.replaceAll("\\", "/")) : "";
	if (/^[\p{L}\p{N}_ .-]{1,96}$/u.test(name) && !/(^\.|secret|credential|password|token|private.?key)/i.test(name)) item.file = name;
	if (typeof data.diff === "string" && data.diff.length <= 256 * 1024) {
		const rows = data.diff.split("\n");
		if (rows.some(row => /^[+-]/.test(row))) {
			item.added = rows.filter(row => row.startsWith("+") && !row.startsWith("+++ ")).length;
			item.removed = rows.filter(row => row.startsWith("-") && !row.startsWith("--- ")).length;
		}
	}
	return item;
}

// A workspace may be polled by several phones. Reuse the compact rows while
// the append-only log is unchanged, and check session visibility on every read.
const projected = new WeakMap<EventSourcedRuntime, { head: number; rows: MobileActivity[] }>();

export function mobileActivity(runtime: EventSourcedRuntime, current: string, sessions: MobileSnapshot["sessions"]): MobileActivity[] {
	const visible = new Set([current, ...(sessions ?? []).map(s => s.id)]);
	const head = runtime.store.head_sequence;
	let cached = projected.get(runtime);
	if (!cached || cached.head !== head) {
		const events = runtime.store.query({ reverse: true, limit: 80, types: [
			"AGENT_TURN_COMPLETED", "USER_APPROVAL", "USER_REJECTION", "USER_MESSAGE",
			"FILE_MUTATION_APPLIED", "TOOL_EXECUTION_END", "SESSION_FORKED",
		] });
		const rows = events.map(project).filter((item): item is MobileActivity => item !== undefined);
		cached = { head, rows };
		projected.set(runtime, cached);
	}
	return cached.rows.filter(row => visible.has(row.sessionId)).slice(0, 48);
}

import { randomUUID } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { basename, isAbsolute, resolve } from "node:path";
import type { MobileDirectory } from "../../src/core/account/mobile-session.js";
import type { IntentToolCallEvent } from "../../src/core/event-store/events.js";
import { deriveWorkspaceId, getEventDatabasePath, listKnownWorkspaces } from "../../src/core/event-store/workspace.js";
import { deriveTitle } from "../../src/core/projection/history-tree.js";
import type { EventSourcedRuntime } from "../../src/core/runtime/runtime.js";
import { GatewayClient } from "../gateway/gateway-client.js";
import { GatewayTransport } from "../gateway/channel-client.js";
import type { MobileApproval, MobileReply, MobileSnapshot, MobileTask } from "../protocol/mobile.js";
import { mobileOverview } from "./mobile-activity.js";
export { mobileActivity } from "./mobile-activity.js";

export function mobileDirectory(agentDir: string, mainId: string, grant: () => string | undefined): MobileDirectory {
	const socketPath = process.env.PIZZA_GATEWAY_SOCKET;
	// Most logs are idle. Reopen only changed databases, including changes
	// waiting in a SQLite write-ahead log. Cache metadata, never event payloads.
	const recent = new Map<string, { stamp: string; rows: ReturnType<typeof mobileOverview> }>();
	function outcomes(id: string) {
		const path = getEventDatabasePath(id, agentDir);
		try {
			const db = statSync(path);
			const wal = statSync(path + "-wal", { throwIfNoEntry: false });
			const stamp = [db.ino, db.mtimeMs, db.size, wal?.mtimeMs, wal?.size].join("/");
			const cached = recent.get(id);
			if (cached?.stamp === stamp) return cached.rows;
			const rows = mobileOverview(path, id);
			recent.set(id, { stamp, rows });
			return rows;
		} catch { return []; }
	}
	// Resolve only registered local IDs. Never feed a phone-supplied path or
	// display name to the gateway (which can otherwise spawn arbitrary cwds).
	const local = () => {
		if (!socketPath) return [];
		const workspaces = [];
		const seen = new Set<string>([mainId]);
		for (const w of listKnownWorkspaces(agentDir)) {
			if (!w.dir_exists || seen.has(w.workspace_id) || !isAbsolute(w.cwd) || resolve(w.cwd) !== w.cwd) continue;
			// A sidecar starts in the physical directory. A symlink alias
			// must not silently open a different workspace and event log.
			try {
				if (deriveWorkspaceId(w.cwd) !== w.workspace_id || deriveWorkspaceId(realpathSync.native(w.cwd)) !== w.workspace_id) continue;
			} catch { continue; }
			// The relay rejects the entire directory on duplicate IDs. Keep
			// only the most recently used valid entry when restoring backups.
			seen.add(w.workspace_id);
			workspaces.push(w);
			if (workspaces.length === 100) break;
		}
		return workspaces;
	};
	return {
		contains: id => local().some(workspace => workspace.workspace_id === id),
		async list() {
			if (!socketPath) return { items: [] };
			// Only the selected project is started. Counts for other projects
			// come from live agents in the gateway pool, without reading chats.
			const gateway = new GatewayClient({ socketPath, connectTimeout: 2000 });
			const counts = new Map<string, number>();
			const running = new Map<string, MobileTask[]>();
			try {
				await gateway.connect();
				for (const agent of (await gateway.status({ activeOnly: true, mobileTasks: true })).agents) {
					if (agent.mobileTasks) running.set(deriveWorkspaceId(agent.cwd), agent.mobileTasks);
					if (agent.pendingApprovals) counts.set(deriveWorkspaceId(agent.cwd), agent.pendingApprovals);
				}
			} catch { /* keep the workspace list available during a gateway restart */ }
			finally { await gateway.disconnect(); }
			const items = local().map(w => ({
				id: w.workspace_id, name: (w.display_name || basename(w.cwd) || w.workspace_id).slice(0, 100),
				pending: counts.get(w.workspace_id), running: running.get(w.workspace_id)?.length,
			}));
			// Most-recent registered projects only. Never start an agent or load
			// a transcript to populate the phone's activity list.
			const projects = items.slice(0, 8).map(w => w.id);
			for (const id of recent.keys()) if (!projects.includes(id)) recent.delete(id);
			const overview = projects.flatMap(outcomes)
				.sort((a, b) => b.at - a.at).slice(0, 32);
			const live = [mainId, ...items.map(w => w.id)].flatMap(id =>
				(running.get(id) ?? []).map(task => ({ ...task, workspaceId: id === mainId ? undefined : id })));
			return { mainPending: counts.get(mainId), items, overview, live: live.slice(0, 32) };
		},
		async request(workspaceId, request) {
			const workspace = local().find(w => w.workspace_id === workspaceId);
			const access = grant();
			if (!workspace || !access) return { error: "stale" };
			const transport = new GatewayTransport({ socketPath, connectTimeout: 2000 });
			let timer: NodeJS.Timeout | undefined;
			try {
				await transport.connect();
				if (grant() !== access) return { error: "stale" };
				const reply = await Promise.race([
					transport.sendToWorkspace(workspace.cwd, {
						id: randomUUID(), type: "mobile_session", workspaceId, access, request,
					}),
					new Promise<never>((_, reject) => {
						timer = setTimeout(() => reject(new Error("Workspace unavailable")), 10000);
					}),
				]);
				if (reply.success && reply.data) return reply.data as MobileReply;
				return { error: "failed" };
			} finally {
				clearTimeout(timer);
				await transport.close();
			}
		},
	};
}

// Read the classified, logged operation, not live tool objects, execution
// output or a reconstruction from an old chat. Never approve a partial view.
export function mobileApprovals(runtime: EventSourcedRuntime, sessionId: string): MobileApproval[] {
	const items: MobileApproval[] = [];
	for (const id of runtime.pendingApprovalIds(sessionId).slice(0, 6)) {
		const event = runtime.store.get(id);
		if (event?.type !== "INTENT_TOOL_CALL" || event.session_id !== sessionId) continue;
		const { classification, tool_name, arguments: args } = (event as IntentToolCallEvent).payload;
		const command = typeof args.command === "string" && Object.keys(args).length === 1
			? args.command : JSON.stringify(args, null, 2);
		const desktopOnly = !command || command.length > 4096 || tool_name.length > 80 || /[\uD800-\uDFFF]/u.test(command) ||
			/[\u0000-\u0008\u000b-\u001f\u007f\u202a-\u202e\u2066-\u2069]|\[redacted\]|(?:password|api[_-]?key|secret|token)["']?\s*[:=]|bearer\s+/i.test(command);
		items.push({
			id, risk: classification?.risk ?? "dangerous", category: classification?.category ?? "unknown",
			tool: tool_name.slice(0, 80), detail: desktopOnly ? "" : command, desktopOnly,
		});
	}
	return items;
}

export function mobileSessions(runtime: EventSourcedRuntime, current: string, text: (content: unknown) => string): MobileSnapshot["sessions"] {
	const sessions = runtime.sessionManager?.listSessions().filter(d => d.status === "active") ?? [];
	// Include older running conversations before applying the recency cap.
	const priority = (id: string) => id === current ? 2 : runtime.isSessionRunning(id) ? 1 : 0;
	return sessions.sort((a, b) => priority(b.session_id) - priority(a.session_id)).slice(0, 30).map(d => {
		const id = d.session_id;
		const first = !d.name && runtime.store.query({ session_id: id, types: ["USER_MESSAGE"], limit: 1 })[0];
		const payload = first ? first.payload as { interaction_origin?: string; content?: unknown } : undefined;
		const snippet = payload?.interaction_origin === "background" ? "" : text(payload?.content);
		const title = deriveTitle(d, snippet.startsWith("[interaction_response]") ? "" : snippet);
		return { id, title: title?.slice(0, 100) ?? "", running: runtime.isSessionRunning(id), pending: runtime.pendingApprovalIds(id).length };
	});
}

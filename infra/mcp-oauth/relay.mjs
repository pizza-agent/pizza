import { notifyApproval, sourceId } from "./push.mjs";

// One relay per PizzaAccount. Only the edge supplies a verified session digest.
// Socket attachments survive hibernation. Chat frames are never put in SQLite.
const key = value => typeof value === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(value);
const encoder = new TextEncoder();
const workspace = id => typeof id === "string" && /^ws_[0-9a-f]{12}$/.test(id);
const text = (s, limit) => typeof s === "string" && s.length <= limit;
const count = value => value === undefined || (Number.isSafeInteger(value) && value >= 0);
const unique = items => new Set(items.map(item => item.id)).size === items.length;

// Route a phone action only within its selected workspace. In particular no
// argument, category or approval scope is taken from the approval response.
function action(msg) {
	switch (msg.type) {
		case "prompt": if (text(msg.text, 4096) && msg.text.trim()) return { text: msg.text }; break;
		case "stop": if (key(msg.turnId)) return { turnId: msg.turnId }; break;
		case "decision":
			if (key(msg.turnId) && key(msg.intentId) && ["allow", "deny"].includes(msg.decision)) {
				return { turnId: msg.turnId, intentId: msg.intentId, decision: msg.decision };
			}
			break;
		case "activate": if (key(msg.targetId)) return { targetId: msg.targetId }; break;
		case "fork": if (key(msg.eventId)) return { eventId: msg.eventId }; break;
		case "create": return {};
	}
}

// A timeline row can never smuggle tool results, file contents or a path.
const states = ["approved", "denied", "finished", "failed", "stopped"];
function timeline(items, projects) {
	if (!Array.isArray(items)) return;
	const rows = [];
	for (const item of items.slice(0, projects ? 32 : 48)) {
		if (!key(item?.id) || !key(item.sessionId) || !Number.isSafeInteger(item.at) || item.at < 0) continue;
		const { id, sessionId, kind, at } = item;
		const row = { id, sessionId, kind, at };
		if (projects) {
			if (!projects.has(item.workspaceId) || !states.includes(kind) || !text(item.title, 100)) continue;
			row.workspaceId = item.workspaceId;
			row.title = item.title;
		} else if (kind === "file") {
			if (text(item.file, 96) && /^[\p{L}\p{N}_ .-]+$/u.test(item.file) && !item.file.startsWith(".")) row.file = item.file;
			if (count(item.added) && count(item.removed)) {
				row.added = item.added;
				row.removed = item.removed;
			}
		} else if (!states.includes(kind) && !["started", "tool", "toolFailed", "branch"].includes(kind)) continue;
		rows.push(row);
	}
	return rows;
}

// Project both directions onto the wire format. Never forward arbitrary RPC
// fields, tool payloads or client-supplied routing metadata to a phone.
function desktopFrame(msg) {
	if (msg.type === "result" && key(msg.id) && key(msg.phone) && key(msg.subscription)
		&& [undefined, "stale", "invalid", "busy", "failed"].includes(msg.error)) {
		return { type: "result", id: msg.id, error: msg.error };
	}
	if (msg.type === "workspaces" && typeof msg.control === "boolean" && Array.isArray(msg.items)
		&& count(msg.mainPending) && msg.items.length <= 100 && msg.items.every(w => workspace(w?.id) && text(w.name, 100) && count(w.pending) && count(w.running)) && unique(msg.items)) {
		const projects = new Set(msg.items.map(w => w.id));
		const live = Array.isArray(msg.live) ? msg.live.slice(0, 32).flatMap(item => {
			if (!key(item?.id) || !text(item.title, 100) || !count(item.pending)
				|| (item.workspaceId !== undefined && !projects.has(item.workspaceId))) return [];
			return [{ id: item.id, title: item.title, pending: item.pending ?? 0, running: true, workspaceId: item.workspaceId }];
		}) : undefined;
		return { type: "workspaces", control: msg.control, mainPending: msg.mainPending, live,
			overview: timeline(msg.overview, projects),
			items: msg.items.map(({ id, name, pending, running }) => ({ id, name, pending, running })) };
	}
	if (msg.workspaceId !== undefined && !workspace(msg.workspaceId)) return;
	if (msg.type === "unavailable" && msg.workspaceId) return { type: "unavailable", workspaceId: msg.workspaceId };
	const { approvals, sessions } = msg;
	if (approvals !== undefined && (!Array.isArray(approvals) || approvals.length > 6 ||
		!approvals.every(a => key(a?.id) && ["safe", "moderate", "dangerous"].includes(a.risk) &&
			text(a.tool, 80) && text(a.category, 64) && text(a.detail, 4096) && typeof a.desktopOnly === "boolean") || !unique(approvals))) return;
	if (sessions !== undefined && (!Array.isArray(sessions) || sessions.length > 30 ||
		!sessions.every(s => key(s?.id) && text(s.title, 100) && typeof s.running === "boolean" &&
			Number.isSafeInteger(s.pending) && s.pending >= 0) || !unique(sessions))) return;
	if (msg.type !== "snapshot" || !key(msg.sessionId) || typeof msg.running !== "boolean"
		|| (msg.turnId !== undefined && !key(msg.turnId))
		|| !Array.isArray(msg.messages) || msg.messages.length > 30
		|| !msg.messages.every(m => ["user", "assistant"].includes(m?.role)
			&& typeof m.text === "string" && m.text.length <= 8192)) return;
	return {
		type: "snapshot", sessionId: msg.sessionId, running: msg.running, turnId: msg.turnId,
		workspaceId: msg.workspaceId,
		approvals: approvals?.map(({ id, tool, risk, category, detail, desktopOnly }) =>
			({ id, tool, risk, category, detail: desktopOnly ? "" : detail, desktopOnly })),
		sessions: sessions?.map(({ id, title, running, pending }) => ({ id, title, running, pending })),
		activity: timeline(msg.activity),
		messages: msg.messages.map(({ role, text, id, at }) => ({
			role, text, id: key(id) ? id : undefined, at: count(at) ? at : undefined,
		})),
	};
}

function deliver(ws, frame) {
	if (ws?.readyState !== 1) return;
	try { ws.send(JSON.stringify(frame)); }
	catch { if (ws.readyState === 1) ws.close(1011, "Send failed"); }
}

export class AccountRelay {
	constructor(account) {
		this.account = account;
		this.ctx = account.ctx;
	}

	accept(request) {
		const session = request.headers.get("session");
		if (!this.account.authorized(session)) return new Response(null, { status: 401 });
		const role = request.headers.get("role");
		if (role !== "phone" && role !== "desktop") return new Response(null, { status: 400 });
		if (this.ctx.getWebSockets().length >= 32) return new Response(null, { status: 429 });
		const [client, server] = Object.values(new WebSocketPair());
		this.ctx.acceptWebSocket(server, [role]);
		server.serializeAttachment({ role, session, id: crypto.randomUUID(), seen: Date.now() });
		if (role === "phone") this.directory(server);
		return new Response(null, { status: 101, webSocket: client });
	}

	peers(role) {
		return this.ctx.getWebSockets(role).filter(ws => ws.readyState === 1 && this.account.authorized(ws.deserializeAttachment().session));
	}

	directory(target) {
		const devices = this.peers("desktop").map(ws => ws.deserializeAttachment())
			.filter(d => d.name).map(({ id, name, system, source }) => ({ id, name, system, source }));
		for (const phone of target ? [target] : this.peers("phone")) {
			deliver(phone, { type: "devices", devices });
		}
	}

	watch(id) {
		if (!id) return;
		const host = this.peers("desktop").find(ws => ws.deserializeAttachment().id === id);
		const subscriptions = this.peers("phone").map(ws => ws.deserializeAttachment()).filter(s => s.target === id);
		const workspaces = [...new Set(subscriptions.map(s => s.workspaceId ?? "main"))];
		deliver(host, { type: "watch", enabled: !!workspaces.length, workspaces });
	}

	close(ws) {
		const { role, target } = ws.deserializeAttachment();
		if (ws.readyState < 2) ws.close(1000, "Disconnected");
		if (role === "desktop") this.directory();
		else this.watch(target);
	}

	revoke(session) {
		for (const ws of this.ctx.getWebSockets()) {
			if (ws.readyState !== 1 || (session && ws.deserializeAttachment().session !== session)) continue;
			// An idle client can see a delayed close handshake. Invalidate its
			// local view immediately, independently of the WebSocket teardown.
			deliver(ws, { type: "expired" });
			if (ws.readyState === 1) ws.close(4001, "Session expired");
		}
		if (session) {
			this.directory();
			for (const host of this.peers("desktop")) this.watch(host.deserializeAttachment().id);
		}
	}

	message(ws, raw) {
		const state = ws.deserializeAttachment();
		if (!this.account.authorized(state.session)) return ws.close(4001, "Session expired");
		const max = state.role === "desktop" ? 256 * 1024 : 32 * 1024;
		if (typeof raw !== "string" || raw.length > max || encoder.encode(raw).byteLength > max) return ws.close(1009, "Frame too large");
		const now = Date.now();
		state.seen = now;
		if (!state.window || now - state.window >= 10000) { state.window = now; state.count = 0; }
		if (++state.count > 80) return ws.close(1008, "Rate limit");
		ws.serializeAttachment(state);
		let msg;
		try { msg = JSON.parse(raw); } catch { return ws.close(1007, "Invalid JSON"); }
		if (!msg || typeof msg !== "object") return ws.close(1008, "Invalid message");
		if (msg.type === "ping") {
			// Both clients ping every 25s. Drop suspended peers even when the
			// network never delivered their close frame. No timer pins the DO.
			for (const peer of this.ctx.getWebSockets()) {
				if (peer.readyState !== 1) continue;
				const { role, seen, target } = peer.deserializeAttachment();
				if (now - seen <= 90000) continue;
				peer.close(4000, "Heartbeat timeout");
				if (role === "desktop") this.directory();
				else this.watch(target);
			}
			return deliver(ws, { type: "pong" });
		}
		if (state.role === "desktop") {
			if (msg.type === "hello" && !state.name && typeof msg.name === "string" && msg.name.trim()
				&& msg.name.length <= 80 && !/[\x00-\x1f\x7f]/.test(msg.name)
				&& ["macOS", "Windows", "Linux"].includes(msg.system)) {
				const source = msg.alerts === true ? sourceId(state.session) : undefined;
				ws.serializeAttachment({ ...state, name: msg.name, system: msg.system, source });
				if (source) deliver(ws, { type: "alerts" });
				return this.directory();
			}
			if (state.source && msg.type === "approval" && key(msg.intentId) && key(msg.sessionId) &&
				(msg.workspaceId === undefined || workspace(msg.workspaceId))) {
				const approval = { source: state.source, workspaceId: msg.workspaceId, sessionId: msg.sessionId, intentId: msg.intentId };
				if (notifyApproval(this.account, approval)) {
					for (const phone of this.peers("phone")) deliver(phone, { type: "approval", approval });
				}
				return;
			}
			const frame = desktopFrame(msg);
			if (!state.name || !frame) return ws.close(1008, "Invalid message");
			for (const phone of this.peers("phone")) {
				const { target, subscription, id, workspaceId } = phone.deserializeAttachment();
				if (target !== state.id) continue;
				if (msg.type === "result" && (msg.phone !== id || msg.subscription !== subscription)) continue;
				if (["snapshot", "unavailable"].includes(frame.type) && frame.workspaceId !== workspaceId) continue;
				deliver(phone, { ...frame, deviceId: state.id, subscription });
			}
			return;
		}
		if (msg.type === "list") return this.directory(ws);
		if (msg.type === "leave") {
			ws.serializeAttachment({ ...state, target: null, subscription: null, workspaceId: undefined });
			return this.watch(state.target);
		}
		const host = this.peers("desktop").find(peer => {
			const d = peer.deserializeAttachment();
			return d.name && d.id === msg.deviceId;
		});
		if (!host) return this.directory(ws);
		if (msg.type === "select" && key(msg.subscription) && (msg.workspaceId === undefined || workspace(msg.workspaceId))) {
			ws.serializeAttachment({ ...state, target: msg.deviceId, subscription: msg.subscription, workspaceId: msg.workspaceId });
			if (state.target !== msg.deviceId) this.watch(state.target);
			return this.watch(msg.deviceId);
		}
		const fields = action(msg);
		if (!fields || state.target !== msg.deviceId || state.subscription !== msg.subscription || state.workspaceId !== msg.workspaceId
			|| !key(msg.id) || !key(msg.sessionId)) return ws.close(1008, "Invalid request");
		deliver(host, {
			type: msg.type, id: msg.id, sessionId: msg.sessionId, ...fields, workspaceId: state.workspaceId,
			phone: state.id, subscription: state.subscription,
		});
	}
}

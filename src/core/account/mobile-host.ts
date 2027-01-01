import { hostname } from "node:os";
import WebSocket from "ws";

import { handleMobile, type MobileDirectory, type MobileMain } from "./mobile-session.js";
import type { MobilePending, MobileReply, MobileRequest } from "../../../packages/protocol/mobile.js";
export type { MobileMain } from "./mobile-session.js";

export class MobileHost {
	private socket?: WebSocket;
	private retry?: NodeJS.Timeout;
	private refresh?: NodeJS.Timeout;
	private heartbeat?: NodeJS.Timeout;
	private watching = new Set<string>();
	private poll?: NodeJS.Timeout;
	private readonly sent = new Map<string, string>();
	private authorized?: () => boolean;
	private failures = 0;
	private readonly recent = new Set<string>();
	private alertsReady = false;
	private readonly pendingByWorkspace = new Map<string, MobilePending[]>();

	pending(workspace: string, items: MobilePending[]) {
		const previous = this.pendingByWorkspace.get(workspace) ?? [];
		if (!items.length) {
			this.pendingByWorkspace.delete(workspace);
			return;
		}
		this.pendingByWorkspace.set(workspace, items);
		const added = items.filter(item => !previous.some(old => old.intentId === item.intentId && old.sessionId === item.sessionId));
		this.notify(workspace, added);
	}

	private notify(workspace: string, items: MobilePending[]) {
		if (!items.length || !this.alertsReady || !this.connected || !this.authorized?.()) return;
		if (workspace !== "main" && !this.directory?.contains?.(workspace)) return;
		for (const { sessionId, intentId } of items) {
			this.socket?.send(JSON.stringify({ type: "approval", workspaceId: workspace === "main" ? undefined : workspace, sessionId, intentId }));
		}
	}

	constructor(private origin: string, private credential: () => { token: string; grant: string } | undefined,
		private main: MobileMain, private name = hostname(), private directory?: MobileDirectory) {}

	get connected() { return this.socket?.readyState === WebSocket.OPEN; }

	close() {
		clearTimeout(this.retry);
		clearTimeout(this.refresh);
		clearInterval(this.heartbeat);
		clearInterval(this.poll);
		this.watching = new Set();
		this.sent.clear();
		this.alertsReady = false;
		this.refresh = undefined;
		const old = this.socket;
		this.socket = undefined;
		this.authorized = undefined;
		old?.terminate();
	}

	connect() {
		this.close();
		let access;
		try { access = this.credential(); } catch { return; }
		if (!access) return;
		const { token, grant } = access;
		const ws = new WebSocket(this.origin.replace(/^http/, "ws") + "/api/account/relay/desktop", {
			headers: { Authorization: "Bearer " + token }, handshakeTimeout: 10_000,
			maxPayload: 65536, followRedirects: false,
		});
		this.socket = ws;
		const valid = () => {
			if (this.socket !== ws) return false;
			try {
				const current = this.credential();
				if (current?.token === token && current.grant === grant) return true;
			} catch { /* fail closed */ }
			this.close();
			return false;
		};
		this.authorized = valid;
		let alive = true;
		ws.on("open", () => {
			if (!valid()) return;
			// Drop control characters and any surrogate split by the relay's length limit.
			const name = this.name.slice(0, 80).replace(/[\x00-\x1f\x7f\uD800-\uDFFF]/gu, "").trim() || "Pizza";
			ws.send(JSON.stringify({ type: "hello", alerts: true, name,
				system: process.platform === "darwin" ? "macOS" : process.platform === "win32" ? "Windows" : "Linux" }));
			this.heartbeat = setInterval(() => {
				if (!valid()) return;
				if (!alive) return ws.terminate();
				alive = false;
				ws.send('{"type":"ping"}');
			}, 25_000);
			this.heartbeat.unref();
		});
		ws.on("message", data => {
			if (!valid()) return;
			alive = true;
			this.failures = 0;
			try { this.handle(JSON.parse(data.toString()), ws); } catch { ws.terminate(); }
		});
		ws.on("error", () => ws.terminate());
		ws.on("close", code => {
			if (this.socket !== ws) return;
			this.close();
			if (code === 4001) return;
			this.retry = setTimeout(() => this.connect(), Math.min(60000, 1000 * 2 ** this.failures++) + Math.random() * 500);
			this.retry.unref();
		});
	}

	changed() {
		if (!this.watching.has("main") || this.refresh) return;
		this.refresh = setTimeout(() => {
			this.refresh = undefined;
			if (!this.watching.has("main") || !this.authorized?.()) return;
			try {
				const { snapshot } = handleMobile(this.main, { type: "snapshot" }, () => {});
				this.sendChanged("main", { type: "snapshot", ...snapshot });
			} catch { this.socket?.terminate(); }
		}, 350);
		this.refresh.unref();
	}

	private sendChanged(key: string, frame: object) {
		// UTF-16 caps can land between the two halves of an emoji. Swift
		// rejects JSON containing isolated surrogate escapes.
		const payload = JSON.stringify(frame, (_, value) => typeof value === "string"
			? value.replace(/[\uD800-\uDFFF]/gu, "\uFFFD") : value);
		if (this.sent.get(key) === payload || !this.connected) return;
		this.socket?.send(payload);
		this.sent.set(key, payload);
	}

	// Only an explicitly selected local workspace wakes its agent. Different
	// phones can watch different workspaces without changing the desktop tab.
	private async refreshWorkspaces(watch: Set<string>) {
		const directory = this.directory;
		if (!directory || !watch.size || watch !== this.watching || !this.authorized?.()) return;
		const { items, mainPending, overview, live } = await directory.list();
		if (watch !== this.watching || !this.authorized?.()) return;
		// Existing relays and iOS versions expect this capability on the wire.
		this.sendChanged("directory", { type: "workspaces", control: true, items, mainPending, overview, live });
		await Promise.all([...watch].filter(id => id !== "main").map(async workspaceId => {
			let reply: MobileReply | undefined;
			try {
				if (items.some(item => item.id === workspaceId)) {
					reply = await directory.request(workspaceId, { type: "snapshot" });
				}
			} catch { /* the workspace can be removed or its agent can exit */ }
			if (watch !== this.watching || !this.authorized?.()) return;
			this.sendChanged(workspaceId, reply?.snapshot
				? { type: "snapshot", workspaceId, ...reply.snapshot }
				: { type: "unavailable", workspaceId });
		}));
	}

	private handle(msg: Record<string, unknown>, ws: WebSocket) {
		if (msg.type === "expired") return this.close();
		// Negotiate before sending new frames to an older relay. The relay
		// deduplicates reconnects using the desktop login and live intent ID.
		if (msg.type === "alerts" && !this.alertsReady) {
			this.alertsReady = true;
			for (const [workspace, items] of this.pendingByWorkspace) this.notify(workspace, items);
			return;
		}
		if (msg.type === "watch") {
			clearInterval(this.poll);
			const ids = Array.isArray(msg.workspaces) ? msg.workspaces.filter(id => typeof id === "string") : ["main"];
			const watch = this.watching = new Set<string>(msg.enabled === true ? ids : []);
			this.sent.clear();
			this.changed();
			if (watch.size && this.directory) {
				let refreshing = false;
				const tick = () => {
					if (refreshing) return;
					refreshing = true;
					void this.refreshWorkspaces(watch).catch(() => ws.terminate()).finally(() => { refreshing = false; });
				};
				tick();
				this.poll = setInterval(tick, watch.size === 1 && watch.has("main") ? 3500 : 1500);
				this.poll.unref();
			}
			return;
		}
		const workspaceId = typeof msg.workspaceId === "string" ? msg.workspaceId : "main";
		if (!this.watching.has(workspaceId) || typeof msg.id !== "string" || typeof msg.sessionId !== "string") return;
		const result = (error?: MobileReply["error"]) => {
			if (this.socket === ws && this.connected && this.authorized?.()) ws.send(JSON.stringify({
				type: "result", phone: msg.phone, subscription: msg.subscription, id: msg.id, error,
			}));
			this.changed();
		};
		if (this.recent.has(msg.id)) return result("stale");
		this.recent.add(msg.id);
		if (this.recent.size > 256) this.recent.delete(this.recent.values().next().value!);
		if (!["prompt", "stop", "decision", "activate", "create", "fork"].includes(String(msg.type))) return result("invalid");
		const request = msg as unknown as MobileRequest;
		try {
			if (workspaceId === "main") {
				return result(handleMobile(this.main, request, () => result("failed")).error);
			}
			if (!this.directory) return result("invalid");
			void this.directory.request(workspaceId, request).then(reply => result(reply.error), () => result("failed"));
		} catch { result("failed"); }
	}
}

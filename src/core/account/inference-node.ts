import { randomUUID } from "node:crypto";
import WebSocket from "ws";
import type { ModelOffer, NodeConfig } from "../../../packages/protocol/inference.js";
import { nativePayload, withCacheHints } from "../../../packages/protocol/inference-wire.js";

import { CredentialRejected, type NodeSource, ProviderPaymentRequired } from "./inference-source.js";

export function validNode(c: NodeConfig): boolean {
	return !!c && typeof c.model === "string" && !!c.model && c.model.length <= 128
		&& typeof c.provider === "string" && !!c.provider && c.provider !== "pizza-api"
		&& Number.isInteger(c.limit) && c.limit >= 1 && c.limit <= 4;
}

export interface PoolSession { url: string; owner: string; token: string }

export class InferenceNode {
	private socket!: WebSocket;
	private readonly grant = randomUUID();
	private retry?: NodeJS.Timeout;
	private reconnectUntil = 0;
	private attempts = 0;
	private readonly jobs = new Map<string, AbortController>();
	private lease = Date.now();
	private pong = Date.now();
	private ready = false;
	private stopped = false;
	private reason: ModelOffer["error"];
	private onUpdated?: (ok: boolean) => void;
	// A heartbeat can miss an entire short request. Signal the UI to refresh its receipts.
	private activityVersion = 0;
	private readonly timer: NodeJS.Timeout;

	constructor(private readonly session: PoolSession, readonly config: NodeConfig, readonly revision: string,
		private readonly authorized: () => boolean, private readonly resolve: () => NodeSource | undefined,
		private readonly rejectKey: (credentialId: string) => void) {
		if (!validNode(config)) throw Error("Invalid inference node");
		this.timer = setInterval(() => {
			if (!this.valid()) return this.stop();
			if (!this.serving || !this.checkSource()) return;
			if (Date.now() - this.pong > 30000) return this.socket.terminate();
			this.socket.send('{"type":"ping"}');
		}, 10000);
		this.timer.unref();
	}

	private disconnected(ws: WebSocket, code: number) {
		if (this.stopped || this.socket !== ws) return;
		const retry = (this.ready || this.reconnectUntil) && !this.reason &&
			[1001, 1005, 1006, 1011, 1012, 1013].includes(code);
		if (!retry || !this.valid() || !this.checkSource()) return this.stop();
		this.ready = false;
		this.onUpdated?.(false);
		// Never replay jobs. Only the same authorization can resume the route.
		for (const job of this.jobs.values()) job.abort();
		this.reconnectUntil ||= Date.now() + 8000;
		const delay = Math.min(2000, 250 * 2 ** this.attempts++);
		if (Date.now() + delay >= this.reconnectUntil) return this.stop();
		this.retry = setTimeout(() => {
			if (this.stopped || !this.valid() || !this.checkSource()) return this.stop();
			void this.start().catch(() => this.stop());
		}, delay);
	}

	private valid() {
		try { return Date.now() - this.lease < 45000 && this.authorized(); } catch { return false; }
	}

	get serving() { return this.ready && this.socket.readyState === WebSocket.OPEN; }
	get active() { return this.serving || (!this.stopped && !!this.reconnectUntil); }
	get busy() { return this.jobs.size; }
	get error() { return this.reason; }
	get activity() { return this.activityVersion; }

	renew() {
		if (this.stopped) return;
		if (!this.valid()) return this.stop();
		this.lease = Date.now();
	}

	checkSource() {
		try {
			const source = this.resolve();
			if (source && source.revision === this.revision) return source;
		} catch { /* Fail closed if credentials or the model registry cannot be read. */ }
		this.reason = "changed";
		this.stop();
	}

	async update({ limit }: NodeConfig) {
		if (!this.serving || this.onUpdated) return false;
		return new Promise<boolean>(resolve => {
			const timeout = setTimeout(() => this.stop(), 5000);
			this.onUpdated = ok => {
				clearTimeout(timeout);
				this.onUpdated = undefined;
				if (ok) this.config.limit = limit;
				resolve(ok);
			};
			this.socket.send(JSON.stringify({ type: "update", limit }));
		});
	}

	async start(): Promise<boolean> {
		if (this.stopped || !this.valid()) return false;
		const timeoutMs = this.reconnectUntil ? Math.max(100, Math.min(2500, this.reconnectUntil - Date.now())) : 10000;
		const ws = this.socket = new WebSocket(this.session.url.replace(/^http/, "ws") + "/node", {
			headers: { Authorization: "Bearer " + this.session.token }, handshakeTimeout: timeoutMs, maxPayload: 512 * 1024,
		});
		ws.on("error", () => ws.terminate());
		ws.on("close", code => this.disconnected(ws, code));
		ws.on("message", bytes => {
			if (this.socket !== ws || this.stopped) return;
			try { this.receive(JSON.parse(bytes.toString())); } catch { this.stop(); }
		});
		return new Promise(resolve => {
			const done = () => {
				clearTimeout(timeout);
				ws.off("close", done);
				ws.off("message", done);
				resolve(this.serving);
			};
			const timeout = setTimeout(() => { ws.terminate(); done(); }, timeoutMs);
			ws.once("close", done);
			ws.once("message", done);
			ws.once("open", () => {
				const { model, limit } = this.config;
				const source = this.checkSource();
				if (source) ws.send(JSON.stringify({ type: "hello", model, limit, grant: this.grant, version: 2, native: source.native, profile: source.profile }));
			});
		});
	}

	private receive(event: { type: string; id: string; model?: string; messages?: unknown; reason?: string;
		version?: number; protocol?: string; payload?: unknown; profile?: string; cacheKey?: string }) {
		if (!this.valid()) return this.stop();
		if (event.type === "stopped" && event.reason === "upstream") {
			this.reason ??= event.reason;
			this.ready = false;
			return;
		}
		if (event.type === "updated" || event.type === "rejected") { this.onUpdated?.(event.type === "updated"); return; }
		if (event.type === "ready") {
			const source = this.checkSource();
			// An older relay cannot acknowledge a private subscription binding.
			if (!source || source.profile !== event.profile) return this.stop();
			this.pong = Date.now();
			this.reconnectUntil = this.attempts = 0;
			this.ready = true;
			return;
		}
		if (event.type === "pong") { this.pong = Date.now(); return; }
		const { id } = event;
		if (event.type === "cancel") { this.jobs.get(id)?.abort(); return; }
		if (event.type !== "infer" || !this.serving || typeof id !== "string" || this.jobs.has(id)) return;
		const socket = this.socket;
		const emit = (msg: object) => {
			if (this.serving && socket === this.socket) socket.send(JSON.stringify({ ...msg, id }));
		};
		if (event.model !== this.config.model || this.busy >= this.config.limit) {
			emit({ type: "failed" });
			return;
		}
		const source = this.checkSource();
		if (!source) return;
		this.activityVersion++;
		const controller = new AbortController();
		this.jobs.set(id, controller);
		const timeout = setTimeout(() => controller.abort(), 120000);
		const run = async () => {
			if (source.profile && (event.version !== 2 || event.profile !== source.profile)) throw Error();
			if (!event.version) return source.run(event.messages, controller.signal, emit);
			if (event.version !== 2 || source.native.protocol !== event.protocol) throw Error();
			const payload = nativePayload(source.native, this.config.model, event.payload);
			const body = event.cacheKey ? withCacheHints(source.native.protocol, payload, event.cacheKey) : payload;
			return source.runNative(body, controller.signal, emit, event.cacheKey);
		};
		void run()
			.catch(error => {
				if (controller.signal.aborted && socket !== this.socket) return;
				if (error instanceof CredentialRejected) return this.rejectKey(source.credentialId);
				// Keep billing details local. The pool only needs to drain the failed node.
				if (error instanceof ProviderPaymentRequired && this.serving) this.reason = "providerBalance";
				emit({ type: "failed" });
			})
			.finally(() => { clearTimeout(timeout); this.jobs.delete(id); });
	}

	stop() {
		if (this.stopped) return;
		this.stopped = true;
		this.onUpdated?.(false);
		if (this.ready) this.reason ??= "interrupted";
		clearInterval(this.timer);
		clearTimeout(this.retry);
		this.ready = false;
		for (const job of this.jobs.values()) job.abort();
		if (this.socket && (this.socket.readyState === WebSocket.CONNECTING || this.socket.readyState === WebSocket.OPEN)) this.socket.terminate();
	}
}

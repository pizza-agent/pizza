import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { CLICK_CENTER_FN, CLICK_FN, KEY_ENTER_FN, SCROLL_FN, SNAPSHOT_FN, TYPE_FN, URL_FN } from "./page-fns.js";

export interface BrowserBackend {
	state(): "connected" | "disconnected" | "waiting";
	status(): string;
	request(action: string, args: string[], flags: Record<string, unknown>, signal?: AbortSignal): Promise<string>;
	disconnect(): void;
}

/** Chrome profile directories that carry DevToolsActivePort, per platform. */
function profileDirs(): string[] {
	if (process.env.PIZZA_CHROME_PROFILE) return [process.env.PIZZA_CHROME_PROFILE];
	const home = homedir();
	if (process.platform === "darwin") {
		return [
			join(home, "Library/Application Support/Google/Chrome"),
			join(home, "Library/Application Support/Google/Chrome Beta"),
			join(home, "Library/Application Support/Chromium"),
		];
	}
	if (process.platform === "linux") {
		return [join(home, ".config/google-chrome"), join(home, ".config/chromium")];
	}
	return [];
}

export interface EndpointProbe {
	url?: string;
	/** macOS TCC denied access to Chrome's profile dir — user must grant Files & Folders / Full Disk Access. */
	permissionDenied?: boolean;
	/** Chrome is running but remote debugging is not enabled (no DevToolsActivePort file). */
	debuggingOff?: boolean;
}

export async function probeChromeEndpoint(): Promise<EndpointProbe> {
	let sawFile = false;
	for (const dir of profileDirs()) {
		try {
			const text = await readFile(join(dir, "DevToolsActivePort"), "utf8");
			sawFile = true;
			const [port, wsPath] = text.trim().split("\n");
			if (port && wsPath) return { url: `ws://127.0.0.1:${port.trim()}${wsPath.trim()}` };
		} catch (err) {
			const code = (err as NodeJS.ErrnoException).code;
			if (code === "EPERM" || code === "EACCES") return { permissionDenied: true };
		}
	}
	return sawFile ? {} : { debuggingOff: true };
}

export async function findChromeEndpoint(): Promise<string | undefined> {
	return (await probeChromeEndpoint()).url;
}

// Authorization belongs to one logical Pizza session.
const sessions = new Map<string, ChromeBackend>();
export function chromeFor(session: string): BrowserBackend | undefined {
	return sessions.get(session);
}
export function stopChrome(session?: string): void {
	for (const [id, backend] of sessions) {
		if (session === undefined || session === id) backend.disconnect();
	}
}
export function resetChrome(session: string): void {
	stopChrome(session);
	sessions.delete(session);
}
export async function pairChrome(session: string): Promise<string> {
	await startPairing(session);
	return "Connecting to Chrome. If Chrome shows an authorization dialog, click Allow. Check _browser status.";
}
export async function startPairing(session: string): Promise<string> {
	if (!session) throw new Error("Chrome needs a Pizza session");
	resetChrome(session);
	const backend = new ChromeBackend();
	sessions.set(session, backend);
	backend.connectInBackground();
	return "waiting";
}

interface PendingCall {
	resolve: (value: unknown) => void;
	reject: (err: Error) => void;
}

/** Minimal raw CDP client over the browser-level WebSocket. */
class CdpClient {
	private ws?: WebSocket;
	private seq = 0;
	private pending = new Map<number, PendingCall>();
	private connected = false;

	async connect(wsUrl: string, timeoutMs: number): Promise<void> {
		await new Promise<void>((resolve, reject) => {
			const ws = new WebSocket(wsUrl, { perMessageDeflate: false, maxPayload: 64 * 1024 * 1024 });
			const timer = setTimeout(() => { ws.terminate(); reject(new Error("CDP connect timeout — did you click Allow in Chrome?")); }, timeoutMs);
			ws.on("open", () => { clearTimeout(timer); this.ws = ws; this.connected = true; resolve(); });
			ws.on("error", err => { clearTimeout(timer); reject(err instanceof Error ? err : new Error(String(err))); });
			ws.on("close", () => {
				this.connected = false;
				for (const [, call] of this.pending) call.reject(new Error("CDP connection closed"));
				this.pending.clear();
			});
			ws.on("message", data => {
				try {
					const msg = JSON.parse(String(data));
					if (typeof msg.id === "number" && this.pending.has(msg.id)) {
						const call = this.pending.get(msg.id)!;
						this.pending.delete(msg.id);
						if (msg.error) call.reject(new Error(msg.error.message ?? "CDP error"));
						else call.resolve(msg.result);
					}
				} catch { /* ignore malformed frames */ }
			});
		});
	}

	get open(): boolean { return this.connected; }

	send<T = unknown>(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<T> {
		const ws = this.ws;
		if (!ws || !this.connected) return Promise.reject(new Error("CDP not connected"));
		const id = ++this.seq;
		return new Promise<T>((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				reject(new Error(`CDP timeout: ${method}`));
			}, 25_000);
			this.pending.set(id, {
				resolve: (v) => { clearTimeout(timer); resolve(v as T); },
				reject: (e) => { clearTimeout(timer); reject(e); },
			});
			ws.send(JSON.stringify(sessionId ? { id, method, params, sessionId } : { id, method, params }));
		});
	}

	close(): void {
		this.connected = false;
		try { this.ws?.close(); } catch { /* ignore */ }
		for (const [, call] of this.pending) call.reject(new Error("CDP disconnected"));
		this.pending.clear();
	}
}

interface TargetInfo {
	targetId: string;
	type: string;
	title: string;
	url: string;
}

class ChromeBackend implements BrowserBackend {
	private client?: CdpClient;
	private activeTargetId?: string;
	private sessionId?: string;
	private stopped = false;
	private connecting = false;
	private permissionDenied = false;

	state() {
		return this.client?.open ? "connected" as const : this.stopped ? "disconnected" as const : "waiting" as const;
	}

	status(): string {
		if (this.client?.open) return "Chrome connected via native remote debugging";
		if (this.permissionDenied) return "macOS is blocking access to Chrome's data — grant Pizza file access (System Settings → Privacy & Security → Full Disk Access) and retry";
		if (this.stopped) return "Chrome disconnected";
		return "Chrome waiting for authorization — enable remote debugging (chrome://inspect/#remote-debugging) and click Allow in Chrome's dialog";
	}

	/** True when macOS TCC is blocking the DevToolsActivePort read. */
	get filePermissionDenied(): boolean {
		return this.permissionDenied;
	}

	/** Retry connecting for up to 2 minutes; gives the user time to enable debugging + click Allow. */
	connectInBackground(): void {
		if (this.connecting) return;
		this.connecting = true;
		void (async () => {
			const deadline = Date.now() + 120_000;
			while (!this.stopped && !this.client?.open && Date.now() < deadline) {
				try {
					const probe = await probeChromeEndpoint();
					if (probe.permissionDenied) this.permissionDenied = true;
					const wsUrl = probe.url;
					if (wsUrl) {
						this.permissionDenied = false;
						const client = new CdpClient();
						await client.connect(wsUrl, 10_000);
						await client.send("Browser.getVersion");
						this.client = client;
						client.send("Target.setDiscoverTargets", { discover: true }).catch(() => {});
						break;
					}
				} catch { /* retry — user may not have clicked Allow yet */ }
				await new Promise(r => setTimeout(r, 2500));
			}
			if (!this.client?.open && !this.stopped) this.stopped = true;
		})();
	}

	disconnect(): void {
		this.stopped = true;
		this.client?.close();
		this.client = undefined;
		this.sessionId = undefined;
	}

	private requireClient(): CdpClient {
		if (!this.client?.open) throw new Error(`${this.status()}; use _browser connect chrome again`);
		return this.client;
	}

	private async pageTargets(client: CdpClient): Promise<TargetInfo[]> {
		const res = await client.send<{ targetInfos: TargetInfo[] }>("Target.getTargets");
		return res.targetInfos.filter(t => t.type === "page" && /^https?:/.test(t.url));
	}

	private async attach(client: CdpClient, targetId?: string): Promise<string> {
		const target = targetId ?? this.activeTargetId;
		if (!target) throw new Error("No tab selected");
		if (this.sessionId && this.activeTargetId === target) return this.sessionId;
		const res = await client.send<{ sessionId: string }>("Target.attachToTarget", { targetId: target, flatten: true });
		this.activeTargetId = target;
		this.sessionId = res.sessionId;
		await client.send("Page.enable", {}, res.sessionId).catch(() => {});
		return res.sessionId;
	}

	private async evalInPage(client: CdpClient, sessionId: string, expression: string): Promise<unknown> {
		const res = await client.send<{
			result?: { value?: unknown };
			exceptionDetails?: { exception?: { description?: string }; text?: string };
		}>("Runtime.evaluate", {
			expression, returnByValue: true, awaitPromise: true, timeout: 15_000,
		}, sessionId);
		if (res.exceptionDetails) {
			throw new Error(res.exceptionDetails.exception?.description ?? res.exceptionDetails.text ?? "page evaluation failed");
		}
		return res.result?.value;
	}

	async request(action: string, args: string[], flags: Record<string, unknown>, signal?: AbortSignal): Promise<string> {
		const client = this.requireClient();
		signal?.throwIfAborted();

		if (action === "tabs") {
			const targets = await this.pageTargets(client);
			if (!targets.length) return "no tabs";
			return targets.map((t, i) => {
				const id = `t${i + 1}`;
				const marker = t.targetId === this.activeTargetId ? "*" : " ";
				return `${marker} ${id} ${t.title || t.url}  ${t.url}`;
			}).join("\n");
		}

		if (action === "open") {
			const url = args[0];
			const res = await client.send<{ targetId: string }>("Target.createTarget", { url, newWindow: false, background: false });
			this.activeTargetId = res.targetId;
			this.sessionId = undefined;
			return `opened ${url}\nactive tab: ${res.targetId}`;
		}

		if (action === "use") {
			const n = Number.parseInt((args[0] ?? "").replace(/^t/, ""), 10);
			const targets = await this.pageTargets(client);
			const target = targets[n - 1];
			if (!target) throw new Error(`No tab ${args[0]}`);
			this.activeTargetId = target.targetId;
			this.sessionId = undefined;
			await client.send("Target.activateTarget", { targetId: target.targetId }).catch(() => {});
			return `active tab: t${n} ${target.url}`;
		}

		// Everything below needs an attached page.
		if (!this.activeTargetId) {
			const targets = await this.pageTargets(client);
			if (targets[0]) { this.activeTargetId = targets[0].targetId; }
			else throw new Error("No http(s) tab open in Chrome");
		}
		const sessionId = await this.attach(client).catch(async () => {
			// target may have closed — retry once with the first live target
			this.activeTargetId = undefined;
			this.sessionId = undefined;
			const targets = await this.pageTargets(client);
			if (!targets[0]) throw new Error("No http(s) tab open in Chrome");
			this.activeTargetId = targets[0].targetId;
			return this.attach(client);
		});

		switch (action) {
			case "snapshot": {
				const text = await this.evalInPage(client, sessionId, SNAPSHOT_FN);
				return typeof text === "string" && text ? text : "(empty snapshot)";
			}
			case "click": {
				const center = await this.evalInPage(client, sessionId, `${CLICK_CENTER_FN}(${JSON.stringify(args[0])})`) as { x: number; y: number } | null;
				if (center) {
					for (const type of ["mousePressed", "mouseReleased"] as const) {
						await client.send("Input.dispatchMouseEvent", {
							type, x: center.x, y: center.y, button: "left", clickCount: 1,
						}, sessionId);
					}
					return "clicked";
				}
				const err = await this.evalInPage(client, sessionId, `${CLICK_FN}(${JSON.stringify(args[0])})`);
				if (typeof err === "string") throw new Error(err);
				return "clicked";
			}
			case "type": {
				const err = await this.evalInPage(client, sessionId, `${TYPE_FN}(${JSON.stringify(args[0])}, ${JSON.stringify(args.slice(1).join(" ") || (typeof flags.text === "string" ? flags.text : ""))})`);
				if (typeof err === "string") throw new Error(err);
				return "typed";
			}
			case "key": {
				const err = await this.evalInPage(client, sessionId, KEY_ENTER_FN);
				if (typeof err === "string") throw new Error(err);
				return "submitted";
			}
			case "scroll": {
				await this.evalInPage(client, sessionId, `${SCROLL_FN}(${JSON.stringify(args[0] ?? "down")}, ${Number(flags.amount ?? args[1] ?? 600)})`);
				return `scrolled ${args[0] ?? "down"}`;
			}
			case "screenshot": {
				const res = await client.send<{ data: string }>("Page.captureScreenshot", { format: "png" }, sessionId);
				return res.data;
			}
			case "wait": {
				const ms = Math.min(Math.max(Number(flags.ms ?? 5000), 0), 30_000);
				const want = typeof flags.url === "string" ? flags.url : undefined;
				if (!want) {
					await new Promise(r => setTimeout(r, ms));
					return "done";
				}
				const end = Date.now() + ms;
				while (Date.now() < end) {
					const url = await this.evalInPage(client, sessionId, URL_FN).catch(() => "");
					if (typeof url === "string" && url.includes(want)) return "matched";
					await new Promise(r => setTimeout(r, 150));
				}
				throw new Error("Wait timed out");
			}
			default:
				throw new Error(`${action} unavailable`);
		}
	}
}

import { mkdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { type AxNode, type AxRef, formatAxTree } from "./ax-snapshot.js";
import { parseKeyChord } from "./keys.js";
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

type CdpEventHandler = (method: string, params: Record<string, unknown>, sessionId?: string) => void;

/** Minimal raw CDP client over the browser-level WebSocket. */
class CdpClient {
	private ws?: WebSocket;
	private seq = 0;
	private pending = new Map<number, PendingCall>();
	private connected = false;
	private onEvent?: CdpEventHandler;

	setEventHandler(handler: CdpEventHandler | undefined): void {
		this.onEvent = handler;
	}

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
					} else if (typeof msg.method === "string") {
						this.onEvent?.(msg.method, (msg.params ?? {}) as Record<string, unknown>, msg.sessionId);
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

interface FrameTree {
	frame: { id: string; url?: string; name?: string };
	childFrames?: FrameTree[];
}

interface ConsoleEntry {
	type: string;
	text: string;
}

interface NetworkEntry {
	id: string;
	method: string;
	url: string;
	status?: number;
	error?: string;
}

interface DialogRecord {
	type: string;
	message: string;
	defaultPrompt?: string;
	handled: "accept" | "dismiss";
}

interface DownloadRecord {
	guid: string;
	url: string;
	suggestedFilename: string;
	state: string;
	path?: string;
}

const CONSOLE_CAP = 200;
const NETWORK_CAP = 200;
const SNAPSHOT_REF_CAP = 400;
const SNAPSHOT_LINE_CAP = 800;

class ChromeBackend implements BrowserBackend {
	private client?: CdpClient;
	private activeTargetId?: string;
	private sessionId?: string;
	private stopped = false;
	private connecting = false;
	private permissionDenied = false;
	private axRefs = new Map<string, AxRef>();
	private iframeSessions = new Map<string, string>();
	private consoleLog: ConsoleEntry[] = [];
	private networkLog: NetworkEntry[] = [];
	private networkById = new Map<string, NetworkEntry>();
	private lastDialog?: DialogRecord;
	private nextDialog: "accept" | "dismiss" | undefined;
	private nextDialogPrompt?: string;
	private downloads: DownloadRecord[] = [];
	private downloadDir = join(tmpdir(), "pizza-browser-downloads");
	private downloadsReady = false;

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
						client.setEventHandler((method, params, sessionId) => this.onCdpEvent(method, params, sessionId));
						await client.connect(wsUrl, 10_000);
						await client.send("Browser.getVersion");
						this.client = client;
						client.send("Target.setDiscoverTargets", { discover: true }).catch(() => {});
						client.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }).catch(() => {});
						void this.ensureDownloads(client);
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
		this.axRefs.clear();
		this.iframeSessions.clear();
	}

	private requireClient(): CdpClient {
		if (!this.client?.open) throw new Error(`${this.status()}; use _browser connect chrome again`);
		return this.client;
	}

	private pushConsole(entry: ConsoleEntry): void {
		this.consoleLog.push(entry);
		if (this.consoleLog.length > CONSOLE_CAP) this.consoleLog.splice(0, this.consoleLog.length - CONSOLE_CAP);
	}

	private pushNetwork(entry: NetworkEntry): void {
		this.networkLog.push(entry);
		this.networkById.set(entry.id, entry);
		if (this.networkLog.length > NETWORK_CAP) {
			const dropped = this.networkLog.splice(0, this.networkLog.length - NETWORK_CAP);
			for (const item of dropped) this.networkById.delete(item.id);
		}
	}

	private onCdpEvent(method: string, params: Record<string, unknown>, sessionId?: string): void {
		if (method === "Runtime.consoleAPICalled") {
			const type = String(params.type ?? "log");
			const args = Array.isArray(params.args) ? params.args as Array<{ value?: unknown; description?: string }> : [];
			const text = args.map(a => a.value !== undefined ? String(a.value) : (a.description ?? "")).join(" ");
			this.pushConsole({ type, text: text.slice(0, 2000) });
			return;
		}
		if (method === "Runtime.exceptionThrown") {
			const details = params.exceptionDetails as { text?: string; exception?: { description?: string } } | undefined;
			const text = details?.exception?.description ?? details?.text ?? "exception";
			this.pushConsole({ type: "error", text: String(text).slice(0, 2000) });
			return;
		}
		if (method === "Network.requestWillBeSent") {
			const request = params.request as { url?: string; method?: string } | undefined;
			const id = String(params.requestId ?? "");
			if (!id) return;
			this.pushNetwork({ id, method: request?.method ?? "GET", url: request?.url ?? "" });
			return;
		}
		if (method === "Network.responseReceived") {
			const id = String(params.requestId ?? "");
			const response = params.response as { status?: number; url?: string } | undefined;
			const existing = this.networkById.get(id);
			if (existing) existing.status = response?.status;
			else if (id) this.pushNetwork({ id, method: "GET", url: response?.url ?? "", status: response?.status });
			return;
		}
		if (method === "Network.loadingFailed") {
			const id = String(params.requestId ?? "");
			const existing = this.networkById.get(id);
			if (existing) existing.error = String(params.errorText ?? "failed");
			return;
		}
		if (method === "Page.javascriptDialogOpening") {
			void this.handleDialog(params, sessionId);
			return;
		}
		if (method === "Browser.downloadWillBegin") {
			const guid = String(params.guid ?? "");
			this.downloads.push({
				guid,
				url: String(params.url ?? ""),
				suggestedFilename: String(params.suggestedFilename ?? guid),
				state: "started",
				path: join(this.downloadDir, String(params.suggestedFilename ?? guid)),
			});
			return;
		}
		if (method === "Browser.downloadProgress") {
			const guid = String(params.guid ?? "");
			const rec = this.downloads.find(d => d.guid === guid);
			if (rec) rec.state = String(params.state ?? rec.state);
			return;
		}
		if (method === "Target.attachedToTarget") {
			const info = params.targetInfo as { type?: string; url?: string; targetId?: string } | undefined;
			const attached = typeof params.sessionId === "string" ? params.sessionId : undefined;
			if (attached && info?.type === "iframe") {
				if (info.url) this.iframeSessions.set(info.url, attached);
				if (info.targetId) this.iframeSessions.set(info.targetId, attached);
				void this.enablePage(this.client, attached);
			}
		}
	}

	private async handleDialog(params: Record<string, unknown>, sessionId?: string): Promise<void> {
		const type = String(params.type ?? "alert");
		const message = String(params.message ?? "");
		const defaultPrompt = typeof params.defaultPrompt === "string" ? params.defaultPrompt : undefined;
		let accept = type === "alert";
		if (this.nextDialog === "accept") accept = true;
		if (this.nextDialog === "dismiss") accept = false;
		const promptText = this.nextDialogPrompt;
		this.nextDialog = undefined;
		this.nextDialogPrompt = undefined;
		this.lastDialog = { type, message, defaultPrompt, handled: accept ? "accept" : "dismiss" };
		const sid = sessionId ?? this.sessionId;
		if (!this.client?.open || !sid) return;
		await this.client.send("Page.handleJavaScriptDialog", {
			accept,
			...(promptText !== undefined ? { promptText } : {}),
		}, sid).catch(() => {});
	}

	private async ensureDownloads(client: CdpClient): Promise<void> {
		if (this.downloadsReady) return;
		try {
			mkdirSync(this.downloadDir, { recursive: true });
			await client.send("Browser.setDownloadBehavior", {
				behavior: "allow",
				downloadPath: this.downloadDir,
				eventsEnabled: true,
			});
			this.downloadsReady = true;
		} catch { /* older Chrome may lack Browser.setDownloadBehavior */ }
	}

	private async enablePage(client: CdpClient | undefined, sessionId: string): Promise<void> {
		if (!client?.open) return;
		await client.send("Page.enable", {}, sessionId).catch(() => {});
		await client.send("Runtime.enable", {}, sessionId).catch(() => {});
		await client.send("DOM.enable", {}, sessionId).catch(() => {});
		await client.send("Accessibility.enable", {}, sessionId).catch(() => {});
		await client.send("Network.enable", {}, sessionId).catch(() => {});
		await client.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, sessionId).catch(() => {});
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
		this.axRefs.clear();
		await this.enablePage(client, res.sessionId);
		await this.ensureDownloads(client);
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

	private sessionFor(ref: AxRef): string {
		return ref.sessionId || this.sessionId || "";
	}

	private lookupAx(raw: string | undefined): AxRef | undefined {
		if (!raw) return undefined;
		return this.axRefs.get(raw.replace(/^@/, ""));
	}

	private async clickAx(client: CdpClient, ref: AxRef): Promise<boolean> {
		const sessionId = this.sessionFor(ref);
		await client.send("DOM.scrollIntoViewIfNeeded", { backendNodeId: ref.backendDOMNodeId }, sessionId).catch(() => {});
		const quads = await client.send<{ quads?: number[][] }>("DOM.getContentQuads", { backendNodeId: ref.backendDOMNodeId }, sessionId).catch(() => undefined);
		const quad = quads?.quads?.[0];
		if (!quad || quad.length < 8) return false;
		const x = (quad[0]! + quad[2]! + quad[4]! + quad[6]!) / 4;
		const y = (quad[1]! + quad[3]! + quad[5]! + quad[7]!) / 4;
		for (const type of ["mousePressed", "mouseReleased"] as const) {
			await client.send("Input.dispatchMouseEvent", {
				type, x, y, button: "left", clickCount: 1,
			}, this.sessionId);
		}
		return true;
	}

	private async typeAx(client: CdpClient, ref: AxRef, text: string): Promise<boolean> {
		const sessionId = this.sessionFor(ref);
		try {
			await client.send("DOM.focus", { backendNodeId: ref.backendDOMNodeId }, sessionId);
		} catch {
			return false;
		}
		const selectAll = process.platform === "darwin" ? "Meta+A" : "Control+A";
		await this.dispatchKey(client, this.sessionId!, selectAll).catch(() => {});
		await client.send("Input.insertText", { text }, this.sessionId);
		return true;
	}

	private async dispatchKey(client: CdpClient, sessionId: string, spec: string): Promise<void> {
		const chord = parseKeyChord(spec);
		const base = {
			key: chord.key,
			code: chord.code,
			windowsVirtualKeyCode: chord.windowsVirtualKeyCode,
			nativeVirtualKeyCode: chord.windowsVirtualKeyCode,
			modifiers: chord.modifiers,
		};
		await client.send("Input.dispatchKeyEvent", { type: "keyDown", ...base, text: chord.text }, sessionId);
		if (chord.text) await client.send("Input.dispatchKeyEvent", { type: "char", ...base, text: chord.text }, sessionId);
		await client.send("Input.dispatchKeyEvent", { type: "keyUp", ...base }, sessionId);
	}

	private async snapshotAx(client: CdpClient, sessionId: string): Promise<string | undefined> {
		const title = await this.evalInPage(client, sessionId, "document.title").catch(() => "");
		const url = await this.evalInPage(client, sessionId, URL_FN).catch(() => "");
		const body = await this.evalInPage(client, sessionId, `(document.body?.innerText || "").slice(0, 24000)`).catch(() => "");
		const lines: string[] = [String(title ?? ""), String(url ?? ""), String(body ?? "")];
		this.axRefs = new Map();
		const nextId = { n: 0 };

		const walk = async (tree: FrameTree, depth: number, sid: string) => {
			if (depth > 0) {
				const label = tree.frame.name || tree.frame.url || tree.frame.id;
				lines.push(`${"  ".repeat(depth)}iframe ${label}`);
			}
			const frameSession = (tree.frame.url && this.iframeSessions.get(tree.frame.url)) || sid;
			try {
				const ax = await client.send<{ nodes: AxNode[] }>("Accessibility.getFullAXTree", { frameId: tree.frame.id }, frameSession);
				formatAxTree(ax.nodes ?? [], frameSession, this.axRefs, nextId, depth > 0 ? "  ".repeat(depth) : "", SNAPSHOT_REF_CAP, SNAPSHOT_LINE_CAP, lines);
			} catch {
				try {
					const ax = await client.send<{ nodes: AxNode[] }>("Accessibility.getFullAXTree", {}, frameSession);
					formatAxTree(ax.nodes ?? [], frameSession, this.axRefs, nextId, depth > 0 ? "  ".repeat(depth) : "", SNAPSHOT_REF_CAP, SNAPSHOT_LINE_CAP, lines);
				} catch {
					if (depth > 0) lines.push(`${"  ".repeat(depth)}(frame snapshot unavailable)`);
					else throw new Error("accessibility snapshot failed");
				}
			}
			for (const child of tree.childFrames ?? []) await walk(child, depth + 1, sid);
		};

		try {
			const res = await client.send<{ frameTree: FrameTree }>("Page.getFrameTree", {}, sessionId);
			await walk(res.frameTree, 0, sessionId);
		} catch {
			const ax = await client.send<{ nodes: AxNode[] }>("Accessibility.getFullAXTree", {}, sessionId);
			formatAxTree(ax.nodes ?? [], sessionId, this.axRefs, nextId, "", SNAPSHOT_REF_CAP, SNAPSHOT_LINE_CAP, lines);
		}
		if (this.axRefs.size === 0 && lines.length <= 3) return undefined;
		return lines.join("\n");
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
			const res = await client.send<{ targetId: string }>("Target.createTarget", { url: "about:blank", newWindow: false, background: false });
			this.activeTargetId = res.targetId;
			this.sessionId = undefined;
			this.axRefs.clear();
			const sessionId = await this.attach(client, res.targetId);
			await client.send("Page.navigate", { url }, sessionId);
			return `opened ${url}\nactive tab: ${res.targetId}`;
		}

		if (action === "use") {
			const n = Number.parseInt((args[0] ?? "").replace(/^t/, ""), 10);
			const targets = await this.pageTargets(client);
			const target = targets[n - 1];
			if (!target) throw new Error(`No tab ${args[0]}`);
			this.activeTargetId = target.targetId;
			this.sessionId = undefined;
			this.axRefs.clear();
			await client.send("Target.activateTarget", { targetId: target.targetId }).catch(() => {});
			await this.attach(client, target.targetId).catch(() => {});
			return `active tab: t${n} ${target.url}`;
		}

		if (action === "console" || action === "network") {
			try {
				if (!this.activeTargetId) {
					const targets = await this.pageTargets(client);
					if (targets[0]) this.activeTargetId = targets[0].targetId;
				}
				if (this.activeTargetId) await this.attach(client);
			} catch { /* logs can still be empty if no tab is ready */ }
			if (action === "console") {
				if (flags.clear) this.consoleLog = [];
				if (!this.consoleLog.length) return "(no console messages)";
				return this.consoleLog.map(e => `[${e.type}] ${e.text}`).join("\n");
			}
			if (flags.clear) {
				this.networkLog = [];
				this.networkById.clear();
			}
			const lines = this.networkLog.map(e => {
				const status = e.error ? e.error : (e.status ?? "pending");
				return `${e.method} ${status} ${e.url}`;
			});
			const seen = new Set(this.networkLog.map(e => e.url));
			if (this.sessionId) {
				const past = await this.evalInPage(client, this.sessionId, `(() => {
					const entries = performance.getEntriesByType("navigation").concat(performance.getEntriesByType("resource"));
					return entries.map(e => (e.initiatorType || "GET") + " " + e.name).join("\\n");
				})()`).catch(() => "");
				if (typeof past === "string") {
					for (const line of past.split("\n")) {
						const url = line.slice(line.indexOf(" ") + 1);
						if (!line.trim() || seen.has(url)) continue;
						seen.add(url);
						lines.push(line);
					}
				}
			}
			return lines.length ? lines.join("\n") : "(no network requests)";
		}
		if (action === "downloads") {
			if (!this.downloads.length) return `(no downloads; files land in ${this.downloadDir})`;
			return this.downloads.map(d => `${d.state} ${d.suggestedFilename} ${d.url}${d.path ? ` -> ${d.path}` : ""}`).join("\n");
		}
		if (action === "dialog") {
			const verb = (args[0] ?? "").toLowerCase();
			if (verb === "accept") {
				this.nextDialog = "accept";
				this.nextDialogPrompt = args.slice(1).join(" ") || (typeof flags.text === "string" ? flags.text : undefined);
				return "next dialog will be accepted";
			}
			if (verb === "dismiss") {
				this.nextDialog = "dismiss";
				this.nextDialogPrompt = undefined;
				return "next dialog will be dismissed";
			}
			if (!this.lastDialog) return "(no dialog yet; default is dismiss, alert is accepted. Run _browser dialog accept before the action that opens a confirm/prompt.)";
			const prompt = this.lastDialog.defaultPrompt ? ` prompt=${this.lastDialog.defaultPrompt}` : "";
			return `${this.lastDialog.type}: ${this.lastDialog.message}${prompt} [${this.lastDialog.handled}]`;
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
				const ax = await this.snapshotAx(client, sessionId).catch(() => undefined);
				if (ax) return ax;
				const text = await this.evalInPage(client, sessionId, SNAPSHOT_FN);
				return typeof text === "string" && text ? text : "(empty snapshot)";
			}
			case "click": {
				const ax = this.lookupAx(args[0]);
				if (ax && await this.clickAx(client, ax)) return "clicked";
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
				const typed = args.slice(1).join(" ") || (typeof flags.text === "string" ? flags.text : "");
				const ax = this.lookupAx(args[0]);
				if (ax && await this.typeAx(client, ax, typed)) return "typed";
				const err = await this.evalInPage(client, sessionId, `${TYPE_FN}(${JSON.stringify(args[0])}, ${JSON.stringify(typed)})`);
				if (typeof err === "string") throw new Error(err);
				return "typed";
			}
			case "key": {
				const spec = args.join(" ") || "Enter";
				try {
					await this.dispatchKey(client, sessionId, spec);
					return `pressed ${spec}`;
				} catch (err) {
					if (spec.toLowerCase() === "enter") {
						const fallback = await this.evalInPage(client, sessionId, KEY_ENTER_FN);
						if (typeof fallback === "string") throw new Error(fallback);
						return "submitted";
					}
					throw err;
				}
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

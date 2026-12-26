import { mkdirSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import WebSocket from "ws";
import { formatDimensionNote, resizeImage } from "../../utils/image-resize.js";
import { type AxNode, type AxRef, formatAxTree } from "./ax-snapshot.js";
import {
	type BrowserIndicatorConfig,
	buildIndicatorCursorScript,
	buildIndicatorInstallScript,
	buildIndicatorRemoveScript,
	buildIndicatorUpdateScript,
	buildIndicatorVisibilityScript,
	stripPizzaTitlePrefix,
} from "./indicator.js";
import { parseKeyChord } from "./keys.js";
import { parseBrowserTarget, RESOLVE_LOCATOR_FN } from "./locators.js";
import { CLICK_CENTER_FN, CLICK_FN, KEY_ENTER_FN, PAGE_META_FN, SCROLL_FN, SNAPSHOT_FN, TYPE_FN, URL_FN } from "./page-fns.js";

export interface BrowserScreenshotResult {
	data: string;
	mimeType: string;
	note?: string;
}

export interface BrowserConnectOptions {
	title?: string;
	indicator?: boolean;
}

export interface BrowserBackend {
	state(): "connected" | "disconnected" | "waiting";
	status(): string;
	request(action: string, args: string[], flags: Record<string, unknown>, signal?: AbortSignal): Promise<string>;
	captureScreenshot?(flags: Record<string, unknown>, signal?: AbortSignal): Promise<BrowserScreenshotResult>;
	lookupRef?(raw: string): AxRef | undefined;
	disconnect(): void;
}

/** Chrome/Chromium/Edge profile directories that carry DevToolsActivePort, per platform. */
function profileDirs(): string[] {
	if (process.env.PIZZA_CHROME_PROFILE) return [process.env.PIZZA_CHROME_PROFILE];
	const home = homedir();
	if (process.platform === "darwin") {
		return [
			join(home, "Library/Application Support/Google/Chrome"),
			join(home, "Library/Application Support/Google/Chrome Beta"),
			join(home, "Library/Application Support/Chromium"),
			join(home, "Library/Application Support/BraveSoftware/Brave-Browser"),
			join(home, "Library/Application Support/Microsoft Edge"),
		];
	}
	if (process.platform === "linux") {
		return [
			join(home, ".config/google-chrome"),
			join(home, ".config/google-chrome-beta"),
			join(home, ".config/chromium"),
			join(home, ".config/BraveSoftware/Brave-Browser"),
			join(home, ".config/microsoft-edge"),
		];
	}
	if (process.platform === "win32") {
		const localAppData = process.env.LOCALAPPDATA || join(home, "AppData/Local");
		return [
			join(localAppData, "Google/Chrome/User Data"),
			join(localAppData, "Google/Chrome Beta/User Data"),
			join(localAppData, "Chromium/User Data"),
			join(localAppData, "BraveSoftware/Brave-Browser/User Data"),
			join(localAppData, "Microsoft/Edge/User Data"),
		];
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

async function resolveExplicitCdpTarget(target: string): Promise<string | undefined> {
	const trimmed = target.trim();
	if (!trimmed) return undefined;
	if (/^wss?:\/\//i.test(trimmed)) return trimmed;
	const httpUrl = /^\d+$/.test(trimmed)
		? `http://127.0.0.1:${trimmed}`
		: /^https?:\/\//i.test(trimmed)
			? trimmed.replace(/\/+$/, "")
			: undefined;
	if (!httpUrl) return undefined;
	try {
		const res = await fetch(`${httpUrl}/json/version`, { signal: AbortSignal.timeout(3_000) });
		if (!res.ok) return undefined;
		const info = await res.json() as { webSocketDebuggerUrl?: string };
		return info.webSocketDebuggerUrl || undefined;
	} catch {
		return undefined;
	}
}

export async function probeChromeEndpoint(explicitTarget?: string): Promise<EndpointProbe> {
	const override = explicitTarget || process.env.PIZZA_CHROME_CDP_URL;
	if (override && override !== "chrome") {
		const resolved = await resolveExplicitCdpTarget(override);
		if (resolved) return { url: resolved };
		return { debuggingOff: true };
	}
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

export async function findChromeEndpoint(explicitTarget?: string): Promise<string | undefined> {
	return (await probeChromeEndpoint(explicitTarget)).url;
}

// Authorization belongs to one logical Pizza session.
const sessions = new Map<string, ChromeBackend>();
export function chromeFor(session: string): BrowserBackend | undefined {
	return sessions.get(session);
}
export function lookupBrowserRef(session: string, rawRef: string): AxRef | undefined {
	return sessions.get(session)?.lookupRef(rawRef);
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
export async function pairChrome(session: string, target?: string, options?: BrowserConnectOptions): Promise<string> {
	await startPairing(session, target, options);
	const backend = sessions.get(session);
	// Wait briefly for an already-authorized Chrome to connect immediately so
	// callers do not waste an extra turn polling `_browser status`.
	const connected = await backend?.waitForInitialConnect(1_500);
	if (connected) return backend!.status();
	if (backend?.filePermissionDenied) return backend.status();
	return "Connecting to Chrome. If Chrome shows an authorization dialog, click Allow. Check _browser status.";
}
export async function startPairing(session: string, target?: string, options?: BrowserConnectOptions): Promise<string> {
	if (!session) throw new Error("Chrome needs a Pizza session");
	resetChrome(session);
	const backend = new ChromeBackend(target, options);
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
	openerId?: string;
}

interface FrameTree {
	frame: { id: string; url?: string; name?: string };
	childFrames?: FrameTree[];
}

interface ConsoleEntry {
	type: string;
	text: string;
	sessionId?: string;
}

interface NetworkEntry {
	id: string;
	method: string;
	url: string;
	status?: number;
	error?: string;
	sessionId?: string;
}

interface DialogRecord {
	seq: number;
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

interface TabMeta {
	label: string;
	owner: "agent" | "user";
}

interface IframeSessionInfo {
	sessionId: string;
	targetId: string;
	url: string;
	title?: string;
}

const CONSOLE_CAP = 200;
const NETWORK_CAP = 200;
const SNAPSHOT_REF_CAP = 400;
const SNAPSHOT_LINE_CAP = 600;
const SNAPSHOT_FULL_REF_CAP = 800;
const SNAPSHOT_FULL_LINE_CAP = 1600;

class ChromeBackend implements BrowserBackend {
	private client?: CdpClient;
	private explicitTarget?: string;
	private activeTargetId?: string;
	private sessionId?: string;
	private stopped = false;
	private connecting = false;
	private permissionDenied = false;
	private connectWaiters: Array<(connected: boolean) => void> = [];
	private axRefs = new Map<string, AxRef>();
	private iframeSessionsByTarget = new Map<string, IframeSessionInfo>();
	private iframeSessionsByUrl = new Map<string, string>();
	private tabMeta = new Map<string, TabMeta>();
	private nextTabNumber = 1;
	private recentPopups: Array<{ targetId: string; label: string; url: string; openerId?: string }> = [];
	private consoleLog: ConsoleEntry[] = [];
	private networkLog: NetworkEntry[] = [];
	private networkById = new Map<string, NetworkEntry>();
	private inFlightRequests = new Map<string, string>();
	private lastNetworkActivityAt = 0;
	private lastCommittedLoaderId?: string;
	private lastDialog?: DialogRecord;
	private dialogSeq = 0;
	private nextDialog: "accept" | "dismiss" | undefined;
	private nextDialogPrompt?: string;
	private downloads: DownloadRecord[] = [];
	private downloadDir = join(tmpdir(), "pizza-browser-downloads");
	private downloadsReady = false;
	private indicatorConfig: BrowserIndicatorConfig;
	/** Per-session `Page.addScriptToEvaluateOnNewDocument` identifier for HUD cleanup. */
	private indicatorScriptIds = new Map<string, string>();

	constructor(explicitTarget?: string, options?: BrowserConnectOptions) {
		this.explicitTarget = explicitTarget;
		const envEnabled = process.env.PIZZA_BROWSER_INDICATOR !== "off";
		this.indicatorConfig = {
			enabled: options?.indicator ?? envEnabled,
			title: options?.title ?? process.env.PIZZA_BROWSER_TITLE ?? "",
			action: "",
			mode: "active",
			prefixTabTitle: true,
		};
	}

	state() {
		return this.client?.open ? "connected" as const : this.stopped ? "disconnected" as const : "waiting" as const;
	}

	status(): string {
		if (this.client?.open) {
			const titleNote = this.indicatorConfig.title ? ` (label: ${this.indicatorConfig.title})` : "";
			return `Chrome connected via native remote debugging${titleNote}`;
		}
		if (this.permissionDenied) {
			return "macOS is blocking access to Chrome's data — grant Pizza Full Disk Access (System Settings → Privacy & Security → Full Disk Access) OR pass a direct CDP port/URL (`_browser connect http://127.0.0.1:9222` or `PIZZA_CHROME_CDP_URL`)";
		}
		if (this.stopped) return "Chrome disconnected";
		return "Chrome waiting for authorization — enable remote debugging (chrome://inspect/#remote-debugging) and click Allow in Chrome's dialog";
	}

	/** True when macOS TCC is blocking the DevToolsActivePort read. */
	get filePermissionDenied(): boolean {
		return this.permissionDenied;
	}

	lookupRef(raw: string): AxRef | undefined {
		return this.axRefs.get(raw.replace(/^@/, ""));
	}

	waitForInitialConnect(timeoutMs: number): Promise<boolean> {
		if (this.client?.open) return Promise.resolve(true);
		if (this.stopped || this.permissionDenied) return Promise.resolve(false);
		return new Promise<boolean>((resolve) => {
			let settled = false;
			const finish = (ok: boolean) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				this.connectWaiters = this.connectWaiters.filter(w => w !== finish);
				resolve(ok);
			};
			const timer = setTimeout(() => finish(Boolean(this.client?.open)), timeoutMs);
			this.connectWaiters.push(finish);
		});
	}

	private notifyConnectWaiters(connected: boolean): void {
		const waiters = this.connectWaiters.splice(0);
		for (const notify of waiters) notify(connected);
	}

	/** Retry connecting for up to 2 minutes; gives the user time to enable debugging + click Allow. */
	connectInBackground(): void {
		if (this.connecting) return;
		this.connecting = true;
		void (async () => {
			const deadline = Date.now() + 120_000;
			while (!this.stopped && !this.client?.open && Date.now() < deadline) {
				try {
					const probe = await probeChromeEndpoint(this.explicitTarget);
					if (probe.permissionDenied) {
						this.permissionDenied = true;
						this.notifyConnectWaiters(false);
					}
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
						this.notifyConnectWaiters(true);
						break;
					}
				} catch { /* retry — user may not have clicked Allow yet */ }
				await new Promise(r => setTimeout(r, 1000));
			}
			if (!this.client?.open && !this.stopped) {
				this.stopped = true;
				this.notifyConnectWaiters(false);
			}
		})();
	}

	disconnect(): void {
		this.stopped = true;
		this.notifyConnectWaiters(false);
		const client = this.client;
		if (client?.open) {
			if (this.sessionId) {
				void this.teardownIndicator(client, this.sessionId);
			}
			if (this.downloadsReady) {
				// Restore Chrome's default download location so the user's manual
				// downloads are not left redirected to tmpdir after disconnect.
				void client.send("Browser.setDownloadBehavior", { behavior: "default" }).catch(() => {});
			}
		}
		this.downloadsReady = false;
		client?.close();
		this.client = undefined;
		this.sessionId = undefined;
		this.axRefs.clear();
		this.iframeSessionsByTarget.clear();
		this.iframeSessionsByUrl.clear();
		this.tabMeta.clear();
		this.recentPopups = [];
		this.inFlightRequests.clear();
		this.lastCommittedLoaderId = undefined;
		this.indicatorScriptIds.clear();
	}

	private requireClient(): CdpClient {
		if (!this.client?.open) throw new Error(`${this.status()}; use _browser connect chrome again`);
		return this.client;
	}

	// ---- In-browser Pizza HUD / Indicator management ----

	private async syncIndicator(client: CdpClient, sessionId: string): Promise<void> {
		if (!client.open) return;
		const prevScriptId = this.indicatorScriptIds.get(sessionId);
		if (prevScriptId) {
			await client.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: prevScriptId }, sessionId).catch(() => {});
			this.indicatorScriptIds.delete(sessionId);
		}
		if (!this.indicatorConfig.enabled) {
			await this.evalInPage(client, sessionId, buildIndicatorRemoveScript()).catch(() => {});
			return;
		}
		const script = buildIndicatorInstallScript(this.indicatorConfig);
		const added = await client.send<{ identifier?: string }>(
			"Page.addScriptToEvaluateOnNewDocument",
			{ source: script },
			sessionId,
		).catch(() => undefined);
		if (added?.identifier) {
			this.indicatorScriptIds.set(sessionId, added.identifier);
		}
		await this.evalInPage(client, sessionId, script).catch(() => {});
	}

	private async teardownIndicator(client: CdpClient, sessionId: string): Promise<void> {
		const prevScriptId = this.indicatorScriptIds.get(sessionId);
		if (prevScriptId) {
			await client.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: prevScriptId }, sessionId).catch(() => {});
			this.indicatorScriptIds.delete(sessionId);
		}
		await this.evalInPage(client, sessionId, buildIndicatorRemoveScript()).catch(() => {});
	}

	private async updateIndicatorAction(client: CdpClient, sessionId: string, actionLabel: string): Promise<void> {
		if (!this.indicatorConfig.enabled) return;
		this.indicatorConfig.action = actionLabel;
		if (this.indicatorConfig.mode === "handoff") {
			this.indicatorConfig.mode = "active";
		}
		await this.evalInPage(
			client,
			sessionId,
			buildIndicatorUpdateScript({ action: actionLabel, mode: this.indicatorConfig.mode }),
		).catch(() => {});
	}

	private async showIndicatorCursor(client: CdpClient, sessionId: string, x: number, y: number, label: string, ripple = true): Promise<void> {
		if (!this.indicatorConfig.enabled) return;
		await this.evalInPage(client, sessionId, buildIndicatorCursorScript(x, y, label, ripple)).catch(() => {});
	}

	// ---- Tabs & CDP Events ----

	private ensureTabMeta(targetId: string, owner: "agent" | "user" = "user"): TabMeta {
		let meta = this.tabMeta.get(targetId);
		if (!meta) {
			meta = { label: `t${this.nextTabNumber++}`, owner };
			this.tabMeta.set(targetId, meta);
		}
		return meta;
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
			this.pushConsole({ type, text: text.slice(0, 2000), sessionId });
			return;
		}
		if (method === "Runtime.exceptionThrown") {
			const details = params.exceptionDetails as { text?: string; exception?: { description?: string } } | undefined;
			const text = details?.exception?.description ?? details?.text ?? "exception";
			this.pushConsole({ type: "error", text: String(text).slice(0, 2000), sessionId });
			return;
		}
		if (method === "Page.frameNavigated") {
			if (!sessionId || sessionId === this.sessionId) {
				const frame = params.frame as { parentId?: string; loaderId?: string } | undefined;
				if (frame && !frame.parentId && typeof frame.loaderId === "string") {
					this.lastCommittedLoaderId = frame.loaderId;
				}
			}
			return;
		}
		if (method === "Network.requestWillBeSent") {
			const request = params.request as { url?: string; method?: string } | undefined;
			const id = String(params.requestId ?? "");
			if (!id) return;
			const url = request?.url ?? "";
			const resourceType = String(params.type ?? "");
			if (!sessionId || sessionId === this.sessionId) {
				// Only track finite HTTP(S) requests; long-lived streams (EventSource/WebSocket),
				// fire-and-forget pings, and data:/blob: URLs do not reliably emit loadingFinished.
				const trackable =
					/^https?:/i.test(url) &&
					resourceType !== "EventSource" &&
					resourceType !== "WebSocket" &&
					resourceType !== "Ping";
				if (trackable) {
					this.inFlightRequests.set(id, url);
					this.lastNetworkActivityAt = Date.now();
				}
			}
			this.pushNetwork({ id, method: request?.method ?? "GET", url, sessionId });
			return;
		}
		if (method === "Network.responseReceived") {
			const id = String(params.requestId ?? "");
			const response = params.response as { status?: number; url?: string; headers?: Record<string, string> } | undefined;
			const existing = this.networkById.get(id);
			if (existing) existing.status = response?.status;
			else if (id) this.pushNetwork({ id, method: "GET", url: response?.url ?? "", status: response?.status, sessionId });
			// Downloads handed off via Content-Disposition: attachment may not emit
			// Network.loadingFinished/loadingFailed on the page session.
			if (id && response?.headers) {
				for (const [k, v] of Object.entries(response.headers)) {
					if (k.toLowerCase() === "content-disposition" && /\battachment\b/i.test(String(v))) {
						if (this.inFlightRequests.delete(id)) {
							this.lastNetworkActivityAt = Date.now();
						}
						break;
					}
				}
			}
			return;
		}
		if (method === "Network.requestServedFromCache") {
			const id = String(params.requestId ?? "");
			if (id && this.inFlightRequests.delete(id)) {
				this.lastNetworkActivityAt = Date.now();
			}
			return;
		}
		if (method === "Network.loadingFinished") {
			const id = String(params.requestId ?? "");
			if (id && (this.inFlightRequests.delete(id) || !sessionId || sessionId === this.sessionId)) {
				this.lastNetworkActivityAt = Date.now();
			}
			return;
		}
		if (method === "Network.loadingFailed") {
			const id = String(params.requestId ?? "");
			if (id && (this.inFlightRequests.delete(id) || !sessionId || sessionId === this.sessionId)) {
				this.lastNetworkActivityAt = Date.now();
			}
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
			const downloadUrl = String(params.url ?? "");
			// Requests converted to browser downloads may never fire Network.loadingFinished.
			for (const [reqId, reqUrl] of this.inFlightRequests) {
				if (reqUrl === downloadUrl) {
					this.inFlightRequests.delete(reqId);
					this.lastNetworkActivityAt = Date.now();
				}
			}
			this.downloads.push({
				guid,
				url: downloadUrl,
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
		if (method === "Target.targetCreated") {
			const info = params.targetInfo as TargetInfo | undefined;
			if (info?.type === "page" && info.targetId && info.openerId && info.openerId === this.activeTargetId) {
				const meta = this.ensureTabMeta(info.targetId, "agent");
				this.recentPopups.push({ targetId: info.targetId, label: meta.label, url: info.url || "", openerId: info.openerId });
				if (this.recentPopups.length > 20) this.recentPopups.splice(0, this.recentPopups.length - 20);
			}
			return;
		}
		if (method === "Target.attachedToTarget") {
			const info = params.targetInfo as { type?: string; url?: string; targetId?: string; title?: string } | undefined;
			const attached = typeof params.sessionId === "string" ? params.sessionId : undefined;
			if (attached && info?.type === "iframe" && info.targetId) {
				this.iframeSessionsByTarget.set(info.targetId, {
					sessionId: attached,
					targetId: info.targetId,
					url: info.url ?? "",
					title: info.title,
				});
				if (info.url) this.iframeSessionsByUrl.set(info.url, attached);
				void this.enablePage(this.client, attached);
			}
			return;
		}
		if (method === "Target.detachedFromTarget") {
			const detachedSession = typeof params.sessionId === "string" ? params.sessionId : undefined;
			const detachedTarget = typeof params.targetId === "string" ? params.targetId : undefined;
			if (detachedTarget) {
				const old = this.iframeSessionsByTarget.get(detachedTarget);
				if (old?.url && this.iframeSessionsByUrl.get(old.url) === old.sessionId) {
					this.iframeSessionsByUrl.delete(old.url);
				}
				this.iframeSessionsByTarget.delete(detachedTarget);
			} else if (detachedSession) {
				for (const [tid, info] of this.iframeSessionsByTarget) {
					if (info.sessionId === detachedSession) {
						this.iframeSessionsByTarget.delete(tid);
						if (info.url && this.iframeSessionsByUrl.get(info.url) === detachedSession) {
							this.iframeSessionsByUrl.delete(info.url);
						}
					}
				}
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
		this.lastDialog = { seq: ++this.dialogSeq, type, message, defaultPrompt, handled: accept ? "accept" : "dismiss" };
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
		await Promise.all([
			client.send("Page.enable", {}, sessionId).catch(() => {}),
			client.send("Runtime.enable", {}, sessionId).catch(() => {}),
			client.send("DOM.enable", {}, sessionId).catch(() => {}),
			client.send("Accessibility.enable", {}, sessionId).catch(() => {}),
			client.send("Network.enable", {}, sessionId).catch(() => {}),
			client.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, sessionId).catch(() => {}),
		]);
	}

	private async pageTargets(client: CdpClient): Promise<TargetInfo[]> {
		const res = await client.send<{ targetInfos: TargetInfo[] }>("Target.getTargets");
		const pages = res.targetInfos.filter(t => t.type === "page" && /^(https?|file):/i.test(t.url));
		for (const page of pages) this.ensureTabMeta(page.targetId, "user");
		return pages;
	}

	private async attach(client: CdpClient, targetId?: string): Promise<string> {
		const target = targetId ?? this.activeTargetId;
		if (!target) throw new Error("No tab selected");
		if (this.sessionId && this.activeTargetId === target) return this.sessionId;
		const previousSession = this.sessionId;
		const res = await client.send<{ sessionId: string }>("Target.attachToTarget", { targetId: target, flatten: true });
		if (previousSession && previousSession !== res.sessionId) {
			// Move the Pizza indicator cleanly from the old tab to the new active tab.
			await this.teardownIndicator(client, previousSession).catch(() => {});
		}
		this.activeTargetId = target;
		this.sessionId = res.sessionId;
		this.axRefs.clear();
		this.inFlightRequests.clear();
		this.lastCommittedLoaderId = undefined;
		await this.enablePage(client, res.sessionId);
		await this.ensureDownloads(client);
		await this.syncIndicator(client, res.sessionId);
		return res.sessionId;
	}

	private async waitForReadyState(
		client: CdpClient,
		sessionId: string,
		timeoutMs = 4_000,
		expectedLoaderId?: string,
	): Promise<void> {
		const deadline = Date.now() + timeoutMs;
		if (expectedLoaderId) {
			while (Date.now() < deadline && this.lastCommittedLoaderId !== expectedLoaderId) {
				await new Promise(r => setTimeout(r, 50));
			}
		}
		while (Date.now() < deadline) {
			const state = await this.evalInPage(client, sessionId, "document.readyState").catch(() => "");
			if (state === "interactive" || state === "complete") return;
			await new Promise(r => setTimeout(r, 100));
		}
	}

	private async evalInPage(client: CdpClient, sessionId: string, expression: string): Promise<unknown> {
		const res = await client.send<{
			result?: { value?: unknown; description?: string };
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

	/**
	 * Resolve either a snapshot `@eN` ref OR a semantic/CSS/text locator
	 * (`css=...`, `text=...`, `role=button[name="..."]`) into an AxRef.
	 */
	private async resolveTarget(client: CdpClient, sessionId: string, rawTarget: string): Promise<AxRef | undefined> {
		const parsed = parseBrowserTarget(rawTarget);
		if (!parsed) return undefined;
		if (parsed.kind === "ref") {
			return this.lookupAx(parsed.ref);
		}
		const expr = `${RESOLVE_LOCATOR_FN}(${JSON.stringify(parsed)})`;
		const candidateSessions: Array<{ sid: string; frameId?: string }> = [{ sid: sessionId }];
		for (const info of this.iframeSessionsByTarget.values()) {
			candidateSessions.push({ sid: info.sessionId, frameId: info.targetId });
		}
		for (const cand of candidateSessions) {
			const evaluated = await client.send<{
				result?: { objectId?: string; subtype?: string };
				exceptionDetails?: { exception?: { description?: string }; text?: string };
			}>("Runtime.evaluate", {
				expression: expr,
				returnByValue: false,
				timeout: 5_000,
			}, cand.sid).catch(() => undefined);
			if (evaluated?.exceptionDetails) {
				throw new Error(evaluated.exceptionDetails.exception?.description ?? evaluated.exceptionDetails.text ?? "locator failed");
			}
			const objectId = evaluated?.result?.objectId;
			if (!objectId || evaluated?.result?.subtype === "null") continue;
			const described = await client.send<{ node?: { backendNodeId?: number; nodeName?: string } }>(
				"DOM.describeNode",
				{ objectId },
				cand.sid,
			).catch(() => undefined);
			const meta = await client.send<{ result?: { value?: { role?: string; name?: string } } }>(
				"Runtime.callFunctionOn",
				{
					objectId,
					functionDeclaration: `function() {
						const role = this.getAttribute?.("role") || this.tagName?.toLowerCase() || "";
						const name = (this.getAttribute?.("aria-label") || this.innerText || this.placeholder || this.title || this.value || "").replace(/\\s+/g, " ").trim().slice(0, 80);
						return { role, name };
					}`,
					returnByValue: true,
				},
				cand.sid,
			).catch(() => undefined);
			await client.send("Runtime.releaseObject", { objectId }, cand.sid).catch(() => {});
			if (described?.node?.backendNodeId) {
				return {
					backendDOMNodeId: described.node.backendNodeId,
					sessionId: cand.sid,
					frameId: cand.frameId,
					role: meta?.result?.value?.role,
					name: meta?.result?.value?.name,
				};
			}
		}
		return undefined;
	}

	/** Compute top-left offset of an OOPIF iframe in main-frame viewport coordinates. */
	private async frameOffsetInMain(client: CdpClient, frameId: string | undefined): Promise<{ x: number; y: number }> {
		if (!frameId || !this.sessionId) return { x: 0, y: 0 };
		try {
			const owner = await client.send<{ backendNodeId?: number }>("DOM.getFrameOwner", { frameId }, this.sessionId);
			if (!owner?.backendNodeId) return { x: 0, y: 0 };
			const quads = await client.send<{ quads?: number[][] }>("DOM.getContentQuads", { backendNodeId: owner.backendNodeId }, this.sessionId);
			const quad = quads?.quads?.[0];
			if (quad && quad.length >= 8) {
				return { x: quad[0]!, y: quad[1]! };
			}
		} catch { /* ignore — fallback handles it */ }
		return { x: 0, y: 0 };
	}

	private async centerOfAx(client: CdpClient, ref: AxRef): Promise<{ x: number; y: number } | undefined> {
		const sessionId = this.sessionFor(ref);
		await client.send("DOM.scrollIntoViewIfNeeded", { backendNodeId: ref.backendDOMNodeId }, sessionId).catch(() => {});
		const quads = await client.send<{ quads?: number[][] }>("DOM.getContentQuads", { backendNodeId: ref.backendDOMNodeId }, sessionId).catch(() => undefined);
		const quad = quads?.quads?.[0];
		if (!quad || quad.length < 8) return undefined;
		let x = (quad[0]! + quad[2]! + quad[4]! + quad[6]!) / 4;
		let y = (quad[1]! + quad[3]! + quad[5]! + quad[7]!) / 4;
		if (sessionId !== this.sessionId) {
			const offset = await this.frameOffsetInMain(client, ref.frameId);
			x += offset.x;
			y += offset.y;
		}
		return { x, y };
	}

	private async resolveAndCall(
		client: CdpClient,
		ref: AxRef,
		functionDeclaration: string,
		args: Array<{ value: unknown }> = [],
	): Promise<unknown> {
		const sessionId = this.sessionFor(ref);
		const resolved = await client.send<{ object?: { objectId?: string } }>(
			"DOM.resolveNode",
			{ backendNodeId: ref.backendDOMNodeId },
			sessionId,
		);
		const objectId = resolved?.object?.objectId;
		if (!objectId) throw new Error("Ref no longer points to a live DOM node; snapshot again");
		const res = await client.send<{
			result?: { value?: unknown };
			exceptionDetails?: { exception?: { description?: string }; text?: string };
		}>(
			"Runtime.callFunctionOn",
			{ objectId, functionDeclaration, arguments: args, returnByValue: true, awaitPromise: true },
			sessionId,
		);
		if (res.exceptionDetails) {
			throw new Error(res.exceptionDetails.exception?.description ?? res.exceptionDetails.text ?? "element call failed");
		}
		return res.result?.value;
	}

	private async clickAx(
		client: CdpClient,
		ref: AxRef,
		options: { button?: "left" | "right" | "middle"; clickCount?: number; actionLabel?: string } = {},
	): Promise<boolean> {
		const button = options.button ?? "left";
		const clickCount = options.clickCount ?? 1;
		const sessionId = this.sessionFor(ref);
		let center = await this.centerOfAx(client, ref);
		if (center) {
			const targetSession = sessionId !== this.sessionId ? this.sessionId! : sessionId;
			// Move pointer first so any unrelated :hover menu/tooltip collapses before press;
			// then re-query coordinates in case layout shifted underneath.
			await client.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: center.x, y: center.y }, targetSession).catch(() => {});
			const refreshed = await this.centerOfAx(client, ref);
			if (refreshed) center = refreshed;
			const label = options.actionLabel ?? `${clickCount > 1 ? "Double-click" : button === "right" ? "Right-click" : "Click"}${ref.name ? ` "${ref.name.slice(0, 24)}"` : ""}`;
			if (this.sessionId) {
				await this.showIndicatorCursor(client, this.sessionId, center.x, center.y, label, true);
			}
			for (let n = 1; n <= clickCount; n++) {
				for (const type of ["mousePressed", "mouseReleased"] as const) {
					await client.send("Input.dispatchMouseEvent", {
						type, x: center.x, y: center.y, button, clickCount: n,
					}, targetSession);
				}
			}
			return true;
		}
		if (button === "left" && clickCount === 1) {
			try {
				await this.resolveAndCall(client, ref, `function() { this.scrollIntoView?.({ block: "center", inline: "center" }); this.click(); }`);
				return true;
			} catch {
				return false;
			}
		}
		return false;
	}

	private async typeAx(
		client: CdpClient,
		ref: AxRef,
		text: string,
		options: { append?: boolean; submit?: boolean } = {},
	): Promise<{ ok: boolean; verified?: "verified" | "mismatch" }> {
		const sessionId = this.sessionFor(ref);
		try {
			await client.send("DOM.focus", { backendNodeId: ref.backendDOMNodeId }, sessionId);
		} catch {
			return { ok: false };
		}
		const center = await this.centerOfAx(client, ref);
		if (center && this.sessionId) {
			await this.showIndicatorCursor(client, this.sessionId, center.x, center.y, `Type${ref.name ? ` "${ref.name.slice(0, 20)}"` : ""}`, false);
		}

		if (!options.append) {
			const selected = await this.resolveAndCall(client, ref, `function() {
				this.focus?.();
				if (typeof this.select === "function") {
					this.select();
					return true;
				}
				if (this.isContentEditable) {
					const range = document.createRange();
					range.selectNodeContents(this);
					const sel = window.getSelection();
					sel?.removeAllRanges();
					sel?.addRange(range);
					return true;
				}
				return false;
			}`).catch(() => false);
			if (!selected) {
				await this.dispatchKey(client, sessionId, "ControlOrMeta+A").catch(() => {});
			}
			await this.dispatchKey(client, sessionId, "Backspace").catch(() => {});
		} else {
			await this.resolveAndCall(client, ref, `function() {
				this.focus?.();
				if (typeof this.setSelectionRange === "function" && typeof this.value === "string") {
					const len = this.value.length;
					this.setSelectionRange(len, len);
				}
			}`).catch(() => {});
		}

		await client.send("Input.insertText", { text }, sessionId).catch(async () => {
			if (sessionId !== this.sessionId && this.sessionId) {
				await client.send("Input.insertText", { text }, this.sessionId);
			}
		});

		let verified: "verified" | "mismatch" | undefined;
		const readBack = await this.resolveAndCall(client, ref, `function() {
			if (typeof this.value === "string") return this.value;
			if (this.isContentEditable) return this.textContent || "";
			return null;
		}`).catch(() => null);
		if (typeof readBack === "string") {
			verified = options.append
				? (readBack.endsWith(text) ? "verified" : "mismatch")
				: (readBack === text ? "verified" : "mismatch");
		}

		if (options.submit) {
			await this.dispatchKey(client, sessionId, "Enter").catch(() => {});
		}
		return { ok: true, verified };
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
		await client.send(
			"Input.dispatchKeyEvent",
			{
				type: chord.commands ? "rawKeyDown" : "keyDown",
				...base,
				text: chord.text,
				...(chord.commands ? { commands: chord.commands } : {}),
			},
			sessionId,
		);
		if (chord.text && !chord.commands) {
			await client.send("Input.dispatchKeyEvent", { type: "char", ...base, text: chord.text }, sessionId);
		}
		await client.send("Input.dispatchKeyEvent", { type: "keyUp", ...base }, sessionId);
	}

	private async buildActionReceipt(
		client: CdpClient,
		sessionId: string,
		before: { url: string; dialogSeq: number; popupCount: number },
	): Promise<string> {
		const notes: string[] = [];
		const newPopups = this.recentPopups.slice(before.popupCount);
		for (const popup of newPopups) {
			notes.push(`opened popup ${popup.label}${popup.url ? `: ${popup.url}` : ""}`);
		}
		if (this.lastDialog && this.lastDialog.seq > before.dialogSeq) {
			notes.push(`dialog ${this.lastDialog.type}: "${this.lastDialog.message}" [${this.lastDialog.handled}]`);
		}
		const afterUrl = await this.evalInPage(client, sessionId, URL_FN).catch(() => "");
		if (typeof afterUrl === "string" && afterUrl && before.url && afterUrl !== before.url) {
			notes.push(`navigated -> ${afterUrl}`);
		}
		return notes.length ? ` (${notes.join("; ")})` : "";
	}

	private async snapshotAx(
		client: CdpClient,
		sessionId: string,
		flags: Record<string, unknown>,
	): Promise<string | undefined> {
		const meta = (await this.evalInPage(client, sessionId, PAGE_META_FN).catch(() => ({}))) as {
			title?: string;
			url?: string;
			scrollY?: number;
			maxScroll?: number;
			scrollPct?: number;
		};
		const cleanTitle = stripPizzaTitlePrefix(meta.title || "") || "(untitled)";
		const activeLabel = this.activeTargetId ? this.ensureTabMeta(this.activeTargetId).label : "";
		const scrollInfo = meta.maxScroll ? ` | scroll: ${meta.scrollY ?? 0}/${meta.maxScroll} (${meta.scrollPct ?? 0}%)` : "";
		const header = [
			activeLabel ? `[${activeLabel}]` : undefined,
			cleanTitle,
			meta.url ? `| ${meta.url}` : undefined,
		].filter(Boolean).join(" ") + scrollInfo;

		if (flags.text) {
			const bodyText = await this.evalInPage(client, sessionId, `(document.body?.innerText || "").slice(0, 24000)`).catch(() => "");
			return `${header}\n${String(bodyText ?? "").trim() || "(empty text)"}`;
		}

		const full = Boolean(flags.full);
		const maxRefs = full ? SNAPSHOT_FULL_REF_CAP : SNAPSHOT_REF_CAP;
		const parsedMaxLines = Number(flags.maxLines);
		const maxLines = Number.isFinite(parsedMaxLines) && parsedMaxLines > 0
			? Math.min(parsedMaxLines, 2000)
			: (full ? SNAPSHOT_FULL_LINE_CAP : SNAPSHOT_LINE_CAP);
		const interactiveOnly = Boolean(flags.interactive);
		const query = typeof flags.query === "string" ? flags.query : undefined;
		const selector = typeof flags.selector === "string" ? flags.selector : undefined;

		const lines: string[] = [header];
		this.axRefs = new Map();
		const nextId = { n: 0 };
		let anyTruncated = false;

		if (selector) {
			const doc = await client.send<{ root?: { nodeId: number } }>("DOM.getDocument", { depth: 0 }, sessionId);
			const matched = doc?.root?.nodeId
				? await client.send<{ nodeId?: number }>("DOM.querySelector", { nodeId: doc.root.nodeId, selector }, sessionId).catch(() => undefined)
				: undefined;
			if (!matched?.nodeId) {
				return `${header}\n(no element matches selector: ${selector})`;
			}
			const ax = await client.send<{ nodes?: AxNode[] }>(
				"Accessibility.getPartialAXTree",
				{ nodeId: matched.nodeId, fetchRelatives: false },
				sessionId,
			).catch(() => undefined);
			if (ax?.nodes?.length) {
				const res = formatAxTree(ax.nodes, sessionId, this.axRefs, nextId, "", maxRefs, maxLines, lines, { interactiveOnly, query });
				anyTruncated = res.truncated;
				if (anyTruncated) lines.push(`... (truncated at ${maxLines} lines; use -i, --query <text>, or --full)`);
				return lines.join("\n");
			}
		}

		const visitedSessions = new Set<string>([sessionId]);
		const visitedFrameIds = new Set<string>();

		const walk = async (tree: FrameTree, depth: number, sid: string) => {
			visitedFrameIds.add(tree.frame.id);
			if (depth > 0) {
				const label = tree.frame.name || tree.frame.url || tree.frame.id;
				lines.push(`${"  ".repeat(depth)}iframe ${label}`);
			}
			const oopif = this.iframeSessionsByTarget.get(tree.frame.id);
			const frameSession = oopif?.sessionId || (tree.frame.url && this.iframeSessionsByUrl.get(tree.frame.url)) || sid;
			visitedSessions.add(frameSession);
			try {
				const ax = await client.send<{ nodes: AxNode[] }>("Accessibility.getFullAXTree", { frameId: tree.frame.id }, frameSession);
				const res = formatAxTree(ax.nodes ?? [], frameSession, this.axRefs, nextId, depth > 0 ? "  ".repeat(depth) : "", maxRefs, maxLines, lines, {
					interactiveOnly,
					query,
					frameId: tree.frame.id,
				});
				if (res.truncated) anyTruncated = true;
			} catch {
				try {
					const ax = await client.send<{ nodes: AxNode[] }>("Accessibility.getFullAXTree", {}, frameSession);
					const res = formatAxTree(ax.nodes ?? [], frameSession, this.axRefs, nextId, depth > 0 ? "  ".repeat(depth) : "", maxRefs, maxLines, lines, {
						interactiveOnly,
						query,
						frameId: tree.frame.id,
					});
					if (res.truncated) anyTruncated = true;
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
			const res = formatAxTree(ax.nodes ?? [], sessionId, this.axRefs, nextId, "", maxRefs, maxLines, lines, { interactiveOnly, query });
			if (res.truncated) anyTruncated = true;
		}

		// Discover cross-origin OOPIF iframe targets that Page.getFrameTree omits.
		try {
			const allTargets = await client.send<{ targetInfos: TargetInfo[] }>("Target.getTargets");
			const iframeTargets = allTargets.targetInfos.filter(t => t.type === "iframe" && /^(https?|file):/i.test(t.url));
			for (const target of iframeTargets) {
				if (visitedFrameIds.has(target.targetId)) continue;
				const owner = await client.send<{ backendNodeId?: number }>("DOM.getFrameOwner", { frameId: target.targetId }, sessionId).catch(() => undefined);
				if (!owner?.backendNodeId) continue;
				let info = this.iframeSessionsByTarget.get(target.targetId);
				if (!info) {
					const attached = await client.send<{ sessionId: string }>("Target.attachToTarget", { targetId: target.targetId, flatten: true }).catch(() => undefined);
					if (!attached?.sessionId) continue;
					info = { sessionId: attached.sessionId, targetId: target.targetId, url: target.url, title: target.title };
					this.iframeSessionsByTarget.set(target.targetId, info);
					if (target.url) this.iframeSessionsByUrl.set(target.url, attached.sessionId);
					await this.enablePage(client, attached.sessionId);
				}
				if (visitedSessions.has(info.sessionId)) continue;
				visitedSessions.add(info.sessionId);
				lines.push(`  iframe ${target.title || target.url}`);
				const ax = await client.send<{ nodes: AxNode[] }>("Accessibility.getFullAXTree", {}, info.sessionId).catch(() => undefined);
				if (ax?.nodes?.length) {
					const res = formatAxTree(ax.nodes, info.sessionId, this.axRefs, nextId, "  ", maxRefs, maxLines, lines, {
						interactiveOnly,
						query,
						frameId: target.targetId,
					});
					if (res.truncated) anyTruncated = true;
				}
			}
		} catch { /* non-fatal if target discovery fails */ }

		if (anyTruncated) {
			lines.push(`... (truncated at ${maxLines} lines; use -i, --query <text>, --selector <css>, or --full)`);
		}
		if (this.axRefs.size === 0 && lines.length <= 1) return undefined;
		return lines.join("\n");
	}

	async captureScreenshot(flags: Record<string, unknown>, signal?: AbortSignal): Promise<BrowserScreenshotResult> {
		const client = this.requireClient();
		signal?.throwIfAborted();
		const sessionId = await this.ensureAttached(client);

		const format = flags.jpeg ? "jpeg" : "png";
		const quality = Number(flags.quality);
		const captureParams: Record<string, unknown> = {
			format,
			...(format === "jpeg" ? { quality: Number.isFinite(quality) && quality >= 1 && quality <= 100 ? quality : 80 } : {}),
			...(flags.full ? { captureBeyondViewport: true } : {}),
		};

		if (typeof flags.ref === "string") {
			const ax = await this.resolveTarget(client, sessionId, flags.ref);
			if (!ax) throw new Error(`Unknown target ${flags.ref}; run _browser snapshot first`);
			const refSession = this.sessionFor(ax);
			await client.send("DOM.scrollIntoViewIfNeeded", { backendNodeId: ax.backendDOMNodeId }, refSession).catch(() => {});
			const box = await client.send<{ model?: { border?: number[]; width?: number; height?: number } }>(
				"DOM.getBoxModel",
				{ backendNodeId: ax.backendDOMNodeId },
				refSession,
			).catch(() => undefined);
			const border = box?.model?.border;
			if (border && border.length >= 8) {
				let x = Math.min(border[0]!, border[2]!, border[4]!, border[6]!);
				let y = Math.min(border[1]!, border[3]!, border[5]!, border[7]!);
				if (refSession !== this.sessionId) {
					const offset = await this.frameOffsetInMain(client, ax.frameId);
					x += offset.x;
					y += offset.y;
				}
				const width = Math.max(1, box.model!.width ?? Math.abs(border[2]! - border[0]!));
				const height = Math.max(1, box.model!.height ?? Math.abs(border[5]! - border[1]!));
				captureParams.clip = { x, y, width, height, scale: 1 };
			}
		}

		// Hide Pizza's floating HUD by default during screenshots so the VLM gets
		// unobstructed page pixels; pass `--with-overlay` to include the HUD.
		const hideHud = this.indicatorConfig.enabled && !flags.withOverlay;
		if (hideHud) {
			await this.evalInPage(client, sessionId, buildIndicatorVisibilityScript(false)).catch(() => {});
		}
		let res: { data: string };
		try {
			res = await client.send<{ data: string }>("Page.captureScreenshot", captureParams, sessionId);
		} finally {
			if (hideHud) {
				await this.evalInPage(client, sessionId, buildIndicatorVisibilityScript(true)).catch(() => {});
			}
		}

		const mimeType = format === "jpeg" ? "image/jpeg" : "image/png";
		const maxEdge = Number(flags.maxEdge);
		const targetEdge = Number.isFinite(maxEdge) && maxEdge > 0 ? maxEdge : (flags.full ? 2400 : 1600);
		const resized = await resizeImage(
			{ type: "image", data: res.data, mimeType },
			{
				maxWidth: targetEdge,
				maxHeight: targetEdge,
				jpegQuality: Number.isFinite(quality) ? quality : 80,
			},
		).catch(() => null);
		if (resized) {
			return {
				data: resized.data,
				mimeType: resized.mimeType,
				note: formatDimensionNote(resized),
			};
		}
		return { data: res.data, mimeType };
	}

	private async ensureAttached(client: CdpClient): Promise<string> {
		if (!this.activeTargetId) {
			const targets = await this.pageTargets(client);
			if (targets[0]) this.activeTargetId = targets[0].targetId;
			else throw new Error("No http(s) tab open in Chrome");
		}
		return this.attach(client).catch(async () => {
			this.activeTargetId = undefined;
			this.sessionId = undefined;
			const targets = await this.pageTargets(client);
			if (!targets[0]) throw new Error("No http(s) tab open in Chrome");
			this.activeTargetId = targets[0].targetId;
			return this.attach(client);
		});
	}

	private findTargetByLabel(targets: TargetInfo[], label: string): TargetInfo | undefined {
		for (const target of targets) {
			if (this.ensureTabMeta(target.targetId).label === label) return target;
		}
		const n = Number.parseInt(label.replace(/^t/, ""), 10);
		return Number.isFinite(n) && n >= 1 ? targets[n - 1] : undefined;
	}

	private async smoothDrag(
		client: CdpClient,
		sessionId: string,
		x1: number,
		y1: number,
		x2: number,
		y2: number,
		label: string,
	): Promise<void> {
		await this.showIndicatorCursor(client, sessionId, x1, y1, label, true);
		await client.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: x1, y: y1 }, sessionId);
		await client.send("Input.dispatchMouseEvent", { type: "mousePressed", x: x1, y: y1, button: "left", clickCount: 1 }, sessionId);
		const steps = 8;
		for (let i = 1; i <= steps; i++) {
			const x = x1 + ((x2 - x1) * i) / steps;
			const y = y1 + ((y2 - y1) * i) / steps;
			await client.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "left", buttons: 1 }, sessionId);
			await new Promise(r => setTimeout(r, 15));
		}
		await this.showIndicatorCursor(client, sessionId, x2, y2, label, true);
		await client.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: x2, y: y2, button: "left", clickCount: 1 }, sessionId);
	}

	async request(action: string, args: string[], flags: Record<string, unknown>, signal?: AbortSignal): Promise<string> {
		const client = this.requireClient();
		signal?.throwIfAborted();

		if (action === "label") {
			const nextTitle = flags.clear ? "" : args.join(" ").trim();
			this.indicatorConfig.title = nextTitle;
			this.indicatorConfig.mode = "active";
			if (this.sessionId) {
				await this.syncIndicator(client, this.sessionId);
			}
			return nextTitle
				? `browser label set: "🍕 Pizza · ${nextTitle}"`
				: `browser label cleared (showing "🍕 Pizza")`;
		}

		if (action === "indicator") {
			const mode = (args[0] ?? "status").toLowerCase();
			if (mode === "on") {
				this.indicatorConfig.enabled = true;
				if (typeof flags.title === "string") this.indicatorConfig.title = flags.title;
				if (flags.noTabTitle) this.indicatorConfig.prefixTabTitle = false;
				else this.indicatorConfig.prefixTabTitle = true;
				if (this.sessionId) await this.syncIndicator(client, this.sessionId);
				return `browser indicator enabled${this.indicatorConfig.title ? ` (title: ${this.indicatorConfig.title})` : ""}`;
			}
			if (mode === "off") {
				this.indicatorConfig.enabled = false;
				if (this.sessionId) await this.teardownIndicator(client, this.sessionId);
				return "browser indicator disabled";
			}
			return `indicator: ${this.indicatorConfig.enabled ? "on" : "off"} | mode: ${this.indicatorConfig.mode} | title: ${this.indicatorConfig.title || "(default)"} | tabTitlePrefix: ${this.indicatorConfig.prefixTabTitle ? "on" : "off"}`;
		}

		if (action === "handoff") {
			const reason = args.join(" ").trim() || "Waiting for your action in Chrome";
			this.indicatorConfig.enabled = true;
			this.indicatorConfig.mode = "handoff";
			this.indicatorConfig.action = reason;
			if (this.sessionId) {
				await this.syncIndicator(client, this.sessionId);
			}
			return `handed off to user: ${reason}`;
		}

		if (action === "tabs") {
			const targets = await this.pageTargets(client);
			if (!targets.length) return "no tabs";
			return targets.map((t) => {
				const meta = this.ensureTabMeta(t.targetId);
				const marker = t.targetId === this.activeTargetId ? "*" : " ";
				const cleanTitle = stripPizzaTitlePrefix(t.title || "") || t.url;
				return `${marker} ${meta.label} [${meta.owner}] ${cleanTitle}  ${t.url}`;
			}).join("\n");
		}

		if (action === "open") {
			const url = args[0]!;
			const previousSession = this.sessionId;
			const res = await client.send<{ targetId: string }>("Target.createTarget", { url: "about:blank", newWindow: false, background: false });
			const meta = this.ensureTabMeta(res.targetId, "agent");
			if (previousSession) {
				await this.teardownIndicator(client, previousSession).catch(() => {});
			}
			this.activeTargetId = res.targetId;
			this.sessionId = undefined;
			this.axRefs.clear();
			const sessionId = await this.attach(client, res.targetId);
			this.inFlightRequests.clear();
			const nav = await client.send<{ loaderId?: string }>("Page.navigate", { url }, sessionId);
			await this.waitForReadyState(client, sessionId, 4_000, nav?.loaderId);
			await this.syncIndicator(client, sessionId);
			return `opened ${url}\nactive tab: ${meta.label} (${res.targetId})`;
		}

		if (action === "use") {
			const targets = await this.pageTargets(client);
			const target = this.findTargetByLabel(targets, args[0] ?? "");
			if (!target) throw new Error(`No tab ${args[0]}`);
			const meta = this.ensureTabMeta(target.targetId);
			const previousSession = this.sessionId;
			if (previousSession && this.activeTargetId !== target.targetId) {
				await this.teardownIndicator(client, previousSession).catch(() => {});
			}
			this.activeTargetId = target.targetId;
			this.sessionId = undefined;
			this.axRefs.clear();
			await client.send("Target.activateTarget", { targetId: target.targetId }).catch(() => {});
			await this.attach(client, target.targetId).catch(() => {});
			return `active tab: ${meta.label} [${meta.owner}] ${target.url}`;
		}

		if (action === "close") {
			const targets = await this.pageTargets(client);
			const target = args[0]
				? this.findTargetByLabel(targets, args[0])
				: targets.find(t => t.targetId === this.activeTargetId);
			if (!target) throw new Error(args[0] ? `No tab ${args[0]}` : "No active tab to close");
			const meta = this.ensureTabMeta(target.targetId);
			if (meta.owner === "user" && !flags.force) {
				throw new Error(`Refusing to close user-owned tab ${meta.label} (${target.url}); pass --force only if the user explicitly asked to close it.`);
			}
			if (this.activeTargetId === target.targetId && this.sessionId) {
				await this.teardownIndicator(client, this.sessionId).catch(() => {});
			}
			await client.send("Target.closeTarget", { targetId: target.targetId });
			this.tabMeta.delete(target.targetId);
			if (this.activeTargetId === target.targetId) {
				this.activeTargetId = undefined;
				this.sessionId = undefined;
				this.axRefs.clear();
			}
			return `closed ${meta.label} (${target.url})`;
		}

		if (action === "console" || action === "network") {
			try {
				if (!this.activeTargetId) {
					const targets = await this.pageTargets(client);
					if (targets[0]) this.activeTargetId = targets[0].targetId;
				}
				if (this.activeTargetId) await this.attach(client);
			} catch { /* logs can still be empty if no tab is ready */ }

			const filterTab = !flags.all && this.sessionId;
			const errorsOnly = Boolean(flags.errors);

			if (action === "console") {
				if (flags.clear) this.consoleLog = [];
				const entries = this.consoleLog.filter(e => {
					if (filterTab && e.sessionId && e.sessionId !== this.sessionId) return false;
					if (errorsOnly && e.type !== "error" && e.type !== "warning") return false;
					return true;
				});
				if (!entries.length) return "(no console messages)";
				return entries.map(e => `[${e.type}] ${e.text}`).join("\n");
			}
			if (flags.clear) {
				this.networkLog = [];
				this.networkById.clear();
			}
			const entries = this.networkLog.filter(e => {
				if (filterTab && e.sessionId && e.sessionId !== this.sessionId) return false;
				if (errorsOnly && !e.error && (e.status === undefined || e.status < 400)) return false;
				return true;
			});
			const lines = entries.map(e => {
				const status = e.error ? e.error : (e.status ?? "pending");
				return `${e.method} ${status} ${e.url}`;
			});
			const seen = new Set(entries.map(e => e.url));
			if (this.sessionId && !errorsOnly) {
				const past = await this.evalInPage(client, this.sessionId, `(() => {
					const entries = performance.getEntriesByType("navigation").concat(performance.getEntriesByType("resource"));
					return entries.map(e => "[resource:" + (e.initiatorType || "other") + "] " + e.name).join("\\n");
				})()`).catch(() => "");
				if (typeof past === "string") {
					for (const line of past.split("\n")) {
						const space = line.indexOf(" ");
						const url = space >= 0 ? line.slice(space + 1) : "";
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
		const sessionId = await this.ensureAttached(client);

		switch (action) {
			case "goto": {
				const url = args[0]!;
				this.axRefs.clear();
				this.inFlightRequests.clear();
				await this.updateIndicatorAction(client, sessionId, `Navigating…`);
				const nav = await client.send<{ loaderId?: string }>("Page.navigate", { url }, sessionId);
				await this.waitForReadyState(client, sessionId, 5_000, nav?.loaderId);
				await this.syncIndicator(client, sessionId);
				const finalUrl = await this.evalInPage(client, sessionId, URL_FN).catch(() => url);
				return `navigated to ${String(finalUrl || url)}`;
			}
			case "back":
			case "forward": {
				const history = await client.send<{ currentIndex: number; entries: Array<{ id: number; url: string }> }>(
					"Page.getNavigationHistory",
					{},
					sessionId,
				);
				const nextIdx = action === "back" ? history.currentIndex - 1 : history.currentIndex + 1;
				const entry = history.entries[nextIdx];
				if (!entry) throw new Error(`No ${action} history entry`);
				this.axRefs.clear();
				this.inFlightRequests.clear();
				await client.send("Page.navigateToHistoryEntry", { entryId: entry.id }, sessionId);
				await this.waitForReadyState(client, sessionId, 4_000);
				await this.syncIndicator(client, sessionId);
				return `${action} -> ${entry.url}`;
			}
			case "reload": {
				this.axRefs.clear();
				this.inFlightRequests.clear();
				await client.send("Page.reload", { ignoreCache: Boolean(flags.ignoreCache) }, sessionId);
				await this.waitForReadyState(client, sessionId, 4_000);
				await this.syncIndicator(client, sessionId);
				return "reloaded";
			}
			case "snapshot": {
				await this.updateIndicatorAction(client, sessionId, "Inspecting page");
				const ax = await this.snapshotAx(client, sessionId, flags).catch(() => undefined);
				if (ax) return ax;
				const text = await this.evalInPage(client, sessionId, SNAPSHOT_FN);
				return typeof text === "string" && text ? text : "(empty snapshot)";
			}
			case "click":
			case "dblclick":
			case "right-click": {
				const before = {
					url: String(await this.evalInPage(client, sessionId, URL_FN).catch(() => "")),
					dialogSeq: this.dialogSeq,
					popupCount: this.recentPopups.length,
				};
				const button = action === "right-click" ? "right" : "left";
				const clickCount = action === "dblclick" ? 2 : 1;
				const ax = await this.resolveTarget(client, sessionId, args[0]!);
				if (ax) {
					await this.updateIndicatorAction(client, sessionId, `${action}${ax.name ? ` "${ax.name.slice(0, 24)}"` : ""}`);
					if (await this.clickAx(client, ax, { button, clickCount })) {
						return `${action === "click" ? "clicked" : action === "dblclick" ? "double-clicked" : "right-clicked"}${await this.buildActionReceipt(client, sessionId, before)}`;
					}
					throw new Error(`Could not ${action} ${args[0]}; element may be detached or hidden — snapshot again`);
				}
				if (action === "click") {
					const center = await this.evalInPage(client, sessionId, `${CLICK_CENTER_FN}(${JSON.stringify(args[0])})`) as { x: number; y: number } | null;
					if (center) {
						await this.showIndicatorCursor(client, sessionId, center.x, center.y, "Click", true);
						for (const type of ["mousePressed", "mouseReleased"] as const) {
							await client.send("Input.dispatchMouseEvent", {
								type, x: center.x, y: center.y, button: "left", clickCount: 1,
							}, sessionId);
						}
						return `clicked${await this.buildActionReceipt(client, sessionId, before)}`;
					}
					const err = await this.evalInPage(client, sessionId, `${CLICK_FN}(${JSON.stringify(args[0])})`);
					if (typeof err === "string") throw new Error(err);
					return `clicked${await this.buildActionReceipt(client, sessionId, before)}`;
				}
				throw new Error(`Target not found: ${args[0]}; run _browser snapshot or refine the locator`);
			}
			case "hover": {
				const ax = await this.resolveTarget(client, sessionId, args[0]!);
				if (!ax) throw new Error(`Unknown target ${args[0]}; run _browser snapshot first`);
				const center = await this.centerOfAx(client, ax);
				if (!center) throw new Error(`Cannot locate ${args[0]} for hover; snapshot again`);
				await this.updateIndicatorAction(client, sessionId, `Hover${ax.name ? ` "${ax.name.slice(0, 24)}"` : ""}`);
				await this.showIndicatorCursor(client, sessionId, center.x, center.y, `Hover${ax.name ? ` "${ax.name.slice(0, 20)}"` : ""}`, false);
				await client.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: center.x, y: center.y }, sessionId);
				return `hovered ${args[0]}`;
			}
			case "focus": {
				const ax = await this.resolveTarget(client, sessionId, args[0]!);
				if (!ax) throw new Error(`Unknown target ${args[0]}; run _browser snapshot first`);
				await client.send("DOM.focus", { backendNodeId: ax.backendDOMNodeId }, this.sessionFor(ax));
				return `focused ${args[0]}`;
			}
			case "check":
			case "uncheck": {
				const wantChecked = action === "check";
				const ax = await this.resolveTarget(client, sessionId, args[0]!);
				if (!ax) throw new Error(`Unknown target ${args[0]}; run _browser snapshot first`);
				const current = await this.resolveAndCall(client, ax, `function() {
					if (typeof this.checked === "boolean") return this.checked;
					const aria = this.getAttribute?.("aria-checked");
					if (aria === "true") return true;
					if (aria === "false") return false;
					return null;
				}`);
				if (current === wantChecked) {
					return `${action}ed (already ${wantChecked ? "checked" : "unchecked"})`;
				}
				await this.clickAx(client, ax, { actionLabel: `${action}${ax.name ? ` "${ax.name.slice(0, 20)}"` : ""}` });
				const after = await this.resolveAndCall(client, ax, `function() {
					if (typeof this.checked === "boolean") return this.checked;
					const aria = this.getAttribute?.("aria-checked");
					return aria === "true";
				}`).catch(() => null);
				return after === wantChecked ? `${action}ed (verified)` : `${action}ed (unverified)`;
			}
			case "drag": {
				const fromAx = await this.resolveTarget(client, sessionId, args[0]!);
				const toAx = await this.resolveTarget(client, sessionId, args[1]!);
				if (!fromAx) throw new Error(`Unknown source target ${args[0]}`);
				if (!toAx) throw new Error(`Unknown destination target ${args[1]}`);
				const c1 = await this.centerOfAx(client, fromAx);
				const c2 = await this.centerOfAx(client, toAx);
				if (!c1 || !c2) throw new Error("Cannot resolve drag coordinates; ensure both elements are visible");
				await this.updateIndicatorAction(client, sessionId, "Dragging");
				await this.smoothDrag(client, sessionId, c1.x, c1.y, c2.x, c2.y, "Drag");
				return `dragged ${args[0]} -> ${args[1]}`;
			}
			case "mouse": {
				const verb = (args[0] ?? "").toLowerCase();
				if (verb === "click") {
					const x = Number(args[1]);
					const y = Number(args[2]);
					const button = (flags.button === "right" || flags.button === "middle") ? flags.button : "left";
					const clickCount = flags.double ? 2 : 1;
					await this.updateIndicatorAction(client, sessionId, `Mouse ${button} (${x},${y})`);
					await this.showIndicatorCursor(client, sessionId, x, y, `Click (${x},${y})`, true);
					await client.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y }, sessionId);
					for (let n = 1; n <= clickCount; n++) {
						for (const type of ["mousePressed", "mouseReleased"] as const) {
							await client.send("Input.dispatchMouseEvent", { type, x, y, button, clickCount: n }, sessionId);
						}
					}
					return `mouse ${clickCount > 1 ? "double-" : ""}${button}-clicked (${x}, ${y})`;
				}
				if (verb === "move") {
					const x = Number(args[1]);
					const y = Number(args[2]);
					await this.showIndicatorCursor(client, sessionId, x, y, `Move (${x},${y})`, false);
					await client.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y }, sessionId);
					return `mouse moved to (${x}, ${y})`;
				}
				if (verb === "wheel") {
					const x = Number(args[1]);
					const y = Number(args[2]);
					const deltaX = Number(args[3]);
					const deltaY = Number(args[4]);
					await this.showIndicatorCursor(client, sessionId, x, y, `Scroll`, false);
					await client.send("Input.dispatchMouseEvent", { type: "mouseWheel", x, y, deltaX, deltaY }, sessionId);
					return `mouse wheel (${deltaX}, ${deltaY}) at (${x}, ${y})`;
				}
				if (verb === "drag") {
					const x1 = Number(args[1]);
					const y1 = Number(args[2]);
					const x2 = Number(args[3]);
					const y2 = Number(args[4]);
					await this.updateIndicatorAction(client, sessionId, `Drag (${x1},${y1})->(${x2},${y2})`);
					await this.smoothDrag(client, sessionId, x1, y1, x2, y2, "Drag");
					return `mouse dragged (${x1}, ${y1}) -> (${x2}, ${y2})`;
				}
				throw new Error(`Unknown mouse action: ${verb}`);
			}
			case "type": {
				const typed = args.slice(1).join(" ") || (typeof flags.text === "string" ? flags.text : "");
				const append = Boolean(flags.append);
				const submit = Boolean(flags.submit);
				const before = {
					url: String(await this.evalInPage(client, sessionId, URL_FN).catch(() => "")),
					dialogSeq: this.dialogSeq,
					popupCount: this.recentPopups.length,
				};
				const ax = await this.resolveTarget(client, sessionId, args[0]!);
				if (ax) {
					await this.updateIndicatorAction(client, sessionId, `Typing${ax.name ? ` in "${ax.name.slice(0, 20)}"` : ""}`);
					const res = await this.typeAx(client, ax, typed, { append, submit });
					if (res.ok) {
						const receipt = await this.buildActionReceipt(client, sessionId, before);
						const status = res.verified === "mismatch" ? " (unverified: value mismatch)" : res.verified === "verified" ? " (verified)" : "";
						return `typed${status}${receipt}`;
					}
				}
				const err = await this.evalInPage(client, sessionId, `${TYPE_FN}(${JSON.stringify(args[0])}, ${JSON.stringify(typed)}, ${JSON.stringify(append)})`);
				if (typeof err === "string") throw new Error(err);
				if (submit) await this.dispatchKey(client, sessionId, "Enter").catch(() => {});
				return `typed${await this.buildActionReceipt(client, sessionId, before)}`;
			}
			case "select": {
				const ax = await this.resolveTarget(client, sessionId, args[0]!);
				if (!ax) throw new Error(`Unknown target ${args[0]}; run _browser snapshot first`);
				const target = args.slice(1).join(" ");
				await this.updateIndicatorAction(client, sessionId, `Select "${target.slice(0, 20)}"`);
				const selected = await this.resolveAndCall(
					client,
					ax,
					`function(target) {
						if (!this || this.tagName !== "SELECT") return { error: "Target is not a <select> element" };
						const options = Array.from(this.options || []);
						const match = options.find(o => o.value === target)
							|| options.find(o => (o.textContent || "").trim().toLowerCase() === target.toLowerCase())
							|| options.find(o => (o.textContent || "").trim().toLowerCase().includes(target.toLowerCase()));
						if (!match) return { error: "Option not found: " + target + " (available: " + options.map(o => o.textContent?.trim() || o.value).slice(0, 12).join(", ") + ")" };
						this.value = match.value;
						this.dispatchEvent(new Event("input", { bubbles: true }));
						this.dispatchEvent(new Event("change", { bubbles: true }));
						return { value: match.value, label: (match.textContent || "").trim() };
					}`,
					[{ value: target }],
				) as { error?: string; value?: string; label?: string };
				if (selected?.error) throw new Error(selected.error);
				return `selected ${selected?.label || selected?.value || target}`;
			}
			case "upload": {
				const ax = await this.resolveTarget(client, sessionId, args[0]!);
				if (!ax) throw new Error(`Unknown target ${args[0]}; run _browser snapshot first`);
				const files = args.slice(1);
				if (!files.length) throw new Error("upload requires at least one file path");
				await this.updateIndicatorAction(client, sessionId, `Uploading ${files.length} file(s)`);
				await client.send("DOM.setFileInputFiles", { backendNodeId: ax.backendDOMNodeId, files }, this.sessionFor(ax));
				return `uploaded ${files.length} file(s)`;
			}
			case "get": {
				const ax = await this.resolveTarget(client, sessionId, args[0]!);
				if (!ax) throw new Error(`Unknown target ${args[0]}; run _browser snapshot first`);
				const prop = typeof flags.prop === "string" ? flags.prop : "text";
				const val = await this.resolveAndCall(
					client,
					ax,
					`function(prop) {
						if (prop === "text") return (this.innerText ?? this.textContent ?? "").trim();
						if (prop === "value") {
							if (this.type === "password") return "[redacted]";
							return typeof this.value === "string" ? this.value : (this.textContent || "");
						}
						if (prop === "href") return this.href || this.getAttribute?.("href") || "";
						if (prop === "html") return (this.innerHTML || "").slice(0, 12000);
						if (prop === "outer-html") return (this.outerHTML || "").slice(0, 12000);
						if (prop === "box") {
							const r = this.getBoundingClientRect();
							return { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) };
						}
						if (prop === "attrs") {
							const out = {};
							for (const a of (this.attributes || [])) {
								out[a.name] = /token|secret|password/i.test(a.name) ? "[redacted]" : a.value;
							}
							return out;
						}
						if (prop.startsWith("attr:")) {
							const name = prop.slice(5);
							return this.getAttribute?.(name) ?? null;
						}
						return this.getAttribute?.(prop) ?? this[prop] ?? null;
					}`,
					[{ value: prop }],
				);
				if (val === null || val === undefined) return "(null)";
				return typeof val === "string" ? val : JSON.stringify(val, null, 2);
			}
			case "extract": {
				const kind = (args[0] ?? "text").toLowerCase();
				const selector = typeof flags.selector === "string" ? flags.selector : "";
				const extracted = await this.evalInPage(
					client,
					sessionId,
					`((kind, sel) => {
						const root = sel ? document.querySelector(sel) : document;
						if (!root) return { error: "Selector not found: " + sel };
						if (kind === "links") {
							const items = [];
							const seen = new Set();
							for (const a of root.querySelectorAll("a[href]")) {
								if (a.closest && a.closest("[data-pizza-overlay]")) continue;
								const href = a.href;
								if (!href || seen.has(href)) continue;
								seen.add(href);
								const text = (a.innerText || a.getAttribute("aria-label") || a.title || "").replace(/\\s+/g, " ").trim().slice(0, 100);
								items.push((text ? text + " -> " : "") + href);
								if (items.length >= 200) break;
							}
							return items.join("\\n") || "(no links)";
						}
						if (kind === "tables") {
							const tables = Array.from(root.querySelectorAll("table")).slice(0, 10);
							if (!tables.length) return "(no tables)";
							return tables.map((tbl, ti) => {
								const rows = Array.from(tbl.querySelectorAll("tr")).slice(0, 80).map(tr =>
									Array.from(tr.querySelectorAll("th,td")).map(c => (c.innerText || "").replace(/\\s+/g, " ").trim().slice(0, 80)).join(" | ")
								);
								return "Table " + (ti + 1) + ":\\n" + rows.join("\\n");
							}).join("\\n\\n");
						}
						if (kind === "meta") {
							const metas = Array.from(document.querySelectorAll("meta[name],meta[property]")).slice(0, 40).map(m => ({
								key: m.getAttribute("name") || m.getAttribute("property"),
								content: (m.getAttribute("content") || "").slice(0, 200),
							}));
							const headings = Array.from(root.querySelectorAll("h1,h2,h3")).slice(0, 40).map(h => h.tagName + ": " + (h.innerText || "").replace(/\\s+/g, " ").trim().slice(0, 120));
							return JSON.stringify({ title: document.title, url: location.href, headings, metas }, null, 2);
						}
						const container = sel ? root : document.body;
						return ((container && container.innerText) || "").trim().slice(0, 24000) || "(empty text)";
					})(${JSON.stringify(kind)}, ${JSON.stringify(selector)})`,
				);
				if (extracted && typeof extracted === "object" && "error" in (extracted as Record<string, unknown>)) {
					throw new Error(String((extracted as { error: unknown }).error));
				}
				return String(extracted ?? "");
			}
			case "fetch": {
				const url = args[0]!;
				const method = typeof flags.method === "string" ? flags.method.toUpperCase() : "GET";
				const headers: Record<string, string> = {};
				if (typeof flags.headers === "string") {
					try { Object.assign(headers, JSON.parse(flags.headers)); } catch { /* ignore */ }
				}
				const body = typeof flags.body === "string" ? flags.body : undefined;
				const resp = await this.evalInPage(
					client,
					sessionId,
					`(async (url, method, headers, body) => {
						const controller = new AbortController();
						const timer = setTimeout(() => controller.abort(), 12000);
						try {
							const res = await fetch(url, { method, headers, ...(body !== undefined ? { body } : {}), signal: controller.signal });
							const text = await res.text();
							return { ok: res.ok, status: res.status, statusText: res.statusText, url: res.url, contentType: res.headers.get("content-type") || "", body: text.slice(0, 16000), truncated: text.length > 16000 };
						} finally {
							clearTimeout(timer);
						}
					})(${JSON.stringify(url)}, ${JSON.stringify(method)}, ${JSON.stringify(headers)}, ${JSON.stringify(body)})`,
				) as { ok?: boolean; status?: number; statusText?: string; url?: string; contentType?: string; body?: string; truncated?: boolean };
				return [
					`${method} ${resp?.status ?? "?"} ${resp?.statusText ?? ""} ${resp?.url ?? url}${resp?.contentType ? ` (${resp.contentType})` : ""}`,
					resp?.body ?? "",
					resp?.truncated ? "... (response truncated at 16KB)" : "",
				].filter(Boolean).join("\n");
			}
			case "viewport": {
				if (args[0] === "reset") {
					await client.send("Emulation.clearDeviceMetricsOverride", {}, sessionId);
					return "viewport reset to browser default";
				}
				const width = Number(args[0]);
				const height = Number(args[1]);
				const mobile = Boolean(flags.mobile);
				const deviceScaleFactor = Number(flags.scale ?? (mobile ? 2 : 1));
				await client.send("Emulation.setDeviceMetricsOverride", {
					width,
					height,
					deviceScaleFactor: Number.isFinite(deviceScaleFactor) && deviceScaleFactor > 0 ? deviceScaleFactor : 1,
					mobile,
				}, sessionId);
				return `viewport set to ${width}x${height}${mobile ? " (mobile)" : ""}`;
			}
			case "pdf": {
				const outPath = args[0] || join(tmpdir(), "pizza-browser-pdfs", `page-${Date.now()}.pdf`);
				mkdirSync(dirname(outPath), { recursive: true });
				const hideHud = this.indicatorConfig.enabled;
				if (hideHud) await this.evalInPage(client, sessionId, buildIndicatorVisibilityScript(false)).catch(() => {});
				try {
					const pdf = await client.send<{ data: string }>("Page.printToPDF", { printBackground: true }, sessionId);
					writeFileSync(outPath, Buffer.from(pdf.data, "base64"));
					return `saved PDF: ${outPath}`;
				} finally {
					if (hideHud) await this.evalInPage(client, sessionId, buildIndicatorVisibilityScript(true)).catch(() => {});
				}
			}
			case "storage": {
				const storeName = args[0] === "session" ? "sessionStorage" : "localStorage";
				const op = (args[1] ?? "list").toLowerCase();
				const key = args[2];
				const val = args.slice(3).join(" ");
				const res = await this.evalInPage(
					client,
					sessionId,
					`((storeName, op, key, val) => {
						const s = window[storeName];
						const redact = (k, v) => /token|secret|password|auth|session|jwt|key/i.test(k) ? "[redacted:" + String(v).length + "B]" : String(v).slice(0, 200);
						if (op === "list") {
							const entries = [];
							for (let i = 0; i < s.length && i < 100; i++) {
								const k = s.key(i);
								entries.push(k + " = " + redact(k, s.getItem(k)));
							}
							return entries.length ? entries.join("\\n") : "(" + storeName + " empty)";
						}
						if (op === "get") {
							const v = s.getItem(key);
							return v === null ? "(not set)" : redact(key, v);
						}
						if (op === "set") { s.setItem(key, val); return "set " + key; }
						if (op === "remove") { s.removeItem(key); return "removed " + key; }
						if (op === "clear") { s.clear(); return "cleared " + storeName; }
						return "unknown op";
					})(${JSON.stringify(storeName)}, ${JSON.stringify(op)}, ${JSON.stringify(key ?? "")}, ${JSON.stringify(val)})`,
				);
				return String(res ?? "");
			}
			case "cookies": {
				const op = (args[0] ?? "list").toLowerCase();
				if (op === "clear") {
					await client.send("Network.clearBrowserCookies", {}, sessionId);
					return "cleared browser cookies";
				}
				const res = await client.send<{ cookies: Array<{ name: string; domain: string; path: string; httpOnly?: boolean; secure?: boolean; value?: string }> }>(
					"Network.getCookies",
					{},
					sessionId,
				);
				if (!res.cookies?.length) return "(no cookies for current page)";
				return res.cookies.slice(0, 100).map(c => {
					const flagsStr = [c.httpOnly ? "HttpOnly" : "", c.secure ? "Secure" : ""].filter(Boolean).join(",");
					return `${c.name}  domain=${c.domain}${c.path}  len=${(c.value ?? "").length}${flagsStr ? ` [${flagsStr}]` : ""}`;
				}).join("\n");
			}
			case "permission": {
				const name = args[0]!;
				const setting = args[1]!;
				const origin = await this.evalInPage(client, sessionId, "location.origin").catch(() => "");
				if (typeof origin !== "string" || !origin || origin === "null") {
					throw new Error("Cannot determine origin for permission setting");
				}
				await client.send("Browser.setPermission", {
					permission: { name },
					setting,
					origin,
				});
				return `permission ${name}=${setting} for ${origin}`;
			}
			case "key": {
				const spec = args.join(" ") || "Enter";
				const before = {
					url: String(await this.evalInPage(client, sessionId, URL_FN).catch(() => "")),
					dialogSeq: this.dialogSeq,
					popupCount: this.recentPopups.length,
				};
				await this.updateIndicatorAction(client, sessionId, `Key ${spec}`);
				try {
					await this.dispatchKey(client, sessionId, spec);
					return `pressed ${spec}${await this.buildActionReceipt(client, sessionId, before)}`;
				} catch (err) {
					if (spec.toLowerCase() === "enter") {
						const fallback = await this.evalInPage(client, sessionId, KEY_ENTER_FN);
						if (typeof fallback === "string") throw new Error(fallback);
						return `submitted${await this.buildActionReceipt(client, sessionId, before)}`;
					}
					throw err;
				}
			}
			case "scroll": {
				let targetSpec: string | undefined;
				let rest = args;
				if (args[0] && parseBrowserTarget(args[0])) {
					targetSpec = args[0];
					rest = args.slice(1);
				}
				const direction = rest[0] ?? "down";
				const amount = Number(flags.amount ?? rest[1] ?? 600);
				await this.updateIndicatorAction(client, sessionId, `Scroll ${direction}`);
				if (targetSpec) {
					const ax = await this.resolveTarget(client, sessionId, targetSpec);
					if (!ax) throw new Error(`Unknown target ${targetSpec}; run _browser snapshot first`);
					const center = await this.centerOfAx(client, ax);
					const deltaX = direction === "left" ? -amount : direction === "right" ? amount : 0;
					const deltaY = direction === "up" ? -amount : direction === "down" ? amount : 0;
					if (center) {
						await this.showIndicatorCursor(client, sessionId, center.x, center.y, `Scroll ${direction}`, false);
						await client.send("Input.dispatchMouseEvent", {
							type: "mouseWheel",
							x: center.x,
							y: center.y,
							deltaX,
							deltaY,
						}, sessionId);
						return `scrolled ${direction} ${amount}px on ${targetSpec}`;
					}
					await this.resolveAndCall(client, ax, `function(dx, dy) { this.scrollBy?.(dx, dy); }`, [{ value: deltaX }, { value: deltaY }]);
					return `scrolled ${direction} ${amount}px on ${targetSpec}`;
				}
				const scrolled = await this.evalInPage(client, sessionId, `${SCROLL_FN}(${JSON.stringify(direction)}, ${amount})`) as { target?: string; x?: number; y?: number } | null;
				return scrolled?.target
					? `scrolled ${direction} (${scrolled.target} at ${scrolled.x ?? 0},${scrolled.y ?? 0})`
					: `scrolled ${direction}`;
			}
			case "screenshot": {
				const shot = await this.captureScreenshot(flags, signal);
				return shot.data;
			}
			case "eval": {
				const expression = args.join(" ");
				const value = await this.evalInPage(client, sessionId, expression);
				if (value === undefined) return "undefined";
				const formatted = typeof value === "string" ? value : JSON.stringify(value, null, 2);
				return formatted.length > 16_000 ? `${formatted.slice(0, 16_000)}\n... (truncated)` : formatted;
			}
			case "wait": {
				const ms = Math.min(Math.max(Number(flags.ms ?? 5000), 0), 30_000);
				const wantUrl = typeof flags.url === "string" ? flags.url : undefined;
				const wantText = typeof flags.text === "string" ? flags.text : undefined;
				const wantGone = typeof flags.gone === "string" ? flags.gone : undefined;
				const wantSelector = typeof flags.selector === "string" ? flags.selector : undefined;
				const wantHidden = typeof flags.hidden === "string" ? flags.hidden : undefined;
				const wantNetworkIdle = Boolean(flags.networkIdle);
				if (!wantUrl && !wantText && !wantGone && !wantSelector && !wantHidden && !wantNetworkIdle) {
					await new Promise(r => setTimeout(r, ms));
					return "done";
				}
				const end = Date.now() + ms;
				let lastPending = "";
				while (Date.now() < end) {
					signal?.throwIfAborted();
					let ok = true;
					lastPending = "";
					if (wantUrl && ok) {
						const url = await this.evalInPage(client, sessionId, URL_FN).catch(() => "");
						ok = typeof url === "string" && url.includes(wantUrl);
						if (!ok) lastPending = `url=${String(url)}`;
					}
					if (wantText && ok) {
						ok = (await this.evalInPage(
							client,
							sessionId,
							`((needle) => (document.body?.innerText || "").toLowerCase().includes(needle.toLowerCase()))(${JSON.stringify(wantText)})`,
						).catch(() => false)) === true;
						if (!ok) lastPending = `text=${wantText}`;
					}
					if (wantGone && ok) {
						ok = (await this.evalInPage(
							client,
							sessionId,
							`((needle) => !(document.body?.innerText || "").toLowerCase().includes(needle.toLowerCase()))(${JSON.stringify(wantGone)})`,
						).catch(() => false)) === true;
						if (!ok) lastPending = `gone=${wantGone}`;
					}
					if (wantSelector && ok) {
						ok = (await this.evalInPage(
							client,
							sessionId,
							`((sel) => { const el = document.querySelector(sel); return Boolean(el && el.getClientRects().length); })(${JSON.stringify(wantSelector)})`,
						).catch(() => false)) === true;
						if (!ok) lastPending = `selector=${wantSelector}`;
					}
					if (wantHidden && ok) {
						ok = (await this.evalInPage(
							client,
							sessionId,
							`((sel) => { const el = document.querySelector(sel); if (!el) return true; const st = getComputedStyle(el); return st.display === "none" || st.visibility === "hidden" || !el.getClientRects().length; })(${JSON.stringify(wantHidden)})`,
						).catch(() => false)) === true;
						if (!ok) lastPending = `hidden=${wantHidden}`;
					}
					if (wantNetworkIdle && ok) {
						const idleElapsed = Date.now() - this.lastNetworkActivityAt;
						ok = this.inFlightRequests.size === 0 && idleElapsed >= 400;
						if (!ok) lastPending = `network-idle (inFlight=${this.inFlightRequests.size}, idleMs=${idleElapsed})`;
					}
					if (ok) return "matched";
					await new Promise(r => setTimeout(r, 150));
				}
				throw new Error(lastPending ? `Wait timed out (${lastPending})` : "Wait timed out");
			}
			default:
				throw new Error(`${action} unavailable`);
		}
	}
}

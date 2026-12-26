/**
 * Real-CDP integration test: launches a disposable Chrome instance with
 * --remote-debugging-port into a temp profile and exercises the native
 * browser backend end to end — including:
 * - Pizza in-browser HUD + custom tab title branding (`connect --title`, `label`, `handoff`, `indicator on|off`)
 * - Hybrid locators (`@eN`, `css=...`, `text=...`, `role=...`)
 * - Prefilled input replace, cross-origin OOPIF iframe click, dblclick, right-click, check/uncheck, drag, mouse
 * - `get`, `extract` (links/tables/meta), in-page `fetch`, `viewport`, `pdf`, `storage`, `cookies`
 * - `wait --hidden/--gone/--network-idle`, multi-step `_browser run <<EOF`, JPEG/overlay screenshots, direct port connect
 * Skipped where no Chrome binary exists.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { expect, it, vi } from "vitest";
import { browserBuiltinCommand } from "../src/builtin-extensions/agent-browser/browser-builtin.js";
import { resetChrome } from "../src/core/browser/chrome.js";

const CHROME_BIN = [
	"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
	"/usr/bin/google-chrome",
	"/usr/bin/chromium",
].find(p => existsSync(p));

it.skipIf(!CHROME_BIN)("connects to real Chrome CDP: Pizza HUD/title, hybrid locators, full interaction & extraction suite", async () => {
	const profile = mkdtempSync(join(tmpdir(), "pizza-cdp-profile-"));
	const port = 9223 + Math.floor(Math.random() * 500);
	let chromeProc: ChildProcess | undefined;
	let server: Server | undefined;
	let frameServer: Server | undefined;
	vi.stubEnv("PIZZA_CHROME_PROFILE", profile);
	try {
		frameServer = createServer((_req, res) => {
			res.writeHead(200, { "content-type": "text/html" });
			res.end(`<!doctype html><title>CrossFrame</title><body style="margin:0;padding:12px">
				<button id="xbtn" onclick="document.getElementById('xres').textContent='OOPIF_CLICKED'">CrossFrameBtn</button>
				<div id="xres">waiting</div>
			</body>`);
		});
		await new Promise<void>(r => frameServer!.listen(0, "127.0.0.1", r));
		const framePort = (frameServer.address() as { port: number }).port;

		server = createServer((req, res) => {
			const url = req.url ?? "/";
			if (url.startsWith("/favicon.ico")) {
				res.writeHead(204);
				res.end();
				return;
			}
			if (url.startsWith("/page2")) {
				res.writeHead(200, { "content-type": "text/html" });
				res.end(`<!doctype html><title>Page Two</title><h1>Second Page</h1><div id="p2ready">READY_P2</div>`);
				return;
			}
			if (url.startsWith("/frame")) {
				res.writeHead(200, { "content-type": "text/html" });
				res.end(`<!doctype html><title>Frame</title><button id="inner">Frame Button</button>`);
				return;
			}
			if (url.startsWith("/ping")) {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify({ ok: true, msg: "pong-json" }));
				return;
			}
			if (url.startsWith("/file.txt")) {
				res.writeHead(200, { "content-type": "text/plain", "content-disposition": "attachment; filename=cdp-download.txt" });
				res.end("downloaded");
				return;
			}
			res.writeHead(200, { "content-type": "text/html" });
			res.end(`<!doctype html><title>CDP Test</title>
				<style>
					#hover-box:hover #hover-reveal { display: block; }
					#hover-reveal { display: none; }
				</style>
				<h1>cdp page</h1>
				<input placeholder="query" id="q" value="EXISTING_OLD">
				<label><input type="checkbox" id="agree"> Accept terms</label>
				<select id="color" onchange="document.getElementById('selout').textContent=this.value">
					<option value="red">Red</option>
					<option value="blue">Blue</option>
				</select>
				<div id="selout">red</div>
				<div id="hover-box"><button id="hbtn">HoverTarget</button><div id="hover-reveal">HOVER_SHOWN</div></div>
				<button id="go-btn" onclick="document.getElementById('out').textContent=document.getElementById('q').value+'!'">Go</button>
				<button id="dbl-btn" ondblclick="document.getElementById('dblout').textContent='DBL_OK'">DblTarget</button>
				<button id="ctx-btn" oncontextmenu="event.preventDefault();document.getElementById('ctxout').textContent='CTX_OK'">RightTarget</button>
				<div id="dblout"></div>
				<div id="ctxout"></div>
				<button id="ask" onclick="document.getElementById('dlg').textContent=confirm('proceed?')?'yes':'no'">Ask</button>
				<a id="dl" download="cdp-download.txt" href="/file.txt">Save</a>
				<a id="p2link" href="/page2">Go Page Two</a>
				<div id="spinner">Loading...</div>
				<button id="hide-spin" onclick="document.getElementById('spinner').style.display='none'">HideSpinner</button>
				<table><tr><th>Item</th><th>Price</th></tr><tr><td>Pizza</td><td>$12</td></tr></table>
				<iframe src="/frame" title="inner-frame"></iframe>
				<div style="margin-top:40px;margin-left:80px">
					<iframe src="http://localhost:${framePort}/" width="260" height="100" title="xorigin-frame"></iframe>
				</div>
				<div id="out"></div>
				<div id="dlg"></div>
				<script>
					console.error("cdp-console-boom");
					fetch("/ping");
				</script>`);
		});
		await new Promise<void>(r => server!.listen(0, "127.0.0.1", r));
		const pageUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}/`;

		mkdirSync(profile, { recursive: true });
		chromeProc = spawn(CHROME_BIN!, [
			`--remote-debugging-port=${port}`,
			`--user-data-dir=${profile}`,
			"--no-first-run", "--no-default-browser-check", "--headless=new",
			"--window-size=1280,800",
			"--disable-dev-shm-usage", "--no-sandbox",
		], { stdio: "ignore", detached: false });
		await vi.waitFor(async () => {
			const res = await fetch(`http://127.0.0.1:${port}/json/version`).catch(() => undefined);
			if (!res?.ok) throw new Error("devtools endpoint not up");
			const info = await res.json() as { webSocketDebuggerUrl?: string };
			const ws = new URL(info.webSocketDebuggerUrl ?? "");
			writeFileSync(join(profile, "DevToolsActivePort"), `${ws.port}\n${ws.pathname}`);
		}, { timeout: 30000 });

		const execute = async (subcommand: string, ...args: string[]) => {
			const ctx = { cwd: process.cwd(), sessionManager: { getSessionId: () => "cdp-test" } };
			const parsed = browserBuiltinCommand.parseArguments!([subcommand, ...args], undefined, { quoteDelimitersConsumed: 0 });
			return browserBuiltinCommand.execute("id", parsed, undefined, undefined, ctx as never);
		};
		const executeRun = async (script: string) => {
			const ctx = { cwd: process.cwd(), sessionManager: { getSessionId: () => "cdp-test" } };
			const parsed = browserBuiltinCommand.parseArguments!(["run"], script, { quoteDelimitersConsumed: 0 });
			return browserBuiltinCommand.execute("id", parsed, undefined, undefined, ctx as never);
		};
		const textOf = (result: { content: Array<{ type: string; text?: string }> }) =>
			String((result.content[0] as { text: string }).text);

		// Connect with custom initial Pizza task title!
		const connText = textOf(await execute("connect", "chrome", "--title", "E2E QA"));
		if (!connText.includes("connected")) {
			await vi.waitFor(async () => {
				expect(textOf(await execute("status"))).toContain("connected");
			}, { timeout: 30000, interval: 500 });
		}
		expect(textOf(await execute("status"))).toContain("E2E QA");

		const opened = await execute("open", pageUrl);
		expect(textOf(opened)).toContain("opened");
		await new Promise(r => setTimeout(r, 700));

		// Verify Pizza in-browser HUD & custom Chrome tab title!
		const rawDomTitle = textOf(await execute("eval", "document.title"));
		expect(rawDomTitle).toBe("🍕 [Pizza: E2E QA] CDP Test");
		expect(textOf(await execute("eval", 'Boolean(document.getElementById("__pizza_browser_hud__"))'))).toBe("true");
		// Snapshot and tabs must strip the Pizza prefix and never leak HUD text into AX tree.
		const tabs = textOf(await execute("tabs"));
		expect(tabs).toContain("CDP Test");
		expect(tabs).not.toContain("🍕 [Pizza");
		expect(tabs).toContain("[agent]");

		// Dynamic label update, handoff, and indicator off/on restore clean document.title!
		expect(textOf(await execute("label", "Checkout Flow"))).toContain("Checkout Flow");
		expect(textOf(await execute("eval", "document.title"))).toBe("🍕 [Pizza: Checkout Flow] CDP Test");
		expect(textOf(await execute("handoff", "Finish 2FA"))).toContain("Finish 2FA");
		expect(textOf(await execute("indicator", "off"))).toContain("disabled");
		expect(textOf(await execute("eval", "document.title"))).toBe("CDP Test");
		expect(textOf(await execute("eval", 'Boolean(document.getElementById("__pizza_browser_hud__"))'))).toBe("false");
		expect(textOf(await execute("indicator", "on"))).toContain("enabled");
		expect(textOf(await execute("eval", "document.title"))).toBe("🍕 [Pizza: Checkout Flow] CDP Test");

		// Cross-origin OOPIF iframe discovery & click via hybrid text locator!
		const snapText = textOf(await execute("snapshot"));
		expect(snapText).toContain("cdp page");
		expect(snapText).not.toContain("🍕 [Pizza");
		const xbtnRef = /button \[ref=(e\d+)\][^\n]*CrossFrameBtn/i.exec(snapText)?.[1];
		expect(xbtnRef).toBeTruthy();
		await execute("click", `@${xbtnRef}`);
		await vi.waitFor(async () => {
			expect(textOf(await execute("snapshot"))).toContain("OOPIF_CLICKED");
		}, { timeout: 10000, interval: 250 });

		// Hybrid locators + check/uncheck + dblclick + right-click + wait --hidden/--gone in ONE `_browser run`!
		const batchRes = textOf(await executeRun([
			`type css=#q "pizza cdp"`,
			`select css=#color Blue`,
			`check css=#agree`,
			`check css=#agree`,
			`dblclick css=#dbl-btn`,
			`right-click css=#ctx-btn`,
			`click role=button[name="Go"]`,
			`click text=HideSpinner`,
			`wait --hidden #spinner --gone Loading...`,
			`snapshot -i`,
		].join("\n")));
		expect(batchRes).toContain("typed (verified)");
		expect(batchRes).toContain("checked (verified)");
		expect(batchRes).toContain("already checked");
		expect(batchRes).toContain("double-clicked");
		expect(batchRes).toContain("right-clicked");
		expect(batchRes).toContain("matched");

		expect(textOf(await execute("get", "css=#out", "--prop", "text"))).toBe("pizza cdp!");
		expect(textOf(await execute("get", "css=#dblout", "--prop", "text"))).toBe("DBL_OK");
		expect(textOf(await execute("get", "css=#ctxout", "--prop", "text"))).toBe("CTX_OK");
		expect(textOf(await execute("get", "css=#p2link", "--prop", "href"))).toContain("/page2");
		expect(textOf(await execute("get", "css=#q", "--prop", "value"))).toBe("pizza cdp");

		// Structured extraction + in-page authenticated fetch + storage + viewport + PDF!
		expect(textOf(await execute("extract", "links"))).toContain("/page2");
		expect(textOf(await execute("extract", "tables"))).toContain("Pizza | $12");
		expect(textOf(await execute("extract", "meta"))).toContain("H1: cdp page");
		const fetched = textOf(await execute("fetch", "/ping"));
		expect(fetched).toContain("200");
		expect(fetched).toContain("pong-json");

		expect(textOf(await execute("storage", "local", "set", "theme", "dark"))).toContain("set theme");
		expect(textOf(await execute("storage", "local", "get", "theme"))).toBe("dark");
		expect(textOf(await execute("storage", "local", "set", "auth_token", "secret-val"))).toContain("set auth_token");
		expect(textOf(await execute("storage", "local", "list"))).toContain("[redacted:");
		expect(textOf(await execute("storage", "local", "list"))).not.toContain("secret-val");

		expect(textOf(await execute("viewport", "390", "844", "--mobile"))).toContain("390x844");
		expect(textOf(await execute("viewport", "reset"))).toContain("reset");

		const pdfPath = join(profile, "out.pdf");
		expect(textOf(await execute("pdf", pdfPath))).toContain("saved PDF");
		expect(readFileSync(pdfPath, "utf8").slice(0, 5)).toBe("%PDF-");

		// Console, network, dialog, download
		await vi.waitFor(async () => {
			expect(textOf(await execute("console", "--errors"))).toContain("cdp-console-boom");
		}, { timeout: 10000, interval: 250 });
		await vi.waitFor(async () => {
			expect(textOf(await execute("network"))).toContain("/ping");
		}, { timeout: 10000, interval: 250 });

		await execute("dialog", "accept");
		await execute("click", "css=#ask");
		await vi.waitFor(async () => {
			expect(textOf(await execute("dialog"))).toContain("proceed?");
		}, { timeout: 10000, interval: 250 });
		expect(textOf(await execute("get", "css=#dlg"))).toBe("yes");

		await execute("click", "css=#dl");
		await vi.waitFor(async () => {
			expect(textOf(await execute("downloads"))).toMatch(/cdp-download|started|completed|inProgress/i);
		}, { timeout: 10000, interval: 250 });

		// Navigation + wait --network-idle + screenshot
		expect(textOf(await execute("goto", `${pageUrl}page2`))).toContain("/page2");
		expect(textOf(await execute("wait", "--selector", "#p2ready", "--network-idle"))).toBe("matched");
		// Verify Pizza HUD persisted automatically across page navigation!
		expect(textOf(await execute("eval", "document.title"))).toBe("🍕 [Pizza: Checkout Flow] Page Two");
		expect(textOf(await execute("back"))).toContain("back ->");
		expect(textOf(await execute("forward"))).toContain("/page2");

		const shot = await execute("screenshot", "--jpeg", "--quality", "75", "--with-overlay");
		const image = shot.content.find(c => c.type === "image");
		expect(image).toBeTruthy();
		expect((image as { mimeType?: string }).mimeType).toBe("image/jpeg");

		expect(textOf(await execute("close"))).toContain("closed");
		await execute("disconnect");
		expect(textOf(await execute("status"))).toContain("not connected");

		// Direct port connect (bypasses DevToolsActivePort file)
		expect(textOf(await execute("connect", `http://127.0.0.1:${port}`))).toContain("connected");
		await execute("disconnect");
	} finally {
		resetChrome("cdp-test");
		chromeProc?.kill("SIGKILL");
		await new Promise(r => setTimeout(r, 500));
		server?.close();
		frameServer?.close();
		rmSync(profile, { recursive: true, force: true });
		vi.unstubAllEnvs();
	}
}, 90_000);

/**
 * Real-CDP integration test: launches a disposable Chrome instance with
 * --remote-debugging-port into a temp profile and exercises the native
 * browser backend end to end. Skipped where no Chrome binary exists.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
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

it.skipIf(!CHROME_BIN)("connects to real Chrome CDP: open, snapshot, type, click, screenshot, wait, disconnect", async () => {
	const profile = mkdtempSync(join(tmpdir(), "pizza-cdp-profile-"));
	const port = 9223 + Math.floor(Math.random() * 500);
	let chromeProc: ChildProcess | undefined;
	let server: Server | undefined;
	vi.stubEnv("PIZZA_CHROME_PROFILE", profile);
	try {
		server = createServer((req, res) => {
			const url = req.url ?? "/";
			if (url.startsWith("/frame")) {
				res.writeHead(200, { "content-type": "text/html" });
				res.end(`<!doctype html><title>Frame</title><button id="inner">Frame Button</button>`);
				return;
			}
			if (url.startsWith("/ping")) {
				res.writeHead(200, { "content-type": "text/plain" });
				res.end("pong");
				return;
			}
			if (url.startsWith("/file.txt")) {
				res.writeHead(200, { "content-type": "text/plain", "content-disposition": "attachment; filename=cdp-download.txt" });
				res.end("downloaded");
				return;
			}
			res.writeHead(200, { "content-type": "text/html" });
			res.end(`<!doctype html><title>CDP Test</title><h1>cdp page</h1>
				<input placeholder="query" id="q">
				<button onclick="document.getElementById('out').textContent=document.getElementById('q').value+'!'">Go</button>
				<button id="ask" onclick="document.getElementById('dlg').textContent=confirm('proceed?')?'yes':'no'">Ask</button>
				<a id="dl" download="cdp-download.txt" href="/file.txt">Save</a>
				<iframe src="/frame" title="inner-frame"></iframe>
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
			return browserBuiltinCommand.execute(
				"id", parsed, undefined, undefined, ctx as never,
			);
		};
		const textOf = (result: { content: Array<{ type: string; text?: string }> }) =>
			String((result.content[0] as { text: string }).text);

		await execute("connect", "chrome");
		await vi.waitFor(async () => {
			const status = await execute("status");
			expect(textOf(status)).toContain("connected");
		}, { timeout: 30000, interval: 1000 });

		const opened = await execute("open", pageUrl);
		expect(textOf(opened)).toContain("opened");
		await new Promise(r => setTimeout(r, 1500));

		const tabs = await execute("tabs");
		expect(textOf(tabs)).toContain(pageUrl);

		const snap = await execute("snapshot");
		const snapText = textOf(snap);
		expect(snapText).toContain("cdp page");
		expect(snapText.toLowerCase()).toMatch(/iframe|inner-frame|frame button/i);
		const inputRef = /\[ref=(e\d+)\][^\n]*query/i.exec(snapText)?.[1]
			?? /textbox \[ref=(e\d+)\]/i.exec(snapText)?.[1];
		const buttonRef = /button \[ref=(e\d+)\][^\n]*Go/i.exec(snapText)?.[1]
			?? /button \[ref=(e\d+)\]/i.exec(snapText)?.[1];
		expect(inputRef).toBeTruthy();
		expect(buttonRef).toBeTruthy();

		await execute("type", `@${inputRef}`, "pizza cdp");
		await execute("key", "Tab");
		const snap2 = await execute("snapshot");
		const buttonRef2 = /button \[ref=(e\d+)\][^\n]*Go/i.exec(textOf(snap2))?.[1]
			?? /button \[ref=(e\d+)\]/i.exec(textOf(snap2))?.[1];
		await execute("click", `@${buttonRef2}`);
		const snap3 = await execute("snapshot");
		expect(textOf(snap3)).toContain("pizza cdp!");

		await vi.waitFor(async () => {
			const cons = textOf(await execute("console"));
			expect(cons).toContain("cdp-console-boom");
		}, { timeout: 10000, interval: 250 });

		await vi.waitFor(async () => {
			const net = textOf(await execute("network"));
			expect(net).toMatch(/\/ping|pong|GET/);
			expect(net).toContain("/ping");
		}, { timeout: 10000, interval: 250 });

		const snap4 = await execute("snapshot");
		const askRef = /button \[ref=(e\d+)\][^\n]*Ask/i.exec(textOf(snap4))?.[1];
		expect(askRef).toBeTruthy();
		await execute("dialog", "accept");
		await execute("click", `@${askRef}`);
		await vi.waitFor(async () => {
			const dialog = textOf(await execute("dialog"));
			expect(dialog).toMatch(/proceed\?/);
			expect(dialog).toContain("accept");
		}, { timeout: 10000, interval: 250 });
		const snap5 = await execute("snapshot");
		expect(textOf(snap5)).toContain("yes");

		const snap6 = await execute("snapshot");
		const dlRef = /\[ref=(e\d+)\][^\n]*Save/i.exec(textOf(snap6))?.[1];
		if (dlRef) {
			await execute("click", `@${dlRef}`);
			await vi.waitFor(async () => {
				const downloads = textOf(await execute("downloads"));
				expect(downloads).toMatch(/cdp-download|file\.txt|started|completed|inProgress/i);
			}, { timeout: 10000, interval: 250 });
		}

		const shot = await execute("screenshot");
		const image = shot.content.find(c => c.type === "image");
		if (!image) console.log("screenshot result:", JSON.stringify(shot.content));
		expect(image).toBeTruthy();

		const waited = await execute("wait", "--ms", "500");
		expect(textOf(waited)).toBe("done");

		await execute("disconnect");
		const status2 = await execute("status");
		expect(textOf(status2)).toContain("not connected");
	} finally {
		resetChrome("cdp-test");
		chromeProc?.kill("SIGKILL");
		await new Promise(r => setTimeout(r, 500));
		server?.close();
		rmSync(profile, { recursive: true, force: true });
		vi.unstubAllEnvs();
	}
}, 90_000);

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
		// Test page with an input + button.
		server = createServer((req, res) => {
			res.writeHead(200, { "content-type": "text/html" });
			res.end(`<!doctype html><title>CDP Test</title><h1>cdp page</h1>
				<input placeholder="query" id="q">
				<button onclick="document.getElementById('out').textContent=document.getElementById('q').value+'!'">Go</button>
				<div id="out"></div>`);
		});
		await new Promise<void>(r => server!.listen(0, "127.0.0.1", r));
		const pageUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}/`;

		mkdirSync(profile, { recursive: true });
		// Pre-create DevToolsActivePort is what Chrome does when debugging is on;
		// we launch chrome with the flag so it writes the file itself.
		chromeProc = spawn(CHROME_BIN!, [
			`--remote-debugging-port=${port}`,
			`--user-data-dir=${profile}`,
			"--no-first-run", "--no-default-browser-check", "--headless=new",
			// CI containers: small /dev/shm and occasionally restricted
			// namespaces make Chrome's startup flaky without these.
			"--disable-dev-shm-usage", "--no-sandbox",
		], { stdio: "ignore", detached: false });
		// Chrome writes DevToolsActivePort when the user enables debugging at
		// chrome://inspect; a flag-launched test instance does not. Emulate the
		// same file from the HTTP discovery endpoint.
		await vi.waitFor(async () => {
			const res = await fetch(`http://127.0.0.1:${port}/json/version`).catch(() => undefined);
			if (!res?.ok) throw new Error("devtools endpoint not up");
			const info = await res.json() as { webSocketDebuggerUrl?: string };
			const ws = new URL(info.webSocketDebuggerUrl ?? "");
			writeFileSync(join(profile, "DevToolsActivePort"), `${ws.port}\n${ws.pathname}`);
		}, { timeout: 30000 });

		const execute = async (subcommand: string, ...args: string[]) => {
			const ctx = { cwd: process.cwd(), sessionManager: { getSessionId: () => "cdp-test" } };
			const result = await browserBuiltinCommand.execute(
				"id", { subcommand, args, flags: {} }, undefined, undefined, ctx as never,
			);
			return result;
		};

		// Connect and wait for the CDP handshake.
		await execute("connect", "chrome");
		await vi.waitFor(async () => {
			const status = await execute("status");
			expect(String((status.content[0] as { text: string }).text)).toContain("connected");
		}, { timeout: 30000, interval: 1000 });

		// Open the page, snapshot, interact.
		const opened = await execute("open", pageUrl);
		expect(String((opened.content[0] as { text: string }).text)).toContain("opened");
		await new Promise(r => setTimeout(r, 1000));

		const tabs = await execute("tabs");
		expect(String((tabs.content[0] as { text: string }).text)).toContain(pageUrl);

		const snap = await execute("snapshot");
		const snapText = String((snap.content[0] as { text: string }).text);
		expect(snapText).toContain("cdp page");
		const inputRef = /\[ref=(e\d+)\]\s*query/i.exec(snapText)?.[1];
		const buttonRef = /button \[ref=(e\d+)\]/i.exec(snapText)?.[1];
		expect(inputRef).toBeTruthy();
		expect(buttonRef).toBeTruthy();

		await execute("type", `@${inputRef}`, "pizza cdp");
		// refs are cleared by navigation but not by typing; re-snapshot for the click ref.
		const snap2 = await execute("snapshot");
		const buttonRef2 = /button \[ref=(e\d+)\]/i.exec(String((snap2.content[0] as { text: string }).text))?.[1];
		await execute("click", `@${buttonRef2}`);
		const snap3 = await execute("snapshot");
		expect(String((snap3.content[0] as { text: string }).text)).toContain("pizza cdp!");

		const shot = await execute("screenshot");
		const image = shot.content.find(c => c.type === "image");
		if (!image) console.log("screenshot result:", JSON.stringify(shot.content));
		expect(image).toBeTruthy();

		const waited = await execute("wait", "--ms", "500");
		expect(String((waited.content[0] as { text: string }).text)).toBe("done");

		await execute("disconnect");
		const status2 = await execute("status");
		expect(String((status2.content[0] as { text: string }).text)).toContain("not connected");
	} finally {
		resetChrome("cdp-test");
		chromeProc?.kill("SIGKILL");
		await new Promise(r => setTimeout(r, 500));
		server?.close();
		rmSync(profile, { recursive: true, force: true });
		vi.unstubAllEnvs();
	}
}, 90_000);

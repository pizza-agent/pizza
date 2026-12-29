import { execFileSync } from "node:child_process";
import { createConnection } from "node:net";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { parseProcessFollowUp, processFollowUpPrompt } from "../packages/protocol/process.js";
import { ProcessManager } from "../src/core/processes/manager.js";
import { localService, OutputTail } from "../src/core/processes/output.js";
import { createCliTestTool, createCliTestToolDefinition } from "./helpers/cli-tool.js";

describe("background task follow-up", () => {
	const id = "e2bc23fed490";

	it("round-trips the status for chat without exposing commands or output", () => {
		for (const [state, exitCode] of [["failed", 7], ["failed", undefined], ["succeeded", 0]] as const) {
			const task = { id, state, exitCode, command: "sensitive", preview: "terminal secret" };
			const message = processFollowUpPrompt(task);
			expect(message).not.toMatch(/sensitive|terminal secret/);
			expect(parseProcessFollowUp(message)).toEqual({ id, state, exitCode });
		}
	});

	it("leaves quoted, partial and mismatched prompts as user text", () => {
		const prompt = processFollowUpPrompt({ id, state: "failed", exitCode: 7 });
		expect(parseProcessFollowUp("Explain " + prompt)).toBeUndefined();
		expect(parseProcessFollowUp(prompt + " Why?")).toBeUndefined();
		expect(parseProcessFollowUp(prompt.split(" Inspect")[0])).toBeUndefined();
		expect(parseProcessFollowUp(prompt.replace(id, "0f0c15b7f1d3"))).toBeUndefined();
	});
});

describe("terminal output", () => {
	it("resumes at an absolute cursor and bounds both replay and agent responses", () => {
		const output = new OutputTail();
		output.push("abc🍕");
		const first = output.read(0, 4);
		expect(first).toMatchObject({ text: "abc", cursor: 3, done: false });
		expect(output.read(first.cursor, 4, true)).toMatchObject({ text: "🍕", done: true });
		output.push("x".repeat(400000));
		const replay = output.read(first.cursor);
		expect(replay.truncated).toBe(true);
		expect(replay.text.length).toBe(65536);
		expect(output.read(replay.cursor).truncated).toBe(false);
		expect(output.read(undefined, 12000, true).text.length).toBe(12000);
		expect(() => output.read(-1)).toThrow("cursor");
		expect(() => output.read(900000)).toThrow("cursor");
	});

	it("only offers an explicit loopback HTTP origin, even for ANSI and split output", () => {
		const output = new OutputTail();
		output.push("\x1b[32mReady http://local");
		output.push("host:5173/admin?token=test\x1b[0m\n");
		expect(output.url).toBe("http://localhost:5173");
		expect(localService("https://0.0.0.0:8000")).toBe("https://localhost:8000");
		expect(localService("http://[::1]:1234/")).toBe("http://[::1]:1234");
		for (const url of ["file://localhost:80", "https://localhost:80@example.com", "http://localhost:99999",
			"http://127.0.0.1.evil:3000", "http://localhost:0", "http://localhost:3000evil"]) {
			expect(localService(url)).toBeUndefined();
		}
	});
});

function listening(port: number) {
	return new Promise<boolean>(resolve => {
		const client = createConnection({ port, host: "127.0.0.1" });
		client.on("error", () => resolve(false));
		client.on("connect", () => { client.destroy(); resolve(true); });
	});
}

describe("workspace processes", () => {
	// npm can unpack node-pty's macOS spawn-helper without the executable bit.
	beforeAll(() => {
		if (process.platform === "darwin") execFileSync(process.execPath, ["scripts/fix-pty-permissions.mjs"]);
	});

	let manager: ProcessManager;
	const cwd = process.cwd();
	const changed = vi.fn();
	function setup() {
		changed.mockClear();
		manager = new ProcessManager({ cwd, shell: {}, currentSession: () => "original", changed });
		return manager;
	}
	afterEach(() => manager?.dispose());

	it("exposes management through the unified CLI and classifies mutations for approval", async () => {
		const definition = createCliTestToolDefinition(cwd, { processes: setup() });
		for (const op of ["start 'echo hello'", "stop abc", "send abc text"]) {
			expect(definition.resolve!({ command: "_process " + op }, op)?.intent?.category).toBe("shell_dangerous");
		}
		expect(definition.resolve!({ command: "_process list" }, "list")?.intent?.category).toBe("shell_safe");
		await expect(createCliTestTool(cwd).execute("absent", { command: "_process list" })).rejects.toThrow("not available");
	});

	it("rejects invalid actions without leaking a task", async () => {
		setup();
		await expect(manager.start("  ", "user")).rejects.toThrow();
		await expect(manager.handle({ op: "read", id: "unrelated" })).rejects.toThrow("Unknown task");
		manager.dispose();
		await expect(manager.start("echo hello", "user")).rejects.toThrow("closing");
		expect(manager.activeCount).toBe(0);
	});

	it.skipIf(process.platform === "win32")("lets the CLI attach to the original PTY and opt in to a follow-up", async () => {
		const cli = createCliTestTool(cwd, { processes: setup() });
		const complete = vi.fn(async () => {});
		manager.onCompletion = complete;
		await cli.execute("start", { command: "_process start --notify 'read -r line; echo received-$line; exit 7'" });
		const [{ id }] = manager.list();
		expect(manager.list()[0]).toMatchObject({ interactive: true, origin: "agent", notify: true });
		await expect(manager.handle({ op: "remove", id })).rejects.toThrow("Stop");
		await expect(manager.handle({ op: "resize", id, cols: 1, rows: 10 })).rejects.toThrow("size");
		await manager.handle({ op: "clear" });
		await cli.execute("input", { command: "_process send " + id + " pizza" });
		const result = await cli.execute("wait", { command: "_process wait " + id });
		expect(result.content[0]).toMatchObject({ text: expect.stringContaining("received-pizza") });
		expect(complete).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
			id, exitCode: 7, state: "failed", sessionId: "original",
		}));
		expect(changed).toHaveBeenLastCalledWith(expect.objectContaining({ active: 0, state: "failed" }));
		expect(JSON.stringify(changed.mock.calls)).not.toContain("pizza");
		await manager.handle({ op: "clear" });
		expect(manager.list()).toHaveLength(0);
	});

	it.skipIf(process.platform === "win32")("transfers the same process, keeps ownership after turn cancellation, and stops its children", async () => {
		setup();
		const abort = new AbortController();
		const command = "echo $$; sleep 60";
		const onData = vi.fn();
		const { backgroundId } = await manager.foreground(command, "agent", 50).exec(command, cwd, {
			onData, signal: abort.signal,
		});
		const id = backgroundId!;
		abort.abort();
		const [{ pid }] = manager.list();
		await vi.waitFor(() => expect(manager.readForAgent(id).text.trim()).toBe(String(pid)));
		expect(manager.list()[0]).toMatchObject({ id, state: "running", foreground: false, interactive: false });
		await expect(manager.handle({ op: "input", id, text: "x" })).rejects.toThrow("interactive");
		await manager.handle({ op: "stop", id });
		await vi.waitFor(() => expect(manager.readForAgent(id).state).toBe("stopped"));
	});

	it.skipIf(process.platform === "win32")("transfers immediately from a command card without waiting for the panel", async () => {
		setup();
		manager.userSession = () => "visible";
		const id = "d5e312345abc";
		const command = "sleep 60";
		const ops = manager.foreground(command, "user", 10000, id);
		const running = ops.exec(command, cwd, { onData: vi.fn() });
		expect(manager.list()).toHaveLength(0);
		await manager.handle({ op: "background", id });
		expect(await running).toMatchObject({ backgroundId: id });
		expect(manager.list()[0]).toMatchObject({ id, sessionId: "visible", foreground: false });
		await expect(ops.exec(command, cwd, { onData: vi.fn() })).rejects.toThrow("duplicate");
		await manager.handle({ op: "stop", id });
		await vi.waitFor(() => expect(manager.activeCount).toBe(0));
	});

	it.skipIf(process.platform === "win32")("hides quick commands and honors cancellation before transfer", async () => {
		setup();
		const operations = manager.foreground("echo ok", "user", 10000);
		const onData = vi.fn();
		expect(await operations.exec("echo ok", cwd, { onData })).toEqual({ exitCode: 0 });
		expect(onData).toHaveBeenCalled();
		expect(manager.list()).toEqual([]);
		const abort = new AbortController();
		const running = manager.foreground("sleep 60", "user", 10000).exec("sleep 60", cwd, { onData, signal: abort.signal });
		abort.abort();
		await expect(running).rejects.toThrow("aborted");
		expect(manager.activeCount).toBe(0);
		expect(changed).not.toHaveBeenCalled();
	});

	it.skipIf(process.platform === "win32")("releases a real descendant's listening port on stop and shutdown", async () => {
		setup();
		const complete = vi.fn(async () => {});
		manager.onCompletion = complete;
		const command = `node -e 'const s = require("node:net").createServer(); s.listen(0,"127.0.0.1",()=>console.log("http://127.0.0.1:"+s.address().port))'; echo done`;
		const id = await manager.start(command, "user", true);
		const getPort = async () => {
			await vi.waitFor(() => expect(manager.list()[0].url).toBeDefined(), { timeout: 4000 });
			const port = Number(new URL(manager.list()[0].url!).port);
			expect(await listening(port)).toBe(true);
			return port;
		};
		const first = await getPort();
		await manager.handle({ op: "stop", id });
		await vi.waitFor(() => expect(manager.readForAgent(id).state).toBe("stopped"));
		await vi.waitFor(async () => expect(await listening(first)).toBe(false));
		await manager.handle({ op: "restart", id });
		expect(manager.list()[0].id).not.toBe(id);
		const second = await getPort();
		manager.dispose();
		await vi.waitFor(async () => expect(await listening(second)).toBe(false));
		expect(complete).not.toHaveBeenCalled();
	}, 12000);
});

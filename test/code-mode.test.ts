import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Type } from "@sinclair/typebox";
import { describe, expect, it, vi } from "vitest";
import { AgentToolAdapter } from "../src/core/intent/tool-adapter.js";
import { createCodeCommand } from "../src/core/tools/code.js";
import type { ExtensionContext } from "../src/core/extensions/types.js";
import { createSessionFacade } from "../src/core/session/session-facade-factory.js";
import { getTextOutput } from "../src/core/tools/render-utils.js";
import { createCliToolDefinition } from "../src/core/tools/cli.js";
import { CommandRegistry } from "../src/core/tools/command-registry.js";

function setup() {
	const callTool = vi.fn(async (_id: string, args: Record<string, unknown>, _signal?: AbortSignal) => ({
		content: [{ type: "text" as const, text: JSON.stringify({ value: args.value }) }],
	}));
	const echo = new AgentToolAdapter({
		name: "echo", description: "Echo", parameters: Type.Object({ value: Type.Unknown() }),
		execute: callTool,
	});
	const appendEntry = vi.fn();
	const checkToolCall = vi.fn(async (_event: { toolCallId: string }) => {});
	const getTool = vi.fn((name: string) => name === "echo" ? echo : undefined);
	const cmd = createCodeCommand({ appendEntry, getTool, requiresApproval: () => false });
	const cli = createCliToolDefinition(process.cwd(), { registry: new CommandRegistry({ builtins: [cmd] }) });
	const execute = (command: string, signal?: AbortSignal) => cli.execute(
		"test", { command }, signal, undefined, { checkToolCall } as unknown as ExtensionContext,
	);
	const run = (code: string, signal?: AbortSignal) => execute(`_code <<'JS'\n${code}\nJS`, signal);
	return { run, execute, cli, callTool, checkToolCall, appendEntry, getTool, echo };
}

describe("_code", () => {
	it("runs through the single CLI, applies the approval category and preserves JS quoting", async () => {
		const { run, execute, cli } = setup();
		expect(getTextOutput(await execute("_code -h"), false)).toContain("tools.cli");
		expect(cli.resolve!({ command: "_code 'return 1'" }, "test")).toMatchObject({
			intent: { category: "unknown" }, command: { name: "_code", params: { code: "return 1" } },
		});
		expect(getTextOutput(await execute("_code 'return 1'"), false)).toBe("1");
		expect(getTextOutput(await run('const x = "a | b"; return {x, n: 2 > 1}'), false)).toBe('{"x":"a | b","n":true}');
		await expect(execute("_code a b")).rejects.toThrow("one quoted");
	});

	it("isolates globals and has no ambient host APIs or module loader", async () => {
		const { run } = setup();
		expect(getTextOutput(await run('globalThis.shared = 123; return typeof process'), false)).toBe('"undefined"');
		expect(getTextOutput(await run('return [typeof shared, typeof require, typeof fetch, typeof Bun, typeof __request, typeof mcp]'), false))
			.toBe('["undefined","undefined","undefined","undefined","undefined","undefined"]');
		expect(await run('return await import("node:fs")')).toMatchObject({ isError: true });
	});

	it("validates tool names and inputs before dispatch", async () => {
		const { run, callTool } = setup();
		for (const body of ["missing()", "echo()", "echo([])", '["bad\\nname"]({value:1})']) {
			const expression = body.startsWith("[") ? body : "." + body;
			expect(await run("return await tools" + expression)).toMatchObject({ isError: true });
		}
		expect(callTool).not.toHaveBeenCalled();
	});

	it("rechecks authorization after an async hook and fails closed without the hook runner", async () => {
		const { run, cli, getTool, checkToolCall, callTool } = setup();
		const body = "return await tools.echo({value:1})";
		const missing = await cli.execute("missing", { command: `_code '${body}'` }, undefined, undefined, {} as ExtensionContext);
		expect(getTextOutput(missing, false)).toContain("Missing session tool policy gate");
		checkToolCall.mockImplementationOnce(async () => { getTool.mockReturnValue(undefined); });
		expect(getTextOutput(await run(body), false)).toContain("no longer active");
		expect(callTool).not.toHaveBeenCalled();
	});

	it("applies the policy gate to each invocation and supports catching tool errors", async () => {
		const { run, callTool, checkToolCall, echo } = setup();
		const discard = vi.spyOn(echo, "discardPreparedCall");
		checkToolCall.mockRejectedValueOnce(new Error("denied by hook"));
		const result = await run(`
			try { await tools.echo({value: 1}) }
			catch (err) { return tools["echo"]({value: err.message}) }
		`);
		expect(getTextOutput(result, false)).toBe('{"value":"denied by hook"}');
		expect(checkToolCall).toHaveBeenCalledTimes(2);
		expect(discard).toHaveBeenCalledWith(checkToolCall.mock.calls[0][0].toolCallId);
		expect(checkToolCall).toHaveBeenCalledWith(expect.objectContaining({
			toolName: "echo", input: { value: 1 },
		}));
		expect(callTool).toHaveBeenCalledTimes(1);
	});

	it("caps concurrency and call count, keeping large intermediate results out of the trace", async () => {
		const { run, callTool, appendEntry } = setup();
		let active = 0, peak = 0;
		callTool.mockImplementation(async () => {
			peak = Math.max(++active, peak);
			await new Promise((resolve) => setTimeout(resolve, 5));
			active--;
			return { content: [{ type: "text", text: JSON.stringify({ value: "secret".repeat(5000) }) }] };
		});
		const result = await run(`
			const rows = await Promise.all(Array.from({length: 17}, (_, value) => tools.echo({value})))
			return rows.reduce((n, row) => n + row.value.length, 0)
		`);
		expect(getTextOutput(result, false)).toBe("510000");
		expect(peak).toBeGreaterThan(1);
		expect(peak).toBeLessThanOrEqual(8);
		expect(appendEntry).toHaveBeenCalledTimes(17);
		expect(JSON.stringify([result, appendEntry.mock.calls])).not.toContain("secret");
		expect(getTextOutput(await run("return Promise.all(Array.from({length:65}, () => tools.echo({value:1})))"), false))
			.toContain("call limit");
		expect(callTool).toHaveBeenCalledTimes(17);
	});

	it("reports syntax errors, missing results and unfinished or oversized work", async () => {
		const { run, callTool } = setup();
		for (const code of ["return )", "const x = 1", "return new Promise(() => {})", "return 'x'.repeat(20481)",
			"tools.echo({value:1}); return 2", "return tools.echo({value:'a'.repeat(300000)})"]) {
			expect(await run(code)).toMatchObject({ isError: true });
		}
		expect(callTool).not.toHaveBeenCalled();
	});

	it("cancels the active request and does not start queued work", async () => {
		const { run, callTool, appendEntry } = setup();
		const controller = new AbortController();
		callTool.mockImplementation(async () => new Promise(() => {}));
		const result = run("return Promise.all(Array.from({length:12}, () => tools.echo({value:1})))", controller.signal);
		await vi.waitFor(() => expect(callTool).toHaveBeenCalledTimes(8));
		controller.abort();
		expect(await result).toMatchObject({ isError: true });
		expect(callTool.mock.calls.every(([, , signal]) => signal!.aborted)).toBe(true);
		expect(appendEntry).toHaveBeenCalledTimes(8);
		expect(appendEntry).toHaveBeenCalledWith("code.tool", expect.objectContaining({ status: "cancelled" }));
	});

	it("terminates runaway JavaScript and can execute again", async () => {
		const { run } = setup();
		expect(await run("while (true) {}")).toMatchObject({ isError: true });
		expect(await run("return new ArrayBuffer(75 * 1024 * 1024).byteLength")).toMatchObject({ isError: true });
		expect(getTextOutput(await run("return 42"), false)).toBe("42");
	}, 8000);

	it("routes _agentcli via tools.cli and keeps large stdio results intact without extra model turns", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pizza-code-"));
		vi.stubEnv("PIZZA_CODING_AGENT_DIR", dir);
		mkdirSync(join(dir, ".pizza"));
		writeFileSync(join(dir, ".pizza/mcp.json"), JSON.stringify({
			mcpServers: { "test-data": { command: process.execPath, args: [resolve(import.meta.dirname, "fixtures/mcp/stdio-server.mjs")], toolExposure: { echo: "direct" } } },
		}));
		const { runtime, facade } = await createSessionFacade({
			cwd: dir, agentDir: dir, storagePath: ":memory:",
			customTools: [{
				name: "measure", label: "Measure", description: "Return the size of a string",
				parameters: Type.Object({ text: Type.String() }),
				resolve: () => ({ intent: { category: "shell_safe" } }),
				execute: async (_id, { text }) => ({ content: [{ type: "text", text: JSON.stringify(text.length) }] }),
			}],
		});
		try {
			const command = `_code <<'JS'
const schema = await tools.cli({command:"_agentcli test-data echo --schema"})
const result = await tools.cli({command:"_agentcli test-data echo --message hello --upper --times 10000"})
const length = await tools.measure({text:result.data})
const row = await tools.cli({command:"_agentcli test-data complex --input <<DATA\\n" + JSON.stringify({spec:{length}}) + "\\nDATA"})
const err = await tools.cli({command:"_agentcli test-data fail"})
return {length:row.data.received.length,required:schema.required,caught:err.ok === false}
JS`;
			const approval = vi.fn((id: string) => runtime.approve(id, { scope: "session", category: "unknown" }));
			runtime.setSafeMode(true);
			runtime.setApprovalHandler({ requestApproval: approval, cancelApproval: vi.fn() });
			let rounds = 0;
			let context = "";
			runtime.setLlmClient({ async complete({ messages }) {
				context = JSON.stringify(messages);
				const first = ++rounds === 1;
				return {
					content: first ? [{ type: "tool_call", id: "batch", name: "cli", arguments: { command } }] : [{ type: "text", text: "done" }],
					stopReason: first ? "tool_use" : "stop", provider: "test", model: "test",
					usage: { input: 0, output: 0, cache_read: 0, cache_write: 0, total: 0, cost: 0 },
				};
			} });
			await runtime.prompt("analyze");
			expect(runtime.getTools().map((tool) => tool.name)).toEqual(["cli", "measure"]);
			expect(runtime.getSystemPrompt()).toContain("_code");
			expect(rounds).toBe(2);
			expect(approval).toHaveBeenCalledTimes(1);
			expect(approval).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ category: "unknown" }), "cli", { command });
			const ends = runtime.store.query({ types: ["TOOL_EXECUTION_END"] });
			expect(ends).toHaveLength(1);
			expect(ends[0].payload).toMatchObject({
				is_error: false, result: [{ type: "text", text: '{"length":59999,"required":["message"],"caught":true}' }],
				details: { command: { name: "_code", details: { calls: [
					{ tool: "cli", command: "_agentcli" }, { tool: "cli", command: "_agentcli" },
					{ tool: "measure", status: "ok" }, { tool: "cli", command: "_agentcli" },
					{ tool: "cli", command: "_agentcli" },
				] } } },
			});
			const records = runtime.store.query({ types: ["SESSION_ENTRY_APPENDED"] })
				.filter((e) => (e.payload as any).entry.customType === "code.tool");
			expect(records).toHaveLength(5);
			expect(context).toContain("59999");
			expect(context).not.toContain("HELLO HELLO");
			expect(JSON.stringify(runtime.store.query({}))).not.toContain("HELLO HELLO");

			// The same command called directly must still use the model output cap.
			const direct = await runtime.runtimeAdapter.executeTool({
				tool_call_id: "direct", tool_name: "cli",
				arguments: { command: "_agentcli test-data echo --message hello --upper --times 10000" },
			});
			expect(direct.content[0].text).toContain("Warning: truncated output");
			const path = (direct.details as any).command.details.fullOutputPath;
			if (path) rmSync(path, { force: true });

			const gate = vi.spyOn(facade.extensionRunner!, "emitToolCall").mockImplementationOnce(async (event) => {
				event.input.command = "changed";
				return undefined;
			});
			const blocked = await facade.getToolDefinition("cli")!.execute(
				"mutated", { command: `_code 'return tools.cli({command:"_agentcli test-data echo --message hi"})'` },
				undefined, undefined, facade.extensionRunner!.createContext(),
			);
			expect(gate).toHaveBeenCalledWith(expect.objectContaining({
				toolName: "cli",
				command: { name: "_agentcli", source: "extension", params: { tokens: ["test-data", "echo", "--message", "hi"] } },
			}), { failClosed: true });
			expect(getTextOutput(blocked, false)).toContain("tool_call hook changed");
			expect(blocked.isError).toBe(true);
			gate.mockRestore();
		} finally {
			await facade.disposeAsync();
			vi.unstubAllEnvs();
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

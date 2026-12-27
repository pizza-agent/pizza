import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "vitest";
import { createSessionFacade, DefaultResourceLoader, defineCliCommand, Type } from "../src/core/sdk.js";

interface ProviderRequest {
	tools: { function: { name: string; description: string; parameters: { required?: string[] } } }[];
	messages: { role: string; content: string; tool_call_id?: string }[];
}

// Only the provider is simulated. Exercise facade.prompt, the real streaming
// client, CLI dispatch, SDK callbacks, the worker and next-turn serialization.
it("runs Code Mode through the SDK with a custom loader and a streaming provider", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "pizza-sdk-code-"));
	const requests: ProviderRequest[] = [];
	const command = `_code <<'JS'
const ids = await tools.cli({command: "_ids --count 17"})
const rows = await Promise.all(ids.map(id => tools.history({id})))
const factor = await tools.cli({command: "get-factor"})
const total = rows.reduce((n, row) => n + row.id, 0) * factor
await tools.research_progress({count:rows.length})
return {total, count:rows.length, last:rows.at(-1).data.length}
JS`;
	const server = createServer(async (req, res) => {
		const chunks: Buffer[] = [];
		for await (const chunk of req) chunks.push(chunk);
		requests.push(JSON.parse(Buffer.concat(chunks).toString()));
		res.writeHead(200, { "Content-Type": "text/event-stream" });
		const send = (delta: object, finish_reason: string | null = null) => {
			const payload = { id: "reply", object: "chat.completion.chunk", model: "fixture", choices: [{ index: 0, delta, finish_reason }] };
			res.write(`data: ${JSON.stringify(payload)}\n\n`);
		};
		send({ role: "assistant" });
		if (requests.length === 1) {
			const args = JSON.stringify({ command });
			send({ tool_calls: [{ index: 0, id: "batch", type: "function", function: { name: "cli", arguments: args.slice(0, 30) } }] });
			send({ tool_calls: [{ index: 0, function: { arguments: args.slice(30) } }] });
			send({}, "tool_calls");
		} else {
			send({ content: "done" });
			send({}, "stop");
		}
		res.end("data: [DONE]\n\n");
	});
	server.listen(0, "127.0.0.1");
	try {
		await once(server, "listening");
		const address = server.address();
		assert(address && typeof address !== "string");
		writeFileSync(join(cwd, "auth.json"), JSON.stringify({ fixture: { type: "api_key", key: "fixture-only" } }));
		const resourceLoader = new DefaultResourceLoader({
			cwd, agentDir: cwd, systemPrompt: "SDK research agent", noExtensions: true, noBuiltinExtensions: true,
			noSkills: true, noContextFiles: true, noThemes: true, noPromptTemplates: true,
		});
		await resourceLoader.reload();
		const commands = [defineCliCommand<{ count: number }>({
			name: "_ids", description: "Get ids", parameters: Type.Object({ count: Type.Integer() }),
			async execute(_id, { count }) {
				return { content: [{ type: "text", text: JSON.stringify(Array.from({ length: count }, (_, i) => i)) }] };
			},
		})];
		const shell: string[] = [], progress: number[] = [], seen: number[] = [];
		let preparations = 0;
		const { facade, runtime } = await createSessionFacade({
			cwd, agentDir: cwd, storagePath: ":memory:", resourceLoader,
			model: {
				id: "fixture", name: "fixture", api: "openai-completions", provider: "fixture",
				baseUrl: `http://127.0.0.1:${address.port}/v1`, input: ["text"], reasoning: false,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 64000, maxTokens: 4096,
			},
			tools: [...commands, "shell"],
			shell: { operations: { async exec(cmd, work, { onData }) {
				shell.push(cmd);
				assert.equal(work, cwd);
				onData(Buffer.from("2"));
				return { exitCode: 0 };
			} } },
			customTools: [{
				name: "research_progress", label: "Progress", description: "Report progress",
				parameters: Type.Object({ count: Type.Integer() }),
				async execute(_id, { count }) {
					progress.push(count);
					return { content: [] };
				},
			}, {
				name: "history", label: "History", description: "Read a series",
				parameters: Type.Object({ id: Type.Integer() }),
				prepareArguments(input) {
					preparations++;
					return { id: (input as { id: number }).id + 1 };
				},
				async execute(_id, { id }, signal, onUpdate, ctx) {
					seen.push(id);
					assert.equal(signal?.aborted, false);
					assert(ctx.sessionManager.eventStore);
					onUpdate?.({ content: [{ type: "text", text: "private update" }] });
					return {
						content: [{ type: "text", text: JSON.stringify({ id, data: "raw data".repeat(4000) }) }],
						details: { private: "private details" },
					};
				},
			}],
			safeModeDefault: false, approvalUi: false, isMainAgent: false,
		});
		try {
			await facade.prompt("analyze the data");
			assert.equal(requests.length, 2);
			const [first, next] = requests;
			assert.deepEqual(first.tools.map(t => t.function.name), ["cli", "research_progress", "history"]);
			assert.match(first.tools[0].function.description, /_code.*tools\.cli/);
			assert.deepEqual(first.tools[2].function.parameters.required, ["id"]);
			assert.match(first.messages[0].content, /SDK research agent/);
			assert.match(first.messages[0].content, /_code/);
			const results = next.messages.filter(m => m.role === "tool");
			assert.equal(results.length, 1);
			assert.equal(results[0].tool_call_id, "batch");
			assert.deepEqual(JSON.parse(results[0].content), { total: 306, count: 17, last: 32000 });
			assert.equal(preparations, 17);
			assert.deepEqual(seen.sort((a, b) => a - b), Array.from({ length: 17 }, (_, i) => i + 1));
			assert.deepEqual(progress, [17]);
			assert.deepEqual(shell, ["get-factor"]);
			assert.equal(runtime.store.query({ types: ["TOOL_EXECUTION_END"] }).length, 1);
			const records = runtime.store.query({ types: ["SESSION_ENTRY_APPENDED"] })
				.filter(e => (e.payload as { entry: { customType: string } }).entry.customType === "code.tool");
			assert.equal(records.length, 20);
			assert.doesNotMatch(JSON.stringify([requests, runtime.store.query({})]), /raw data|private details|private update/);
		} finally {
			await facade.disposeAsync();
		}
	} finally {
		server.close();
		server.closeAllConnections();
		rmSync(cwd, { recursive: true, force: true });
	}
});

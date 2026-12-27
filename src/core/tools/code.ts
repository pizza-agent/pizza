import { randomUUID } from "node:crypto";
import { Worker } from "node:worker_threads";
import { Text, truncateToWidth } from "@earendil-works/pi-tui";
import { isBunBinary } from "../../config.js";
import type { CliCommandDefinition, ExtensionContext } from "../extensions/types.js";
import type { FileMutation } from "../event-store/types.js";
import { fileMutationDiff } from "../runtime/file-mutation-diff.js";
import type { ResolvedToolCall, ToolExecutor } from "../intent/types.js";
import { ToolExecutionQueue } from "../runtime/tool-execution-queue.js";
import type { CodeMessage, CodeReply } from "./code-worker.js";

const MAX_OUTPUT_BYTES = 20 * 1024;
const MAX_CALLS = 64;
const MAX_PARALLEL = 8;
const MAX_DURATION_MS = 60_000;
const MAX_DATA_BYTES = 16 * 1024 * 1024;

interface CodeCommandHost {
	getTool(name: string): ToolExecutor | undefined;
	requiresApproval(name: string, args: Record<string, unknown>, resolved?: ResolvedToolCall): boolean;
	appendEntry(type: string, data: unknown): void;
}

interface CodeCall {
	id: number;
	command?: string;
	tool: string;
	status: "running" | "ok" | "error" | "cancelled";
	durationMs: number;
}

const HELP = `_code — Run a JavaScript async function body in a fresh QuickJS sandbox.

_code <<'JS'
const rows = await Promise.all(["a", "b"].map(id => tools.lookup({ id })))
return rows.map(row => row.name)
JS

Call active function tools with await tools.name({...}) or tools["my-tool"]({...}).
Use the same input as a direct tool call. JSON text is parsed, other text is returned
as a string. Use await tools.cli({ command: "..." }) for the same commands available
in this session, including shell commands when enabled. _code cannot run itself.
Await every call. Catch errors with try/catch. Return a small JSON value.
No console, imports or ambient host APIs. Each call is checked by session policy
and tool_call hooks. Run actions needing separate approval outside the script.
Completed actions cannot be rolled back.
Limits: 64 MiB guest heap, 2s per synchronous turn, 60s total, 64 calls (8 concurrent),
256 KiB per request, 16 MiB total tool data, 20 KiB returned.`;

function parseCall(json: string) {
	const request: unknown = JSON.parse(json);
	if (!Array.isArray(request) || request.length !== 2) throw new Error("Invalid tool request");
	const [tool, args]: unknown[] = request;
	if (typeof tool !== "string" || !tool || tool.length > 256 || /[\p{Cc}]/u.test(tool)) throw new Error("Invalid tool name");
	if (!args || typeof args !== "object" || Array.isArray(args)) throw new Error("Tool arguments must be an object");
	return { tool, args: args as Record<string, unknown> };
}

function callLabel(call: CodeCall): string {
	return `tools.${call.tool}${call.command ? " " + call.command : ""}`;
}

async function invoke(
	host: CodeCommandHost, queue: ToolExecutionQueue, ctx: ExtensionContext,
	call: CodeCall, args: Record<string, unknown>, signal: AbortSignal, mutations: FileMutation[],
): Promise<string> {
	const { tool } = call;
	if (tool === "cli" && (typeof args.command !== "string" || !args.command.trim())) {
		throw new Error("tools.cli requires a non-empty command string");
	}
	const executor = host.getTool(tool);
	if (!executor) throw new Error(`Tool ${tool} is unavailable in _code`);
	// A nested call shares the registry and resolution caches with model calls.
	const id = randomUUID();
	try {
		const input = executor.prepareArguments?.(args, id) ?? args;
		const resolved = executor.resolve?.(input, id);
		if (tool === "cli" && resolved?.command) {
			// Use the command table's canonical name, never a raw prefix check.
			call.command = resolved.command.source === "shell" ? "shell" : resolved.command.name;
			if (call.command === "_code") throw new Error("Recursive _code calls are not allowed");
		}
		const mode = resolved?.executionMode ?? executor.getMetadata().executionMode;
		return await queue.run(mode === "sequential", async () => {
			const checkAccess = () => {
				signal.throwIfAborted();
				if (host.getTool(tool) !== executor) throw new Error(`Tool ${tool} is no longer active`);
				if (host.requiresApproval(tool, input, resolved)) {
					throw new Error(`${tool} requires approval. Call it directly outside _code.`);
				}
			};
			checkAccess();
			if (!ctx?.checkToolCall) throw new Error("Missing session tool policy gate");
			await ctx.checkToolCall({ type: "tool_call", toolCallId: id, toolName: tool, input, command: resolved?.command });
			checkAccess();
			const result = await executor.execute(input, {
				arguments_prepared: true, tool_call_id: id, signal, max_output_bytes: MAX_DATA_BYTES,
			});
			for (const mutation of result.file_mutations ?? []) {
				mutations.push({ ...mutation, diff: mutation.diff ?? fileMutationDiff(result.details, mutation.path) });
			}
			if (result.is_error) throw new Error(result.error_message || `${tool} failed`);
			// Only the public text payload crosses into the VM. Never forward private
			// UI details, binary data or streaming updates from intermediate calls.
			if (result.content.some((block) => block.type !== "text")) {
				throw new Error(`${tool} finished but returned non-text content that _code cannot read.`);
			}
			if (!result.content.length) return "null";
			const text = result.content.map((block) => block.text).join("\n");
			if (Buffer.byteLength(text) > MAX_DATA_BYTES) throw new Error("Tool response exceeds 16 MiB. Narrow your query.");
			try {
				JSON.parse(text);
				return text;
			} catch {
				return JSON.stringify(text);
			}
		});
	} finally {
		// Denied calls never reach execute(), which normally consumes this state.
		executor.discardPreparedCall?.(id);
	}
}

async function runProgram(
	code: string,
	signal: AbortSignal | undefined,
	call: (id: number, json: string, signal: AbortSignal) => Promise<string>,
): Promise<string> {
	signal?.throwIfAborted();
	// Bun embeds both entry points relative to dist/src. Node runs either the
	// installed JS file or the original strip-types-compatible TS in tests.
	const path = isBunBinary ? "./core/tools/code-worker.js"
		: import.meta.url.endsWith(".ts") ? "./code-worker.ts" : "./code-worker.js";
	const worker = new Worker(new URL(path, import.meta.url), {
		workerData: { code, maxCalls: MAX_CALLS, maxOutputBytes: MAX_OUTPUT_BYTES },
		execArgv: [],
	});
	const controller = new AbortController();
	const cancel = () => controller.abort(signal?.reason);
	signal?.addEventListener("abort", cancel, { once: true });
	const timer = setTimeout(() => controller.abort(new Error("_code timed out after 60s")), MAX_DURATION_MS);
	try {
		return await new Promise<string>((resolve, reject) => {
			const queue: Extract<CodeMessage, { type: "call" }>[] = [];
			let active = 0;
			let count = 0;
			const dispatch = () => {
				while (active < MAX_PARALLEL && queue.length && !controller.signal.aborted) {
					const { id, json } = queue.shift()!;
					active++;
					const reply = (value: CodeReply) => {
						if (controller.signal.aborted) return;
						worker.postMessage(value);
						active--;
						dispatch();
					};
					call(id, json, controller.signal).then(
						(data) => reply({ id, json: data }),
						(error) => reply({ id, error: (error instanceof Error ? error.message : String(error)).slice(0, 2048) }),
					).catch(reject);
				}
			};
			controller.signal.addEventListener("abort", () => reject(controller.signal.reason), { once: true });
			worker.on("error", reject);
			worker.on("exit", (status) => reject(new Error(`_code worker stopped (${status})`)));
			worker.on("message", (message: CodeMessage) => {
				if (message.type === "result") resolve(message.json);
				else if (message.type === "error") reject(new Error(message.message));
				else if (++count > MAX_CALLS) reject(new Error("Tool call limit exceeded"));
				else {
					queue.push(message);
					dispatch();
				}
			});
		});
	} finally {
		clearTimeout(timer);
		signal?.removeEventListener("abort", cancel);
		controller.abort();
		await worker.terminate();
	}
}

export function createCodeCommand(host: CodeCommandHost): CliCommandDefinition<{ code: string }> {
	return {
		name: "_code",
		// Bound worker memory per session. Calls within a program can still run in parallel.
		executionMode: "sequential",
		usage: "_code <<'JS' … JS",
		description: "Combine function calls with await tools.name({...}) in sandboxed JavaScript and return a small JSON result.",
		help: HELP,
		promptGuidelines: [
			"For multi-step queries or large tool results, use _code with a JS heredoc. Use await tools.name({...}) with the usual arguments, including await tools.cli({command: ...}) for CLI commands. Return only the summary. See _code -h.",
		],
		parseArguments(args, heredoc) {
			const code = heredoc ?? args[0];
			if (args.length !== (heredoc === undefined ? 1 : 0) || !code?.trim()) {
				throw new Error("Pass one quoted JS body or a heredoc to _code");
			}
			if (Buffer.byteLength(code) > 64 * 1024) throw new Error("_code input exceeds 64 KiB");
			return { code };
		},
		classify: () => ({ category: "unknown", description: "Run JavaScript including its tool calls" }),
		async execute(toolCallId, { code }, signal, onUpdate, ctx) {
			const calls: CodeCall[] = [];
			const mutations: FileMutation[] = [];
			const started = new Map<CodeCall, number>();
			const record = (call: CodeCall, status: CodeCall["status"]) => {
				if (call.status !== "running") return;
				call.status = status;
				call.durationMs = Date.now() - started.get(call)!;
				started.delete(call);
				host.appendEntry("code.tool", { toolCallId, ...call });
			};
			let bytes = 0;
			try {
				signal?.throwIfAborted();
				const queue = new ToolExecutionQueue();
				const json = await runProgram(code, signal, async (id, input, abort) => {
					const { tool, args } = parseCall(input);
					const call: CodeCall = { id, tool, status: "running", durationMs: 0 };
					calls.push(call);
					started.set(call, Date.now());
					try {
						if (bytes >= MAX_DATA_BYTES) throw new Error("Tool data limit reached");
						onUpdate?.({ content: [{ type: "text", text: `#${id} tools.${tool}\n` }] });
						const data = await invoke(host, queue, ctx, call, args, abort, mutations);
						abort.throwIfAborted();
						bytes += Buffer.byteLength(data);
						if (bytes > MAX_DATA_BYTES) throw new Error("Tool responses exceed 16 MiB. Narrow your query.");
						record(call, "ok");
						return data;
					} catch (error) {
						record(call, abort.aborted ? "cancelled" : "error");
						throw error;
					}
				});
				return { content: [{ type: "text", text: json }], details: { calls }, fileMutations: mutations };
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				return { content: [{ type: "text", text: `_code: ${message}` }], details: { calls }, fileMutations: mutations.slice(), isError: true };
			} finally {
				// A transport or policy hook may still be waiting after cancellation.
				for (const call of started.keys()) record(call, "cancelled");
			}
		},
		renderResult(result, options, theme) {
			const calls: CodeCall[] = result.details?.calls ?? [];
			const text = result.content.map((block) => block.type === "text" ? block.text : "").join("\n");
			const lines = options.expanded ? calls.map((c) => `#${c.id} ${callLabel(c)}  ${c.status}  ${c.durationMs}ms`)
				: calls.length ? [`${calls.length} tool calls`] : [];
			return new Text(lines.map((line) => theme.fg("muted", line + "\n")).join("") +
				(options.expanded ? text : truncateToWidth(text.split("\n")[0]!, 120)), 0, 0);
		},
	};
}

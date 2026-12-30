import { existsSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createToolRegistry } from "../src/core/intent/tool-adapter.js";
import { createCliToolDefinition } from "../src/core/tools/cli.js";
import { CommandRegistry } from "../src/core/tools/command-registry.js";
import { wrapToolDefinition } from "../src/core/tools/tool-definition-wrapper.js";
import { EventSourcedRuntime } from "../src/core/runtime/runtime.js";
import type { LLMClient, LLMResponse } from "../src/core/runtime/llm-types.js";
import type { ToolRegistry } from "../src/core/intent/types.js";
import type { ContentBlock } from "../src/core/event-store/types.js";
import {
	AGENT_DESKTOP_EXTENSION_ID,
	desktopBuiltinCommand,
	resetDesktopPermissionCache,
	setActiveDesktopCwd,
} from "../src/builtin-extensions/agent-desktop/cli-command.js";
import { setDesktopRunnerForTests } from "../src/builtin-extensions/agent-desktop/runner.js";
import { resetDesktopSecretsForTests } from "../src/builtin-extensions/agent-desktop/secrets.js";
import { resetDesktopSessionsForTests } from "../src/builtin-extensions/agent-desktop/session.js";
import { SettingsManager } from "../src/core/config/settings-manager.js";
import { sanitizeToolPairing } from "../src/core/projection/context-sanitizer.js";
import { eventsToMessages } from "../src/core/projection/event-to-message.js";
import { createAgentDesktopSimulator } from "./agent-desktop-simulator.js";

describe("Reactor streaming tool-call execution", () => {
	const tempDirs: string[] = [];
	const originalAgentDir = process.env.PIZZA_CODING_AGENT_DIR;

	afterEach(() => {
		setDesktopRunnerForTests(undefined);
		setActiveDesktopCwd(undefined);
		if (originalAgentDir === undefined) delete process.env.PIZZA_CODING_AGENT_DIR;
		else process.env.PIZZA_CODING_AGENT_DIR = originalAgentDir;
		for (const dir of tempDirs.splice(0)) {
			if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
		}
	});

	function makeTempDir(): string {
		const dir = join(tmpdir(), `pizza-stream-tools-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		mkdirSync(dir, { recursive: true });
		tempDirs.push(dir);
		return dir;
	}

	function step(id: string) {
		return { type: "tool_call" as const, id, name: "step", arguments: { id } };
	}

	function response(stopReason: LLMResponse["stopReason"], ...ids: string[]): LLMResponse {
		return {
			content: stopReason === "stop" ? [{ type: "text", text: "done" }] : ids.map(step),
			provider: "test", model: "test", stopReason,
			errorMessage: stopReason === "error" ? "Connection lost" : undefined,
			usage: { input: 1, output: 1, cache_read: 0, cache_write: 0, total: 2, cost: 0 },
		};
	}

	function streamStep(onChunk: Parameters<LLMClient["complete"]>[0]["onChunk"], id: string, contentIndex: number) {
		onChunk?.({ kind: "toolcall_end", contentIndex, tool_call_id: id, tool_name: "step", arguments: { id } });
	}

	function stepRuntime(
		complete: LLMClient["complete"],
		run: (id: string, signal?: AbortSignal) => void | Promise<void>,
		streamingToolExecution = true,
	) {
		return new EventSourcedRuntime({
			cwd: makeTempDir(), agentDir: makeTempDir(), llmClient: { complete },
			systemPrompt: "", model: { provider: "test", model_id: "test" }, tools: [],
			streamingToolExecution,
			retryPolicy: { isRetryable: () => true, nextDelayMs: () => 1, maxAttempts: 1 },
			toolRegistry: {
				list: () => ["step"],
				get: () => ({
					getMetadata: () => ({ name: "step", category: "shell_moderate", defaultRisk: "moderate" }),
					resolve: ({ id }) => ({
						executionMode: id === "read" ? "parallel" : "sequential",
						intent: { category: id === "read" ? "file_read" : "shell_moderate" },
					}),
					async execute({ id }, ctx) {
						await run(String(id), ctx?.signal);
						return { content: [{ type: "text", text: "ok" }], is_error: false };
					},
				}),
			},
		});
	}

	it.each(["error", "aborted"] as const)("does not replay a mutation after a returned %s", async (reason) => {
		let attempts = 0;
		const executed: string[] = [];
		let started!: () => void;
		const ready = new Promise<void>((resolve) => { started = resolve; });
		const runtime = stepRuntime(async ({ onChunk }) => {
			if (++attempts > 1) return response("stop");
			streamStep(onChunk, "toggle", 0);
			await ready;
			return response(reason, "toggle");
		}, (id) => { executed.push(id); started(); });
		try {
			await runtime.prompt("toggle once");
			expect(attempts).toBe(1);
			expect(executed).toEqual(["toggle"]);
			expect(runtime.store.query({ types: ["RETRY_SCHEDULED", "TOOL_RESULTS_AGGREGATED"] })).toHaveLength(0);
		} finally { runtime.dispose(); }
	});

	it.each(["duplicate id", "changed arguments"])("ends a malformed stream with %s without replay or hanging", async (failure) => {
		const executed: string[] = [];
		let attempts = 0;
		const runtime = stepRuntime(async ({ onChunk }) => {
			if (++attempts > 1) return response("stop");
			streamStep(onChunk, "toggle", 0);
			const final = response("tool_use", "toggle", "next");
			if (failure === "duplicate id") final.content[1] = step("toggle");
			else final.content[0] = { ...step("changed"), id: "toggle" };
			return final;
		}, (id) => { executed.push(id); });
		try {
			await runtime.prompt("toggle once");
			expect(attempts).toBe(1);
			expect(executed).toEqual(["toggle"]);
			expect(runtime.store.query({ types: ["LLM_CALL_FAILED"] })).toHaveLength(1);
			expect(runtime.store.query({ types: ["TOOL_RESULTS_AGGREGATED"] })).toHaveLength(0);
		} finally { runtime.dispose(); }
	});

	it("still retries failed read-only streams", async () => {
		let attempts = 0;
		const runtime = stepRuntime(async ({ onChunk }) => {
			if (++attempts > 1) return response("stop");
			streamStep(onChunk, "read", 0);
			return response("error", "read");
		}, () => {});
		try {
			await runtime.prompt("read");
			expect(attempts).toBe(2);
			expect(runtime.store.query({ types: ["RETRY_SCHEDULED"] })).toHaveLength(1);
		} finally { runtime.dispose(); }
	});

	it("settles every queued intent on hard abort after the stream ends", async () => {
		const executed: string[] = [];
		const runtime = stepRuntime(async () => response("tool_use", "one", "two"), (id) => {
			executed.push(id);
			runtime.abort();
		});
		try {
			await runtime.prompt("stop during the first step");
			expect(executed).toEqual(["one"]);
			expect(runtime.store.query({ types: ["TOOL_EXECUTION_END"] })).toHaveLength(2);
			expect(runtime.store.query({ types: ["AGENT_TURN_COMPLETED"] }).map((e) => e.payload)).toEqual([{ reason: "aborted" }]);
		} finally { runtime.dispose(); }
	}, 3000);

	it("cancels old queued actions before delivering a steer during a stream", async () => {
		const executed: string[] = [];
		let started!: () => void;
		const ready = new Promise<void>((resolve) => { started = resolve; });
		let rounds = 0;
		const runtime = stepRuntime(async ({ onChunk }) => {
			if (++rounds === 1) {
				streamStep(onChunk, "one", 0);
				streamStep(onChunk, "cancel-me", 1);
				await ready;
				runtime.steer("change course");
				return response("aborted", "one", "cancel-me");
			}
			return rounds === 2 ? response("tool_use", "new") : response("stop");
		}, async (id) => {
			executed.push(id);
			if (id === "one") {
				started();
				await new Promise<void>((resolve) => setImmediate(resolve));
			}
		});
		try {
			await runtime.prompt("change course mid-stream");
			expect(executed).toEqual(["one", "new"]);
			expect(runtime.store.query({ types: ["TOOL_EXECUTION_END"] })).toHaveLength(3);
			expect(runtime.store.query({ types: ["TOOL_RESULTS_AGGREGATED"] })).toHaveLength(1);
		} finally { runtime.dispose(); }
	});

	it.each([true, false])("keeps parallel reads behind sequential writes with streaming=%s", async (streaming) => {
		let calls = 0;
		const order: string[] = [];
		const runtime = stepRuntime(async ({ onChunk }) => {
			if (++calls > 1) return response("stop");
			streamStep(onChunk, "write", 0);
			streamStep(onChunk, "read", 1);
			return response("tool_use", "write", "read");
		}, (id) => { order.push(id); }, streaming);
		try {
			await runtime.prompt("write then read");
			expect(order).toEqual(["write", "read"]);
		} finally { runtime.dispose(); }
	});

	it("defers out-of-order toolcall_end chunks until the response supplies the order", async () => {
		let calls = 0;
		const order: string[] = [];
		const runtime = stepRuntime(async ({ onChunk }) => {
			if (++calls > 1) return response("stop");
			onChunk?.({ kind: "toolcall_start", contentIndex: 0, tool_name: "step", tool_call_id: "one" });
			streamStep(onChunk, "two", 1);
			streamStep(onChunk, "one", 0);
			return response("tool_use", "one", "two");
		}, (id) => { order.push(id); });
		try {
			await runtime.prompt("in order");
			expect(order).toEqual(["one", "two"]);
		} finally { runtime.dispose(); }
	});

	it("starts executing completed toolcall_end before AGENT_MESSAGE_END, preserves FIFO order, and deduplicates", async () => {
		const timeline: string[] = [];
		const executions: string[] = [];
		let callCount = 0;

		const registry: ToolRegistry = {
			get(name: string) {
				if (name !== "step") return undefined;
				return {
					async execute(args) {
						const label = String(args.label ?? "");
						executions.push(label);
						timeline.push(`exec_start:${label}`);
						await new Promise((r) => setTimeout(r, 35));
						timeline.push(`exec_end:${label}`);
						return { content: [{ type: "text", text: `ok:${label}` }], is_error: false };
					},
					getMetadata() {
						return { name: "step", category: "file_read", defaultRisk: "safe", executionMode: "sequential" };
					},
				};
			},
			list() {
				return ["step"];
			},
		};

		const llmClient: LLMClient = {
			async complete({ onChunk }) {
				callCount++;
				if (callCount === 1) {
					timeline.push("stream_call1_end");
					onChunk?.({
						kind: "toolcall_end",
						contentIndex: 0,
						tool_call_id: "tc_1",
						tool_name: "step",
						arguments: { label: "first" },
					});
					// Simulate model spending 90ms generating the second tool call.
					await new Promise((r) => setTimeout(r, 90));
					timeline.push("stream_call2_end");
					onChunk?.({
						kind: "toolcall_end",
						contentIndex: 1,
						tool_call_id: "tc_2",
						tool_name: "step",
						arguments: { label: "second" },
					});
					await new Promise((r) => setTimeout(r, 20));
					timeline.push("stream_message_end");
					return {
						content: [
							{ type: "tool_call", id: "tc_1", name: "step", arguments: { label: "first" } } as ContentBlock,
							{ type: "tool_call", id: "tc_2", name: "step", arguments: { label: "second" } } as ContentBlock,
						],
						provider: "test",
						model: "test",
						usage: { input: 10, output: 10, cache_read: 0, cache_write: 0, total: 20, cost: 0 },
						stopReason: "tool_use",
					};
				}
				return {
					content: [{ type: "text", text: "all done" } as ContentBlock],
					provider: "test",
					model: "test",
					usage: { input: 10, output: 5, cache_read: 0, cache_write: 0, total: 15, cost: 0 },
					stopReason: "stop",
				};
			},
		};

		const runtime = new EventSourcedRuntime({
			cwd: makeTempDir(),
			agentDir: makeTempDir(),
			toolRegistry: registry,
			llmClient,
			systemPrompt: "",
			model: { provider: "test", model_id: "test" },
			tools: [],
			classifierConfig: { approve_unknown: false },
		});

		try {
			await runtime.prompt("run two steps");

			// Call 1 executed ONCE (deduplicated at AGENT_MESSAGE_END) and started BEFORE call 2 finished streaming.
			expect(executions).toEqual(["first", "second"]);
			expect(timeline.indexOf("exec_start:first")).toBeGreaterThan(-1);
			expect(timeline.indexOf("exec_start:first")).toBeLessThan(timeline.indexOf("stream_call2_end"));
			expect(timeline.indexOf("exec_end:first")).toBeLessThan(timeline.indexOf("exec_start:second"));
			expect(runtime.store.query({ types: ["INTENT_TOOL_CALL"] })).toHaveLength(2);
			expect(runtime.store.query({ types: ["TOOL_EXECUTION_END"] })).toHaveLength(2);
		} finally {
			runtime.dispose();
		}
	});

	it("defers approval-gated calls and blocks later calls from jumping ahead in FIFO order", async () => {
		const executionOrder: string[] = [];
		const approvalOrder: string[] = [];
		let callCount = 0;

		const registry: ToolRegistry = {
			get(name: string) {
				if (name === "danger") {
					return {
						resolve() {
							return {
								executionMode: "sequential" as const,
								intent: {
									category: "shell_dangerous" as const,
									forceApproval: true,
									description: "Dangerous desktop action",
								},
							};
						},
						async execute(args) {
							executionOrder.push(`danger:${args.id}`);
							return { content: [{ type: "text", text: "done" }], is_error: false };
						},
						getMetadata() {
							return { name: "danger", category: "shell_dangerous", defaultRisk: "dangerous", executionMode: "sequential" };
						},
					};
				}
				if (name === "safe") {
					return {
						resolve() {
							return {
								executionMode: "sequential" as const,
								intent: {
									category: "file_read" as const,
									description: "Safe read",
								},
							};
						},
						async execute(args) {
							executionOrder.push(`safe:${args.id}`);
							return { content: [{ type: "text", text: "done" }], is_error: false };
						},
						getMetadata() {
							return { name: "safe", category: "file_read", defaultRisk: "safe", executionMode: "sequential" };
						},
					};
				}
				return undefined;
			},
			list() {
				return ["danger", "safe"];
			},
		};

		const llmClient: LLMClient = {
			async complete({ onChunk }) {
				callCount++;
				if (callCount === 1) {
					onChunk?.({
						kind: "toolcall_end",
						contentIndex: 0,
						tool_call_id: "c_danger",
						tool_name: "danger",
						arguments: { id: "1" },
					});
					await new Promise((r) => setTimeout(r, 25));
					onChunk?.({
						kind: "toolcall_end",
						contentIndex: 1,
						tool_call_id: "c_safe",
						tool_name: "safe",
						arguments: { id: "2" },
					});
					await new Promise((r) => setTimeout(r, 25));
					// Neither call should have run yet because c_danger requires approval.
					expect(executionOrder).toEqual([]);
					return {
						content: [
							{ type: "tool_call", id: "c_danger", name: "danger", arguments: { id: "1" } } as ContentBlock,
							{ type: "tool_call", id: "c_safe", name: "safe", arguments: { id: "2" } } as ContentBlock,
						],
						provider: "test",
						model: "test",
						usage: { input: 10, output: 10, cache_read: 0, cache_write: 0, total: 20, cost: 0 },
						stopReason: "tool_use",
					};
				}
				return {
					content: [{ type: "text", text: "finished" } as ContentBlock],
					provider: "test",
					model: "test",
					usage: { input: 10, output: 5, cache_read: 0, cache_write: 0, total: 15, cost: 0 },
					stopReason: "stop",
				};
			},
		};

		const runtime = new EventSourcedRuntime({
			cwd: makeTempDir(),
			agentDir: makeTempDir(),
			toolRegistry: registry,
			llmClient,
			systemPrompt: "",
			model: { provider: "test", model_id: "test" },
			tools: [],
			classifierConfig: { safe_mode: false },
			approvalHandler: {
				requestApproval(intentEventId, _classification, toolName) {
					approvalOrder.push(toolName);
					setTimeout(() => runtime.approve(intentEventId), 15);
				},
				cancelApproval() {},
			},
		});

		try {
			await runtime.prompt("do danger then safe");
			expect(approvalOrder).toEqual(["danger"]);
			expect(executionOrder).toEqual(["danger:1", "safe:2"]);
		} finally {
			runtime.dispose();
		}
	});

	it("discards provisional streaming tracker on stream error and never emits TOOL_RESULTS_AGGREGATED", async () => {
		let attempts = 0;
		const registry: ToolRegistry = {
			get(name: string) {
				if (name !== "mutate") return undefined;
				return {
					resolve() {
						return {
							executionMode: "sequential" as const,
							intent: { category: "shell_moderate" as const, description: "Mutating desktop step" },
						};
					},
					async execute() {
						return { content: [{ type: "text", text: "ok" }], is_error: false };
					},
					getMetadata() {
						return { name: "mutate", category: "shell_moderate", defaultRisk: "moderate", executionMode: "sequential" };
					},
				};
			},
			list() {
				return ["mutate"];
			},
		};

		const llmClient: LLMClient = {
			async complete({ onChunk }) {
				attempts++;
				onChunk?.({
					kind: "toolcall_end",
					contentIndex: 0,
					tool_call_id: "c_fail",
					tool_name: "mutate",
					arguments: {},
				});
				await new Promise((r) => setTimeout(r, 15));
				throw new Error("transient network reset after side effect");
			},
		};

		const runtime = new EventSourcedRuntime({
			cwd: makeTempDir(),
			agentDir: makeTempDir(),
			toolRegistry: registry,
			llmClient,
			systemPrompt: "",
			model: { provider: "test", model_id: "test" },
			tools: [],
			classifierConfig: { approve_unknown: false, approve_shell_moderate: false },
			retryPolicy: {
				// Even though retryPolicy considers this error retryable, Reactor
				// must suppress auto-retry because a mutating early tool already ran.
				isRetryable: () => true,
				nextDelayMs: () => 5,
				maxAttempts: 3,
			},
		});

		try {
			await runtime.prompt("will fail mid stream");
			expect(attempts).toBe(1);
			expect(runtime.store.query({ types: ["TOOL_RESULTS_AGGREGATED"] })).toHaveLength(0);
			// Context projection sanitizes orphan early tool results cleanly.
			const msgs = sanitizeToolPairing(eventsToMessages(runtime.store.query({})));
			expect(msgs.some((m) => m.role === "toolResult")).toBe(false);
		} finally {
			runtime.dispose();
		}
	});

	it.each([false, true])("runs one CLI desktop sequence and skips later targets after a failure (missing Beta=%s)", async (missingBeta) => {
		const cwd = makeTempDir();
		const agentDir = makeTempDir();
		process.env.PIZZA_CODING_AGENT_DIR = agentDir;
		resetDesktopSecretsForTests();
		resetDesktopSessionsForTests();
		resetDesktopPermissionCache();
		SettingsManager.create(cwd, agentDir).setBuiltinExtensionDisabled(AGENT_DESKTOP_EXTENSION_ID, false);
		setActiveDesktopCwd(cwd);

		const clicked: string[] = [];
		const sim = createAgentDesktopSimulator({
			apps: [
				{
					name: "Switches",
					elements: [
						{ role: "checkbox", name: "Alpha" },
						{ role: "checkbox", name: "Beta" },
						{ role: "checkbox", name: "Gamma" },
					],
				},
			],
			onAction({ command, name }) {
				if (command === "click" && name) clicked.push(name);
				if (missingBeta && name === "Alpha") {
					sim.setAppElements("Switches", [{ role: "checkbox", name: "Alpha" }, { role: "checkbox", name: "Gamma" }]);
				}
			},
		});
		setDesktopRunnerForTests(sim.runner);

		let llmRounds = 0;
		const desktopCtx = {
			cwd,
			hasUI: false,
			sessionManager: {
				projection: { getDescriptor: () => ({ session_id: "stream-desktop", workspace_id: "w" }) },
			},
		} as any;

		const cli = createCliToolDefinition(cwd, { registry: new CommandRegistry({ builtins: [desktopBuiltinCommand] }) });
		const registry = createToolRegistry([wrapToolDefinition(cli, () => desktopCtx)]);
		const llmClient: LLMClient = {
			async complete({ onChunk }) {
				llmRounds++;
				if (llmRounds > 2) return response("stop");
				const commands = llmRounds === 1 ? ["_desktop snapshot --app Switches -i --compact"] : [
					"_desktop click @s1:e1",
					"_desktop click @s1:e2",
					missingBeta ? "_desktop click --target checkbox:Gamma" : "_desktop click @s1:e3",
				];
				const content = commands.map((command, contentIndex) => {
					const id = `call_${llmRounds}_${contentIndex}`;
					const args = { command };
					onChunk?.({ kind: "toolcall_end", contentIndex, tool_call_id: id, tool_name: "cli", arguments: args });
					return { type: "tool_call" as const, id, name: "cli", arguments: args };
				});
				return { ...response("tool_use"), content };
			},
		};

		const runtime = new EventSourcedRuntime({
			cwd,
			agentDir,
			toolRegistry: registry,
			llmClient,
			systemPrompt: "",
			model: { provider: "test", model_id: "test" },
			tools: [],
			classifierConfig: { approve_unknown: false },
		});

		try {
			await runtime.prompt("toggle Alpha, Beta, and Gamma");
			expect(clicked).toEqual(missingBeta ? ["Alpha"] : ["Alpha", "Beta", "Gamma"]);
			const results = runtime.store.query({ types: ["TOOL_EXECUTION_END"] });
			expect(results).toHaveLength(4);
			expect(results.map((event) => event.payload.is_error)).toEqual([false, false, missingBeta, missingBeta]);
			// Round 1 (snapshot) + Round 2 (all 3 clicks) + Round 3 (final answer) = 3 total LLM calls (1 action round!).
			expect(llmRounds).toBe(3);
		} finally {
			runtime.dispose();
		}
	});
});

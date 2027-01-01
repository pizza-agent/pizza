import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Model } from "@earendil-works/pi-ai";
import { Type } from "@sinclair/typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { desktopBuiltinCommand } from "../src/builtin-extensions/agent-desktop/cli-command.js";
import { MAX_REGROUND_CHAIN } from "../src/builtin-extensions/agent-desktop/reground.js";
import { AuthStorage } from "../src/core/auth/auth-storage.js";
import { createExtensionRuntime, type Extension, type ToolDefinition } from "../src/core/extensions/index.js";
import { ModelRegistry } from "../src/core/models/model-registry.js";
import type { ResourceLoader } from "../src/core/config/resource-loader.js";
import { SessionFacade } from "../src/core/session/session-facade.js";
import { createSessionFacade } from "../src/core/session/session-facade-factory.js";
import { createSyntheticSourceInfo } from "../src/core/skills/source-info.js";
import { SettingsManager } from "../src/core/config/settings-manager.js";
import { gitSupportsCommitTrailer, PIZZA_CO_AUTHOR_TRAILER } from "../src/core/git-attribution.js";

describe("createSessionFacade", () => {
	const tempDirs: string[] = [];

	afterEach(() => {
		for (const dir of tempDirs.splice(0)) {
			if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
		}
	});

	function makeTempDir(): string {
		const dir = join(tmpdir(), `pizza-facade-factory-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		mkdirSync(dir, { recursive: true });
		tempDirs.push(dir);
		return dir;
	}

	/**
	 * Minimal ResourceLoader stub to avoid filesystem scanning. Pass `runtime`
	 * to hold onto the ExtensionRuntime the runner binds its actions onto, so a
	 * test can drive the extension-facing setModel/setThinkingLevel APIs.
	 */
	function makeResourceLoader(extensions: Extension[] = [], runtime = createExtensionRuntime()): ResourceLoader {
		return {
			getExtensions: () => ({ extensions, errors: [], runtime }),
			getSkills: () => ({ skills: [], diagnostics: [] }),
			getPrompts: () => ({ prompts: [], diagnostics: [] }),
			getThemes: () => ({ themes: [], diagnostics: [] }),
			getAgentsFiles: () => ({ agentsFiles: [] }),
			getSystemPrompt: () => undefined,
			getAppendSystemPrompt: () => [],
			extendResources: () => {},
			reload: async () => {},
		} as ResourceLoader;
	}

	function makeExtension(path = "<test-extension>"): Extension {
		const sourceInfo = createSyntheticSourceInfo(path, { source: "test" });
		return {
			path,
			resolvedPath: path,
			sourceInfo,
			handlers: new Map(),
			tools: new Map(),
			cliCommands: new Map(),
			messageRenderers: new Map(),
			commands: new Map(),
			flags: new Map(),
			shortcuts: new Map(),
			settingsItems: new Map(),
			menus: new Map(),
		};
	}

	const fakeModel = {
		provider: "test",
		id: "test-model",
		name: "Test Model",
		input: ["text"],
		reasoning: false,
		contextWindow: 64000,
		baseUrl: "https://example.com",
	} as unknown as Model<any>;

	function makeOptions() {
		const cwd = makeTempDir();
		return {
			cwd,
			storagePath: ":memory:",
			authStorage: AuthStorage.inMemory(),
			modelRegistry: ModelRegistry.inMemory(AuthStorage.inMemory()),
			settingsManager: SettingsManager.inMemory({ defaultProvider: "test", defaultModel: "test-model" }),
			resourceLoader: makeResourceLoader(),
			model: fakeModel,
		};
	}

	it.skipIf(!gitSupportsCommitTrailer())("updates Git attribution and prompt guidance in a running session", async () => {
		const options = makeOptions();
		const agentDir = makeTempDir();
		const git = (...args: string[]) => execFileSync("git", args, { cwd: options.cwd, encoding: "utf8" });
		git("init", "-q");
		git("config", "user.name", "Test");
		git("config", "user.email", "test@example.org");
		git("config", "core.hooksPath", makeTempDir());
		const manager = SettingsManager.create(options.cwd, agentDir);
		const editor = SettingsManager.create(makeTempDir(), agentDir);
		const seen: string[] = [];
		const { facade, runtime } = await createSessionFacade({
			...options, agentDir, settingsManager: manager, tools: ["shell"],
			shell: { spawnHook: context => { seen.push(context.command); return context; } },
		});
		async function commit(label: string, enabled: boolean) {
			const command = "git commit --allow-empty --no-gpg-sign -m " + label;
			expect(runtime.refreshSystemPromptForCurrentSession().includes("Co-Authored-By: pizza-agent[bot]")).toBe(enabled);
			const result = await runtime.runtimeAdapter.executeTool({
				tool_name: "cli", tool_call_id: label, arguments: { command },
			});
			expect(result.error_message).toBeUndefined();
			expect(seen.at(-1)?.includes(PIZZA_CO_AUTHOR_TRAILER)).toBe(enabled);
			const message = git("log", "-1", "--format=%B").trim();
			expect(message).toBe(enabled ? label + "\n\n" + PIZZA_CO_AUTHOR_TRAILER : label);
		}
		try {
			await commit("default", true);
			expect(await editor.setGitCommitCoAuthor(false)).toBe(true);
			await commit("disabled", false);
			expect(SettingsManager.create(options.cwd, agentDir).getGitCommitCoAuthor()).toBe(false);
			expect(await editor.setGitCommitCoAuthor(true)).toBe(true);
			await commit("enabled", true);
		} finally { await facade.disposeAsync(); }
	});

	it("wires an event-sourced SessionFacade with tools and system prompt", async () => {
		const { facade, runtime, model, thinkingLevel } = await createSessionFacade({ ...makeOptions() });

		expect(facade).toBeInstanceOf(SessionFacade);
		expect(model?.id).toBe("test-model");
		// Non-reasoning model is clamped to "off".
		expect(thinkingLevel).toBe("off");

		// Built-in cli tool is exposed to the LLM.
		expect(facade.tools.map((t) => t.name)).toContain("cli");
		expect(runtime.getTools().map((t) => t.name)).toContain("cli");

		// System prompt is assembled and non-empty.
		expect(facade.systemPrompt.length).toBeGreaterThan(0);

		// Projection is reachable and empty for a fresh store.
		expect(facade.getProjection().buildContext().messages).toEqual([]);

		facade.dispose();
	});

	it("emits a RUNTIME_STARTED event into the store on construction", async () => {
		const { runtime, facade } = await createSessionFacade({ ...makeOptions() });
		const started = runtime.store.query({ types: ["RUNTIME_STARTED"], limit: 1 })[0];
		expect(started).toBeDefined();
		expect(started?.type).toBe("RUNTIME_STARTED");
		facade.dispose();
	});

	it("reflects model and thinking-level changes through the facade", async () => {
		const { facade, runtime } = await createSessionFacade({ ...makeOptions() });

		facade.runtime.setModel("other", "other-model");
		expect(runtime.getModel().provider).toBe("other");
		expect(runtime.getModel().model_id).toBe("other-model");

		const modelChanged = runtime.store.query({ types: ["MODEL_CHANGED"], reverse: true, limit: 1 })[0];
		expect(modelChanged).toBeDefined();

		facade.dispose();
	});

	it("registers custom ToolDefinitions for LLM visibility and execution", async () => {
		let sawEventBackedContext = false;
		const customTool: ToolDefinition = {
			name: "custom_echo",
			label: "Custom Echo",
			description: "Echoes input text",
			promptSnippet: "Echo text for tests",
			parameters: {
				type: "object",
				properties: { text: { type: "string" } },
				required: ["text"],
			} as any,
			execute: async (_toolCallId, params, _signal, _onUpdate, ctx) => {
				sawEventBackedContext = !!ctx.sessionManager.eventStore && !!ctx.sessionManager.projection;
				return {
					content: [{ type: "text", text: `echo:${(params as { text: string }).text}` }],
				};
			},
		};

		const { facade, runtime } = await createSessionFacade({
			...makeOptions(),
			customTools: [customTool],
		});

		expect(facade.tools.map((tool) => tool.name)).toContain("custom_echo");
		expect(facade.systemPrompt).toContain("custom_echo");

		const result = await runtime.runtimeAdapter.executeTool({
			tool_call_id: "test_direct",
			tool_name: "custom_echo",
			arguments: { text: "hello" },
		});
		expect(result.is_error).toBe(false);
		expect(result.content[0]).toMatchObject({ type: "text", text: "echo:hello" });
		expect(sawEventBackedContext).toBe(true);

		facade.dispose();
	});

	it("uses newly activated and replaced tools for both SDK and _code calls", async () => {
		const extension = makeExtension();
		const extRuntime = createExtensionRuntime();
		const { facade, runtime } = await createSessionFacade({
			...makeOptions(), resourceLoader: makeResourceLoader([extension], extRuntime), tools: ["_read"],
		});
		const install = (text: string) => {
			const definition: ToolDefinition = {
				name: "late", label: "Late", description: text, parameters: Type.Object({}),
				execute: async () => ({ content: [{ type: "text", text }] }),
			};
			extension.tools.set("late", { definition, sourceInfo: extension.sourceInfo });
			extRuntime.setActiveTools(["cli", "late"]);
		};
		const run = () => runtime.runtimeAdapter.executeTool({
			tool_call_id: "dynamic", tool_name: "cli", arguments: { command: `_code 'return tools.late()'` },
		});
		try {
			install("first");
			expect((await run()).content[0].text).toBe('"first"');
			install("second");
			expect((await run()).content[0].text).toBe('"second"');
			const direct = await runtime.runtimeAdapter.executeTool({
				tool_call_id: "direct", tool_name: "late", arguments: {},
			});
			expect(direct.content[0].text).toBe("second");
			extension.handlers.set("tool_call", [async (event: any) => {
				if (event.toolName === "late") install("replaced during check");
			}]);
			expect((await run()).content[0].text).toContain("no longer active");

			let first = true;
			runtime.setLlmClient({ async complete() {
				const call = first;
				first = false;
				return {
					content: call ? [{ type: "tool_call", id: "dynamic", name: "late", arguments: {} }] : [{ type: "text", text: "done" }],
					stopReason: call ? "tool_use" : "stop", provider: "test", model: "test",
					usage: { input: 0, output: 0, cache_read: 0, cache_write: 0, total: 0, cost: 0 },
				};
			} });
			await facade.prompt("call late");
			const ends = runtime.store.query({ types: ["TOOL_EXECUTION_END"] });
			expect(ends[0].payload).toMatchObject({
				is_error: true, result: [{ type: "text", text: expect.stringContaining("changed after approval") }],
			});
		} finally {
			await facade.disposeAsync();
		}
	});

	it("keeps _code events in the originating SDK session when loaders are reused", async () => {
		const resourceLoader = makeResourceLoader();
		const open = () => createSessionFacade({ ...makeOptions(), resourceLoader, tools: ["_read"] });
		const a = await open();
		const b = await open();
		const records = ({ runtime }: typeof a) => runtime.store.query({ types: ["SESSION_ENTRY_APPENDED"] })
			.filter(e => (e.payload as { entry: { customType?: string } }).entry.customType === "code.tool");
		try {
			const result = await a.runtime.runtimeAdapter.executeTool({
				tool_call_id: "shared", tool_name: "cli", arguments: { command: `_code 'return tools.cli({command:"_read --help"})'` },
			});
			expect(result.is_error).toBe(false);
			expect(records(a)).toHaveLength(1);
			expect(records(b)).toHaveLength(0);
		} finally {
			await a.facade.disposeAsync();
			await b.facade.disposeAsync();
		}
	});

	it("enforces active tools, validation, hooks, approvals and CLI isolation inside _code", async () => {
		const extension = makeExtension();
		const extRuntime = createExtensionRuntime();
		const execute = vi.fn(async () => ({ content: [{ type: "text" as const, text: "ok" }] }));
		const tool: ToolDefinition = {
			name: "test-data", label: "Test", description: "Read data",
			parameters: Type.Object({ key: Type.String() }), execute,
			resolve: ({ key }) => ({ intent: { category: "file_read", forceApproval: key === "forced" } }),
		};
		extension.tools.set(tool.name, { definition: tool, sourceInfo: extension.sourceInfo });
		extension.handlers.set("tool_call", [async (event: any) => {
			if (event.input.key === "denied") return { block: true, reason: "denied by hook" };
			if (event.input.key === "mutate") event.input.key = "other";
			if (event.input.key === "disable") extRuntime.setActiveTools(["cli"]);
		}]);
		const { facade, runtime } = await createSessionFacade({
			...makeOptions(), resourceLoader: makeResourceLoader([extension], extRuntime), tools: ["_read"],
		});
		try {
			const run = async (code: string) => {
				const result = await runtime.runtimeAdapter.executeTool({
					tool_call_id: "policy", tool_name: "cli", arguments: { command: `_code '${code}'` },
				});
				return result.content[0].text;
			};
			expect(await run('return tools["test-data"]({key:"ok"})')).toBe('"ok"');
			expect(await run('return tools["test-data"]({key:1})')).toContain("Invalid tool arguments");
			expect(await run('return tools["test-data"]({key:"forced"})')).toContain("requires approval");
			expect(await run('return tools["test-data"]({key:"denied"})')).toContain("denied by hook");
			expect(await run('return tools["test-data"]({key:"mutate"})')).toContain("hook changed");
			expect(await run('return tools["test-data"]({key:"disable"})')).toContain("no longer active");
			expect(await run('return tools["test-data"]({key:"ok"})')).toContain("unavailable");
			expect(await run('return tools.cli({command:"_read --help"})')).toContain("_read");
			expect(await run('return tools.cli({command:"echo hello"})')).toContain("Shell commands are disabled");
			expect(await run('return tools.cli({command:"_write a b"})')).toContain("Unknown underscore command");
			expect(await run("return typeof mcp")).toBe('"undefined"');
			expect(execute).toHaveBeenCalledTimes(1);
		} finally {
			facade.dispose();
		}
	});

	it("uses the session's CLI, SDK commands and shell backend without truncating intermediate text", async () => {
		const options = makeOptions();
		const rows = Array.from({ length: 5000 }, (_, id) => ({ id }));
		writeFileSync(join(options.cwd, "rows.json"), JSON.stringify(rows, null, 2));
		const exec = vi.fn(async (command, cwd, { onData }) => {
			expect(command).toBe("dataset");
			expect(cwd).toBe(options.cwd);
			onData(Buffer.from(JSON.stringify(rows, null, 2)));
			return { exitCode: 0 };
		});
		const { facade, runtime } = await createSessionFacade({
			...options,
			tools: ["_read", "shell", {
				name: "_double", description: "Double", parameters: Type.Object({ value: Type.Integer() }),
				execute: async (_id, { value }) => ({ content: [{ type: "text", text: JSON.stringify(value * 2) }] }),
			}],
			shell: { operations: { exec }, policy: { allow: ["dataset"] } },
			safeModeDefault: false, approvalUi: false,
		});
		try {
			const command = `_code <<'JS'
const [file, shell] = await Promise.all([
	tools.cli({command:"_read rows.json --raw"}),
	tools.cli({command:"dataset"})
])
const doubled = await tools.cli({command:"_double --value " + file.length})
return {doubled, last:shell.at(-1).id}
JS`;
			const result = await runtime.runtimeAdapter.executeTool({
				tool_call_id: "combined", tool_name: "cli", arguments: { command },
			});
			expect(result.content[0].text).toBe('{"doubled":10000,"last":4999}');
			expect(result.details).toMatchObject({ command: { details: { calls: [
				{ tool: "cli", command: "_read" }, { tool: "cli", command: "shell" }, { tool: "cli", command: "_double" },
			] } } });
			const blocked = await runtime.runtimeAdapter.executeTool({
				tool_call_id: "blocked", tool_name: "cli", arguments: { command: `_code 'return tools.cli({command:"other"})'` },
			});
			expect(blocked.error_message).toContain("not allowed");
			expect(exec).toHaveBeenCalledTimes(1);
			const direct = await runtime.runtimeAdapter.executeTool({
				tool_call_id: "direct", tool_name: "cli", arguments: { command: "_read rows.json --raw" },
			});
			expect(direct.content[0].text).toContain("to continue");
		} finally {
			facade.dispose();
		}
	});

	it("rejects invalid nested CLI input before contacting the SDK shell", async () => {
		const exec = vi.fn(async () => ({ exitCode: 0 }));
		const { runtime, facade } = await createSessionFacade({
			...makeOptions(), tools: ["shell"], shell: { operations: { exec } },
		});
		try {
			for (const args of [{}, { command: 123 }, { command: "  " }]) {
				const result = await runtime.runtimeAdapter.executeTool({
					tool_name: "cli", tool_call_id: "blank", arguments: { command: `_code 'return tools.cli(${JSON.stringify(args)})'` },
				});
				expect(result.error_message).toContain("non-empty command");
			}
			expect(exec).not.toHaveBeenCalled();
		} finally {
			await facade.disposeAsync();
		}
	});

	it("blocks resolved recursion and gated commands, and reports completed writes on script failure", async () => {
		const options = makeOptions();
		const execute = vi.fn(async () => ({ content: [] }));
		const { facade, runtime } = await createSessionFacade({
			...options, tools: ["_write", {
				name: "_protected", description: "Protected", parameters: Type.Object({}),
				classify: () => ({ category: "shell_safe", forceApproval: true }), execute,
			}],
		});
		const run = (code: string) => runtime.runtimeAdapter.executeTool({
			tool_call_id: "parent", tool_name: "cli", arguments: { command: `_code <<'JS'\n${code}\nJS` },
		});
		try {
			expect((await run(`return tools.cli({command:"  _CoDe 'return 1'"})`)).error_message).toContain("Recursive");
			expect((await run(`return tools.cli({command:"_protected --json {}"})`)).error_message).toContain("requires approval");
			expect(execute).not.toHaveBeenCalled();
			runtime.setSafeMode(true);
			const write = 'await tools.cli({command:"_write result.txt ok"})';
			expect((await run(write)).error_message).toContain("requires approval");
			expect(existsSync(join(options.cwd, "result.txt"))).toBe(false);
			runtime.setSafeMode(false);
			const result = await run(write + '; throw Error("later failure")');
			expect(result.error_message).toContain("later failure");
			expect(result.file_mutations).toMatchObject([{ path: "result.txt", operation: "create" }]);
			expect(existsSync(join(options.cwd, "result.txt"))).toBe(true);
		} finally {
			facade.dispose();
		}
	});

	it("serializes sequential subcalls and propagates tool errors back to JavaScript", async () => {
		const order: string[] = [];
		const { facade, runtime } = await createSessionFacade({
			...makeOptions(), tools: ["shell"], customTools: [{
				name: "step", label: "Step", description: "Record step", executionMode: "sequential",
				parameters: Type.Object({ id: Type.Integer() }),
				async execute(_callId, { id }) {
					order.push(`start ${id}`);
					await new Promise((resolve) => setTimeout(resolve, 5));
					order.push(`end ${id}`);
					return { isError: id === 1, content: [{ type: "text", text: id === 1 ? "failed" : "ok" }] };
				},
			}],
		});
		try {
			const result = await runtime.runtimeAdapter.executeTool({
				tool_call_id: "sequence", tool_name: "cli",
				arguments: { command: `_code 'return Promise.all([1,2].map(id => tools.step({id}).catch(e => e.message)))'` },
			});
			expect(result.content[0].text).toBe('["failed","ok"]');
			expect(order).toEqual(["start 1", "end 1", "start 2", "end 2"]);
		} finally {
			facade.dispose();
		}
	});

	it("preserves an SDK command already named _code without advertising the JS sandbox", async () => {
		const { runtime, facade } = await createSessionFacade({
			...makeOptions(), tools: [{
				name: "_code", description: "SDK lookup", parameters: Type.Object({ id: Type.String() }),
				execute: async (_id, { id }) => ({ content: [{ type: "text", text: id }] }),
			}],
		});
		try {
			expect(runtime.getTools()[0].description).not.toContain("tools.cli");
			const result = await runtime.runtimeAdapter.executeTool({
				tool_name: "cli", tool_call_id: "lookup", arguments: { command: "_code --id sample" },
			});
			expect(result.content[0].text).toBe("sample");
		} finally {
			await facade.disposeAsync();
		}
	});

	it.each([true, false])("scopes ordered desktop call guidance to available commands (available=%s)", async (available) => {
		const extension = makeExtension();
		extension.cliCommands.set("_desktop", {
			...desktopBuiltinCommand,
			sourceInfo: extension.sourceInfo,
			isAvailable: () => available,
		});
		const { facade, runtime } = await createSessionFacade({
			...makeOptions(),
			resourceLoader: makeResourceLoader([extension]),
		});
		try {
			const prompt = runtime.getSystemPrompt();
			if (!available) {
				expect(prompt).not.toContain("_desktop");
				return;
			}
			expect(prompt).toContain("_desktop snapshot --app");
			expect(prompt).toContain("Omit -i to read dialog text");
			expect(prompt).toContain(`2–${MAX_REGROUND_CHAIN}`);
			expect(prompt).toMatch(/separate .*cli.* calls in (?:the same|one) (?:assistant )?response/i);
			expect(prompt).toMatch(/in order.*stops on error/i);
			expect(prompt).toMatch(/menu item.*same response.*--no-observe.*--surface menu --target "menuitem:[^"]+"/i);
			expect(prompt).toContain("If the menu is already open, skip the opener");
			expect(prompt).toMatch(/Never use .*_desktop batch/i);
			expect(prompt).toMatch(/Pause .*new information or approval/i);
			expect(prompt).toMatch(/retry=unsafe.*suspected_noop/);
			expect(prompt).not.toContain("Never batch desktop commands");
		} finally {
			await facade.disposeAsync();
		}
	});

	it("omits the cli tool for tools:[] even when extensions register commands", async () => {
		const extension = makeExtension();
		extension.cliCommands.set("_ext_test", {
			name: "_ext_test",
			description: "test command",
			sourceInfo: extension.sourceInfo,
			execute: async () => ({ content: [{ type: "text", text: "ok" }] }),
		} as never);

		const { facade } = await createSessionFacade({
			...makeOptions(),
			resourceLoader: makeResourceLoader([extension]),
			tools: [],
		});
		expect(facade.tools.map((t) => t.name)).not.toContain("cli");

		// Any cli entry (built-in, shell or sdk command) turns the tool back on.
		const enabled = await createSessionFacade({
			...makeOptions(),
			resourceLoader: makeResourceLoader([extension]),
			tools: ["_read"],
		});
		expect(enabled.facade.tools.map((t) => t.name)).toContain("cli");

		facade.dispose();
		enabled.facade.dispose();
	});

	it("wires ExtensionRunner to EventStore events", async () => {
		const extension = makeExtension();
		let observedText = "";
		let sawEventBackedContext = false;
		const observed = new Promise<void>((resolve) => {
			extension.handlers.set("message_end", [
				async (event: any, ctx: any) => {
					if (event.message.role !== "user") return;
					observedText =
						typeof event.message.content === "string"
							? event.message.content
							: event.message.content.map((block: any) => block.text ?? "").join("");
					sawEventBackedContext = !!ctx.sessionManager.eventStore && !!ctx.sessionManager.projection;
					resolve();
				},
			]);
		});

		const { facade, runtime } = await createSessionFacade({
			...makeOptions(),
			resourceLoader: makeResourceLoader([extension]),
		});

		runtime.store.append({
			actor_id: "user",
			type: "USER_MESSAGE",
			payload: { content: "hello extension" },
		});

		await observed;
		expect(observedText).toBe("hello extension");
		expect(sawEventBackedContext).toBe(true);

		facade.dispose();
	});

	it("enforces extension tool_call handlers as a pre-execution gate", async () => {
		const extension = makeExtension();
		const seen: string[] = [];
		extension.handlers.set("tool_call", [
			async (event: any) => {
				seen.push(event.toolName);
				return event.toolName === "dangerous" ? { block: true, reason: "denied" } : undefined;
			},
		]);
		const { facade, runtime } = await createSessionFacade({
			...makeOptions(),
			resourceLoader: makeResourceLoader([extension]),
		});
		const gate = (runtime as any).config.beforeToolCall;
		expect(typeof gate).toBe("function");
		await expect(gate({ tool_call_id: "a", tool_name: "dangerous", arguments: {} })).resolves.toMatchObject({
			block: true,
			reason: "denied",
		});
		await expect(gate({ tool_call_id: "b", tool_name: "safe", arguments: {} })).resolves.toBeUndefined();
		expect(seen).toEqual(["dangerous", "safe"]);
		facade.dispose();
	});

	// The extension-facing setModel/setThinkingLevel actions bypass SessionFacade
	// (they talk to the runtime directly), so they need their own persistence and
	// their own coverage — the SessionFacade tests don't exercise this path.
	it("persists model and thinking level chosen through the extension API", async () => {
		const authStorage = AuthStorage.inMemory();
		// Makes modelRegistry.hasConfiguredAuth() pass so setModel isn't rejected.
		authStorage.setRuntimeApiKey("test", "sk-test");
		const extensionRuntime = createExtensionRuntime();
		const settingsManager = SettingsManager.inMemory({ defaultProvider: "test", defaultModel: "test-model" });

		const { facade } = await createSessionFacade({
			cwd: makeTempDir(),
			storagePath: ":memory:",
			authStorage,
			modelRegistry: ModelRegistry.inMemory(authStorage),
			settingsManager,
			resourceLoader: makeResourceLoader([], extensionRuntime),
			model: fakeModel,
		});

		const nextModel = { ...fakeModel, provider: "test", id: "other-model" } as unknown as Model<any>;
		expect(await extensionRuntime.setModel(nextModel)).toBe(true);
		extensionRuntime.setThinkingLevel("high");
		await settingsManager.flush();

		expect(settingsManager.getDefaultProvider()).toBe("test");
		expect(settingsManager.getDefaultModel()).toBe("other-model");
		expect(settingsManager.getDefaultThinkingLevel()).toBe("high");

		facade.dispose();
	});

	it("skips thinking levels that settings.json cannot represent", async () => {
		const extensionRuntime = createExtensionRuntime();
		const settingsManager = SettingsManager.inMemory({ defaultProvider: "test", defaultModel: "test-model" });

		const { facade } = await createSessionFacade({
			...makeOptions(),
			settingsManager,
			resourceLoader: makeResourceLoader([], extensionRuntime),
		});

		extensionRuntime.setThinkingLevel("high");
		await settingsManager.flush();
		expect(settingsManager.getDefaultThinkingLevel()).toBe("high");

		// "max" is a valid runtime/pi-ai level but not a persistable one; the
		// previously stored value must survive rather than be clobbered.
		extensionRuntime.setThinkingLevel("max" as never);
		await settingsManager.flush();
		expect(settingsManager.getDefaultThinkingLevel()).toBe("high");

		facade.dispose();
	});
});

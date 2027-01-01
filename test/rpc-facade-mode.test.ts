import { createInteraction } from "../src/core/interaction/store.js";
import { CloudAccount } from "../src/core/account/cloud-account.js";
import { handleMobile } from "../src/core/account/mobile-session.js";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { initializeMainAgent } from "../src/core/agent/main-agent.js";
import { SqliteEventStore } from "../src/core/event-store/sqlite-store.js";
import type { ContentBlock, EventBase } from "../src/core/event-store/types.js";
import type { ToolRegistry } from "../src/core/intent/types.js";
import type { ModelRegistry } from "../src/core/models/model-registry.js";
import type { Model } from "@earendil-works/pi-ai/compat";
import { fauxAssistantMessage, registerFauxProvider } from "@earendil-works/pi-ai/compat";
import { AuthStorage } from "../src/core/auth/auth-storage.js";
import { ModelRegistry as RealModelRegistry } from "../src/core/models/model-registry.js";
import { ProcessManager } from "../src/core/processes/manager.js";
import { SessionManager } from "../src/core/projection/session-manager.js";
import type { LLMClient, LLMResponse } from "../src/core/runtime/llm-types.js";
import { EventSourcedRuntime } from "../src/core/runtime/runtime.js";
import { DefaultPackageManager } from "../src/core/skills/package-manager.js";
import type { ResourceLoader } from "../src/core/config/resource-loader.js";
import { createSessionFacade } from "../src/core/session/session-facade-factory.js";
import { SessionFacade } from "../src/core/session/session-facade.js";
import { SettingsManager } from "../src/core/config/settings-manager.js";
import { runRpcModeWithFacade } from "../packages/rpc/rpc-mode.js";
import { RadarEngine, radarMarker } from "../src/core/radar/engine.js";
import type { RadarSnapshot, WatchPreview } from "../packages/protocol/radar.js";

const rpcIo = vi.hoisted(() => ({
	outputLines: [] as string[],
	lineHandler: undefined as ((line: string) => void) | undefined,
}));

vi.mock("../src/core/exec/output-guard.js", () => ({
	takeOverStdout: vi.fn(),
	writeRawStdout: (line: string) => {
		rpcIo.outputLines.push(line);
	},
}));

vi.mock("../packages/tui/theme/theme.js", async (importOriginal) => ({
	...(await importOriginal<Record<string, unknown>>()),
	theme: {},
}));

vi.mock("../packages/rpc/jsonl.js", () => ({
	attachJsonlLineReader: vi.fn((_stream: NodeJS.ReadableStream, onLine: (line: string) => void) => {
		rpcIo.lineHandler = onLine;
		return () => {};
	}),
	serializeJsonLine: (value: unknown) => `${JSON.stringify(value)}\n`,
}));

const tempDirs: string[] = [];
const openFacades: SessionFacade[] = [];

const emptyRegistry: ToolRegistry = {
	get: () => undefined,
	list: () => [],
};

function makeTempDir(): string {
	const dir = join(tmpdir(), `pizza-rpc-facade-${Date.now()}-${Math.random().toString(36).slice(2)}`);
	mkdirSync(dir, { recursive: true });
	tempDirs.push(dir);
	return dir;
}

function makeTextResponse(text: string): LLMResponse {
	return {
		content: [{ type: "text", text } as ContentBlock],
		provider: "test",
		model: "test-model",
		usage: { input: 0, output: 0, cache_read: 0, cache_write: 0, total: 0, cost: 0 },
		stopReason: "stop",
	};
}

function createFacade(client?: LLMClient, modelRegistry?: ModelRegistry, resourceLoader?: ResourceLoader): SessionFacade {
	const cwd = makeTempDir();
	const store = new SqliteEventStore(`rpc-facade-${Date.now()}`, join(cwd, "events.sqlite"));
	const sessionManager = new SessionManager(store, store);
	sessionManager.createSession("user_explicit", "Initial");
	const runtime = new EventSourcedRuntime({
		cwd,
		agentDir: cwd,
		store,
		sessionManager,
		toolRegistry: emptyRegistry,
		llmClient: client ?? {
			async complete(): Promise<LLMResponse> {
				return makeTextResponse("rpc facade done");
			},
		},
		systemPrompt: "rpc facade test",
		model: { provider: "test", model_id: "test-model" },
		tools: [],
	});
	const facade = new SessionFacade({
		runtime,
		settingsManager: SettingsManager.inMemory({ defaultProvider: "test", defaultModel: "test-model" }),
		modelRegistry,
		resourceLoader,
		disposers: [() => store.close()],
	});
	openFacades.push(facade);
	return facade;
}

function parseOutputLines(): Array<Record<string, unknown>> {
	return rpcIo.outputLines
		.flatMap((line) => line.split("\n"))
		.filter((line) => line.trim().length > 0)
		.map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe("runRpcModeWithFacade", () => {
	const pathEnvKeys = ["HOME", "PIZZA_HOME", "PATH", "PIZZA_LOGIN_SHELL_PATH", "PIZZA_LOGIN_SHELL_PATH_AT"] as const;
	let originalEnv: Partial<Record<(typeof pathEnvKeys)[number], string>> = {};

	beforeEach(() => {
		originalEnv = Object.fromEntries(pathEnvKeys.map((k) => [k, process.env[k]]));
		// Isolate ALL ~/.pizza writes (scheduler tasks.json, runs.jsonl, ...).
		// Without this, scheduled-task tests pollute the real user home with
		// rpc-facade-* workspace dirs containing live-looking tasks.
		process.env.PIZZA_HOME = makeTempDir();
		process.env.HOME = process.env.PIZZA_HOME;
		process.env.PATH = makeTempDir();
		process.env.PIZZA_LOGIN_SHELL_PATH = "";
		process.env.PIZZA_LOGIN_SHELL_PATH_AT = String(Date.now());
	});

	afterEach(() => {
		for (const key of pathEnvKeys) {
			if (originalEnv[key] === undefined) delete process.env[key];
			else process.env[key] = originalEnv[key];
		}
		rpcIo.outputLines = [];
		rpcIo.lineHandler = undefined;
		for (const facade of openFacades.splice(0)) facade.dispose();
		for (const dir of tempDirs.splice(0)) {
			if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
		}
		vi.restoreAllMocks();
	});

	it("exposes a text-only view of the foreground Main session to the desktop mobile host", async () => {
		const attach = vi.spyOn(CloudAccount.prototype, "attachMobile");
		const facade = createFacade();
		const mainDir = makeTempDir();
		initializeMainAgent(mainDir);
		Object.defineProperty(facade, "mainAgent", { value: { mainDir, memoryDir: join(mainDir, "memory") } });
		void runRpcModeWithFacade(facade);
		await vi.waitFor(() => expect(attach).toHaveBeenCalledOnce());
		const [main] = attach.mock.calls[0];
		const { session_id } = facade.getProjection().getDescriptor();
		expect(main.session()).toEqual({ sessionId: session_id, running: false });
		await main.prompt(session_id, "hello from iPhone");
		await vi.waitFor(() => expect(main.session().running).toBe(false));
		expect(main.messages()).toEqual([
			{ id: expect.any(String), at: expect.any(Number), role: "user", text: "hello from iPhone" },
			{ id: expect.any(String), at: expect.any(Number), role: "assistant", text: "rpc facade done" },
		]);
		const eventId = main.messages()[0].id!;
		const fork = { type: "fork" as const, eventId, sessionId: session_id };
		expect(handleMobile(main, fork, vi.fn())).toEqual({});
		const next = main.session().sessionId;
		expect(next).not.toBe(session_id);
		expect(main.details?.().activity).toContainEqual(expect.objectContaining({ kind: "branch", sessionId: next }));
		expect(handleMobile(main, fork, vi.fn())).toEqual({ error: "stale" });
		expect(main.activate?.(session_id)).toBe(true);
		expect(main.messages()[0].id).toBe(eventId);
	});

	it.each(["allow", "deny"] as const)("resolves a live Main approval exactly once on mobile (%s)", async decision => {
		const attach = vi.spyOn(CloudAccount.prototype, "attachMobile");
		const execute = vi.fn(async () => ({ content: [{ type: "text" as const, text: "done" }], is_error: false }));
		vi.spyOn(emptyRegistry, "get").mockImplementation(name => name === "cli" ? {
			execute, getMetadata: () => ({ name, category: "shell_moderate", defaultRisk: "moderate" }),
		} : undefined);
		let started = false;
		const facade = createFacade({
			async complete() {
				if (started) return makeTextResponse("finished");
				started = true;
				return {
					...makeTextResponse(""),
					stopReason: "tool_use",
					content: [{ type: "tool_call", id: "write", name: "cli", arguments: { command: "echo hi > out.txt" } }],
				};
			},
		});
		facade.runtime.setSafeMode(true);
		facade.runtime.setApprovalHandler({ requestApproval() {}, cancelApproval() {} });
		const mainDir = makeTempDir();
		initializeMainAgent(mainDir);
		Object.defineProperty(facade, "mainAgent", { value: { mainDir, memoryDir: join(mainDir, "memory") } });
		void runRpcModeWithFacade(facade);
		await vi.waitFor(() => expect(attach).toHaveBeenCalledOnce());
		const [main] = attach.mock.calls[0];
		const alert = vi.spyOn(attach.mock.results[0].value, "pending");
		const { sessionId } = main.session();
		const turn = main.prompt(sessionId, "write a file");
		await vi.waitFor(() => expect(alert).toHaveBeenCalledWith("main", [{ sessionId, intentId: expect.any(String) }]));
		const { snapshot } = handleMobile(main, { type: "snapshot" }, vi.fn());
		expect(snapshot?.approvals).toMatchObject([{ detail: "echo hi > out.txt", desktopOnly: false }]);
		const intentId = snapshot!.approvals![0].id;
		const request = { type: "decision", sessionId, intentId, turnId: snapshot!.turnId!, decision } as const;
		expect(handleMobile(main, request, vi.fn())).toEqual({});
		expect(handleMobile(main, request, vi.fn())).toEqual({ error: "stale" });
		rpcIo.lineHandler!(JSON.stringify({ id: "desktop", type: decision === "allow" ? "reject" : "approve", intentEventId: intentId }));
		await vi.waitFor(() => expect(parseOutputLines().find(row => row.id === "desktop")).toMatchObject({
			success: false, error: "Approval is no longer pending",
		}));
		await turn;
		await vi.waitFor(() => expect(alert).toHaveBeenLastCalledWith("main", []));
		expect(execute).toHaveBeenCalledTimes(decision === "allow" ? 1 : 0);
		const events = facade.runtime.store.query({ types: ["USER_APPROVAL", "USER_REJECTION"] });
		expect(events).toMatchObject([decision === "allow"
			? { type: "USER_APPROVAL", payload: { intent_event_id: intentId, scope: "once" } }
			: { type: "USER_REJECTION", payload: { intent_event_id: intentId } }]);
	});

	it("releases the mobile connection and RPC listeners when Main is disposed in process", async () => {
		const before = [process.listenerCount("SIGTERM"), process.stdin.listenerCount("end")];
		const attach = vi.spyOn(CloudAccount.prototype, "attachMobile");
		const facade = createFacade();
		const mainDir = makeTempDir();
		initializeMainAgent(mainDir);
		Object.defineProperty(facade, "mainAgent", { value: { mainDir, memoryDir: join(mainDir, "memory") } });
		void runRpcModeWithFacade(facade);
		await vi.waitFor(() => expect(rpcIo.lineHandler).toBeDefined());
		const close = vi.spyOn(attach.mock.results[0].value, "close");
		facade.dispose();
		expect(close).toHaveBeenCalledOnce();
		expect([process.listenerCount("SIGTERM"), process.stdin.listenerCount("end")]).toEqual(before);
	});

	it("reads and toggles the Git co-author default and rejects non-boolean values", async () => {
		const facade = createFacade();
		void runRpcModeWithFacade(facade);
		await vi.waitFor(() => expect(rpcIo.lineHandler).toBeDefined());
		const request = async (id: string, enabled?: unknown) => {
			const type = enabled === undefined ? "get_git_commit_co_author" : "set_git_commit_co_author";
			rpcIo.lineHandler!(JSON.stringify({ id, type, enabled }));
			return vi.waitFor(() => {
				const response = parseOutputLines().find(row => row.id === id);
				expect(response).toBeDefined();
				return response;
			});
		};
		expect(await request("default")).toMatchObject({ success: true, data: { enabled: true } });
		expect(await request("disable", false)).toMatchObject({ success: true, data: { enabled: false } });
		expect(await request("invalid", "true")).toMatchObject({ success: false });
		expect(await request("after")).toMatchObject({ data: { enabled: false } });
		expect(await request("enable", true)).toMatchObject({ data: { enabled: true } });
	});

	it("scopes Radar to the attached workspace", async () => {
		const facade = createFacade();
		void runRpcModeWithFacade(facade);
		await vi.waitFor(() => expect(rpcIo.lineHandler).toBeDefined());
		const workspaceId = facade.getProjection().getDescriptor().workspace_id;
		const command = { type: "radar", workspaceId, request: { op: "list" } };
		rpcIo.lineHandler!(JSON.stringify({ ...command, id: "list" }));
		rpcIo.lineHandler!(JSON.stringify({ ...command, id: "wrong", workspaceId: "/other" }));
		await vi.waitFor(() => {
			expect(parseOutputLines()).toContainEqual(expect.objectContaining({ id: "list", success: true, data: expect.objectContaining({ rules: [] }) }));
			expect(parseOutputLines()).toContainEqual(expect.objectContaining({ id: "wrong", success: false }));
		});
	});

	async function startMainWithRadar() {
		const cwd = makeTempDir();
		const { facade, runtime, processes, setRadarEngine } = await createSessionFacade({
			cwd, agentDir: makeTempDir(), storagePath: ":memory:", isMainAgent: true, enableProcesses: true,
			authStorage: AuthStorage.inMemory(), modelRegistry: RealModelRegistry.inMemory(AuthStorage.inMemory()),
			settingsManager: SettingsManager.inMemory(),
		});
		openFacades.push(facade);
		void runRpcModeWithFacade(facade, {
			setRadarEngine: engine => {
				setRadarEngine?.(engine);
				facade.addDisposer(() => engine?.dispose());
			},
			setSchedulerEngine: engine => facade.addDisposer(() => engine?.dispose()),
		});
		await vi.waitFor(() => expect(rpcIo.lineHandler).toBeDefined());
		return { facade, runtime, processes, cwd };
	}

	it("shares Main's watch drafts with its UI and rejects another workspace's requests", async () => {
		const { runtime, cwd } = await startMainWithRadar();
		const send = async (id: string, command: object) => {
			rpcIo.lineHandler!(JSON.stringify({ ...command, id }));
			return vi.waitUntil(() => parseOutputLines().find(line => line.id === id));
		};
		const workspaceId = runtime.store.workspace_id;
		expect(await send("state", { type: "get_state" })).toMatchObject({ data: { isMainAgent: true, radarWorkspaceId: workspaceId } });
		const list = { type: "radar", workspaceId, request: { op: "list" } };
		expect(await send("other", { ...list, workspaceId: "/other" })).toMatchObject({ success: false, error: "Workspace mismatch" });

		const draft = await runtime.runtimeAdapter.executeTool({
			tool_call_id: "propose", tool_name: "cli", arguments: { command: '_radar propose-command "Main watch" "echo healthy"' },
		});
		expect(draft.is_error).toBe(false);
		const snapshot = (await send("list", { ...list, workspaceId: cwd })).data as RadarSnapshot;
		expect(snapshot).toMatchObject({ owner: true, watches: [], watchDraft: { name: "Main watch" } });
		expect(existsSync(radarMarker())).toBe(false);

		const preview = (await send("preview", { ...list, request: { op: "testWatch", spec: snapshot.watchDraft } })).data as WatchPreview;
		expect(preview.probe?.snippet).toContain("healthy");
		const enabled = (await send("enable", { ...list, request: { op: "createWatch", ticket: preview.ticket } })).data as RadarSnapshot;
		expect(enabled.watches).toMatchObject([{ name: "Main watch", enabled: true }]);
		expect(existsSync(radarMarker())).toBe(true);
		expect(existsSync(radarMarker(workspaceId))).toBe(false);
		const { id: watchId, revision } = enabled.watches[0];
		expect(await send("pause", { ...list, request: { op: "pauseWatch", watchId, revision } })).toMatchObject({ success: true });
		expect(existsSync(radarMarker())).toBe(false);
	});

	it("observes successful Main shell commands for PR tracking without enabling background processes", async () => {
		const { facade, runtime, processes, cwd } = await startMainWithRadar();
		expect(processes).toBeUndefined();
		const observed = vi.spyOn(RadarEngine.prototype, "observeCommand").mockResolvedValue(undefined);
		process.env.PATH = originalEnv.PATH;
		const sessionId = facade.getProjection().getDescriptor().session_id;
		const command = "git --version";
		await runtime.runtimeAdapter.executeTool({ tool_call_id: "git", tool_name: "cli", arguments: { command } });
		expect(observed).toHaveBeenCalledWith(cwd, sessionId, command, expect.stringContaining("git version"));
		rpcIo.lineHandler!(JSON.stringify({ id: "user-git", type: "bash", command }));
		await vi.waitFor(() => expect(observed).toHaveBeenCalledTimes(2));
	});

	it("returns backend capabilities and preserves the request ID on unsupported commands", async () => {
		const facade = createFacade();
		void runRpcModeWithFacade(facade);
		await vi.waitFor(() => expect(rpcIo.lineHandler).toBeDefined());
		rpcIo.lineHandler!(JSON.stringify({ id: "capabilities", type: "get_state" }));
		rpcIo.lineHandler!(JSON.stringify({ id: "unsupported", type: "unknown_future_command" }));
		await vi.waitFor(() => {
			expect(parseOutputLines()).toContainEqual(expect.objectContaining({ id: "capabilities", data: expect.objectContaining({ capabilities: { mcpManagement: true, mainProfile: false, interactions: false } }) }));
			expect(parseOutputLines()).toContainEqual(expect.objectContaining({ id: "unsupported", success: false, error: "Unknown command: unknown_future_command" }));
		});
	});

	it("gates profile commands by main capability and reads identity through RPC", async () => {
		const facade = createFacade();
		void runRpcModeWithFacade(facade);
		await vi.waitFor(() => expect(rpcIo.lineHandler).toBeDefined());
		rpcIo.lineHandler!(JSON.stringify({ id: "denied-dream", type: "main_dreaming", enabled: true }));
		await vi.waitFor(() => expect(parseOutputLines()).toContainEqual(expect.objectContaining({ id: "denied-dream", success: false })));
		rpcIo.lineHandler!(JSON.stringify({ id: "denied", type: "main_profile" }));
		await vi.waitFor(() => expect(parseOutputLines()).toContainEqual(expect.objectContaining({ id: "denied", success: false })));
		const mainDir = makeTempDir();
		mkdirSync(join(mainDir, "memory"));
		writeFileSync(join(mainDir, "SOUL.md"), "# Identity\n\nName: Atlas\n\nClear and curious.");
		Object.defineProperty(facade, "mainAgent", { value: { mainDir, memoryDir: join(mainDir, "memory") } });
		rpcIo.lineHandler!(JSON.stringify({ id: "profile", type: "main_profile" }));
		rpcIo.lineHandler!(JSON.stringify({ id: "main-state", type: "get_state" }));
		rpcIo.lineHandler!(JSON.stringify({ id: "document", type: "main_document_read", sourceId: "SOUL.md" }));
		await vi.waitFor(() => {
			expect(parseOutputLines()).toContainEqual(expect.objectContaining({ id: "profile", success: true, data: expect.objectContaining({ soul: expect.objectContaining({ name: "Atlas", initialized: true }) }) }));
			expect(parseOutputLines()).toContainEqual(expect.objectContaining({ id: "main-state", data: expect.objectContaining({ isMainAgent: true, capabilities: { mcpManagement: true, mainProfile: true, interactions: false } }) }));
			expect(parseOutputLines()).toContainEqual(expect.objectContaining({ id: "document", success: true, data: expect.objectContaining({ sourceId: "SOUL.md" }) }));
		});
	});

	it("exposes the nightly toggle only on a persistent Main and keeps dream runs out of chat", async () => {
		const cwd = makeTempDir();
		initializeMainAgent(cwd);
		const { facade } = await createSessionFacade({
			cwd, agentDir: makeTempDir(), storagePath: ":memory:", isMainAgent: true, enableDreaming: true,
			authStorage: AuthStorage.inMemory(), modelRegistry: RealModelRegistry.inMemory(AuthStorage.inMemory()),
			settingsManager: SettingsManager.inMemory(),
		});
		openFacades.push(facade);
		facade.dreaming!.setEnabled(false);
		const client = vi.fn(async () => makeTextResponse(JSON.stringify({ summary: "A quiet day.", lessons: [], open: [], conflicts: [], memories: [] })));
		facade.runtime.setLlmClient({ complete: client });
		const manager = facade.runtime.sessionManager!;
		facade.runtime.store.append({ type: "USER_MESSAGE", actor_id: "user", timestamp: new Date(2026, 4, 1, 12).getTime(), payload: { content: "A small milestone." } });
		manager.createSession("user_explicit", "blank");
		const selected = manager.getActiveSessionId();
		void runRpcModeWithFacade(facade);
		await vi.waitFor(() => expect(rpcIo.lineHandler).toBeDefined());
		const send = (request: object) => rpcIo.lineHandler!(JSON.stringify(request));
		send({ id: "wrong", type: "main_dreaming", enabled: "false" });
		send({ id: "on", type: "main_dreaming", enabled: true });
		await vi.waitFor(() => {
			expect(parseOutputLines()).toContainEqual(expect.objectContaining({ id: "wrong", success: false }));
			expect(parseOutputLines()).toContainEqual(expect.objectContaining({ id: "on", data: { enabled: true } }));
		});
		await facade.dreaming!.tick(new Date(2026, 4, 2, 3).getTime());
		expect(client).toHaveBeenCalledOnce();
		expect(manager.getActiveSessionId()).toBe(selected);
		send({ id: "state", type: "main_profile" });
		send({ id: "chat", type: "get_messages" });
		await vi.waitFor(() => {
			expect(parseOutputLines().find(r => r.id === "state")).toMatchObject({ data: { dreaming: { enabled: true, status: "completed", date: "2026-05-01" } } });
			expect(parseOutputLines().find(r => r.id === "chat")).toMatchObject({ data: { messages: [] } });
		});
	});

	it("writes main documents through the same RPC and rejects stale revisions", async () => {
		const facade = createFacade();
		void runRpcModeWithFacade(facade);
		await vi.waitFor(() => expect(rpcIo.lineHandler).toBeDefined());
		rpcIo.lineHandler!(JSON.stringify({ id: "denied-write", type: "main_document_write", sourceId: "SOUL.md", content: "No", expectedRevision: "0".repeat(64) }));
		await vi.waitFor(() => expect(parseOutputLines()).toContainEqual(expect.objectContaining({ id: "denied-write", success: false })));
		const mainDir = makeTempDir();
		writeFileSync(join(mainDir, "SOUL.md"), "# Identity\n\nName: Atlas");
		Object.defineProperty(facade, "mainAgent", { value: { mainDir, memoryDir: join(mainDir, "memory") } });
		rpcIo.lineHandler!(JSON.stringify({ id: "edit-base", type: "main_document_read", sourceId: "SOUL.md" }));
		await vi.waitFor(() => expect(parseOutputLines()).toContainEqual(expect.objectContaining({ id: "edit-base", success: true })));
		const base = parseOutputLines().find((line) => line.id === "edit-base")!.data as { revision: string };
		const refresh = vi.spyOn(facade.runtime, "refreshSystemPromptForCurrentSession");
		rpcIo.lineHandler!(JSON.stringify({ id: "save-source", type: "main_document_write", sourceId: "SOUL.md", content: "# Identity\n\nName: Nova", expectedRevision: base.revision }));
		await vi.waitFor(() => expect(parseOutputLines()).toContainEqual(expect.objectContaining({ id: "save-source", success: true, data: expect.objectContaining({ content: "# Identity\n\nName: Nova" }) })));
		expect(readFileSync(join(mainDir, "SOUL.md"), "utf-8")).toBe("# Identity\n\nName: Nova");
		expect(refresh).toHaveBeenCalled();
		rpcIo.lineHandler!(JSON.stringify({ id: "stale-save", type: "main_document_write", sourceId: "SOUL.md", content: "Overwrite", expectedRevision: base.revision }));
		await vi.waitFor(() => expect(parseOutputLines()).toContainEqual(expect.objectContaining({ id: "stale-save", success: false, error: expect.stringContaining("DOCUMENT_CONFLICT") })));
	});

	it("routes desktop MCP commands to the active internal command and reports disabled extensions", async () => {
		const facade = createFacade();
		void runRpcModeWithFacade(facade);
		await vi.waitFor(() => expect(rpcIo.lineHandler).toBeDefined());
		rpcIo.lineHandler!(JSON.stringify({ id: "mcp-off", type: "mcp_command", args: ["server", "list"] }));
		await vi.waitFor(() => expect(parseOutputLines()).toContainEqual(expect.objectContaining({ id: "mcp-off", success: false })));
		const execute = vi.fn(async () => ({ content: [{ type: "text", text: '{"ok":true,"data":[]}' }] }));
		const parseArguments = vi.fn((args: string[]) => ({ args }));
		const ctx = { cwd: "/workspace" };
		Object.defineProperty(facade, "extensionRunner", { value: {
			getAllRegisteredCliCommands: () => [{ name: "_agentcli", parseArguments, execute }],
			createContext: () => ctx,
		} });
		rpcIo.lineHandler!(JSON.stringify({ id: "mcp-list", type: "mcp_command", args: ["server", "list", "--include-config"] }));
		await vi.waitFor(() => expect(parseOutputLines()).toContainEqual(expect.objectContaining({ id: "mcp-list", success: true, data: { text: '{"ok":true,"data":[]}' } })));
		expect(parseArguments).toHaveBeenCalledWith(["server", "list", "--include-config"], undefined, {});
		expect(execute).toHaveBeenCalledWith(expect.any(String), { args: ["server", "list", "--include-config"] }, undefined, undefined, ctx);
		rpcIo.lineHandler!(JSON.stringify({ id: "mcp-invalid", type: "mcp_command", args: [42] }));
		await vi.waitFor(() => expect(parseOutputLines()).toContainEqual(expect.objectContaining({ id: "mcp-invalid", success: false })));
		expect(execute).toHaveBeenCalledTimes(1);
	});

	it("starts the main greeting once after SOUL.md is (re)created, and recreates a deleted soul", async () => {
		const facade = createFacade();
		void runRpcModeWithFacade(facade);
		await vi.waitFor(() => expect(rpcIo.lineHandler).toBeDefined());
		const send = async (id: string, extra: Record<string, unknown> = {}) => {
			rpcIo.lineHandler!(JSON.stringify({ id, type: "main_greet", locale: "zh-CN", ...extra }));
			await vi.waitFor(() => expect(parseOutputLines().some((line) => line.id === id)).toBe(true));
			return parseOutputLines().find((line) => line.id === id)!;
		};
		expect(await send("not-main")).toMatchObject({ success: false });

		const mainDir = makeTempDir();
		const refresh = vi.spyOn(facade.runtime, "refreshSystemPromptForCurrentSession");
		// An existing install whose template soul predates the pending marker is not greeted.
		initializeMainAgent(mainDir, join(mainDir, "memory"));
		rmSync(join(mainDir, ".greet-pending"));
		Object.defineProperty(facade, "mainAgent", { value: { mainDir, memoryDir: join(mainDir, "memory") } });
		expect(await send("legacy")).toMatchObject({ success: true, data: { started: false, reason: "already_greeted" } });
		// Deleting SOUL.md starts over: the template is recreated, reloaded and a greeting is pending.
		rmSync(join(mainDir, "SOUL.md"));
		expect(await send("no-model")).toMatchObject({ success: true, data: { started: false, reason: "no_model" } });
		expect(readFileSync(join(mainDir, "SOUL.md"), "utf-8")).toContain("[NOT YET DEFINED]");
		expect(refresh).toHaveBeenCalled();
		expect(existsSync(join(mainDir, ".greet-pending"))).toBe(true);

		Object.defineProperty(facade, "modelRegistry", { value: { find: () => ({ id: "test-model" }), getAvailable: () => [] } });
		Object.defineProperty(facade, "extensionRunner", { value: {
			setUIContext: () => {},
			getAllRegisteredCliCommands: () => [{ name: "_interact" }],
			createContext: () => ({ sessionManager: { eventStore: facade.runtime.store } }),
		} });
		const prompt = vi.spyOn(facade, "prompt").mockResolvedValue();
		expect(await send("greet")).toMatchObject({ success: true, data: { started: true } });
		expect(prompt).toHaveBeenCalledOnce();
		expect(prompt).toHaveBeenCalledWith(expect.stringMatching(/^\[main_greeting\]\n.*zh-CN/s), undefined, undefined, { source: "rpc", userRequestedForm: true });
		expect(await send("again")).toMatchObject({ data: { started: false, reason: "already_greeted" } });
		expect(prompt).toHaveBeenCalledOnce();

		writeFileSync(join(mainDir, "SOUL.md"), "# Identity\n\nName: Atlas");
		expect(await send("defined")).toMatchObject({ data: { started: false, reason: "soul_defined" } });
	});

 it("lists and answers dynamic cards through RPC, dispatching exactly one follow-up", async () => {
		const facade = createFacade();
		const store = facade.runtime.store;
		const sessionId = facade.runtime.getProjection().getDescriptor().session_id;
		const record = createInteraction(store, sessionId, "interaction-call", {
			title: "Your name?",
			fields: [{ id: "name", type: "text", label: "Name", required: true }],
		});
		Object.defineProperty(facade, "extensionRunner", {
			value: {
				setUIContext: () => {},
				getAllRegisteredCliCommands: () => [{ name: "_interact" }],
				createContext: () => ({ sessionManager: { eventStore: store } }),
			},
		});
		const prompt = vi.spyOn(facade, "prompt").mockImplementation(async text => {store.append({type:"USER_MESSAGE",actor_id:"user",session_id:sessionId,payload:{content:text}});});
		void runRpcModeWithFacade(facade);
		await vi.waitFor(() => expect(rpcIo.lineHandler).toBeDefined());
		rpcIo.lineHandler!(JSON.stringify({ id: "list", type: "interaction_list" }));
		await vi.waitFor(() =>
			expect(parseOutputLines()).toContainEqual(expect.objectContaining({ id: "list", success: true, data: [record] })),
		);
		rpcIo.lineHandler!(
			JSON.stringify({
				id: "invalid",
				type: "interaction_respond",
				requestId: record.id,
				answer: { kind: "submit", values: {} },
			}),
		);
		await vi.waitFor(() =>
			expect(parseOutputLines()).toContainEqual(expect.objectContaining({ id: "invalid", success: false })),
		);
		expect(prompt).not.toHaveBeenCalled();
		for (const id of ["answer", "retry"]) {
			rpcIo.lineHandler!(
				JSON.stringify({
					id,
					type: "interaction_respond",
					requestId: record.id,
					answer: { kind: "submit", values: { name: "Tom" } },
				}),
			);
			await vi.waitFor(() => expect(parseOutputLines()).toContainEqual(expect.objectContaining({ id, success: true })));
		}
		expect(prompt).toHaveBeenCalledTimes(1);
		expect(prompt).toHaveBeenCalledWith(expect.stringContaining('"name":"Tom"'),undefined,undefined,{source:"interaction",sessionId});
        const next = createInteraction(store, sessionId, "next-card", { title: "Next?", actions: [{ id: "go", label: "Go" }] });
        vi.spyOn(facade, "isRunning", "get").mockReturnValue(true);
        const followUp = vi.spyOn(facade, "followUp").mockImplementation(() => {});
        rpcIo.lineHandler!(JSON.stringify({ id: "during-turn", type: "interaction_respond", requestId: next.id, answer: { kind: "skip" } }));
        await vi.waitFor(() => expect(parseOutputLines()).toContainEqual(expect.objectContaining({ id: "during-turn", success: true })));
        expect(followUp).not.toHaveBeenCalled();
        expect(prompt).toHaveBeenCalledOnce();
    });

 it("rejects interaction delivery if the active session changes during a durability barrier",async()=>{
  const facade=createFacade();const sessionId=facade.runtime.getProjection().getDescriptor().session_id;
  let release!:()=>void;const barrier=new Promise<void>(resolve=>{release=resolve;});
  const flush=vi.fn(()=>barrier);Object.defineProperty(facade.runtime.store,"flush",{value:flush});
  const result=facade.prompt("answer",undefined,undefined,{source:"interaction",sessionId});
  const failed=expect(result).rejects.toThrow("target session");
  await vi.waitFor(()=>expect(flush).toHaveBeenCalled());
  facade.runtime.sessionManager!.createSession("user_explicit", "Other");release();await failed;
  expect(facade.runtime.store.query({types:["USER_MESSAGE"]})).toHaveLength(0);
 });

	it("delivers a late reply to its original conversation without changing the visible chat", async () => {
		const { facade } = await createSessionFacade({
			cwd: makeTempDir(), agentDir: makeTempDir(), storagePath: ":memory:", isMainAgent: true,
			authStorage: AuthStorage.inMemory(), modelRegistry: RealModelRegistry.inMemory(AuthStorage.inMemory()),
			settingsManager: SettingsManager.inMemory(),
		});
		openFacades.push(facade);
		let finishReply: (() => void) | undefined;
		const prompts: string[] = [];
		facade.runtime.setLlmClient({ complete: async ({ systemPrompt }) => {
			prompts.push(systemPrompt ?? "");
			if (prompts.length === 1) await new Promise<void>((resolve) => { finishReply = resolve; });
			return makeTextResponse("done");
		} });
		const manager = facade.runtime.sessionManager!;
		const extensionSession = facade.extensionRunner!.createContext().sessionManager;
		const a = manager.getActiveSession().getDescriptor();
		const origin = { workspaceId: a.workspace_id, sessionId: a.session_id };
		manager.createSession("user_explicit", "B");
		const visible = manager.getActiveSessionId();
		expect(extensionSession.projection?.getDescriptor().session_id).toBe(visible);
		void runRpcModeWithFacade(facade);
		await vi.waitFor(() => expect(rpcIo.lineHandler).toBeDefined());
		const message = '<message from="agent:/target" inReplyTo="m_1">\nresult\n</message>';
		const cmd = { type: "delegation_reply", message, origin, inReplyTo: "m_1" };
		rpcIo.lineHandler!(JSON.stringify({ ...cmd, id: "late" }));
		await vi.waitFor(() => expect(finishReply).toBeDefined());
		expect(extensionSession.projection?.getDescriptor().session_id).toBe(a.session_id);
		expect(prompts[0]).toContain("_tasks [--offset N]");
		rpcIo.lineHandler!(JSON.stringify({ type: "get_state", id: "visible-state" }));
		rpcIo.lineHandler!(JSON.stringify({ type: "get_messages", id: "visible-messages" }));
		await vi.waitFor(() => {
			expect(parseOutputLines().find((item) => item.id === "visible-state")).toMatchObject({ data: { sessionId: visible } });
			expect(parseOutputLines().find((item) => item.id === "visible-messages")).toMatchObject({ data: { messages: [] } });
		});
		rpcIo.lineHandler!(JSON.stringify({ type: "follow_up", id: "next", message: "给我一个表单" }));
		finishReply!();
		await vi.waitFor(() => expect(parseOutputLines()).toContainEqual(expect.objectContaining({ id: "late", success: true })));
		expect(manager.getActiveSessionId()).toBe(visible);
		await vi.waitFor(() => expect(prompts).toHaveLength(2));
		expect(manager.getActiveSession().buildContext().messages[0]).toMatchObject({ content: "给我一个表单" });
		const original = manager.getSessionProjection(a.session_id)!.buildContext().messages;
		expect(original[0]).toMatchObject({ content: message });
		expect(original).toHaveLength(2);
		const users = facade.runtime.store.query({ types: ["USER_MESSAGE"] });
		expect(users.map((event) => event.payload)).toMatchObject([
			{ interaction_origin: "background" }, { interaction_origin: "requested" },
		]);
		rpcIo.lineHandler!(JSON.stringify({ ...cmd, id: "wrong", origin: { ...origin, workspaceId: "other" } }));
		await vi.waitFor(() => expect(parseOutputLines()).toContainEqual(expect.objectContaining({ id: "wrong", success: false })));
		expect(facade.runtime.store.query({ types: ["USER_MESSAGE"] })).toHaveLength(2);
	});

	it("emits command responses and typed events over JSONL", async () => {
		const facade = createFacade();
		void runRpcModeWithFacade(facade);
		await vi.waitFor(() => expect(rpcIo.lineHandler).toBeDefined());

		rpcIo.lineHandler!(JSON.stringify({ id: "state-1", type: "get_state" }));
		await vi.waitFor(() => {
			expect(parseOutputLines()).toContainEqual(
				expect.objectContaining({
					id: "state-1",
					type: "response",
					command: "get_state",
					success: true,
				}),
			);
		});

		rpcIo.outputLines = [];
		rpcIo.lineHandler!(JSON.stringify({ id: "prompt-1", type: "prompt", message: "hello" }));

		await vi.waitFor(() => {
			const records = parseOutputLines();
			expect(records).toContainEqual(
				expect.objectContaining({
					id: "prompt-1",
					type: "response",
					command: "prompt",
					success: true,
				}),
			);
			const eventTypes = records
				.filter((record) => typeof record.event_id === "string")
				.map((record) => (record as unknown as EventBase).type);
			expect(eventTypes).toContain("USER_MESSAGE");
			expect(eventTypes).toContain("AGENT_MESSAGE_END");
			expect(eventTypes).toContain("AGENT_TURN_COMPLETED");
		});

		facade.dispose();
	});

	it("streams AGENT_MESSAGE_CHUNK events over JSONL so gateway observers see liveness", async () => {
		// The gateway watchdog counts stream liveness from the events it
		// observes on the pooled client. Chunk events are notify-only (never
		// persisted) — this pins down that they still cross the rpc boundary.
		const streamingClient: LLMClient = {
			async complete(params): Promise<LLMResponse> {
				params.onChunk?.({ kind: "thinking_delta", contentIndex: 0, delta: "hmm" });
				params.onChunk?.({ kind: "text_delta", contentIndex: 1, delta: "hello" });
				params.onChunk?.({ kind: "text_delta", contentIndex: 1, delta: " world" });
				return makeTextResponse("hello world");
			},
		};
		const facade = createFacade(streamingClient);
		void runRpcModeWithFacade(facade);
		await vi.waitFor(() => expect(rpcIo.lineHandler).toBeDefined());

		rpcIo.lineHandler!(JSON.stringify({ id: "stream-1", type: "prompt", message: "hi" }));

		await vi.waitFor(() => {
			const records = parseOutputLines();
			const chunks = records.filter(
				(record) => (record as unknown as EventBase).type === "AGENT_MESSAGE_CHUNK",
			);
			expect(chunks.length).toBeGreaterThanOrEqual(3);
			expect(records).toContainEqual(
				expect.objectContaining({ id: "stream-1", type: "response", command: "prompt", success: true }),
			);
		});

		facade.dispose();
	});

	it("get_events honors afterSequence so reconnect catch-up only replays the gap", async () => {
		const facade = createFacade();
		void runRpcModeWithFacade(facade);
		await vi.waitFor(() => expect(rpcIo.lineHandler).toBeDefined());

		rpcIo.lineHandler!(JSON.stringify({ id: "ge-prompt", type: "prompt", message: "hi" }));
		await vi.waitFor(() => {
			expect(parseOutputLines()).toContainEqual(
				expect.objectContaining({ id: "ge-prompt", type: "response", command: "prompt", success: true }),
			);
		});

		rpcIo.lineHandler!(JSON.stringify({ id: "ge-all", type: "get_events" }));
		let watermark = 0;
		await vi.waitFor(() => {
			const response = parseOutputLines().find((r) => (r as { id?: string }).id === "ge-all") as
				| { data?: { events?: Array<{ sequence: number }> } }
				| undefined;
			const events = response?.data?.events ?? [];
			expect(events.length).toBeGreaterThan(0);
			watermark = events[events.length - 1].sequence;
		});

		// Nothing after the watermark yet — the window is fully caught up.
		rpcIo.lineHandler!(JSON.stringify({ id: "ge-caught-up", type: "get_events", afterSequence: watermark }));
		await vi.waitFor(() => {
			const response = parseOutputLines().find((r) => (r as { id?: string }).id === "ge-caught-up") as
				| { data?: { events?: Array<{ sequence: number }> } }
				| undefined;
			expect(response?.data?.events).toEqual([]);
		});

		// A new turn produces events strictly after the watermark — and only those.
		rpcIo.lineHandler!(JSON.stringify({ id: "ge-prompt-2", type: "prompt", message: "again" }));
		await vi.waitFor(() => {
			expect(parseOutputLines()).toContainEqual(
				expect.objectContaining({ id: "ge-prompt-2", type: "response", command: "prompt", success: true }),
			);
		});
		rpcIo.lineHandler!(JSON.stringify({ id: "ge-gap", type: "get_events", afterSequence: watermark }));
		await vi.waitFor(() => {
			const response = parseOutputLines().find((r) => (r as { id?: string }).id === "ge-gap") as
				| { data?: { events?: Array<{ sequence: number; type: string }> } }
				| undefined;
			const events = response?.data?.events ?? [];
			expect(events.length).toBeGreaterThan(0);
			expect(events.every((e) => e.sequence > watermark)).toBe(true);
			expect(events.some((e) => e.type === "AGENT_TURN_COMPLETED")).toBe(true);
		});

		facade.dispose();
	});

	it("reports session-scoped Chrome state and rejects stale pairing requests", async () => {
		const facade = createFacade();
		void runRpcModeWithFacade(facade);
		await vi.waitFor(() => expect(rpcIo.lineHandler).toBeDefined());
		rpcIo.lineHandler!(JSON.stringify({ id: "b1", type: "browser_get_state" }));
		rpcIo.lineHandler!(JSON.stringify({ id: "b2", type: "browser_connect", session: "stale" }));
		await vi.waitFor(() => {
			expect(parseOutputLines()).toContainEqual(expect.objectContaining({ id: "b1", success: true,
				data: expect.objectContaining({ state: "disconnected", session: facade.getProjection().getDescriptor().session_id }),
			}));
			expect(parseOutputLines()).toContainEqual(expect.objectContaining({ id: "b2", success: false }));
		});
		rpcIo.lineHandler!(JSON.stringify({ id: "b3", type: "browser_emergency_stop" }));
		await vi.waitFor(() => {
			expect(parseOutputLines()).toContainEqual(
				expect.objectContaining({ id: "b3", command: "browser_emergency_stop", success: true }),
			);
		});

		facade.dispose();
	});

	it("handles projection-backed session and settings commands", async () => {
		const facade = createFacade();
		void runRpcModeWithFacade(facade);
		await vi.waitFor(() => expect(rpcIo.lineHandler).toBeDefined());

		const user = facade.runtime.store.append({
			actor_id: "user",
			type: "USER_MESSAGE",
			payload: { content: "fork me" },
		});
		facade.runtime.store.append({
			actor_id: "coder_agent",
			type: "AGENT_MESSAGE_END",
			payload: {
				content: [
					{ type: "text", text: "done" },
					{ type: "toolCall", id: "call-1", name: "read", arguments: {} },
				],
				model: { provider: "test", model_id: "test-model" },
				usage: { input: 10, output: 20, cache_read: 3, cache_write: 4, total: 37, cost: 0.5 },
				stop_reason: "stop",
			},
		});
		facade.runtime.store.append({
			actor_id: "runtime",
			type: "TOOL_EXECUTION_END",
			payload: {
				tool_call_id: "call-1",
				tool_name: "read",
				result: [{ type: "text", text: "file" }],
				is_error: false,
				duration_ms: 1,
			},
		});

		rpcIo.lineHandler!(JSON.stringify({ id: "stats-1", type: "get_session_stats" }));
		await vi.waitFor(() => {
			expect(parseOutputLines()).toContainEqual(
				expect.objectContaining({
					id: "stats-1",
					type: "response",
					command: "get_session_stats",
					success: true,
					data: expect.objectContaining({
						userMessages: 1,
						assistantMessages: 1,
						toolCalls: 1,
						toolResults: 1,
						totalMessages: 3,
						tokens: expect.objectContaining({ input: 10, output: 20, cacheRead: 3, cacheWrite: 4, total: 37 }),
						cost: 0.5,
					}),
				}),
			);
		});

		rpcIo.outputLines = [];
		rpcIo.lineHandler!(JSON.stringify({ id: "fork-messages-1", type: "get_fork_messages" }));
		await vi.waitFor(() => {
			expect(parseOutputLines()).toContainEqual(
				expect.objectContaining({
					id: "fork-messages-1",
					type: "response",
					command: "get_fork_messages",
					success: true,
					data: { messages: [{ entryId: user.event_id, text: "fork me" }] },
				}),
			);
		});

		rpcIo.outputLines = [];
		rpcIo.lineHandler!(JSON.stringify({ id: "autocompact-1", type: "set_auto_compaction", enabled: false }));
		rpcIo.lineHandler!(JSON.stringify({ id: "state-2", type: "get_state" }));
		await vi.waitFor(() => {
			expect(parseOutputLines()).toContainEqual(
				expect.objectContaining({
					id: "state-2",
					type: "response",
					command: "get_state",
					success: true,
					data: expect.objectContaining({ autoCompactionEnabled: false }),
				}),
			);
		});

		rpcIo.outputLines = [];
		rpcIo.lineHandler!(JSON.stringify({ id: "fork-1", type: "fork", entryId: user.event_id }));
		await vi.waitFor(() => {
			expect(parseOutputLines()).toContainEqual(
				expect.objectContaining({
					id: "fork-1",
					type: "response",
					command: "fork",
					success: true,
					data: { text: "fork me", cancelled: false },
				}),
			);
		});

		facade.dispose();
	});

	it("new_session switches immediately mid-turn on a fresh thread without stealing the in-flight answer", async () => {
		// Deferred LLM calls keyed by prompt content so we can control completion order.
		const resolvers = new Map<string, (response: LLMResponse) => void>();
		const client: LLMClient = {
			async complete(request): Promise<LLMResponse> {
				const last = [...request.messages].reverse().find((m) => m.role === "user");
				const text = typeof last?.content === "string" ? last.content : "";
				return new Promise<LLMResponse>((resolve) => {
					resolvers.set(text, resolve);
				});
			},
		};
		const facade = createFacade(client);
		void runRpcModeWithFacade(facade);
		await vi.waitFor(() => expect(rpcIo.lineHandler).toBeDefined());

		const manager = facade.runtime.sessionManager!;
		const sessionA = manager.getActiveSessionId()!;

		// Start a turn in session A; it streams until we resolve it.
		rpcIo.outputLines = [];
		rpcIo.lineHandler!(JSON.stringify({ id: "p1", type: "prompt", message: "question in A" }));
		await vi.waitFor(() => expect(resolvers.has("question in A")).toBe(true));
		expect(facade.isRunning).toBe(true);

		// Click "new session" mid-turn — must respond immediately on a fresh thread.
		rpcIo.lineHandler!(JSON.stringify({ id: "new-1", type: "new_session" }));
		await vi.waitFor(() => {
			expect(parseOutputLines()).toContainEqual(
				expect.objectContaining({
					id: "new-1",
					type: "response",
					command: "new_session",
					success: true,
				}),
			);
		});

		const sessionB = manager.getActiveSessionId()!;
		expect(sessionB).not.toBe(sessionA);

		// get_state for session B reports isStreaming: false while listing session A in runningSessionIds.
		rpcIo.lineHandler!(JSON.stringify({ id: "state-b", type: "get_state" }));
		await vi.waitFor(() => {
			expect(parseOutputLines()).toContainEqual(
				expect.objectContaining({
					id: "state-b",
					type: "response",
					command: "get_state",
					success: true,
					data: expect.objectContaining({
						sessionId: sessionB,
						isStreaming: false,
						runningSessionIds: [sessionA],
					}),
				}),
			);
		});

		// history_tree list marks session A as is_streaming: true and session B as is_active: true.
		rpcIo.lineHandler!(JSON.stringify({ id: "tree-1", type: "history_tree", action: "list" }));
		await vi.waitFor(() => {
			const resp = parseOutputLines().find((r) => r.id === "tree-1");
			const nodes = (resp?.data as { nodes?: Array<{ session_id: string; is_active: boolean; is_streaming?: boolean }> } | undefined)?.nodes ?? [];
			expect(nodes.find((n) => n.session_id === sessionA)).toMatchObject({ is_active: false, is_streaming: true });
			expect(nodes.find((n) => n.session_id === sessionB)).toMatchObject({ is_active: true });
			expect(nodes.find((n) => n.session_id === sessionB)?.is_streaming).toBeFalsy();
		});

		// Send a prompt in session B while session A is STILL streaming — must run concurrently!
		rpcIo.lineHandler!(JSON.stringify({ id: "p2", type: "prompt", message: "question in B" }));
		await vi.waitFor(() => expect(resolvers.has("question in B")).toBe(true));

		// Finish session B first, then session A.
		resolvers.get("question in B")!(makeTextResponse("answer exclusively for B"));
		await vi.waitFor(() => {
			expect(manager.getSessionProjection(sessionB)!.buildContext().messages.map((m) => m.role)).toEqual([
				"user",
				"assistant",
			]);
		});

		resolvers.get("question in A")!(makeTextResponse("answer exclusively for A"));
		await vi.waitFor(() => {
			expect(manager.getSessionProjection(sessionA)!.buildContext().messages.map((m) => m.role)).toEqual([
				"user",
				"assistant",
			]);
		});

		const contextA = manager.getSessionProjection(sessionA)!.buildContext();
		expect(JSON.stringify(contextA.messages)).toContain("answer exclusively for A");
		expect(JSON.stringify(contextA.messages)).not.toContain("answer exclusively for B");

		const contextB = manager.getSessionProjection(sessionB)!.buildContext();
		expect(JSON.stringify(contextB.messages)).toContain("answer exclusively for B");
		expect(JSON.stringify(contextB.messages)).not.toContain("answer exclusively for A");

		await facade.waitForIdle();
		facade.dispose();
	});

	it("history_tree switch/fork/jump respond immediately mid-turn and preserve the running session", async () => {
		const resolvers = new Map<string, (response: LLMResponse) => void>();
		const client: LLMClient = {
			async complete(request): Promise<LLMResponse> {
				const last = [...request.messages].reverse().find((m) => m.role === "user");
				const text = typeof last?.content === "string" ? last.content : "";
				return new Promise<LLMResponse>((resolve) => {
					resolvers.set(text, resolve);
				});
			},
		};
		const facade = createFacade(client);
		void runRpcModeWithFacade(facade);
		await vi.waitFor(() => expect(rpcIo.lineHandler).toBeDefined());

		const manager = facade.runtime.sessionManager!;
		const session1 = manager.getActiveSessionId()!;
		// Complete one turn in session 1, then create session 2 (idle — shares thread_id, closes session 1).
		const p1 = facade.prompt("first topic");
		await vi.waitFor(() => expect(resolvers.has("first topic")).toBe(true));
		resolvers.get("first topic")!(makeTextResponse("first reply"));
		await p1;

		const session2 = facade.runtime.createSession()!.session_id;

		// Start a streaming turn in session 2.
		rpcIo.outputLines = [];
		rpcIo.lineHandler!(JSON.stringify({ id: "p2", type: "prompt", message: "second topic" }));
		await vi.waitFor(() => expect(resolvers.has("second topic")).toBe(true));

		// Switch to session 1 while session 2 is streaming — must NOT block or interrupt session 2.
		rpcIo.lineHandler!(JSON.stringify({ id: "sw-1", type: "history_tree", action: "switch", sessionId: session1 }));
		await vi.waitFor(() => {
			expect(parseOutputLines()).toContainEqual(
				expect.objectContaining({
					id: "sw-1",
					type: "response",
					command: "history_tree",
					success: true,
					data: { action: "switch", session_id: session1 },
				}),
			);
		});
		expect(manager.getActiveSessionId()).toBe(session1);

		// get_state for session 1 reports isStreaming: false while listing session 2 in runningSessionIds.
		rpcIo.lineHandler!(JSON.stringify({ id: "st-1", type: "get_state" }));
		await vi.waitFor(() => {
			expect(parseOutputLines()).toContainEqual(
				expect.objectContaining({
					id: "st-1",
					data: expect.objectContaining({
						sessionId: session1,
						isStreaming: false,
						runningSessionIds: [session2],
					}),
				}),
			);
		});

		// Fork from session 1 while session 2 is streaming — isolated natively by session_id.
		rpcIo.lineHandler!(JSON.stringify({ id: "fk-1", type: "history_tree", action: "fork", sessionId: session1 }));
		await vi.waitFor(() => {
			expect(parseOutputLines()).toContainEqual(
				expect.objectContaining({
					id: "fk-1",
					type: "response",
					command: "history_tree",
					success: true,
				}),
			);
		});
		const forkedId = (parseOutputLines().find((r) => r.id === "fk-1")?.data as { session_id?: string })?.session_id!;
		expect(forkedId).not.toBe(session2);

		// Resolve session 2's turn — its events carry session_id: session2 and land exclusively in session 2!
		resolvers.get("second topic")!(makeTextResponse("second reply intact"));
		await facade.waitForIdle();

		const endEvents = parseOutputLines().filter((r) => r.type === "AGENT_MESSAGE_END");
		expect(endEvents.some((e) => (e as { session_id?: string }).session_id === session2)).toBe(true);

		const ctx1 = manager.getSessionProjection(session1)!.buildContext();
		const ctx2 = manager.getSessionProjection(session2)!.buildContext();
		const ctxFork = manager.getSessionProjection(forkedId)!.buildContext();
		expect(JSON.stringify(ctx1.messages)).toContain("first reply");
		expect(JSON.stringify(ctx1.messages)).not.toContain("second reply intact");
		expect(JSON.stringify(ctx2.messages)).toContain("second reply intact");
		expect(JSON.stringify(ctxFork.messages)).not.toContain("second reply intact");

		facade.dispose();
	});

	it("abort only interrupts the currently displayed session when multiple sessions stream concurrently", async () => {
		const resolvers = new Map<string, { resolve: (response: LLMResponse) => void; signal?: AbortSignal }>();
		const client: LLMClient = {
			async complete(request): Promise<LLMResponse> {
				const last = [...request.messages].reverse().find((m) => m.role === "user");
				const text = typeof last?.content === "string" ? last.content : "";
				return new Promise<LLMResponse>((resolve, reject) => {
					resolvers.set(text, { resolve, signal: request.signal });
					request.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
				});
			},
		};
		const facade = createFacade(client);
		void runRpcModeWithFacade(facade);
		await vi.waitFor(() => expect(rpcIo.lineHandler).toBeDefined());

		const manager = facade.runtime.sessionManager!;
		const sessionA = manager.getActiveSessionId()!;
		rpcIo.lineHandler!(JSON.stringify({ id: "pA", type: "prompt", message: "turn A" }));
		await vi.waitFor(() => expect(resolvers.has("turn A")).toBe(true));

		rpcIo.lineHandler!(JSON.stringify({ id: "newB", type: "new_session" }));
		await vi.waitFor(() => expect(manager.getActiveSessionId()).not.toBe(sessionA));
		rpcIo.lineHandler!(JSON.stringify({ id: "pB", type: "prompt", message: "turn B" }));
		await vi.waitFor(() => expect(resolvers.has("turn B")).toBe(true));

		// Abort while viewing session B: only turn B aborts; turn A stays alive!
		rpcIo.lineHandler!(JSON.stringify({ id: "ab-B", type: "abort" }));
		await vi.waitFor(() => expect(resolvers.get("turn B")?.signal?.aborted).toBe(true));
		expect(resolvers.get("turn A")?.signal?.aborted).toBe(false);

		resolvers.get("turn A")!.resolve(makeTextResponse("turn A survived"));
		await facade.waitForIdle();
		expect(JSON.stringify(manager.getSessionProjection(sessionA)!.buildContext().messages)).toContain("turn A survived");

		facade.dispose();
	});

	it("scopes process commands to the workspace and restores the visible chat after a follow-up", async () => {
		const facade = createFacade();
		const sessions = facade.runtime.sessionManager!;
		const original = facade.getProjection().getDescriptor();
		const processes = new ProcessManager({
			cwd: facade.runtime.cwd, shell: {}, currentSession: () => sessions.getActiveSessionId(), changed: vi.fn(),
		});
		facade.addDisposer(() => processes.dispose());
		void runRpcModeWithFacade(facade, { processes });
		await vi.waitFor(() => expect(rpcIo.lineHandler).toBeDefined());
		rpcIo.lineHandler!(JSON.stringify({ type: "get_state", id: "state" }));
		rpcIo.lineHandler!(JSON.stringify({ type: "process", id: "wrong", request: { op: "list" }, workspaceId: "another" }));
		rpcIo.lineHandler!(JSON.stringify({ type: "process", id: "list", request: { op: "list" }, workspaceId: original.workspace_id }));
		await vi.waitFor(() => {
			expect(parseOutputLines()).toContainEqual(expect.objectContaining({
				id: "state", data: expect.objectContaining({ processWorkspaceId: original.workspace_id, activeProcessCount: 0 }),
			}));
			expect(parseOutputLines()).toContainEqual(expect.objectContaining({ id: "wrong", success: false, error: "Workspace mismatch" }));
			expect(parseOutputLines()).toContainEqual(expect.objectContaining({ id: "list", success: true, data: { tasks: [] } }));
		});

		sessions.createSession("user_explicit", "Other chat");
		const visible = sessions.getActiveSessionId();
		const prompt = vi.spyOn(facade, "prompt");
		await processes.onCompletion!({
			id: "test-task", state: "failed", exitCode: 7, origin: "user", command: "sensitive-command",
			notify: true, foreground: false, interactive: true, startedAt: Date.now(), sessionId: original.session_id,
		});
		expect(prompt).toHaveBeenCalledTimes(1);
		expect(prompt.mock.calls[0][0]).toContain("test-task failed (exit 7)");
		expect(prompt.mock.calls[0][0]).not.toContain("sensitive-command");
		expect(prompt.mock.calls[0][3]).toMatchObject({ sessionId: original.session_id, source: "agent" });
		expect(sessions.getActiveSessionId()).toBe(visible);
	});

	it("keeps pinned scheduled tasks on the pinned session instead of the visible session", async () => {
		const facade = createFacade();
		void runRpcModeWithFacade(facade);
		await vi.waitFor(() => expect(rpcIo.lineHandler).toBeDefined());

		const manager = facade.runtime.sessionManager!;
		const sessionA = manager.getActiveSessionId()!;
		const workspaceId = facade.getProjection().getDescriptor().workspace_id;

		rpcIo.outputLines = [];
		rpcIo.lineHandler!(JSON.stringify({ id: "new-b", type: "new_session" }));
		await vi.waitFor(() => {
			expect(parseOutputLines()).toContainEqual(
				expect.objectContaining({
					id: "new-b",
					type: "response",
					command: "new_session",
					success: true,
				}),
			);
		});
		const sessionB = manager.getActiveSessionId()!;
		expect(sessionB).not.toBe(sessionA);

		rpcIo.outputLines = [];
		rpcIo.lineHandler!(JSON.stringify({
			id: "create-fixed",
			type: "schedule_create",
			task: {
				name: "fixed A",
				prompt: "scheduled ping",
				scope: "workspace",
				workspaceId,
				schedule: { mode: "every_n_minutes", everyN: { n: 60, unit: "minute" } },
				enabled: false,
				sessionTarget: { kind: "pinned", sessionId: sessionA },
				concurrencyPolicy: "skip",
				timeoutMinutes: 0,
			},
		}));
		let taskId = "";
		await vi.waitFor(() => {
			const createResponse = parseOutputLines().find((record) => record.id === "create-fixed" && record.command === "schedule_create");
			expect(createResponse).toEqual(expect.objectContaining({ success: true }));
			const data = createResponse?.data as { task?: { id?: string } } | undefined;
			taskId = data?.task?.id ?? "";
			expect(taskId).toMatch(/^st_/);
		});

		rpcIo.outputLines = [];
		rpcIo.lineHandler!(JSON.stringify({
			id: "run-fixed",
			type: "schedule_run_now",
			scope: "workspace",
			workspaceId,
			taskId,
		}));
		await vi.waitFor(() => {
			expect(parseOutputLines()).toContainEqual(
				expect.objectContaining({
					id: "run-fixed",
					type: "response",
					command: "schedule_run_now",
					success: true,
				}),
			);
		});

		rpcIo.outputLines = [];
		await vi.waitFor(() => {
			rpcIo.lineHandler!(JSON.stringify({
				id: "list-fixed",
				type: "schedule_list",
				scope: "workspace",
				workspaceId,
			}));
			const listResponse = parseOutputLines().find((record) => record.id === "list-fixed" && record.command === "schedule_list");
			const tasks = (listResponse?.data as { tasks?: Array<{ id: string; runCount?: number; sessionTarget?: { kind: string; sessionId?: string } }> } | undefined)?.tasks ?? [];
			const task = tasks.find((candidate) => candidate.id === taskId);
			expect(task?.runCount).toBe(1);
			expect(task?.sessionTarget).toEqual({ kind: "pinned", sessionId: sessionA });
		});

		rpcIo.outputLines = [];
		rpcIo.lineHandler!(JSON.stringify({
			id: "hist-fixed",
			type: "schedule_history",
			scope: "workspace",
			workspaceId,
			taskId,
		}));
		await vi.waitFor(() => {
			const historyResponse = parseOutputLines().find((record) => record.id === "hist-fixed" && record.command === "schedule_history");
			const runs = (historyResponse?.data as { runs?: Array<{ status: string; sessionId?: string }> } | undefined)?.runs ?? [];
			expect(runs[0]?.status).toBe("ok");
			expect(runs[0]?.sessionId).toBe(sessionA);
		});

		expect(manager.getActiveSessionId()).toBe(sessionB);
		facade.dispose();
	});

	it("cycles models through the facade model registry", async () => {
		const models = [
			{ provider: "test", id: "test-model", name: "Test Model" },
			{ provider: "test", id: "next-model", name: "Next Model" },
		];
		const modelRegistry = {
			getAvailable: () => models,
			find: (provider: string, modelId: string) => models.find((model) => model.provider === provider && model.id === modelId),
		} as unknown as ModelRegistry;
		const facade = createFacade(undefined, modelRegistry);
		void runRpcModeWithFacade(facade);
		await vi.waitFor(() => expect(rpcIo.lineHandler).toBeDefined());

		rpcIo.lineHandler!(JSON.stringify({ id: "cycle-1", type: "cycle_model" }));
		await vi.waitFor(() => {
			expect(parseOutputLines()).toContainEqual(
				expect.objectContaining({
					id: "cycle-1",
					type: "response",
					command: "cycle_model",
					success: true,
					data: expect.objectContaining({
						model: models[1],
						thinkingLevel: "off",
						isScoped: false,
					}),
				}),
			);
		});
		expect(facade.model).toMatchObject({ provider: "test", model_id: "next-model" });

		facade.dispose();
	});

	it("reload_providers re-reads externally-written auth.json (desktop token refresh)", async () => {
		// Reproduces the desktop bug: the Tauri bridge writes a provider key directly
		// to auth.json while the sidecar holds a stale in-memory AuthStorage cache.
		// Without reload_providers, getApiKeyAndHeaders would fall back to the old
		// key (or an env var). After reload_providers it must use the fresh key.
		const dir = makeTempDir();
		const authJsonPath = join(dir, "auth.json");
		const modelsJsonPath = join(dir, "models.json");
		// Seed the file the sidecar would have loaded at startup (old key).
		writeFileSync(authJsonPath, JSON.stringify({ openai: { type: "api_key", key: "old-openai-key" } }, null, 2));
		writeFileSync(
			modelsJsonPath,
			JSON.stringify({
				providers: {
					openai: {
						baseUrl: "https://api.openai.com/v1",
						api: "openai-responses",
					},
				},
			}),
		);

		const authStorage = AuthStorage.create(authJsonPath);
		const modelRegistry = RealModelRegistry.create(authStorage, modelsJsonPath);
		const facade = createFacade(undefined, modelRegistry);
		void runRpcModeWithFacade(facade);
		await vi.waitFor(() => expect(rpcIo.lineHandler).toBeDefined());

		const model = modelRegistry.getAll().find((m) => m.provider === "openai");
		expect(model).toBeDefined();

		// Before reload: resolves the old key from the in-memory cache.
		const before = await modelRegistry.getApiKeyAndHeaders(model!);
		expect(before.ok).toBe(true);
		expect(before.ok && before.apiKey).toBe("old-openai-key");

		// The desktop bridge edits auth.json out-of-band (new key), then broadcasts
		// reload_providers to every sidecar.
		writeFileSync(authJsonPath, JSON.stringify({ openai: { type: "api_key", key: "new-openai-key" } }, null, 2));
		rpcIo.lineHandler!(JSON.stringify({ id: "reload-1", type: "reload_providers" }));
		await vi.waitFor(() => {
			expect(parseOutputLines()).toContainEqual(
				expect.objectContaining({
					id: "reload-1",
					type: "response",
					command: "reload_providers",
					success: true,
					data: { providers: ["openai"] },
				}),
			);
		});

		// After reload: the fresh key is used for model auth resolution.
		const after = await modelRegistry.getApiKeyAndHeaders(model!);
		expect(after.ok).toBe(true);
		expect(after.ok && after.apiKey).toBe("new-openai-key");

		facade.dispose();
	});

	it("reload_providers resolves a placeholder model after a key is added (desktop first-run setup)", async () => {
		// Reproduces the desktop first-run bug: the sidecar starts with no API
		// key configured, so the facade is initialized with the placeholder
		// model (provider="none", id="none"). The user configures a key via the
		// Settings UI; the bridge writes auth.json and broadcasts
		// reload_providers. Without resolving a real model here, get_state keeps
		// returning model=undefined and the GUI bounces the user back to the
		// setup page forever (especially in gateway mode where the agent process
		// can't be restarted).
		const dir = makeTempDir();
		const authJsonPath = join(dir, "auth.json");
		const modelsJsonPath = join(dir, "models.json");
		// No auth.json at startup → no models available → placeholder model.
		writeFileSync(
			modelsJsonPath,
			JSON.stringify({
				providers: {
					openai: {
						baseUrl: "https://api.openai.com/v1",
						api: "openai-responses",
					},
				},
			}),
		);

		const authStorage = AuthStorage.create(authJsonPath);
		const modelRegistry = RealModelRegistry.create(authStorage, modelsJsonPath);

		// Build a facade with the placeholder model, matching the production
		// startup path in session-facade-factory when findInitialModel returns
		// no model (toModelConfig(model ?? ({ provider: "none", id: "none" }))).
		const cwd = makeTempDir();
		const store = new SqliteEventStore(`rpc-placeholder-${Date.now()}`, join(cwd, "events.sqlite"));
		const sessionManager = new SessionManager(store, store);
		sessionManager.createSession("user_explicit", "Initial");
		const runtime = new EventSourcedRuntime({
			cwd,
			agentDir: cwd,
			store,
			sessionManager,
			toolRegistry: emptyRegistry,
			llmClient: { async complete() { return makeTextResponse("ok"); } },
			systemPrompt: "placeholder test",
			model: { provider: "none", model_id: "none" },
			tools: [],
		});
		const facade = new SessionFacade({
			runtime,
			settingsManager: SettingsManager.inMemory({}),
			modelRegistry,
			disposers: [() => store.close()],
		});
		void runRpcModeWithFacade(facade);
		await vi.waitFor(() => expect(rpcIo.lineHandler).toBeDefined());

		// Before reload: get_state returns model=undefined (placeholder).
		rpcIo.lineHandler!(JSON.stringify({ id: "state-1", type: "get_state" }));
		await vi.waitFor(() => {
			const stateResp = parseOutputLines().find((l) => l.id === "state-1");
			expect(stateResp).toBeDefined();
			expect((stateResp as { data?: { model?: unknown } }).data?.model).toBeUndefined();
		});

		// User configures a key via the Settings UI; bridge writes auth.json.
		writeFileSync(authJsonPath, JSON.stringify({ openai: { type: "api_key", key: "sk-test-key" } }, null, 2));
		rpcIo.lineHandler!(JSON.stringify({ id: "reload-1", type: "reload_providers" }));
		await vi.waitFor(() => {
			expect(parseOutputLines()).toContainEqual(
				expect.objectContaining({
					id: "reload-1",
					type: "response",
					command: "reload_providers",
					success: true,
					data: { providers: ["openai"] },
				}),
			);
		});

		// After reload: get_state returns a real model — the facade picked one
		// up from the now-available registry.
		rpcIo.lineHandler!(JSON.stringify({ id: "state-2", type: "get_state" }));
		await vi.waitFor(() => {
			const stateResp = parseOutputLines().find((l) => l.id === "state-2");
			expect(stateResp).toBeDefined();
			const model = (stateResp as { data?: { model?: { provider?: string; id?: string } } }).data?.model;
			expect(model).toBeDefined();
			expect(model?.provider).toBe("openai");
		});

		facade.dispose();
	});

	it("get_state recovers a placeholder model after credentials appear on disk (no reload_providers)", async () => {
		// Gateway agents outlive the desktop window and cache auth.json from
		// startup. The user can then write a key via Settings, `pizza auth
		// login`, or a previous session; restart_sidecar in gateway mode only
		// re-fetches get_state and never respawns the agent. If get_state does
		// not re-read credentials itself, model stays undefined and the GUI
		// traps the user on First-time setup even though a provider is configured.
		const dir = makeTempDir();
		const authJsonPath = join(dir, "auth.json");
		const modelsJsonPath = join(dir, "models.json");
		writeFileSync(
			modelsJsonPath,
			JSON.stringify({
				providers: {
					openai: {
						baseUrl: "https://api.openai.com/v1",
						api: "openai-responses",
					},
				},
			}),
		);

		const authStorage = AuthStorage.create(authJsonPath);
		const modelRegistry = RealModelRegistry.create(authStorage, modelsJsonPath);

		const cwd = makeTempDir();
		const store = new SqliteEventStore(`rpc-get-state-recover-${Date.now()}`, join(cwd, "events.sqlite"));
		const sessionManager = new SessionManager(store, store);
		sessionManager.createSession("user_explicit", "Initial");
		const runtime = new EventSourcedRuntime({
			cwd,
			agentDir: cwd,
			store,
			sessionManager,
			toolRegistry: emptyRegistry,
			llmClient: { async complete() { return makeTextResponse("ok"); } },
			systemPrompt: "get_state recover test",
			model: { provider: "none", model_id: "none" },
			tools: [],
		});
		const facade = new SessionFacade({
			runtime,
			settingsManager: SettingsManager.inMemory({}),
			modelRegistry,
			disposers: [() => store.close()],
		});
		void runRpcModeWithFacade(facade);
		await vi.waitFor(() => expect(rpcIo.lineHandler).toBeDefined());

		rpcIo.lineHandler!(JSON.stringify({ id: "state-empty", type: "get_state" }));
		await vi.waitFor(() => {
			const stateResp = parseOutputLines().find((l) => l.id === "state-empty");
			expect(stateResp).toBeDefined();
			expect((stateResp as { data?: { model?: unknown } }).data?.model).toBeUndefined();
		});

		writeFileSync(authJsonPath, JSON.stringify({ openai: { type: "api_key", key: "sk-test-key" } }, null, 2));
		rpcIo.lineHandler!(JSON.stringify({ id: "state-recovered", type: "get_state" }));
		await vi.waitFor(() => {
			const stateResp = parseOutputLines().find((l) => l.id === "state-recovered");
			expect(stateResp).toBeDefined();
			const model = (stateResp as { data?: { model?: { provider?: string } } }).data?.model;
			expect(model).toBeDefined();
			expect(model?.provider).toBe("openai");
		});

		facade.dispose();
	});

	it("reload_providers recovers when the current model becomes unresolvable (provider removed mid-session)", async () => {
		// Reproduces the gateway-mode trap: the facade started with a real model,
		// then the provider was deleted from models.json while the agent kept
		// running (e.g. the user reconfigured providers in the Settings UI).
		// get_state returns model=undefined and, since gateway agents can't be
		// respawned by restart_sidecar, nothing ever re-resolves — the GUI
		// bounces the user back to the setup page forever. reload_providers
		// must treat a dangling model like the "none" placeholder and pick a
		// real model once credentials allow it.
		const dir = makeTempDir();
		const authJsonPath = join(dir, "auth.json");
		const modelsJsonPath = join(dir, "models.json");
		writeFileSync(
			modelsJsonPath,
			JSON.stringify({
				providers: {
					openai: {
						baseUrl: "https://api.openai.com/v1",
						api: "openai-responses",
					},
				},
			}),
		);

		const authStorage = AuthStorage.create(authJsonPath);
		const modelRegistry = RealModelRegistry.create(authStorage, modelsJsonPath);

		// Facade holds a model whose provider no longer exists in the registry —
		// e.g. settings.json's defaultProvider pointed at a provider that has
		// since been removed. Not "none": the placeholder-only recovery path
		// must not be the only escape hatch.
		const cwd = makeTempDir();
		const store = new SqliteEventStore(`rpc-dangling-${Date.now()}`, join(cwd, "events.sqlite"));
		const sessionManager = new SessionManager(store, store);
		sessionManager.createSession("user_explicit", "Initial");
		const runtime = new EventSourcedRuntime({
			cwd,
			agentDir: cwd,
			store,
			sessionManager,
			toolRegistry: emptyRegistry,
			llmClient: { async complete() { return makeTextResponse("ok"); } },
			systemPrompt: "dangling model test",
			model: { provider: "removed-provider", model_id: "removed-model" },
			tools: [],
		});
		const facade = new SessionFacade({
			runtime,
			settingsManager: SettingsManager.inMemory({}),
			modelRegistry,
			disposers: [() => store.close()],
		});
		void runRpcModeWithFacade(facade);
		await vi.waitFor(() => expect(rpcIo.lineHandler).toBeDefined());

		// Before reload: the dangling model resolves to nothing → model=undefined,
		// which is what traps the GUI in the setup page.
		rpcIo.lineHandler!(JSON.stringify({ id: "state-1", type: "get_state" }));
		await vi.waitFor(() => {
			const stateResp = parseOutputLines().find((l) => l.id === "state-1");
			expect(stateResp).toBeDefined();
			expect((stateResp as { data?: { model?: unknown } }).data?.model).toBeUndefined();
		});

		// User reconfigures providers via the Settings UI; the bridge writes
		// auth.json (key for the surviving provider) and broadcasts
		// reload_providers.
		writeFileSync(authJsonPath, JSON.stringify({ openai: { type: "api_key", key: "sk-test-key" } }, null, 2));
		rpcIo.lineHandler!(JSON.stringify({ id: "reload-1", type: "reload_providers" }));
		await vi.waitFor(() => {
			expect(parseOutputLines()).toContainEqual(
				expect.objectContaining({
					id: "reload-1",
					type: "response",
					command: "reload_providers",
					success: true,
					data: { providers: ["openai"] },
				}),
			);
		});

		// After reload: the facade switched to a resolvable model.
		rpcIo.lineHandler!(JSON.stringify({ id: "state-2", type: "get_state" }));
		await vi.waitFor(() => {
			const stateResp = parseOutputLines().find((l) => l.id === "state-2");
			expect(stateResp).toBeDefined();
			const model = (stateResp as { data?: { model?: { provider?: string } } }).data?.model;
			expect(model).toBeDefined();
			expect(model?.provider).toBe("openai");
		});

		// A model that still resolves must NOT be yanked on subsequent reloads.
		const modelId = facade.model.model_id;
		rpcIo.lineHandler!(JSON.stringify({ id: "reload-2", type: "reload_providers" }));
		await vi.waitFor(() => {
			expect(parseOutputLines()).toContainEqual(
				expect.objectContaining({ id: "reload-2", type: "response", command: "reload_providers", success: true }),
			);
		});
		rpcIo.lineHandler!(JSON.stringify({ id: "state-3", type: "get_state" }));
		await vi.waitFor(() => {
			const stateResp = parseOutputLines().find((l) => l.id === "state-3");
			expect(stateResp).toBeDefined();
			const model = (stateResp as { data?: { model?: { provider?: string; id?: string } } }).data?.model;
			expect(model?.provider).toBe("openai");
			expect(model?.id).toBe(modelId);
		});

		facade.dispose();
	});

	it("get_available_models with authOnly sends only configured models plus the registry total", async () => {
		const all = [
			{ provider: "a", id: "m1", name: "M1", api: "x" },
			{ provider: "b", id: "m2", name: "M2", api: "x" },
			{ provider: "b", id: "m3", name: "M3", api: "x" },
		];
		const modelRegistry = {
			getAll: () => all,
			getAvailable: () => all,
			find: (provider: string, modelId: string) => all.find((m) => m.provider === provider && m.id === modelId),
			hasConfiguredAuth: (m: { provider: string }) => m.provider === "a",
		} as unknown as ModelRegistry;
		const facade = createFacade(undefined, modelRegistry);
		void runRpcModeWithFacade(facade);
		await vi.waitFor(() => expect(rpcIo.lineHandler).toBeDefined());

		rpcIo.lineHandler!(JSON.stringify({ id: "models-all", type: "get_available_models" }));
		rpcIo.lineHandler!(JSON.stringify({ id: "models-auth", type: "get_available_models", authOnly: true }));
		await vi.waitFor(() => {
			const records = parseOutputLines();
			const full = records.find((r) => r.id === "models-all")?.data as { models: Array<{ id: string }>; total: number };
			const authed = records.find((r) => r.id === "models-auth")?.data as { models: Array<{ id: string; hasAuth: boolean }>; total: number };
			expect(full.models.map((m) => m.id)).toEqual(["m1", "m2", "m3"]);
			expect(full.total).toBe(3);
			expect(authed.models).toEqual([expect.objectContaining({ id: "m1", hasAuth: true })]);
			expect(authed.total).toBe(3);
		});

		facade.dispose();
	});

	it("test_model probes through pi-ai and reports ok with the reply snippet", async () => {
		const faux = registerFauxProvider({
			api: "faux-test-model-ok",
			models: [{ id: "faux-probe", name: "Faux Probe" }],
		});
		faux.setResponses([fauxAssistantMessage("pong")]);
		const model = { ...faux.models[0], provider: "faux-provider" } as unknown as Model<any>;
		const modelRegistry = {
			getAll: () => [model],
			getAvailable: () => [model],
			find: (provider: string, modelId: string) =>
				provider === "faux-provider" && modelId === "faux-probe" ? model : undefined,
			hasConfiguredAuth: () => true,
			getApiKeyAndHeaders: async () => ({ ok: true as const, apiKey: "sk-test" }),
			getCacheRetention: () => undefined,
		} as unknown as ModelRegistry;
		const facade = createFacade(undefined, modelRegistry);
		void runRpcModeWithFacade(facade);
		await vi.waitFor(() => expect(rpcIo.lineHandler).toBeDefined());

		rpcIo.lineHandler!(JSON.stringify({ id: "probe-1", type: "test_model", provider: "faux-provider", modelId: "faux-probe" }));
		await vi.waitFor(() => {
			expect(parseOutputLines()).toContainEqual(
				expect.objectContaining({
					id: "probe-1",
					type: "response",
					command: "test_model",
					success: true,
					data: expect.objectContaining({ ok: true, provider: "faux-provider", modelId: "faux-probe", response: "pong" }),
				}),
			);
		});

		facade.dispose();
		faux.unregister();
	});

	it("test_model reports provider errors and missing auth as ok:false", async () => {
		const faux = registerFauxProvider({
			api: "faux-test-model-err",
			models: [{ id: "faux-probe", name: "Faux Probe" }],
		});
		faux.setResponses([fauxAssistantMessage("ignored", { stopReason: "error", errorMessage: "upstream 401" })]);
		const model = { ...faux.models[0], provider: "faux-provider" } as unknown as Model<any>;
		let authOk = true;
		const modelRegistry = {
			getAll: () => [model],
			getAvailable: () => [model],
			find: () => model,
			hasConfiguredAuth: () => authOk,
			getApiKeyAndHeaders: async () =>
				authOk ? { ok: true as const, apiKey: "sk-test" } : { ok: false as const, error: "No API key found for provider" },
			getCacheRetention: () => undefined,
		} as unknown as ModelRegistry;
		const facade = createFacade(undefined, modelRegistry);
		void runRpcModeWithFacade(facade);
		await vi.waitFor(() => expect(rpcIo.lineHandler).toBeDefined());

		// Provider-level failure surfaces on the message (stopReason "error").
		rpcIo.lineHandler!(JSON.stringify({ id: "probe-err", type: "test_model", provider: "faux-provider", modelId: "faux-probe" }));
		await vi.waitFor(() => {
			const resp = parseOutputLines().find((r) => r.id === "probe-err") as { data?: { ok: boolean; error?: string } } | undefined;
			expect(resp?.data?.ok).toBe(false);
			expect(resp?.data?.error).toBe("upstream 401");
		});

		// Unresolved auth short-circuits before any request is sent.
		authOk = false;
		rpcIo.lineHandler!(JSON.stringify({ id: "probe-auth", type: "test_model", provider: "faux-provider", modelId: "faux-probe" }));
		await vi.waitFor(() => {
			const resp = parseOutputLines().find((r) => r.id === "probe-auth") as { data?: { ok: boolean; error?: string } } | undefined;
			expect(resp?.data?.ok).toBe(false);
			expect(resp?.data?.error).toBe("No API key found for provider");
		});

		facade.dispose();
		faux.unregister();
	});

	it("test_model fails when the model does not resolve in the registry", async () => {
		const modelRegistry = {
			getAll: () => [],
			getAvailable: () => [],
			find: () => undefined,
			hasConfiguredAuth: () => false,
		} as unknown as ModelRegistry;
		const facade = createFacade(undefined, modelRegistry);
		void runRpcModeWithFacade(facade);
		await vi.waitFor(() => expect(rpcIo.lineHandler).toBeDefined());

		rpcIo.lineHandler!(JSON.stringify({ id: "probe-missing", type: "test_model", provider: "nope", modelId: "nope" }));
		await vi.waitFor(() => {
			expect(parseOutputLines()).toContainEqual(
				expect.objectContaining({
					id: "probe-missing",
					type: "response",
					command: "test_model",
					success: false,
					error: "Model not found: nope/nope",
				}),
			);
		});

		facade.dispose();
	});

	it("get_commands returns prompt templates and skill commands alongside extensions", async () => {
		const resourceLoader = {
			getPrompts: () => ({
				prompts: [
					{
						name: "review",
						description: "Review code",
						argumentHint: "<file>",
						content: "review it",
						filePath: "/tmp/prompts/review.md",
						sourceInfo: {},
					},
				],
				diagnostics: [],
			}),
			getSkills: () => ({
				skills: [
					{
						name: "lark",
						description: "Feishu helpers",
						filePath: "/tmp/skills/lark/SKILL.md",
						baseDir: "/tmp/skills/lark",
						sourceInfo: {},
						disableModelInvocation: false,
					},
				],
				diagnostics: [],
			}),
		} as unknown as ResourceLoader;
		const facade = createFacade(undefined, undefined, resourceLoader);
		void runRpcModeWithFacade(facade);
		await vi.waitFor(() => expect(rpcIo.lineHandler).toBeDefined());

		rpcIo.lineHandler!(JSON.stringify({ id: "cmds-1", type: "get_commands" }));
		await vi.waitFor(() => {
			const response = parseOutputLines().find((r) => r.id === "cmds-1");
			expect(response).toEqual(expect.objectContaining({ command: "get_commands", success: true }));
			const commands = (response?.data as {
				commands: Array<{ name: string; source: string; argumentHint?: string }>;
			}).commands;
			expect(commands).toContainEqual(
				expect.objectContaining({ name: "review", source: "prompt", argumentHint: "<file>" }),
			);
			expect(commands).toContainEqual(
				expect.objectContaining({ name: "skill:lark", source: "skill" }),
			);
		});

		facade.dispose();
	});

	it("get_extensions returns extensions (empty when no resource loader)", async () => {
		const facade = createFacade();
		void runRpcModeWithFacade(facade);
		await vi.waitFor(() => expect(rpcIo.lineHandler).toBeDefined());

		rpcIo.lineHandler!(JSON.stringify({ id: "ext-1", type: "get_extensions" }));
		await vi.waitFor(() => {
			const records = parseOutputLines();
			expect(records).toContainEqual(
				expect.objectContaining({
					id: "ext-1",
					type: "response",
					command: "get_extensions",
					success: true,
				}),
			);
			const exts = records.find((r) => r.command === "get_extensions")?.data as
				| { extensions: Array<{ id: string; kind: string; enabled: boolean; canToggle: boolean }> }
				| undefined;
			// Built-ins are listed even without a resource loader; agent-browser is enabled by default.
			expect(exts?.extensions.find((e) => e.id === "agent-desktop")).toMatchObject({
				kind: "builtin", enabled: true, canToggle: true, installable: false, installed: true,
			});
			const ab = exts?.extensions.find((e) => e.id === "agent-browser");
			expect(ab).toEqual(
				expect.objectContaining({ id: "agent-browser", kind: "builtin", enabled: true, canToggle: true }),
			);
		});

		facade.dispose();
	});

	it("set_extension_enabled toggles a built-in extension and reports reload", async () => {
		const facade = createFacade();
		void runRpcModeWithFacade(facade);
		await vi.waitFor(() => expect(rpcIo.lineHandler).toBeDefined());

		rpcIo.lineHandler!(
			JSON.stringify({ id: "toggle-1", type: "set_extension_enabled", extensionId: "agent-browser", enabled: false }),
		);
		await vi.waitFor(() => {
			expect(parseOutputLines()).toContainEqual(
				expect.objectContaining({
					id: "toggle-1",
					type: "response",
					command: "set_extension_enabled",
					success: true,
					data: { id: "agent-browser", enabled: false, requiresReload: true },
				}),
			);
		});
		expect(facade.settingsManager.getDisabledBuiltinExtensions().has("agent-browser")).toBe(true);

		facade.dispose();
	});

	it("set_extension_enabled toggles an installed plugin package by its source", async () => {
		const facade = createFacade();
		const packageManager = new DefaultPackageManager({
			cwd: makeTempDir(),
			agentDir: makeTempDir(),
			settingsManager: facade.settingsManager,
		});
		packageManager.addSourceToSettings("npm:foo");
		const resourceLoader = {
			setConfiguredPackageEnabled: (source: string, enabled: boolean) =>
				packageManager.setPackageEnabled(source, enabled),
		} as unknown as ResourceLoader;
		// SessionFacade fields are readonly config — rebuild with the loader.
		Object.defineProperty(facade, "resourceLoader", { value: resourceLoader });
		void runRpcModeWithFacade(facade);
		await vi.waitFor(() => expect(rpcIo.lineHandler).toBeDefined());

		rpcIo.lineHandler!(
			JSON.stringify({ id: "toggle-pkg", type: "set_extension_enabled", extensionId: "npm:foo", enabled: false }),
		);
		await vi.waitFor(() => {
			expect(parseOutputLines()).toContainEqual(
				expect.objectContaining({
					id: "toggle-pkg",
					type: "response",
					command: "set_extension_enabled",
					success: true,
					data: { id: "npm:foo", enabled: false, requiresReload: true },
				}),
			);
		});
		expect(facade.settingsManager.extensions.get("npm:foo")?.enabled).toBe(false);

		facade.dispose();
	});

	it("set_extension_enabled rejects non-built-in ids", async () => {
		const facade = createFacade();
		void runRpcModeWithFacade(facade);
		await vi.waitFor(() => expect(rpcIo.lineHandler).toBeDefined());

		rpcIo.lineHandler!(
			JSON.stringify({ id: "toggle-2", type: "set_extension_enabled", extensionId: "not-a-builtin", enabled: true }),
		);
		await vi.waitFor(() => {
			expect(parseOutputLines()).toContainEqual(
				expect.objectContaining({
					id: "toggle-2",
					type: "response",
					command: "set_extension_enabled",
					success: false,
				}),
			);
		});

		facade.dispose();
	});

	it("install_extension rejects a non-installable id", async () => {
		const facade = createFacade();
		void runRpcModeWithFacade(facade);
		await vi.waitFor(() => expect(rpcIo.lineHandler).toBeDefined());

		rpcIo.lineHandler!(
			JSON.stringify({ id: "inst-2", type: "install_extension", extensionId: "not-installable" }),
		);
		await vi.waitFor(() => {
			expect(parseOutputLines()).toContainEqual(
				expect.objectContaining({
					id: "inst-2",
					type: "response",
					command: "install_extension",
					success: true,
					data: expect.objectContaining({ ok: false }),
				}),
			);
		});

		facade.dispose();
	});

	it("paginates get_messages windows and detects structural drift", async () => {
		const facade = createFacade();
		void runRpcModeWithFacade(facade);
		await vi.waitFor(() => expect(rpcIo.lineHandler).toBeDefined());
		const sessionId = facade.runtime.getProjection().getDescriptor().session_id;
		const store = facade.runtime.store;
		for (let i = 0; i < 10; i++) {
			store.append({ type: "USER_MESSAGE", actor_id: "user", session_id: sessionId, payload: { content: `message-${i}` } });
		}

		const send = async (id: string, extra: Record<string, unknown> = {}) => {
			rpcIo.lineHandler!(JSON.stringify({ id, type: "get_messages", ...extra }));
			await vi.waitFor(() => expect(parseOutputLines().some((line) => line.id === id)).toBe(true));
			return parseOutputLines().find((line) => line.id === id)!;
		};
		const textsOf = (line: Record<string, unknown>) =>
			((line.data as { messages: Array<Record<string, unknown>> }).messages)
				.map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
				.filter((s) => s.includes("message-"));

		// Legacy shape: no params returns everything, plus the new metadata.
		const full = await send("full");
		expect(full.success).toBe(true);
		const fullData = full.data as { messages: unknown[]; total: number; start: number; structureToken: string };
		expect(fullData.total).toBe(fullData.messages.length);
		expect(fullData.start).toBe(0);
		expect(fullData.structureToken.length).toBeGreaterThan(0);
		expect(fullData).not.toHaveProperty("reset");
		expect(textsOf(full)).toHaveLength(10);

		// Tail window: limit slices from the end.
		const tail = await send("tail", { limit: 4 });
		const tailData = tail.data as { messages: unknown[]; total: number; start: number; structureToken: string };
		expect(tailData.messages.length).toBe(4);
		expect(tailData.total).toBe(fullData.total);
		expect(tailData.start).toBe(fullData.total - 4);
		expect(textsOf(tail)).toEqual(["message-6", "message-7", "message-8", "message-9"]);

		// Paging backwards with a pinned token returns the previous window.
		const prev = await send("prev", { before: tailData.start, limit: 4, structureToken: tailData.structureToken });
		expect(textsOf(prev)).toEqual(["message-2", "message-3", "message-4", "message-5"]);
		expect((prev.data as { start: number }).start).toBe(tailData.start - 4);
		expect(prev.data).not.toHaveProperty("reset");

		// A stale token (compaction/rewind drift) resets to the latest window.
		const drift = await send("drift", { before: tailData.start, limit: 4, structureToken: "stale|token|value" });
		const driftData = drift.data as { messages: unknown[]; start: number; reset?: boolean };
		expect(driftData.reset).toBe(true);
		expect(textsOf(drift)).toEqual(["message-6", "message-7", "message-8", "message-9"]);
	});
});

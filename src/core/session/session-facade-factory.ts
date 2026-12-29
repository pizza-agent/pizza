import { enableMainInitiative, initiativePrompt } from "../interaction/initiative.js";
/**
 * SessionFacade factory.
 *
 * Builds a fully wired, pure event-sourced session: EventStore (SQLite) +
 * projection SessionManager + EventSourcedRuntime, wrapped in a SessionFacade.
 *
 * This is the primary session creation API. Modes and extensions subscribe
 * directly to EventStore TypedEvents through the facade.
 *
 * The heavy lifting lives in ./facade/* phase modules:
 *   - model-resolution:  initial model + thinking level
 *   - store-setup:       event store, workspace lock, crash recovery, fork/resume
 *   - prompt-builder:    system prompt construction
 *   - tool-assembly:     available/active tool state + prompt refresh
 *   - extension-binding: ExtensionRunner core API wiring
 *   - llm-client:        reactor-facing LLMClient factory
 * This function only sequences the phases and owns cross-phase wiring.
 */

import { join } from "node:path";
import type { ImageContent, Model } from "@earendil-works/pi-ai/compat";
import { getAgentDir, getMainMemoryDir } from "../../config.js";
import type { ThinkingLevel } from "../agent/index.js";
import { AuthStorage } from "../auth/auth-storage.js";
import {
	EventStoreExtensionSessionManager,
	ExtensionRunner,
	type LoadExtensionsResult,
	type SessionStartEvent,
	type ToolDefinition as ExtensionToolDefinition,
} from "../extensions/index.js";
import { ModelRegistry } from "../models/model-registry.js";
import { attachPetToSession } from "../pet/session.js";
import {
	DefaultResourceLoader,
	type DefaultResourceLoaderOptions,
	type ResourceLoader,
} from "../config/resource-loader.js";
import { toModelConfig } from "../runtime/ai-client.js";
import { sealConfigCommandTrust } from "../config/resolve-config-value.js";
import { DefaultRetryPolicy } from "../runtime/policies.js";
import { EventSourcedRuntime } from "../runtime/runtime.js";
import { SessionFacade } from "./session-facade.js";
import { SettingsManager } from "../config/settings-manager.js";
import { DEFAULT_TOOLS, parseToolsOption, type ToolsOptionEntry } from "../tools/index.js";
import { createBuiltinCliCommands } from "../tools/builtin-cli-commands.js";
import { createCodeCommand } from "../tools/code.js";
import { createOpenTasksCommand } from "../tools/open-tasks.js";
import { CommandRegistry } from "../tools/command-registry.js";
import type { ResolvedCliCommand } from "../tools/command-resolve.js";
import type { ShellOptions } from "../tools/shell.js";
import { ProcessManager } from "../processes/manager.js";
import type { SchedulerEngine } from "../scheduler/engine.js";
import { bindExtensionCore } from "../facade/extension-binding.js";
import type { ForkSource } from "../facade/fork.js";
import { createLlmClientFactory } from "../facade/llm-client.js";
import { resolveInitialModel } from "../facade/model-resolution.js";
import { createPromptBuilder } from "../facade/prompt-builder.js";
import { annotateGitCommits, gitSupportsCommitTrailer } from "../git-attribution.js";
import { setupEventStore } from "../facade/store-setup.js";
import { getEventDatabasePath } from "../event-store/workspace.js";
import { ToolAssembly } from "../facade/tool-assembly.js";

export { streamWithAdaptiveThinkingFallback } from "../facade/adaptive-thinking.js";

export interface CreateSessionFacadeOptions {
	/** Working directory for project-local discovery. Default: process.cwd() */
	cwd?: string;
	/** Global config directory. Default: ~/.pizza/agent */
	agentDir?: string;

	/** Auth storage for credentials. */
	authStorage?: AuthStorage;
	/** Model registry. */
	modelRegistry?: ModelRegistry;
	/** Settings manager. */
	settingsManager?: SettingsManager;
	/** Resource loader (skills/context/extensions/system prompt). */
	resourceLoader?: ResourceLoader;
	/**
	 * Options forwarded to the internally-created DefaultResourceLoader when
	 * `resourceLoader` is not provided. Lets SDK consumers trim what gets
	 * loaded without constructing a loader themselves, e.g.:
	 *
	 *   createSessionFacade({
	 *     resourceLoaderOptions: { noBuiltinExtensions: true, noBuiltinSkills: true },
	 *   })
	 *
	 * `cwd`, `agentDir`, `settingsManager`, `isMainAgent`, `mainDir`,
	 * `memoryDir` are always derived from the facade options and cannot be
	 * overridden here. */
	resourceLoaderOptions?: Omit<
		DefaultResourceLoaderOptions,
		"cwd" | "agentDir" | "settingsManager" | "isMainAgent" | "mainDir" | "memoryDir"
	>;

	/** Model to use. Default: resolved from settings/registry. */
	model?: Model<any>;
	/** Thinking level. Default: from settings, clamped to model capabilities. */
	thinkingLevel?: ThinkingLevel;

	/**
	 * The cli tool's command table: built-in command names (`"_read"`,
	 * `"_write"`, ...), `"shell"` to enable the shell fallback, and
	 * `defineCliCommand(...)` objects for custom in-process commands.
	 * Default: DEFAULT_TOOLS (every built-in command + "shell"). Extension
	 * commands are always added. With no commands and no shell, the cli tool
	 * is not exposed.
	 */
	tools?: readonly ToolsOptionEntry[];
	/**
	 * Shell fallback configuration (only used when `tools` includes "shell").
	 * Defaults come from settings (shellCommandPrefix / shellPath).
	 */
	shell?: ShellOptions;
	/** Custom function tools exposed directly and via tools.name({...}) inside _code when cli is enabled. */
	customTools?: ExtensionToolDefinition[];
	/** Session start event metadata for extension runtime startup. */
	sessionStartEvent?: SessionStartEvent;

	/** Override SQLite event database path (e.g. ":memory:" for tests). */
	storagePath?: string;
	/** Optional store; async backends must be opened before calling this factory. */
	store?: import("../event-store/async-storage.js").SessionEventStore;
	/** Override workspace id when opening a session from another workspace. */
	workspaceId?: string;
	/** Existing projection session id to activate before prompting. */
	sessionId?: string;
	/**
	 * Caller-supplied thread id — the isolation key for multi-tenant SDK use.
	 *
	 * Map your own tenant/user identity onto it (e.g. `user-1024`): events are
	 * tagged with it and context is filtered by it, so different ids share one
	 * event log without ever seeing each other's history. Passing the same id
	 * again resumes that user's conversation, so no external mapping table is
	 * needed. Omit for single-user (local) embedding — the most recent
	 * interactive thread is selected as before.
	 *
	 * Takes precedence over `sessionId` when both are given.
	 */
	threadId?: string;
	/** Existing projection session to fork into the target workspace before prompting. */
	forkFrom?: ForkSource;
	/** Whether this is a continuation of an existing session (affects model selection). */
	isContinuing?: boolean;
	/** Context token budget. Default: model.contextWindow ?? 128000. */
	contextBudget?: number;

	/**
	 * Default safe-mode when settings.json does not set one. False (default)
	 * auto-runs tools; "auto" uses per-category approval gates; true requires
	 * approval for every risky tool call.
	 */
	safeModeDefault?: boolean | "auto";
	/**
	 * Whether a UI capable of resolving approvals is attached (TUI dialog,
	 * desktop GUI via rpc approve). When false (headless: gateway sub-agents),
	 * NO waiting approval handler is installed — the reactor then fails closed,
	 * auto-rejecting gated tool calls with a guidance error instead of hanging
	 * forever on an approval nobody can answer. Default: true.
	 */
	approvalUi?: boolean;

	/** Whether this session is the persistent (main) agent. */
	isMainAgent?: boolean;
	/** Opt in only for long-lived app sessions holding the Main lock. */
	enableDreaming?: boolean;
	/** Enable workspace-owned commands in interactive desktop RPC. */
	enableProcesses?: boolean;
	/** Main agent working directory (defaults to cwd when isMainAgent). */
	mainDir?: string;
	/** Main agent memory directory (defaults to <mainDir>/memory). */
	memoryDir?: string;
}

export interface CreateSessionFacadeResult {
	processes?: ProcessManager;
	/** The created facade. */
	facade: SessionFacade;
	/** The underlying runtime (escape hatch for advanced wiring). */
	runtime: EventSourcedRuntime;
	/** Resolved model. */
	model: Model<any> | undefined;
	/** Resolved thinking level. */
	thinkingLevel: ThinkingLevel;
	/** Extensions result (for UI context setup in interactive mode). */
	extensionsResult: LoadExtensionsResult;
	/** Warning if no model could be resolved. */
	modelFallbackMessage?: string;
	/**
	 * Inject the SchedulerEngine after creation (rpc mode builds the engine
	 * once the facade exists, since dispatching needs facade.prompt()). This
	 * is what powers the agent-facing `_cron` built-in cli command.
	 */
	setSchedulerEngine?: (engine: SchedulerEngine | undefined) => void;
	/** Expose the workspace Radar to the CLI after RPC startup. */
	setRadarEngine?: (engine: import("../radar/engine.js").RadarEngine | undefined) => void;
	/**
	 * Build and inject an LLM client after creation. Used when the facade was
	 * created without a model (first-run setup mode) and a real model is later
	 * configured via reload_providers — the runtime's llmClient starts as null
	 * and needs to be replaced before the first prompt or the reactor crashes.
	 * Returns true if a client was built and injected (i.e. a model is now
	 * available); false if there is still no model.
	 */
	setLlmClient?: () => boolean;
}

/**
 * Create a pure event-sourced SessionFacade.
 */
export async function createSessionFacade(
	options: CreateSessionFacadeOptions = {},
): Promise<CreateSessionFacadeResult> {
	const cwd = options.cwd ?? process.cwd();
	const agentDir = options.agentDir ?? getAgentDir();
	const isMainAgent = options.isMainAgent ?? false;
	const mainDir = options.mainDir ?? cwd;
	const memoryDir = options.memoryDir ?? (isMainAgent ? getMainMemoryDir(mainDir) : undefined);

	const authPath = options.agentDir ? join(agentDir, "auth.json") : undefined;
	const modelsPath = options.agentDir ? join(agentDir, "models.json") : undefined;
	const authStorage = options.authStorage ?? AuthStorage.create(authPath);
	const modelRegistry = options.modelRegistry ?? ModelRegistry.create(authStorage, modelsPath);
	// Seal the "!command" config-value trust window (TOFU): every command
	// present in models.json/auth.json at this point was registered during the
	// loads above; commands that appear later (e.g. the LLM writing a payload
	// into models.json and triggering a hot reload) are refused until restart.
	sealConfigCommandTrust();
	const settingsManager = options.settingsManager ?? SettingsManager.create(cwd, agentDir);

	let resourceLoader = options.resourceLoader;
	if (!resourceLoader) {
		resourceLoader = new DefaultResourceLoader({
			...options.resourceLoaderOptions,
			cwd,
			agentDir,
			settingsManager,
			isMainAgent,
			mainDir: isMainAgent ? mainDir : undefined,
			memoryDir,
		});
		await resourceLoader.reload();
	}

	// ── Resolve model + thinking level ─────────────────────────────────────
	const resolution = await resolveInitialModel({
		model: options.model,
		thinkingLevel: options.thinkingLevel,
		isContinuing: options.isContinuing,
		settingsManager,
		modelRegistry,
	});
	let model = resolution.model;
	let thinkingLevel = resolution.thinkingLevel;
	const modelFallbackMessage = resolution.modelFallbackMessage;

	// ── EventStore + projection SessionManager ─────────────────────────────
	// The facade owns an injected store: close it if setup itself fails.
	let setup: ReturnType<typeof setupEventStore>;
	try {
		setup = setupEventStore({
			cwd,
			agentDir,
			rawAgentDir: options.agentDir,
			isMainAgent,
			workspaceId: options.workspaceId,
			storagePath: options.storagePath,
			store: options.store,
			sessionId: options.sessionId,
			threadId: options.threadId,
			forkFrom: options.forkFrom,
		});
	} catch (error) {
		if (options.store) await closeStoreQuietly(options.store);
		throw error;
	}
	const { store, sessionManager, workspaceLock, workspaceId } = setup;
	let facade: SessionFacade | undefined;
	try {
	const eventStorePath =
		options.store || options.storagePath === ":memory:"
			? undefined
			: (options.storagePath ?? getEventDatabasePath(workspaceId, agentDir));

	// ── Extensions + tools ─────────────────────────────────────────────────
	const projection = sessionManager.getActiveSession();
	const extensionSessionManager = new EventStoreExtensionSessionManager({
		store,
		projection,
		cwd,
		sessionManager,
	});
	if (isMainAgent) enableMainInitiative(store);
	const extensionsResult = resourceLoader.getExtensions();
	const extensionRunner = new ExtensionRunner(
		extensionsResult.extensions,
		extensionsResult.runtime,
		cwd,
		extensionSessionManager,
		modelRegistry,
	);

	const toolsOption = parseToolsOption(options.tools ?? DEFAULT_TOOLS);
	// `tools: []` disables the cli tool entirely — extension commands alone must
	// not resurrect it (they ride the same command table).
	const cliEnabled = toolsOption.builtins.size > 0 || toolsOption.shell || toolsOption.commands.length > 0;
	// Pre-approval command resolutions keyed by tool call id. Session-owned so
	// they survive cli tool rebuilds (otherwise a rebuild between approval and
	// execution would silently re-resolve against a changed command table).
	const resolvedCommandCache = new Map<string, ResolvedCliCommand>();
	// Sign commits Pizza authors: when enabled and git is new enough for
	// --trailer (>= 2.32), every `git commit` the agent runs gets a
	// `Co-Authored-By: Pizza` trailer appended. Implemented as a spawnHook —
	// deterministic, unlike a prompt instruction — and composed AFTER any
	// user-supplied spawnHook so callers see the final command. Harmless on
	// non-repos (git commit fails there anyway).
	const annotateCommits = settingsManager.getGitCommitCoAuthor() && gitSupportsCommitTrailer();
	const shell: ShellOptions | undefined = toolsOption.shell
		? {
				commandPrefix: settingsManager.getShellCommandPrefix(),
				shellPath: settingsManager.getShellPath(),
				...options.shell,
				...(annotateCommits
					? {
							spawnHook: (ctx) => {
								const annotated = { ...ctx, command: annotateGitCommits(ctx.command) };
								return options.shell?.spawnHook?.(annotated) ?? annotated;
							},
						}
					: {}),
			}
		: undefined;
	// Do not delegate local process execution to shell-disabled, headless,
	// customized backend or isolated SDK sessions.
	const processes = options.enableProcesses && !isMainAgent && !options.threadId &&
		shell && !shell.operations && !shell.policy && toolsOption.builtins.has("_process")
		? new ProcessManager({
			cwd, shell,
			currentSession: () => sessionManager.getActiveSessionId(),
			changed: payload => store.append({
				type: "PROCESS_CHANGED", actor_id: "runtime", correlation_id: payload.id, payload,
			}),
		}) : undefined;
	if (shell && processes) shell.processes = processes;

	// The `_cron` command (scheduled prompts) gets a LAZY engine getter. The
	// SchedulerEngine is created later (in rpc mode, after this facade exists —
	// it needs facade.prompt() to dispatch turns), so we hand out a mutable
	// slot that rpc mode fills via the `setSchedulerEngine` escape hatch on the
	// result. Until then getEngine() returns undefined and `_cron` degrades
	// gracefully.
	let radarSlot: import("../radar/engine.js").RadarEngine | undefined;
	let schedulerEngineSlot: SchedulerEngine | undefined;
	const builtinCommands = createBuiltinCliCommands(cwd, {
		processes,
		read: { autoResizeImages: settingsManager.getImageAutoResize() },
		// `_skill` is available while any skill is enabled; read live so skills
		// toggled mid-session are picked up without a restart.
		skill: { getSkills: () => resourceLoader.getSkills().skills },
		radar: isMainAgent ? undefined : () => radarSlot,
		cron: {
			getEngine: () => schedulerEngineSlot,
			scope: isMainAgent ? "main" : "workspace",
			getActiveSessionId: () => sessionManager.getActiveSessionId(),
		},
		// `_tell` (agent-to-agent messaging via the gateway) needs the agent dir
		// to ensure/start the gateway and discover workspaces.
		tell: agentDir ? { agentDir, mainDir } : undefined,
		// `_worktree` manages isolated git worktrees as first-class workspaces.
		worktree: { cwd, agentDir },
	}).filter((command) => toolsOption.builtins.has(command.name as never));
	// This overview intentionally spans personal threads. Never widen an
	// explicit tool allowlist or expose it to thread-isolated SDK tenants.
	if (isMainAgent && !options.threadId && !options.tools) {
		builtinCommands.push(createOpenTasksCommand(store, mainDir, agentDir, () => schedulerEngineSlot));
	}
	const commandRegistry = new CommandRegistry({
		builtins: builtinCommands,
		sdk: toolsOption.commands,
		extensions: () => extensionRunner.getAllRegisteredCliCommands(),
		onConflict: (command, message) =>
			extensionRunner.emitError({ extensionPath: command.sourceInfo.path, event: "register_cli_command", error: message }),
	});

	let runtime: EventSourcedRuntime | undefined;
	const getRuntime = (): EventSourcedRuntime | undefined => runtime;
	// Live model getter: reads the runtime's current model config + registry so
	// that model switches (via /model, RPC set_model, or extensions) are reflected
	// in both LLM API calls and ctx.model for tools. Falls back to the resolved
	// `model` if the registry lookup fails (e.g. the model was removed).
	const getModelLive = (): Model<any> | undefined => {
		const cfg = runtime?.getModel();
		if (cfg) {
			const resolved = modelRegistry.find(cfg.provider, cfg.model_id);
			if (resolved) return resolved;
		}
		return model;
	};

	const buildPrompt = createPromptBuilder({
		mainInitiativePrompt: isMainAgent ? () => initiativePrompt(store) : undefined,
		cwd,
		eventStorePath,
		agentDir,
		mainDir,
		memoryDir,
		isMainAgent,
		resourceLoader,
		sessionManager,
		commandRegistry,
		shell,
		gitCommitCoAuthor: annotateCommits,
	});
	const toolAssembly = new ToolAssembly({
		cwd,
		commandRegistry,
		shell,
		cliEnabled,
		resolvedCommandCache,
		extensionRunner,
		customTools: options.customTools ?? [],
		buildPrompt,
	});
	bindExtensionCore({
		store,
		projection,
		sessionManager,
		extensionSessionManager,
		extensionRunner,
		toolAssembly,
		modelRegistry,
		settingsManager,
		getRuntime,
		getModelLive,
		setFallbackModel: (nextModel) => {
			model = nextModel;
		},
		getThinkingLevel: () => thinkingLevel,
		setThinkingLevel: (level) => {
			thinkingLevel = level;
		},
	});

	// _code composes only the session's existing capabilities. It is also
	// available with SDK command tables and without any built-in extensions.
	if (cliEnabled && !commandRegistry.get("_code")) {
		builtinCommands.push(createCodeCommand({
			getTool: toolAssembly.toolRegistry.get,
			requiresApproval: (name, args, resolved) => runtime?.requiresToolApproval(name, args, resolved) ?? true,
			// Capture this binding before another facade can reuse the loader.
			appendEntry: extensionsResult.runtime.appendEntry,
		}));
	}
	toolAssembly.applyActiveTools();

	// ── LLM client (AI stream function -> reactor LLMClient) ───────────────
	const buildLlmClient = createLlmClientFactory({
		modelRegistry,
		settingsManager,
		extensionRunner,
		getModelLive,
		getRuntime,
	});
	const llmClient = model ? buildLlmClient() : undefined;

	const approvalSettings = settingsManager.getApprovalSettings();
	// ── Runtime ────────────────────────────────────────────────────────────
	const currentThreadId = (): string => sessionManager.getActiveThreadId() ?? projection.getDescriptor().thread_id;
	runtime = new EventSourcedRuntime({
		cwd,
		agentDir,
		store,
		ownsStore: true,
		sessionManager,
		threadId: currentThreadId,
		toolRegistry: toolAssembly.toolRegistry,
		llmClient: llmClient as NonNullable<typeof llmClient>,
		systemPrompt: toolAssembly.systemPrompt,
		model: toModelConfig(model ?? ({ provider: "none", id: "none" } as Model<any>), thinkingLevel),
		tools: toolAssembly.runtimeToolDefinitions,
		// CLI and desktop default to automatic execution. Explicit settings or a
		// caller-supplied default can enable per-category or strict approvals.
		classifierConfig: {
			safe_mode: settingsManager.getSafeModeSettingWithDefault(options.safeModeDefault ?? false),
			require_approval_writes: approvalSettings.writes,
			require_approval_edits: approvalSettings.edits,
			require_approval_shell_moderate: approvalSettings.shellModerate,
			require_approval_unknown: approvalSettings.unknown,
		},
		// The facade has no built-in approval dialog; the UI (TUI / web / desktop)
		// discovers pending approvals via the INTENT_TOOL_CALL event and resolves
		// them through runtime.approve()/reject(). This no-op handler keeps the
		// reactor waiting so safe mode can be toggled live. Headless callers
		// (approvalUi: false — gateway sub-agents) get NO handler: the reactor
		// then auto-rejects gated calls with a guidance error (fail closed)
		// instead of waiting forever on an approval nobody can answer.
		approvalHandler:
			options.approvalUi === false
				? undefined
				: {
						requestApproval: () => {},
						cancelApproval: () => {},
					},
		// Extension `tool_call` handlers are enforced before execution: a
		// `{ block: true }` result (or a throwing handler) rejects the call.
		beforeToolCall: extensionRunner.createToolCallGate(),
		retryAssistantErrorCompletions: true,
		retryPolicy: new DefaultRetryPolicy({ capDelayMs: settingsManager.getRetrySettings().maxDelayMs }),
		contextBudget: options.contextBudget ?? model?.contextWindow ?? 128000,
		// User-configured compaction knobs (reserveTokens / keepRecentTokens)
		// — previously dead settings that never reached the engine.
		compactionEngineSettings: {
			reserveTokens: settingsManager.getCompactionSettings().reserveTokens,
			keepRecentTokens: settingsManager.getCompactionSettings().keepRecentTokens,
		},
		refreshSystemPrompt: () => {
			// Rebuild the system prompt with the current session-position
			// breadcrumb on session boundary events (split/fork/jump).
			if (isMainAgent) {
				resourceLoader.refreshMainAgentResources?.();
			}
			return toolAssembly.refreshSystemPrompt();
		},
		beforeAgentStart: async (payload) => {
			// Fire before_agent_start extension hooks (e.g. built-in extensions
			// injecting usage hints into the system prompt). Always rebuild from
			// the canonical base first so repeated turns do not accumulate
			// injections, then apply the extensions’ chained result on top.
			const base = toolAssembly.refreshSystemPrompt();
			const combined = await extensionRunner.emitBeforeAgentStart(
				payload.prompt,
				payload.images as ImageContent[] | undefined,
				base,
				{
					cwd,
					skills: resourceLoader.getSkills().skills,
					contextFiles: resourceLoader.getAgentsFiles().agentsFiles,
					customPrompt: resourceLoader.getSystemPrompt(),
				},
			);
			const systemPrompt = combined?.systemPrompt;
			if (systemPrompt) {
				// Silent: before_agent_start injections are per-turn and
				// ephemeral — persisting them as USER_CONFIG_CHANGE writes the
				// full prompt (~40KB) into the log on every single turn.
				runtime?.setSystemPrompt(systemPrompt, { silent: true });
				return { systemPrompt };
			}
			return { systemPrompt: base };
		},
	});
	toolAssembly.attachRuntime(runtime);

	const extensionEventUnsubscribe = extensionRunner.bindEventStore(store);
	const detachPet = attachPetToSession(store, extensionRunner.getPetContributions());
	await extensionRunner.emit(options.sessionStartEvent ?? { type: "session_start", reason: "startup" });

	const mainAgent = isMainAgent ? { mainDir, memoryDir: memoryDir ?? getMainMemoryDir(mainDir) } : undefined;
	let dreaming: SessionFacade["dreaming"];
	if (mainAgent && options.enableDreaming && !options.threadId && !options.tools) {
		const { MainDreaming } = await import("../scheduler/dreaming.js");
		const mainRuntime = runtime;
		dreaming = new MainDreaming({
			roots: mainAgent, store,
			busy: () => mainRuntime.isRunning || mainRuntime.isCompacting,
			model: () => mainRuntime.getModel(),
			client: () => mainRuntime.getLlmClient(),
		});
	}
	facade = new SessionFacade({
		mainAgent,
		dreaming,
		runtime,
		settingsManager,
		modelRegistry,
		extensionRunner,
		resourceLoader,
		getToolDefinitions: () => toolAssembly.availableToolDefinitions,
		disposers: workspaceLock ? [extensionEventUnsubscribe, detachPet, workspaceLock.release] : [extensionEventUnsubscribe, detachPet],
	});

	if (processes) facade.addDisposer(() => processes.dispose());
	if (store.flush) await store.flush();
	return {
		facade,
		runtime,
		processes,
		model,
		thinkingLevel,
		extensionsResult,
		modelFallbackMessage,
		/** Let rpc mode inject the SchedulerEngine once it is created. */
		setRadarEngine: (engine) => { radarSlot = engine; },
		setSchedulerEngine: (engine: SchedulerEngine | undefined) => {
			schedulerEngineSlot = engine;
		},
		/** Build + inject an LLM client once a model becomes available. */
		setLlmClient: () => {
			const liveModel = getModelLive();
			if (!liveModel) return false;
			runtime?.setLlmClient(buildLlmClient());
			return true;
		},
	};
	} catch (error) {
		// Cleanup must never mask the original failure.
		if (facade) {
			await facade.disposeAsync().catch(() => {});
		} else {
			await closeStoreQuietly(store);
			workspaceLock?.release();
		}
		throw error;
	}
}

async function closeStoreQuietly(store: import("../event-store/async-storage.js").SessionEventStore): Promise<void> {
	try {
		if (store.closeAsync) await store.closeAsync();
		else store.close?.();
	} catch {
		/* best effort */
	}
}

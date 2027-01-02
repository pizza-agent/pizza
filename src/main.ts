/**
 * Main entry point for the coding agent CLI.
 *
 * This file handles CLI argument parsing and translates them into
 * createSessionFacade() options. The SDK does the heavy lifting.
 */

import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import type { Api, ImageContent, Model } from "@earendil-works/pi-ai/compat";
import chalk from "chalk";
import { type Args, type Mode, parseArgs, printHelp } from "../packages/cli/args.js";
import { getAgentDir, getMainDir, getMainMemoryDir, getModelsPath, VERSION } from "./config.js";
import type { MainAgentLock } from "./core/agent/main-agent.js";
import type { SessionServices, SessionDiagnostic } from "./core/session/session-services.js";
import type { AuthStorage } from "./core/auth/auth-storage.js";
import type { ExtensionFactory } from "./core/extensions/types.js";
import type { ModelRegistry } from "./core/models/model-registry.js";
import { installCrashHandlers } from "./core/ops/crash-handlers.js";
import { restoreStdout, takeOverStdout } from "./core/exec/output-guard.js";
import type { CreateSessionFacadeOptions, CreateSessionFacadeResult } from "./core/session/session-facade-factory.js";
import type { ToolsOptionEntry } from "./core/tools/index.js";
import type { SessionListInfo } from "./core/session/session-listing.js";
import { SettingsManager } from "./core/config/settings-manager.js";
import { printTimings, resetTimings, time } from "./core/ops/timings.js";
import { initTheme, stopThemeWatcher } from "../packages/tui/theme/theme.js";
import { prefetchLoginShellPath } from "./utils/login-shell-path.js";
import { isLocalPath } from "./utils/paths.js";

// ── Lazy module handles ─────────────────────────────────────────────────
// Startup cost is dominated by linking the ESM graph. Heavy modules are
// imported on demand so cheap invocations (`--version`, `--export`,
// subcommands, gateway, fs-rpc) never pay for the session/TUI machinery.
// Each helper memoizes its promise: dynamic import itself is already cached
// by Node, but keeping the resolved binding avoids a second microtask hop.

const lazy = <T>(load: () => Promise<T>): (() => Promise<T>) => {
	let p: Promise<T> | undefined;
	return () => (p ??= load());
};

const loadSessionServices = lazy(() => import("./core/session/session-services.js"));
const loadSessionFacadeFactory = lazy(() => import("./core/session/session-facade-factory.js"));
const loadSessionListing = lazy(() => import("./core/session/session-listing.js"));
const loadSessionRef = lazy(() => import("./core/session/session-ref.js"));
const loadAuthStorage = lazy(() => import("./core/auth/auth-storage.js"));
const loadModelResolver = lazy(() => import("./core/models/model-resolver.js"));
const loadMainAgent = lazy(() => import("./core/agent/main-agent.js"));
const loadFileProcessor = lazy(() => import("../packages/cli/file-processor.js"));
const loadInitialMessage = lazy(() => import("../packages/cli/initial-message.js"));
const loadExportHtml = lazy(() => import("./core/export-html/index.js"));
const loadListModels = lazy(() => import("../packages/cli/list-models.js"));
const loadUpdateChecker = lazy(() => import("./core/ops/update-checker.js"));
const loadPiAiCompat = lazy(() => import("@earendil-works/pi-ai/compat"));

const loadInteractiveMode = lazy(() => import("../packages/tui/interactive-mode.js"));
const loadRpcMode = lazy(() => import("../packages/rpc/rpc-mode.js"));
const loadGuiMode = lazy(() => import("../packages/http-bridge/server.js"));
const loadPrintMode = lazy(() => import("./modes/print-mode.js"));
const loadFsRpcMode = lazy(() => import("./modes/fs-rpc-mode.js"));
const loadProviderProvisioning = lazy(() => import("./core/remote/provider-provisioning.js"));

/** First-word subcommands handled by dedicated modules, loaded on demand. */
const SUBCOMMAND_HANDLERS: Record<string, () => Promise<(args: string[]) => Promise<boolean>>> = {
	plugin: async () => (await import("./package-manager-cli.js")).handlePackageCommand,
	config: async () => (await import("./package-manager-cli.js")).handleConfigCommand,
	builtin: async () => (await import("./builtin-cli.js")).handleBuiltinCommand,
	update: async () => (await import("./update-cli.js")).handleUpdateCommand,
	gateway: async () => (await import("./gateway-cli.js")).handleGatewayCommand,
	auth: async () => (await import("./auth-cli.js")).handleAuthCommand,
	sessions: async () => (await import("./sessions-cli.js")).handleSessionsCommand,
	mcp: async () => (await import("./builtin-extensions/mcp/cli.js")).handleMcpCliCommand,
};

async function supportsXhigh(model: Model<Api>): Promise<boolean> {
	const { getSupportedThinkingLevels } = await loadPiAiCompat();
	return getSupportedThinkingLevels(model).includes("xhigh" as any);
}

/**
 * Read all content from piped stdin.
 * Returns undefined if stdin is a TTY (interactive terminal).
 */
async function readPipedStdin(): Promise<string | undefined> {
	// If stdin is a TTY, we're running interactively - don't read stdin
	if (process.stdin.isTTY) {
		return undefined;
	}

	return new Promise((resolve) => {
		let data = "";
		process.stdin.setEncoding("utf8");
		process.stdin.on("data", (chunk) => {
			data += chunk;
		});
		process.stdin.on("end", () => {
			resolve(data.trim() || undefined);
		});
		process.stdin.resume();
	});
}

function collectSettingsDiagnostics(
	settingsManager: SettingsManager,
	context: string,
): SessionDiagnostic[] {
	return settingsManager.drainErrors().map(({ scope, error }) => ({
		type: "warning",
		message: `(${context}, ${scope} settings) ${error.message}`,
	}));
}

function reportDiagnostics(diagnostics: readonly SessionDiagnostic[]): void {
	for (const diagnostic of diagnostics) {
		const color = diagnostic.type === "error" ? chalk.red : diagnostic.type === "warning" ? chalk.yellow : chalk.dim;
		const prefix = diagnostic.type === "error" ? "Error: " : diagnostic.type === "warning" ? "Warning: " : "";
		console.error(color(`${prefix}${diagnostic.message}`));
	}
}

function isTruthyEnvFlag(value: string | undefined): boolean {
	if (!value) return false;
	return value === "1" || value.toLowerCase() === "true" || value.toLowerCase() === "yes";
}

type AppMode =
	| "interactive"
	| "print"
	| "json"
	| "rpc"
	| "gui"
	| "gateway"
	| "fs-rpc"
	| "desktop-worker"
	| "provider-provision-rpc"
	| "doctor";

function resolveAppMode(parsed: Args, stdinIsTTY: boolean): AppMode {
	if (parsed.mode === "gui") {
		return "gui";
	}
	if (parsed.mode === "rpc") {
		return "rpc";
	}
	if (parsed.mode === "gateway") {
		return "gateway";
	}
	if (parsed.mode === "fs-rpc") {
		return "fs-rpc";
	}
	if (parsed.mode === "desktop-worker") {
		return "desktop-worker";
	}
	if (parsed.mode === "provider-provision-rpc") {
		return "provider-provision-rpc";
	}
	if (parsed.mode === "doctor") {
		return "doctor";
	}
	if (parsed.mode === "json") {
		return "json";
	}
	if (parsed.print || !stdinIsTTY) {
		return "print";
	}
	return "interactive";
}

function toPrintOutputMode(
	appMode: AppMode,
): Exclude<Mode, "rpc" | "gui" | "gateway" | "fs-rpc" | "desktop-worker" | "provider-provision-rpc" | "doctor"> {
	return appMode === "json" ? "json" : "text";
}

async function prepareInitialMessage(
	parsed: Args,
	autoResizeImages: boolean,
	stdinContent?: string,
): Promise<{
	initialMessage?: string;
	initialImages?: ImageContent[];
}> {
	if (parsed.fileArgs.length === 0) {
		const { buildInitialMessage } = await loadInitialMessage();
		return buildInitialMessage({ parsed, stdinContent });
	}

	const { buildInitialMessage } = await loadInitialMessage();
	const { processFileArguments } = await loadFileProcessor();
	const { text, images } = await processFileArguments(parsed.fileArgs, { autoResizeImages });
	return buildInitialMessage({
		parsed,
		fileText: text,
		fileImages: images,
		stdinContent,
	});
}

/** Result from resolving a session argument */
type ResolvedSession =
	| { type: "local"; path: string } // Found in current project
	| { type: "global"; path: string; cwd: string } // Found in different project
	| { type: "not_found"; arg: string }; // Not found anywhere

/**
 * Resolve a session argument to an event-session reference.
 * Accepts a full event-session ref or a session ID prefix.
 */
async function resolveSessionPath(sessionArg: string, cwd: string, agentDir: string): Promise<ResolvedSession> {
	if (sessionArg.includes("/") || sessionArg.includes("\\") || sessionArg.endsWith(".jsonl")) {
		return { type: "not_found", arg: `${sessionArg} (legacy JSONL paths are no longer supported)` };
	}

	// Try to match as session ID in current project first
	const { listWorkspaceSessions, listAllSessions } = await loadSessionListing();
	const localSessions = await listWorkspaceSessions(cwd, agentDir);
	const localMatches = localSessions.filter((s) => s.id.startsWith(sessionArg) || s.path === sessionArg);

	if (localMatches.length >= 1) {
		const chosen = localMatches.find((s) => s.id === sessionArg) ?? localMatches[0];
		if (localMatches.length > 1 && chosen.id !== sessionArg) {
			console.error(
				chalk.yellow(
					`Warning: "${sessionArg}" matches ${localMatches.length} sessions (${localMatches.map((s) => s.id.slice(0, 12)).join(", ")}…) — using ${chosen.id}. Use a longer prefix to disambiguate.`,
				),
			);
		}
		return { type: "local", path: chosen.path };
	}

	// Try global search across all projects
	const allSessions = await listAllSessions(agentDir);
	const globalMatches = allSessions.filter((s) => s.id.startsWith(sessionArg) || s.path === sessionArg);

	if (globalMatches.length >= 1) {
		const match = globalMatches.find((s) => s.id === sessionArg) ?? globalMatches[0];
		if (globalMatches.length > 1 && match.id !== sessionArg) {
			console.error(
				chalk.yellow(
					`Warning: "${sessionArg}" matches ${globalMatches.length} sessions across projects — using ${match.id} (${match.cwd}). Use a longer prefix to disambiguate.`,
				),
			);
		}
		return { type: "global", path: match.path, cwd: match.cwd };
	}

	// Not found anywhere
	return { type: "not_found", arg: sessionArg };
}

/** Prompt user for yes/no confirmation */
async function promptConfirm(message: string): Promise<boolean> {
	return new Promise((resolve) => {
		const rl = createInterface({
			input: process.stdin,
			output: process.stdout,
		});
		rl.question(`${message} [y/N] `, (answer) => {
			rl.close();
			resolve(answer.toLowerCase() === "y" || answer.toLowerCase() === "yes");
		});
	});
}

async function buildSessionOptions(
	parsed: Args,
	modelRegistry: ModelRegistry,
	settingsManager: SettingsManager,
): Promise<{
	options: CreateSessionFacadeOptions;
	cliThinkingFromModel: boolean;
	diagnostics: SessionDiagnostic[];
}> {
	const options: CreateSessionFacadeOptions = {};
	const diagnostics: SessionDiagnostic[] = [];
	let cliThinkingFromModel = false;

	// Model from CLI
	// - supports --provider <name> --model <pattern>
	// - supports --model <provider>/<pattern>
	if (parsed.model) {
		const { resolveCliModel } = await loadModelResolver();
		const resolved = resolveCliModel({
			cliProvider: parsed.provider,
			cliModel: parsed.model,
			modelRegistry,
		});
		if (resolved.warning) {
			diagnostics.push({ type: "warning", message: resolved.warning });
		}
		if (resolved.error) {
			diagnostics.push({ type: "error", message: resolved.error });
		}
		if (resolved.model) {
			options.model = resolved.model;
			// Allow "--model <pattern>:<thinking>" as a shorthand.
			// Explicit --thinking still takes precedence (applied later).
			if (!parsed.thinking && resolved.thinkingLevel) {
				options.thinkingLevel = resolved.thinkingLevel;
				cliThinkingFromModel = true;
			}
		}
	}

	// Thinking level from CLI (takes precedence over any model-level thinking)
	if (parsed.thinking) {
		options.thinkingLevel = parsed.thinking;
	}


	// API key from CLI - set in authStorage

	// Tools
	// Validated by createSessionFacade (unknown names fail fast).
	if (parsed.noTools) {
		// --no-tools: start from an empty command table; --tools can add entries back.
		options.tools = (parsed.tools ?? []) as ToolsOptionEntry[];
	} else if (parsed.tools) {
		options.tools = [...parsed.tools] as ToolsOptionEntry[];
	}

	return { options, cliThinkingFromModel, diagnostics };
}

function resolveCliPaths(cwd: string, paths: string[] | undefined): string[] | undefined {
	return paths?.map((value) => (isLocalPath(value) ? resolve(cwd, value) : value));
}

interface ResolvedCliResourcePaths {
	extensions?: string[];
	skills?: string[];
	promptTemplates?: string[];
	themes?: string[];
}

interface CliSessionSetup {
	services: SessionServices;
	diagnostics: SessionDiagnostic[];
	sessionOptions: CreateSessionFacadeOptions;
	cliThinkingFromModel: boolean;
}

interface FacadePrintSessionTarget {
	cwd: string;
	workspaceId?: string;
	sessionId?: string;
	forkFrom?: {
		workspaceId: string;
		sessionId: string;
	};
	hasExistingSession: boolean;
}

async function createCliSessionSetup(options: {
	cwd: string;
	agentDir: string;
	authStorage: AuthStorage;
	parsed: Args;
	resolvedPaths: ResolvedCliResourcePaths;
	extensionFactories?: ExtensionFactory[];
	isMainAgent?: boolean;
	mainDir?: string;
	memoryDir?: string;
}): Promise<CliSessionSetup> {
	const { cwd, agentDir, authStorage, parsed, resolvedPaths, extensionFactories } = options;
	const { createSessionServices } = await loadSessionServices();
	const services = await createSessionServices({
		cwd,
		agentDir,
		authStorage,
		extensionFlagValues: parsed.unknownFlags,
		isMainAgent: options.isMainAgent,
		mainDir: options.mainDir,
		memoryDir: options.memoryDir,
		resourceLoaderOptions: {
			additionalExtensionPaths: resolvedPaths.extensions,
			additionalSkillPaths: resolvedPaths.skills,
			additionalPromptTemplatePaths: resolvedPaths.promptTemplates,
			additionalThemePaths: resolvedPaths.themes,
			noExtensions: parsed.noExtensions,
			noBuiltinExtensions: parsed.noBuiltinExtensions,
			noBuiltinSkills: parsed.noBuiltinSkills,
			noSkills: parsed.noSkills,
			noPromptTemplates: parsed.noPromptTemplates,
			noThemes: parsed.noThemes,
			noContextFiles: parsed.noContextFiles,
			systemPrompt: parsed.systemPrompt,
			appendSystemPrompt: parsed.appendSystemPrompt,
			extensionFactories,
		},
	});
	const { settingsManager, modelRegistry, resourceLoader } = services;
	const diagnostics: SessionDiagnostic[] = [
		...services.diagnostics,
		...collectSettingsDiagnostics(settingsManager, "runtime creation"),
		...resourceLoader.getExtensions().errors.map(({ path, error }) => ({
			type: "error" as const,
			message: `Failed to load extension "${path}": ${error}`,
		})),
	];

	const {
		options: sessionOptions,
		cliThinkingFromModel,
		diagnostics: sessionOptionDiagnostics,
	} = await buildSessionOptions(
		parsed,
		modelRegistry,
		settingsManager,
	);
	diagnostics.push(...sessionOptionDiagnostics);

	if (parsed.apiKey) {
		if (!sessionOptions.model) {
			diagnostics.push({
				type: "error",
				message: "--api-key requires a model to be specified via --model, --provider/--model, or --models",
			});
		} else {
			authStorage.setRuntimeApiKey(sessionOptions.model.provider, parsed.apiKey);
		}
	}

	return { services, diagnostics, sessionOptions, cliThinkingFromModel };
}

export async function applyCliThinkingClampToFacade(created: CreateSessionFacadeResult, cliThinkingOverride: boolean): Promise<void> {
	if (!created.model || !cliThinkingOverride) return;
	let effectiveThinking = created.thinkingLevel;
	if (!created.model.reasoning) {
		effectiveThinking = "off";
	} else if (effectiveThinking === "xhigh" && !(await supportsXhigh(created.model))) {
		effectiveThinking = "high";
	}
	if (effectiveThinking !== created.thinkingLevel) {
		// Capability clamp for THIS model only — go through the runtime rather
		// than `facade.thinkingLevel`, which would persist the downgraded value
		// as the user's global default. A model that can't do "xhigh" must not
		// permanently rewrite a saved "xhigh" preference to "high".
		created.facade.runtime.setThinkingLevel(effectiveThinking);
	}
}

async function resolveFacadePrintSessionTarget(
	parsed: Args,
	cwd: string,
	agentDir: string,
): Promise<FacadePrintSessionTarget> {
	// --no-session: ephemeral in-memory mode
	if (parsed.noSession) {
		return { cwd, hasExistingSession: false };
	}

	// --rewind <id>: jump to a specific branch point
	if (typeof parsed.rewind === "string") {
		const resolved = await resolveSessionPath(parsed.rewind, cwd, agentDir);
		switch (resolved.type) {
			case "local":
			case "global": {
				const { parseSessionRef } = await loadSessionRef();
				const parsedRef = parseSessionRef(resolved.path);
				if (!parsedRef.workspaceId) {
					throw new Error(`Invalid session reference: ${resolved.path}`);
				}
				return {
					cwd,
					forkFrom: {
						workspaceId: parsedRef.workspaceId,
						sessionId: parsedRef.sessionId,
					},
					hasExistingSession: true,
				};
			}
			case "not_found":
				console.error(chalk.red(`No session found matching '${resolved.arg}'`));
				process.exit(1);
		}
	}

	// Default: auto-resume the eternal conversation
	return { cwd, hasExistingSession: true };
}

export interface MainOptions {
	extensionFactories?: ExtensionFactory[];
}

export async function main(args: string[], options?: MainOptions) {
	resetTimings();
	const offlineMode = args.includes("--offline") || isTruthyEnvFlag(process.env.PIZZA_OFFLINE);
	if (offlineMode) {
		process.env.PIZZA_OFFLINE = "1";
		process.env.PIZZA_SKIP_VERSION_CHECK = "1";
	}

	// First-word subcommands dispatch to their module on demand — a plain
	// agent invocation never links plugin/auth/gateway/mcp/… code.
	const subcommand = SUBCOMMAND_HANDLERS[args[0] ?? ""];
	if (subcommand && (await (await subcommand())(args))) {
		return;
	}

	const parsed = parseArgs(args);
	if (parsed.diagnostics.length > 0) {
		for (const d of parsed.diagnostics) {
			const color = d.type === "error" ? chalk.red : chalk.yellow;
			console.error(color(`${d.type === "error" ? "Error" : "Warning"}: ${d.message}`));
		}
		if (parsed.diagnostics.some((d) => d.type === "error")) {
			process.exit(1);
		}
	}
	time("parseArgs");
	let appMode = resolveAppMode(parsed, process.stdin.isTTY);

	// Internal desktop-to-remote configuration channel. It accepts only the
	// versioned provisioning envelope on stdin and emits a secret-free result.
	if (appMode === "provider-provision-rpc") {
		const { runProviderProvisioningMode } = await loadProviderProvisioning();
		await runProviderProvisioningMode();
		return;
	}

	// ── Desktop worker mode ────────────────────────────────────────────────
	// `pizza --mode doctor` scans the local data dir for storage rot and
	// prints a report; --clean removes the categories that are safe by
	// construction (rotated logs, zero-file debris, test pollution) — never
	// backups or event data.
	if (appMode === "doctor") {
		const { scanPizzaHome, cleanFindings, formatReport, formatBytes } = await import("./core/doctor.js");
		const report = scanPizzaHome();
		console.log(formatReport(report));
		const { inspectShell, formatShellReport } = await import("./core/shell-doctor.js");
		if (process.platform === "win32") await prefetchLoginShellPath();
		console.log("");
		console.log(formatShellReport(inspectShell()));
		if (process.platform === "win32") {
			const { inspectWindowsConsole, formatWindowsConsoleReport } = await import("./core/windows-console.js");
			console.log("");
			console.log(formatWindowsConsoleReport(inspectWindowsConsole()));
		}
		if (parsed.clean && report.cleanableBytes >= 0) {
			const { removed, skipped } = cleanFindings(report);
			console.log("");
			console.log(`--clean: removed ${removed.length} item(s)`);
			for (const r of removed) console.log(`  removed ${r}`);
			const skippedCleanable = skipped.filter((sk) => report.findings.some((f) => f.path === sk && f.cleanable));
			for (const sk of skippedCleanable) console.log(`  skipped (failed re-validation) ${sk}`);
			void formatBytes;
		}
		return;
	}

	// `pizza --mode desktop-worker` hosts the agent-desktop FFI in a pizza-owned
	// process so `_desktop` commands run in-process instead of spawning the CLI.
	// Spawned on demand by runDesktopViaWorker(); isolates vendor native code
	// from the agent process.
	if (appMode === "desktop-worker") {
		const { runDesktopWorkerMode, stopDesktopWorker, desktopWorkerSocketPath } = await import("./modes/desktop-worker-mode.js");
		if (parsed.messages[0] === "stop") {
			await stopDesktopWorker(desktopWorkerSocketPath(getAgentDir()));
		} else {
			await runDesktopWorkerMode(getAgentDir());
		}
		return;
	}

	// ── Gateway daemon mode ─────────────────────────────────────────────────
	// `pizza --mode gateway` starts the agent-to-agent messaging daemon. It is
	// a lightweight process — no session facade, no LLM, no theme. It only needs
	// the agent dir (for spawning sub-agents) and the socket path. Auto-started
	// on demand by ensureGateway() (packages/gateway/gateway-lifecycle.ts).
	if (appMode === "gateway") {
		const { createGatewayServer, gatewaySocketPath } = await import("../packages/gateway/index.js");
		const agentDir = getAgentDir();
		// The daemon is spawned detached with stdio ignored — mirror stderr to a
		// logfile so adapter/console diagnostics (inline channels log here) are
		// reachable. Errors writing to the log must never break the daemon.
		{
			const { join } = await import("node:path");
			const { inspect } = await import("node:util");
			const { FileLogSink } = await import("./utils/file-log.js");
			const sink = new FileLogSink(join(agentDir, "gateway.log"));
			const append = (line: string): void => sink.append(line);
			// stderr.write — crash handlers and direct writes go through this.
			const realStderrWrite = process.stderr.write.bind(process.stderr);
			process.stderr.write = ((chunk: unknown, ...rest: unknown[]) => {
				append(typeof chunk === "string" ? chunk : String(chunk));
				return (realStderrWrite as (...a: unknown[]) => boolean)(chunk, ...rest);
			}) as typeof process.stderr.write;
			// console.log writes to stdout — under Bun it bypasses
			// process.stdout.write entirely (native fd), so wrap the console
			// methods themselves for adapter diagnostics.
			for (const method of ["log", "info", "warn", "error", "debug"] as const) {
				const real = console[method].bind(console);
				console[method] = ((...args: unknown[]) => {
					append(args.map((a) => (typeof a === "string" ? a : inspect(a))).join(" "));
					return real(...args);
				}) as typeof console.log;
			}
		}
		// The socket path is set by ensureGateway() via PIZZA_GATEWAY_SOCKET, or
		// falls back to the standard location.
		const socketPath = process.env.PIZZA_GATEWAY_SOCKET ?? gatewaySocketPath();
		// The gateway needs to know the main directory so it can spawn
		// sub-agents with --main for that cwd. The gateway itself does NOT
		// run as the main agent (no --main flag → no main lock); it just
		// passes --main through to the per-workspace agent it spawns.
		const mainDir = (parsed.main || parsed.mainDir) ? getMainDir(parsed.mainDir) : undefined;
		const server = createGatewayServer({ socketPath, agentDir, mainDir, version: VERSION });
		server.on("listening", (sock: string) => {
			console.error(chalk.green(`🍕 Gateway listening on ${sock}`));
		});
		// Another live gateway already owns the socket (probed on EADDRINUSE):
		// a duplicate must never steal the path. Exit cleanly — the incumbent
		// keeps serving, and ensure_gateway's readiness check finds it.
		server.on("duplicate", (sock: string) => {
			console.error(chalk.yellow(`Gateway: another gateway already owns ${sock}; exiting duplicate.`));
			process.exit(0);
		});
		// Our socket path was stolen by a newer gateway — this process is now
		// an unreachable zombie. stop() is already running; hard-exit shortly
		// in case a wedged agent or adapter keeps the event loop alive.
		server.on("displaced", (sock: string) => {
			console.error(chalk.yellow(`Gateway: socket ${sock} was taken over by another gateway; exiting.`));
			setTimeout(() => process.exit(0), 5000).unref();
		});
		server.on("takeover", (sock: string) => {
			console.error(chalk.yellow(`Gateway: previous owner of ${sock} stopped answering; taking over the socket.`));
		});
		// A live gateway on another socket owns this agent dir: clients find
		// it through the gateway lock and attach there.
		server.on("conflict", (owner: { pid: number; socket: string }) => {
			console.error(chalk.yellow(`Gateway: ${agentDir} is already served by the gateway at ${owner.socket} (pid ${owner.pid}); exiting.`));
			process.exit(1);
		});
		server.on("error", (error: Error) => {
			console.error(chalk.red(`Gateway error: ${error.message}`));
		});
		server.on("agentSpawned", (cwd: string) => {
			console.error(chalk.dim(`Gateway: spawned agent for ${cwd}`));
		});
		server.on("agentClosed", (cwd: string) => {
			console.error(chalk.dim(`Gateway: closed agent for ${cwd}`));
		});
		// Graceful shutdown on SIGINT / SIGTERM.
		const shutdown = async () => {
			await server.stop();
			process.exit(0);
		};
		process.on("SIGINT", shutdown);
		process.on("SIGTERM", shutdown);
		// Dev desktop builds tie the gateway to the GUI that spawned it: a
		// detached dev daemon outliving its `tauri dev` session keeps holding
		// the main agent and bots, blocking the installed app.
		const parentPid = Number(process.env.PIZZA_GATEWAY_PARENT_PID);
		delete process.env.PIZZA_GATEWAY_PARENT_PID;
		if (Number.isInteger(parentPid) && parentPid > 0) {
			const { isProcessAlive } = await loadMainAgent();
			const parentWatch = setInterval(() => {
				if (isProcessAlive(parentPid)) return;
				clearInterval(parentWatch);
				console.error(chalk.yellow(`Gateway: parent process ${parentPid} exited; shutting down.`));
				void shutdown();
			}, 5000);
			parentWatch.unref();
		}
		// The gateway hosts agents for other workspaces — a stray rejection must not
		// silently take the whole pool down with it.
		installCrashHandlers({
			label: "gateway",
			// Channel adapters run third-party SDKs inside this process — an
			// uncaught throw from a chat SDK must not kill the agent pool.
			uncaught: "continue",
			onFatal: () => server.stop(),
		});
		try {
			await server.start();
		} catch (error) {
			console.error(chalk.red(`Failed to start gateway: ${error instanceof Error ? error.message : String(error)}`));
			process.exit(1);
		}
		// Keep the process alive.
		return;
	}
	if (appMode === "fs-rpc") {
		const { runFsRpcMode } = await loadFsRpcMode();
		await runFsRpcMode();
		return;
	}
	const shouldTakeOverStdout = appMode !== "interactive" && appMode !== "gui";
	if (shouldTakeOverStdout) {
		takeOverStdout();
	}

	if (parsed.version) {
		console.log(VERSION);
		process.exit(0);
	}

	if (parsed.export) {
		let result: string;
		try {
			const outputPath = parsed.messages.length > 0 ? parsed.messages[0] : undefined;
			const { exportFromFile } = await loadExportHtml();
			result = await exportFromFile(parsed.export, outputPath);
		} catch (error: unknown) {
			const message = error instanceof Error ? error.message : "Failed to export session";
			console.error(chalk.red(`Error: ${message}`));
			process.exit(1);
		}
		console.log(`Exported to: ${result}`);
		process.exit(0);
	}

	if (parsed.mode === "rpc" && parsed.fileArgs.length > 0) {
		console.error(chalk.red("Error: @file arguments are not supported in RPC mode"));
		process.exit(1);
	}

	// ── Persistent ("main") agent setup ───────────────────────────────────
	let isMainAgent = false;
	let mainDir: string | undefined;
	let memoryDir: string | undefined;
	let mainLock: MainAgentLock | null = null;

	if (parsed.main) {
		isMainAgent = true;
		mainDir = getMainDir(parsed.mainDir);
		memoryDir = getMainMemoryDir(mainDir, parsed.memoryDir);

		const { initializeMainAgent, acquireMainLock, readPidLock, getMainLockPath } = await loadMainAgent();
		const fresh = initializeMainAgent(mainDir, memoryDir);
		if (fresh) {
			console.log(chalk.green(`Main agent initialized. Edit ${join(mainDir, "SOUL.md")} to define your personality.`));
		}

		// Record the gateway that spawned us (only if it really is our parent)
		// so a conflicting client can reuse or stop that gateway rather than
		// killing an agent it would immediately respawn.
		const ownerGateway =
			process.env.PIZZA_GATEWAY_SOCKET && process.env.PIZZA_GATEWAY_PID === String(process.ppid)
				? { gatewaySocket: process.env.PIZZA_GATEWAY_SOCKET, gatewayPid: process.ppid }
				: {};
		mainLock = acquireMainLock(mainDir, ownerGateway);
		if (!mainLock) {
			const owner = readPidLock(getMainLockPath(mainDir));
			const holder = owner
				? ` (pid ${owner.pid}${typeof owner.gatewaySocket === "string" ? `, gateway ${owner.gatewaySocket}` : ""})`
				: "";
			console.error(chalk.red(`Another main agent instance is already running${holder}. Use --main-dir to use a different directory, or stop the other instance.`));
			process.exit(1);
		}
		// Lock auto-releases on process exit via the handler inside acquireMainLock.
		// Keep the reference alive for the lifetime of the process.
	}

	// When running as main agent, cwd becomes the main working directory.
	const cwd = isMainAgent && mainDir ? mainDir : process.cwd();
	const agentDir = getAgentDir();
	const startupSettingsManager = SettingsManager.create(cwd, agentDir);
	reportDiagnostics(collectSettingsDiagnostics(startupSettingsManager, "startup session lookup"));
	const sessionDir = parsed.sessionDir ?? startupSettingsManager.getSessionDir();
	const { getAgentDirFromSessionDir } = await loadSessionRef();
	const sessionStorageAgentDir = getAgentDirFromSessionDir(sessionDir);
	const resolvedPaths: ResolvedCliResourcePaths = {
		extensions: resolveCliPaths(cwd, parsed.extensions),
		skills: resolveCliPaths(cwd, parsed.skills),
		promptTemplates: resolveCliPaths(cwd, parsed.promptTemplates),
		themes: resolveCliPaths(cwd, parsed.themes),
	};
	// Shell discovery in config and prompt generation is synchronous.
	if (process.platform === "win32") await prefetchLoginShellPath();
	const { AuthStorage } = await loadAuthStorage();
	const authStorage = AuthStorage.create(join(agentDir, "auth.json"));

	const target = await resolveFacadePrintSessionTarget(parsed, cwd, agentDir);
	const setup = await createCliSessionSetup({
		cwd: target.cwd,
		agentDir,
		authStorage,
		parsed,
		resolvedPaths,
		extensionFactories: options?.extensionFactories,
		isMainAgent,
		mainDir,
		memoryDir,
	});
	const { services, sessionOptions, cliThinkingFromModel } = setup;
	const { settingsManager, modelRegistry, resourceLoader } = services;

	if (parsed.help) {
		const extensionFlags = resourceLoader
			.getExtensions()
			.extensions.flatMap((extension) => Array.from(extension.flags.values()));
		printHelp(extensionFlags);
		process.exit(0);
	}

	if (parsed.listModels !== undefined) {
		const searchPattern = typeof parsed.listModels === "string" ? parsed.listModels : undefined;
		const { listModels } = await loadListModels();
		await listModels(modelRegistry, searchPattern);
		process.exit(0);
	}

	// Shared createSessionFacade() options for all four app modes (rpc /
	// interactive / gui / print). Defined as a closure so each mode reads the
	// same resolved CLI/session state. Per-mode safety posture goes in extras:
	// print has no approval UI so it keeps auto-run (a one-shot the user
	// explicitly typed); gateway-spawned rpc sub-agents are headless and must
	// fail closed instead of hanging on approvals.
	const buildFacadeOptions = (extras?: { safeModeDefault?: boolean | "auto"; approvalUi?: boolean }) => ({
		cwd: target.cwd,
		agentDir: sessionStorageAgentDir,
		accountDir: parsed.noSession ? undefined : agentDir,
		authStorage,
		settingsManager,
		modelRegistry,
		resourceLoader,
		model: sessionOptions.model,
		thinkingLevel: sessionOptions.thinkingLevel,
		tools: sessionOptions.tools,
		customTools: sessionOptions.customTools,
		storagePath: parsed.noSession ? ":memory:" : undefined,
		workspaceId: target.workspaceId,
		sessionId: target.sessionId,
		isContinuing: parsed.continue ?? target.hasExistingSession,
		forkFrom: target.forkFrom
			? {
					...target.forkFrom,
					agentDir: sessionStorageAgentDir,
				}
			: undefined,
		isMainAgent,
		enableDreaming: isMainAgent && !parsed.noSession && !offlineMode && (appMode === "rpc" || appMode === "interactive"),
		mainDir,
		memoryDir,
		...extras,
	});

	if (appMode === "rpc") {
		initTheme(settingsManager.getTheme(), false);
		time("initTheme");

		reportDiagnostics(setup.diagnostics);
		if (setup.diagnostics.some((diagnostic) => diagnostic.type === "error")) {
			process.exit(1);
		}
		time("createSessionFacade.setup");

		// Gateway-spawned sub-agents (PIZZA_HEADLESS=1) have no human to answer
		// approval dialogs: install no approval handler so gated tool calls are
		// auto-rejected with guidance (fail closed) instead of hanging the turn.
		// Desktop-GUI rpc keeps the default: its approve dialog resolves over rpc.
		const headless = isTruthyEnvFlag(process.env.PIZZA_HEADLESS);
		const { createSessionFacade } = await loadSessionFacadeFactory();
		const created = await createSessionFacade({ ...buildFacadeOptions(headless ? { approvalUi: false } : undefined), enableProcesses: !headless });
		await applyCliThinkingClampToFacade(created, parsed.thinking !== undefined || cliThinkingFromModel);
		time("createSessionFacade");

		if (!created.model) {
			// GUI first-run mode: don't exit — keep the sidecar alive so the
			// desktop app can render an in-app setup wizard. The facade will
			// use a placeholder model (provider="none", id="none"); get_state
			// will return model=undefined; the GUI detects this via
			// RpcSessionState.model === undefined and redirects to Settings.
			// CLI modes (interactive/print) below still hard-exit because
			// they have no UI to recover in.
			console.error(chalk.yellow("No models available — entering setup mode. Configure an API key in Settings to continue."));
			console.error(chalk.dim(`\nSet an API key environment variable (ANTHROPIC_API_KEY, OPENAI_API_KEY, GEMINI_API_KEY, ZAI_API_KEY, etc.) or create ${getModelsPath()}.`));
		}

		const startupBenchmark = isTruthyEnvFlag(process.env.PIZZA_STARTUP_BENCHMARK);
		if (startupBenchmark) {
			console.error(chalk.red("Error: PIZZA_STARTUP_BENCHMARK only supports interactive mode"));
			process.exit(1);
		}

		printTimings();
		const { runRpcModeWithFacade } = await loadRpcMode();
		await runRpcModeWithFacade(created.facade, {
			processes: created.processes, sessionStorageAgentDir,
			setRadarEngine: created.setRadarEngine, setSchedulerEngine: created.setSchedulerEngine, setLlmClient: created.setLlmClient,
		});
		return;
	}

	if (appMode === "interactive") {
		// Interactive mode via SessionFacade
		initTheme(settingsManager.getTheme(), true);
		time("initTheme");

		reportDiagnostics(setup.diagnostics);
		if (setup.diagnostics.some((diagnostic) => diagnostic.type === "error")) {
			process.exit(1);
		}
		time("createSessionFacade.setup");

		const { createSessionFacade } = await loadSessionFacadeFactory();
		const created = await createSessionFacade(buildFacadeOptions());
		await applyCliThinkingClampToFacade(created, parsed.thinking !== undefined || cliThinkingFromModel);
		time("createSessionFacade");

		if (!created.model) {
			console.error(chalk.red("No models available."));
			console.error(chalk.yellow("\nSet an API key environment variable:"));
			console.error("  ANTHROPIC_API_KEY, OPENAI_API_KEY, GEMINI_API_KEY, ZAI_API_KEY, etc.");
			console.error(chalk.yellow(`\nOr create ${getModelsPath()}`));
			process.exit(1);
		}

		// Read piped stdin for initial message
		const stdinContent = await readPipedStdin();
		time("readPipedStdin");
		const { initialMessage, initialImages } = await prepareInitialMessage(
			parsed,
			settingsManager.getImageAutoResize(),
			stdinContent,
		);
		time("prepareInitialMessage");

		const startupBenchmark = isTruthyEnvFlag(process.env.PIZZA_STARTUP_BENCHMARK);
		const { InteractiveMode } = await loadInteractiveMode();
		const interactiveMode = InteractiveMode.fromFacade(created, {
			modelFallbackMessage: created.modelFallbackMessage,
			initialMessage,
			initialImages,
			initialMessages: parsed.messages,
			verbose: parsed.verbose,
		});
		if (startupBenchmark) {
			await interactiveMode.init();
			time("interactiveMode.init");
			printTimings();
			interactiveMode.stop();
			stopThemeWatcher();
			if (process.stdout.writableLength > 0) {
				await new Promise<void>((resolve) => process.stdout.once("drain", resolve));
			}
			if (process.stderr.writableLength > 0) {
				await new Promise<void>((resolve) => process.stderr.once("drain", resolve));
			}
			return;
		}

		// Fire-and-forget update check: hits the registry matching the install
		// channel (npm / GitHub releases), cached 24h, fully silent on failure.
		if (settingsManager.getAutoUpdateCheck()) {
			void loadUpdateChecker().then(({ checkForUpdate, formatUpdateNotice }) =>
				checkForUpdate().then((result) => {
					if (result?.updateAvailable) {
						interactiveMode.showUpdateNotice(formatUpdateNotice(result));
					}
				}),
			);
		}

		printTimings();
		created.facade.dreaming?.start();
		await interactiveMode.run();
		return;
	}

	if (appMode === "gui") {
		initTheme(settingsManager.getTheme(), false);
		time("initTheme");

		reportDiagnostics(setup.diagnostics);
		if (setup.diagnostics.some((diagnostic) => diagnostic.type === "error")) {
			process.exit(1);
		}
		time("createSessionFacade.setup");

		const { createSessionFacade } = await loadSessionFacadeFactory();
		const created = await createSessionFacade(buildFacadeOptions());
		await applyCliThinkingClampToFacade(created, parsed.thinking !== undefined || cliThinkingFromModel);
		time("createSessionFacade");

		if (!created.model) {
			console.error(chalk.red("No models available."));
			console.error(chalk.yellow("\nSet an API key environment variable:"));
			console.error("  ANTHROPIC_API_KEY, OPENAI_API_KEY, GEMINI_API_KEY, ZAI_API_KEY, etc.");
			console.error(chalk.yellow(`\nOr create ${getModelsPath()}`));
			process.exit(1);
		}

		const stdinContent = await readPipedStdin();
		time("readPipedStdin");
		const { initialMessage, initialImages } = await prepareInitialMessage(
			parsed,
			settingsManager.getImageAutoResize(),
			stdinContent,
		);
		time("prepareInitialMessage");

		printTimings();
		const { runGuiModeWithFacade } = await loadGuiMode();
		await runGuiModeWithFacade(created.facade, {
			cwd: target.cwd,
			initialMessage,
			initialImages,
		});
		return;
	}

	const stdinContent = await readPipedStdin();
	time("readPipedStdin");

	const { initialMessage, initialImages } = await prepareInitialMessage(
		parsed,
		settingsManager.getImageAutoResize(),
		stdinContent,
	);
	time("prepareInitialMessage");
	initTheme(settingsManager.getTheme(), false);
	time("initTheme");

	reportDiagnostics(setup.diagnostics);
	if (setup.diagnostics.some((diagnostic) => diagnostic.type === "error")) {
		process.exit(1);
	}
	time("createSessionFacade.setup");

	// Print mode is a one-shot command the user explicitly typed, with no UI
	// to answer approval prompts — keep the auto-run default. An explicit
	// safeMode in settings.json still wins over this default.
	const { createSessionFacade } = await loadSessionFacadeFactory();
	const created = await createSessionFacade(buildFacadeOptions({ safeModeDefault: false }));
	await applyCliThinkingClampToFacade(created, parsed.thinking !== undefined || cliThinkingFromModel);
	time("createSessionFacade");

	if (!created.model) {
		console.error(chalk.red("No models available."));
		console.error(chalk.yellow("\nSet an API key environment variable:"));
		console.error("  ANTHROPIC_API_KEY, OPENAI_API_KEY, GEMINI_API_KEY, ZAI_API_KEY, etc.");
		console.error(chalk.yellow(`\nOr create ${getModelsPath()}`));
		process.exit(1);
	}

	const startupBenchmark = isTruthyEnvFlag(process.env.PIZZA_STARTUP_BENCHMARK);
	if (startupBenchmark) {
		console.error(chalk.red("Error: PIZZA_STARTUP_BENCHMARK only supports interactive mode"));
		process.exit(1);
	}

	printTimings();
	try {
		const { runPrintModeWithFacade } = await loadPrintMode();
		const exitCode = await runPrintModeWithFacade(created.facade, {
			mode: toPrintOutputMode(appMode),
			messages: parsed.messages,
			initialMessage,
			initialImages,
		});
		if (exitCode !== 0) {
			process.exitCode = exitCode;
		}
	} finally {
		await created.facade.disposeAsync();
		stopThemeWatcher();
		restoreStdout();
	}
}

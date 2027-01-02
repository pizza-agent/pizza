import { radarSuggestions } from "../../src/core/radar/suggestions.js";
import { RadarEngine, radarMarker } from "../../src/core/radar/engine.js";
import type { SessionProjection } from "../../src/core/projection/session-projection.js";
import { deliverDelegationReply } from "./delegation.js";
import { InteractionDelivery } from "../../src/core/interaction/delivery.js";
import { deriveTitle, summarizeSession } from "../../src/core/projection/history-tree.js";
import { initiativeState } from "../../src/core/interaction/initiative.js";
/**
 * RPC mode: Headless operation with JSON stdin/stdout protocol.
 *
 * Used for embedding the agent in other applications.
 * Receives commands as JSON on stdin, outputs events and responses as JSON on stdout.
 *
 * Protocol:
 * - Commands: JSON objects with `type` field, optional `id` for correlation
 * - Responses: JSON objects with `type: "response"`, `command`, `success`, and optional `data`/`error`
 * - Events: TypedEvent objects streamed as they occur
 * - Extension UI: Extension UI requests are emitted, client responds with extension_ui_response
 */

import { loadMainProfile, readMainDocument, writeMainDocument, listMainJournals, isMainGreetingCard, saveMainGreetingChoice } from "../../src/core/agent/main-profile.js";
import { buildMainGreetingPrompt, initializeMainAgent, isMainGreetingPending, isSoulUninitialized, loadSoulFile, setMainGreetingPending } from "../../src/core/agent/main-agent.js";
import { listInteractions, answerInteraction } from "../../src/core/interaction/store.js";
import { petService } from "../../src/core/pet/service.js";
import * as crypto from "node:crypto";
import { readFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import type { AgentMessage } from "../../src/core/agent/types.js";
import { estimateContextUsage } from "../../src/core/facade/extension-binding.js";
import type { Api, Model } from "@earendil-works/pi-ai/compat";
import { computeMessageStats, type SessionStats } from "../../src/core/session/session-stats.js";
import { beginAudioTurn, supportsAudioInput } from "../../src/core/models/audio-input.js";
import { testModel } from "../../src/core/models/model-test.js";
import type {
	ExtensionUIContext,
	ExtensionUIDialogOptions,
	ExtensionPageOptions,
	ExtensionPageResult,
	ExtensionWidgetOptions,
	WorkingIndicatorOptions,
} from "../../src/core/extensions/index.js";
import type { EventBase, EventType, ImageContent as EventImageContent, FileAttachment } from "../../src/core/event-store/types.js";
import { takeOverStdout, writeRawStdout } from "../../src/core/exec/output-guard.js";
import type { SessionFacade } from "../../src/core/session/session-facade.js";
import { makeSessionRef, parseSessionRef } from "../../src/core/session/session-ref.js";
import { executeBashWithOperations } from "../../src/core/exec/bash-executor.js";
import { createLocalBashOperations } from "../../src/core/tools/shell.js";
import {
	getBuiltinExtensionInfo,
	getBuiltinExtensionInfos,
	getBuiltinExtensionLifecycle,
	getBuiltinInstallState,
} from "../../src/builtin-extensions/index.js";
import { exportFromFile } from "../../src/core/export-html/index.js";
import { installSkillFromGitHub } from "../../src/core/skills/skill-install.js";
import { buildHistoryTreeNodes } from "../../src/core/projection/history-tree.js";
import { killTrackedDetachedChildren } from "../../src/utils/shell.js";
import { startPtyServer, type PtyServer } from "../pty/pty-server.js";
import { chromeFor, startPairing, stopChrome } from "../../src/core/browser/chrome.js";
import { type Theme, theme, resolveThemeIcon, resolveThemeVideo, getBuiltinWebThemes } from "../../packages/tui/theme/theme.js";
import { SchedulerEngine, type Dispatcher as SchedulerDispatcher } from "../../src/core/scheduler/index.js";
import { PersonalMemoryStore } from "../../src/core/context/personal-memory.js";
import { SCHEDULED_TASK_FIRED, SCHEDULED_TASK_COMPLETED, processFollowUpPrompt, type MainGreetResult, type ScheduledTaskPatch, type SessionTarget } from "../protocol/index.js";
import { installCrashHandlers } from "../../src/core/ops/crash-handlers.js";
import { attachJsonlLineReader, serializeJsonLine } from "./jsonl.js";
import type {
	RpcCommand,
	RpcExtensionUIRequest,
	RpcExtensionUIResponse,
	RpcResponse,
	RpcSessionState,
	RpcSlashCommand,
	RpcExtensionInfo,
	RpcSkillInfo,
	RpcThemeInfo,
} from "./rpc-types.js";
import { handleMobile, type MobileMain } from "../../src/core/account/mobile-session.js";
import { mobileApprovals, mobileDirectory, mobileSessions } from "./mobile.js";
import { AccountError, CloudAccount } from "../../src/core/account/cloud-account.js";
import { InferencePool, PIZZA_PROVIDER } from "../../src/core/account/inference-pool.js";
import { APP_NAME, getAgentDir, getThemesDir } from "../../src/config.js";
import type { ImageContent } from "@earendil-works/pi-ai/compat";

// Re-export types for consumers
export type {
	RpcCommand,
	RpcExtensionUIRequest,
	RpcExtensionUIResponse,
	RpcResponse,
	RpcSessionState,
} from "./rpc-types.js";

function toEventImages(images?: unknown[]): EventImageContent[] | undefined {
	if (!images) return undefined;
	return images.map((image) => {
		const img = image as ImageContent & { mime_type?: string };
		return {
			type: "image",
			data: img.data,
			mime_type: img.mime_type ?? img.mimeType,
		};
	});
}

/**
 * Normalise frontend file attachment records ({ absolutePath, mimeType, name, size })
 * into the EventStore's FileAttachment shape. The sidecar's save_upload handler
 * is responsible for sanitising the filename and writing to a safe directory
 * under <cwd>/.pizza/uploads/<ws>/<session>/; we only validate structurally here.
 */
function toEventFiles(files?: unknown[]): FileAttachment[] | undefined {
	if (!files) return undefined;
	return files.map((file) => {
		const f = file as FileAttachment;
		return {
			type: "file",
			absolutePath: f.absolutePath,
			mimeType: f.mimeType ?? "",
			name: f.name,
			size: f.size,
		};
	});
}

function getLastAssistantText(messages: AgentMessage[]): string | null {
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i];
		if (message?.role !== "assistant") continue;
		return message.content
			.filter((block) => block.type === "text")
			.map((block) => block.text)
			.join("");
	}
	return null;
}

function extractMessageText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((block): block is { type: string; text?: string } => {
			return typeof block === "object" && block !== null && "type" in block;
		})
		.filter((block) => block.type === "text" && typeof block.text === "string")
		.map((block) => block.text)
		.join("");
}

function fillPinnedSessionTarget(
	target: SessionTarget | undefined,
	getActiveSessionId: () => string | undefined,
): SessionTarget | undefined {
	if (!target || target.kind === "current") {
		const activeSessionId = getActiveSessionId();
		return activeSessionId ? { kind: "pinned", sessionId: activeSessionId } : { kind: "pinned" };
	}
	if (target.kind !== "pinned" || target.sessionId) return target;
	const activeSessionId = getActiveSessionId();
	return activeSessionId ? { ...target, sessionId: activeSessionId } : target;
}

function fillPinnedSessionTargetPatch(
	patch: ScheduledTaskPatch,
	getActiveSessionId: () => string | undefined,
): ScheduledTaskPatch {
	if (!patch.sessionTarget || patch.sessionTarget === null) return patch;
	const sessionTarget = fillPinnedSessionTarget(patch.sessionTarget, getActiveSessionId);
	return sessionTarget === patch.sessionTarget ? patch : { ...patch, sessionTarget };
}

function getFacadeSessionEvents(facade: SessionFacade, projection: SessionProjection, types?: EventType[]): EventBase[] {
	const descriptor = projection.getDescriptor();
	return facade.runtime.store.query({
		session_id: descriptor.session_id,
		types,
	});
}

function getFacadeForkMessages(facade: SessionFacade, projection: SessionProjection): Array<{ entryId: string; text: string }> {
	return getFacadeSessionEvents(facade, projection, ["USER_MESSAGE"])
		.map((event) => {
			const payload = event.payload as { content?: unknown };
			return { entryId: event.event_id, text: extractMessageText(payload.content) };
		})
		.filter((message) => message.text.length > 0);
}

function getFacadeLeafEventId(facade: SessionFacade): string | undefined {
	const context = facade.getProjection().buildContext();
	return context.events.at(-1)?.event_id;
}

function getFacadeSessionStats(projection: SessionProjection): SessionStats {
	const descriptor = projection.getDescriptor();
	const messages = projection.buildContext().messages;
	return {
		...computeMessageStats(messages),
		sessionFile: makeSessionRef(descriptor.workspace_id, descriptor.session_id),
		sessionId: descriptor.session_id,
	};
}

/** Derive a display name + id from an extension path. Built-ins use their id. */
function extensionIdFromPath(extPath: string): string {
	const match = /^<builtin:([^>]+)>$/.exec(extPath);
	if (match) return match[1];
	const base = extPath.replace(/\.ts$/, "").replace(/\.js$/, "");
	const slash = Math.max(base.lastIndexOf("/"), base.lastIndexOf("\\"));
	return slash >= 0 ? base.slice(slash + 1) : base;
}

/**
 * Hash a workspace cwd to the same `ws_<12hex>` identifier used by the
 * EventStore. Mirrors src/core/event-store/workspace.ts#deriveWorkspaceId
 * so the RPC layer can accept the raw path from the frontend and compare
 * it against `descriptor.workspace_id` (which is the hash).
 */
function canonicalWorkspaceId(cwd: string): string {
	if (/^ws_[0-9a-f]{12}$/.test(cwd)) return cwd;
	const canonical = resolve(cwd).replace(/\\/g, "/");
	return `ws_${crypto.createHash("sha256").update(canonical).digest("hex").slice(0, 12)}`;
}

function workspaceIdMatches(provided: string | undefined, expected: string | undefined): boolean {
	if (provided === expected) return true;
	if (!provided || !expected) return false;
	return canonicalWorkspaceId(provided) === canonicalWorkspaceId(expected);
}

/** Map a loaded extension's sourceInfo/path to the RPC kind. */
function extensionKind(ext: {
	path: string;
	sourceInfo: { source: string; scope: string; origin: string };
}): RpcExtensionInfo["kind"] {
	if (/^<builtin:/.test(ext.path)) return "builtin";
	if (ext.sourceInfo.origin === "package") return "package";
	if (ext.sourceInfo.source === "cli") return "cli";
	if (ext.sourceInfo.scope === "project") return "project";
	return "user";
}

/** Where a skill comes from, in the same terms the `_skill list` output uses. */
function skillSourceLabel(skill: { sourceInfo: { source: string; scope?: string } }): string {
	if (skill.sourceInfo.scope === "user" || skill.sourceInfo.scope === "project") {
		return skill.sourceInfo.scope;
	}
	return skill.sourceInfo.source;
}

/**
 * Build the skill list for the `get_skills` RPC: every skill the session knows
 * about, including disabled ones so the UI can show and re-enable them.
 */
function buildSkillInfos(facade: SessionFacade): RpcSkillInfo[] {
	const loader = facade.resourceLoader;
	const catalog = loader?.getSkillCatalog?.();
	const entries =
		catalog ?? (loader?.getSkills().skills ?? []).map((skill) => ({ skill, enabled: true, builtinId: undefined }));
	return entries.map(({ skill, enabled, builtinId }) => ({
		command: `skill:${skill.name}`,
		name: skill.name,
		description: skill.description,
		enabled,
		builtin: builtinId !== undefined,
		path: skill.filePath,
		source: builtinId !== undefined ? "builtin" : skillSourceLabel(skill),
	}));
}

/**
 * Long-lived agents cache skills from process start. Re-scan the skill source
 * directories and, when something changed on disk (new/removed/edited skill
 * files), reload and rebuild tools + system prompt so the next turn and the
 * skills panel see the fresh set — same pattern as set_skill_enabled.
 */
async function refreshSkillsFromDisk(facade: SessionFacade): Promise<void> {
	const loader = facade.resourceLoader;
	if (!loader?.refreshSkillsIfChanged) return;
	let changed = false;
	try {
		changed = await loader.refreshSkillsIfChanged();
	} catch {
		// A failed re-scan must never break the RPC; keep serving stale skills.
		return;
	}
	if (changed) {
		facade.extensionRunner?.refreshTools();
	}
}

/**
 * Build the full extension list for the `get_extensions` RPC: every loaded
 * extension (enabled), plus any disabled built-ins (so the UI can show and
 * re-enable them).
 */
async function buildExtensionInfos(facade: SessionFacade): Promise<RpcExtensionInfo[]> {
	const infos: RpcExtensionInfo[] = [];
	const loadedIds = new Set<string>();
	const extensionsResult = facade.resourceLoader?.getExtensions();
	const loaded = extensionsResult?.extensions ?? [];
	const cwd = facade.runtime?.cwd ?? process.cwd();

	// Map extension load errors back to the package that produced them (error
	// paths live under the package's installed dir) so the UI can flag a
	// package that partially or fully failed to load — e.g. a pi-marketplace
	// package importing APIs pizza doesn't provide.
	const packages = facade.resourceLoader?.listConfiguredPackages?.() ?? [];
	const packageLoadErrors = new Map<string, string>();
	for (const pkg of packages) {
		if (!pkg.installedPath) continue;
		for (const err of extensionsResult?.errors ?? []) {
			const rel = relative(pkg.installedPath, err.path);
			if (rel && !rel.startsWith("..") && !isAbsolute(rel)) {
				const prev = packageLoadErrors.get(pkg.source);
				packageLoadErrors.set(pkg.source, prev ? `${prev}\n${err.error}` : err.error);
			}
		}
	}

	// Installed state of every built-in, read from extensions.json — no probing.
	const registry = facade.settingsManager.extensions;
	const installState = new Map<string, { installed: boolean; version?: string }>();
	await Promise.all(
		getBuiltinExtensionInfos().map(async (info) => {
			installState.set(info.id, await getBuiltinInstallState(registry, info.id, cwd));
		}),
	);

	const installableFor = (id: string): boolean => Boolean(getBuiltinExtensionLifecycle(id)?.installable);

	// A disabled extension may still be loaded until the session reloads.
	const disabledBuiltins = facade.settingsManager.getDisabledBuiltinExtensions();
	for (const ext of loaded) {
		const id = extensionIdFromPath(ext.path);
		loadedIds.add(id);
		const builtin = getBuiltinExtensionInfo(id);
		const installable = installableFor(id);
		const kind = extensionKind(ext);
		// Package extensions toggle as a whole package (by its source).
		const packageSource = kind === "package" ? ext.sourceInfo.source : undefined;
		infos.push({
			id,
			name: builtin?.name ?? id,
			description: builtin?.description,
			kind,
			enabled: kind !== "builtin" || !disabledBuiltins.has(id),
			canToggle: Boolean(builtin) || packageSource !== undefined,
			packageSource,
			installable,
			installed: installable ? (installState.get(id)?.installed ?? false) : true,
			path: ext.path,
			toolCount: ext.tools.size,
			commandCount: ext.commands.size,
			builtinCommandCount: ext.cliCommands?.size ?? 0,
			loadError: packageSource ? packageLoadErrors.get(packageSource) : undefined,
		});
	}

	// Built-ins that are not currently loaded. A built-in shows as disabled only
	// when the user has explicitly disabled it (extensions.json);
	// otherwise it is considered enabled even if this facade has no resource loader
	// (e.g. minimal/embedded sessions).
	for (const info of getBuiltinExtensionInfos()) {
		if (loadedIds.has(info.id)) continue;
		const installable = installableFor(info.id);
		infos.push({
			id: info.id,
			name: info.name,
			description: info.description,
			kind: "builtin",
			enabled: !disabledBuiltins.has(info.id),
			canToggle: true,
			installable,
			installed: installable ? (installState.get(info.id)?.installed ?? false) : true,
			path: `<builtin:${info.id}>`,
			toolCount: 0,
			commandCount: 0,
			builtinCommandCount: 0,
		});
	}

	// Installed packages without a loaded extension: disabled ones, and packs
	// that contribute only themes/skills/prompts. They still get a row so users
	// can see, re-enable and remove them.
	const loadedPackageSources = new Set(
		loaded.filter((e) => e.sourceInfo?.origin === "package").map((e) => e.sourceInfo.source),
	);
	for (const pkg of packages) {
		if (loadedPackageSources.has(pkg.source)) continue;
		const manifest = readInstalledPackageJson(pkg.installedPath);
		infos.push({
			id: pkg.source,
			name: manifest?.name ?? pkg.source,
			description: manifest?.description,
			kind: "package",
			enabled: pkg.enabled,
			canToggle: true,
			packageSource: pkg.source,
			installable: false,
			installed: true,
			path: pkg.installedPath ?? pkg.source,
			toolCount: 0,
			commandCount: 0,
			builtinCommandCount: 0,
			loadError: packageLoadErrors.get(pkg.source),
		});
	}

	// Stable ordering: built-ins first, then the rest by id.
	infos.sort((a, b) => {
		if ((a.kind === "builtin") !== (b.kind === "builtin")) {
			return a.kind === "builtin" ? -1 : 1;
		}
		return a.id.localeCompare(b.id);
	});
	return infos;
}

/** Read name/description from an installed package's package.json (best-effort). */
function readInstalledPackageJson(installedPath: string | undefined): { name?: string; description?: string } | undefined {
	if (!installedPath) return undefined;
	try {
		const pkg = JSON.parse(readFileSync(join(installedPath, "package.json"), "utf-8"));
		return { name: pkg.name, description: pkg.description };
	} catch {
		return undefined;
	}
}

/**
 * Build the theme list for the `get_themes` RPC: every theme the resource
 * loader resolved (user themes dir, project dirs, extension-contributed
 * themePaths), restricted to themes that expose web/desktop tokens.
 */
function buildThemeInfos(facade: SessionFacade): RpcThemeInfo[] {
	const builtinDir = getThemesDir();
	const loaded = facade.resourceLoader?.getThemes().themes ?? [];
	// Built-in web themes (e.g. ocean) are appended last so a user theme
	// with the same name overrides the shipped one.
	const names = new Set(loaded.map((t) => t.name));
	const themes = [...loaded, ...getBuiltinWebThemes().filter((t) => !names.has(t.name))];
	const infos: RpcThemeInfo[] = [];
	for (const theme of themes) {
		if (!theme.name || !theme.web) continue;
		infos.push({
			name: theme.name,
			label: theme.web.label ?? theme.name,
			path: theme.sourcePath,
			source: theme.sourceInfo?.source,
			builtin: !theme.sourcePath || theme.sourcePath.startsWith(builtinDir),
			web: {
				...theme.web,
				icon: resolveThemeIcon(theme.web.icon, theme.sourcePath),
				video: resolveThemeVideo(theme.web.video, theme.sourcePath),
			},
		});
	}
	infos.sort((a, b) => a.name.localeCompare(b.name));
	return infos;
}

/**
 * Run an install/uninstall lifecycle action for a built-in extension.
 * Returns the action result plus a freshly-checked `installed` state so the
 * UI can update without a separate refetch.
 */
/**
 * Track in-flight install/uninstall operations per extension id to prevent
 * concurrent installation and removal of the same helper.
 */
const lifecycleInFlight = new Map<string, Promise<{ ok: boolean; message: string; installed: boolean }>>();

async function runExtensionLifecycle(
	facade: SessionFacade,
	extensionId: string,
	action: "install" | "uninstall",
): Promise<{ ok: boolean; message: string; installed: boolean }> {
	const lc = getBuiltinExtensionLifecycle(extensionId);
	if (!lc?.installable) {
		return {
			ok: false,
			message: "This extension does not support install/uninstall.",
			installed: false,
		};
	}
	// Reject concurrent calls for the same extension id.
	const inFlight = lifecycleInFlight.get(extensionId);
	if (inFlight) {
		return {
			ok: false,
			message: `${action} already in progress for ${extensionId}.`,
			installed: false,
		};
	}
	const cwd = facade.runtime?.cwd ?? process.cwd();
	const fn = action === "install" ? lc.install : lc.uninstall;
	if (!fn) {
		return { ok: false, message: `No ${action} handler for ${extensionId}.`, installed: false };
	}
	const registry = facade.settingsManager.extensions;
	const task = (async () => {
		try {
			// The install/uninstall handlers record their outcome in extensions.json
			// themselves; a failed action leaves whatever was recorded before.
			const result = await fn(cwd);
			const { installed } = await getBuiltinInstallState(registry, extensionId, cwd);
			return { ok: result.ok, message: result.message, installed };
		} finally {
			lifecycleInFlight.delete(extensionId);
		}
	})();
	lifecycleInFlight.set(extensionId, task);
	return task;
}

async function getExtensionPermissions(
	facade: SessionFacade,
	extensionId: string,
	recheck = false,
) {
	const lc = getBuiltinExtensionLifecycle(extensionId);
	const fn = recheck ? lc?.recheckPermissions : lc?.checkPermissions;
	if (!fn) {
		return {
			extensionId,
			supported: false,
			installed: false,
			ready: false,
			message: "This extension does not expose OS permission status.",
			permissions: [],
		};
	}
	const cwd = facade.runtime?.cwd ?? process.cwd();
	const result = await fn(cwd);
	return { extensionId, ...result };
}

async function openExtensionPermissionSettings(
	facade: SessionFacade,
	extensionId: string,
	permissionKind: "accessibility" | "screenRecording",
) {
	const lc = getBuiltinExtensionLifecycle(extensionId);
	if (!lc?.openPermissionSettings) {
		return {
			ok: false,
			message: "This extension does not support opening OS permission settings.",
		};
	}
	const cwd = facade.runtime?.cwd ?? process.cwd();
	return lc.openPermissionSettings(cwd, permissionKind);
}


/** One-line preview of a message for history_tree view / diff. */
function formatMessagePreview(message: AgentMessage): string | undefined {
	const role = (message as { role?: string }).role ?? "message";
	const content = (message as { content?: unknown }).content;
	const text = extractMessageText(content).replace(/\s+/g, " ").trim();
	if (!text) {
		// Surface tool calls even when there's no text.
		const toolCalls = Array.isArray(content)
			? content.filter((b) => (b as { type?: string }).type === "toolCall").length
			: 0;
		if (toolCalls > 0) return `${role}: [${toolCalls} tool call${toolCalls === 1 ? "" : "s"}]`;
		return undefined;
	}
	const truncated = text.length > 140 ? `${text.slice(0, 140)}…` : text;
	return `${role}: ${truncated}`;
}

function resolveSessionId(facade: SessionFacade, ref: string): string {
	const parsed = parseSessionRef(ref);
	if (parsed.workspaceId && parsed.workspaceId !== facade.runtime.store.workspace_id) {
		throw new Error(`Session belongs to a different workspace: ${parsed.workspaceId}`);
	}
	return parsed.sessionId;
}

function getFacadeSessionState(facade: SessionFacade, projection: SessionProjection, ptyPort?: number): RpcSessionState {
	const descriptor = projection.getDescriptor();
	const messages = projection.buildContext().messages;
	const resolvedModel = facade.modelRegistry?.find(facade.model.provider, facade.model.model_id);
	const contextWindow = (resolvedModel as { contextWindow?: number } | undefined)?.contextWindow ?? 0;

	// Context usage via the shared estimator: uses the last assistant's
	// provider-reported usage when fresh (post-compaction), falls back to
	// CJK-aware per-message estimates when it's stale or absent.
	const contextUsage = estimateContextUsage(resolvedModel as Model<Api> | undefined, messages);

	// Cumulative token usage across all assistant messages.
	let totalInput = 0, totalOutput = 0, totalCacheRead = 0, totalCacheWrite = 0, totalCost = 0;
	for (const msg of messages) {
		const m = msg as { role?: string; usage?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; cost?: { total?: number } } };
		if (m.role === "assistant" && m.usage) {
			const u = m.usage;
			totalInput += u.input ?? 0;
			totalOutput += u.output ?? 0;
			totalCacheRead += u.cacheRead ?? 0;
			totalCacheWrite += u.cacheWrite ?? 0;
			totalCost += u.cost?.total ?? 0;
		}
	}
	const tokenUsage = { totalInput, totalOutput, totalCacheRead, totalCacheWrite, totalCost };

	// Stable, event-log-derived session title — identical to what the history
	// sidebar shows. The chat header must NOT derive its own title from the
	// first loaded chat item: items shift with compaction, session trims and
	// workspace-switch caching, so the two titles diverged in the wild.
	let sessionTitle: string | undefined;
	try {
		const store = facade.runtime.store;
		const stats = summarizeSession(store, descriptor);
		sessionTitle = deriveTitle(descriptor, stats.snippet);
	} catch {
		// Title is cosmetic — never let a store hiccup break get_state.
	}

	const runningSessionIds = facade.runtime.getRunningSessionIds();
	const isStreaming = facade.runtime.isSessionRunning(descriptor.session_id);

	return {
		capabilities: {
			mcpManagement: true,
			mainProfile: Boolean(facade.mainAgent),
			interactions: Boolean(facade.extensionRunner?.getAllRegisteredCliCommands().some(c => c.name === "_interact")),
		},
		isMainAgent: Boolean(facade.mainAgent),
		model: resolvedModel && { ...resolvedModel, audioInput: supportsAudioInput(resolvedModel) },
		thinkingLevel: (facade.thinkingLevel ?? "off") as RpcSessionState["thinkingLevel"],
		isStreaming,
		runningSessionIds,
		isCompacting: false,
		sessionFile: makeSessionRef(descriptor.workspace_id, descriptor.session_id),
		sessionId: descriptor.session_id,
		sessionTitle,
		autoCompactionEnabled: facade.settingsManager.getCompactionEnabled(),
		messageCount: messages.length,
		pendingMessageCount: 0,
		safeMode: facade.runtime.isSafeMode,
		approvalPolicy: (() => {
			const raw = facade.settingsManager.getSafeModeSetting();
			return raw === true ? "on" as const : raw === false ? "off" as const : "auto" as const;
		})(),
		ptyPort,
		contextUsage,
		tokenUsage,
	};
}

/**
 * Run RPC mode against the event-sourced facade.
 * Events are emitted as raw EventStore TypedEvent JSON lines.
 */
export interface RunRpcModeOptions {
	processes?: import("../../src/core/processes/manager.js").ProcessManager;
	/** May differ from the account directory when sessions are stored elsewhere. */
	sessionStorageAgentDir?: string;
	/**
	 * Inject the SchedulerEngine into the facade's cli tool so the agent's
	 * `_cron` built-in command can manage schedules. Created in this mode
	 * after the facade exists; handed back via the facade-factory escape hatch.
	 */
	setSchedulerEngine?: (engine: SchedulerEngine | undefined) => void;
	/** Expose the workspace Radar to the CLI after RPC startup. */
	setRadarEngine?: (engine: import("../../src/core/radar/engine.js").RadarEngine | undefined) => void;
	/**
	 * Build and inject an LLM client into the runtime. Used by reload_providers
	 * when the facade was created without a model (first-run setup mode) and a
	 * real model has just been configured. Returns true if a client was built.
	 */
	setLlmClient?: () => boolean;
}

/**
 * If the facade is still on the first-run placeholder (or a model that no
 * longer resolves), re-read auth.json and adopt a credentialed model.
 *
 * Gateway agents outlive the desktop window and cache credentials from
 * startup. Keys written later — desktop Settings, `pizza auth login`, or a
 * previous session — stay invisible until something reloads the registry.
 * The GUI treats `get_state.model === undefined` as "no provider configured"
 * and traps the user on First-time setup, so recovery has to happen on the
 * same get_state path the desktop uses to decide whether setup is done.
 */
function recoverUnresolvedFacadeModel(facade: SessionFacade, options?: RunRpcModeOptions): void {
	const registry = facade.modelRegistry;
	if (!registry) return;
	const currentModel = facade.model;
	if (registry.find(currentModel.provider, currentModel.model_id)) return;

	if (registry.authStorage) {
		registry.authStorage.reload();
		registry.refresh();
	}
	if (registry.find(currentModel.provider, currentModel.model_id)) return;

	const available = registry.getAvailable();
	// Prefer the saved default when it still resolves and has auth;
	// otherwise fall back to the first available model, mirroring
	// findInitialModel's priority order.
	const defaultProvider = facade.settingsManager.getDefaultProvider();
	const defaultModelId = facade.settingsManager.getDefaultModel();
	let next = defaultProvider && defaultModelId ? registry.find(defaultProvider, defaultModelId) : undefined;
	if (next && !registry.hasConfiguredAuth(next)) next = undefined;
	if (!next && available.length > 0) next = available[0];
	if (!next) return;

	facade.setModel(next);
	// The runtime's llmClient was left as null at startup (no model
	// → no client). Build and inject one now so the reactor can
	// actually call the provider on the first prompt — without this
	// the user configures a key, gets past the setup page, and then
	// hits "Cannot read properties of undefined (reading 'complete')"
	// on their first message.
	options?.setLlmClient?.();
}

export async function runRpcModeWithFacade(
	facade: SessionFacade,
	options?: RunRpcModeOptions,
): Promise<never> {
	takeOverStdout();
	let unsubscribe: (() => void) | undefined;
	let shuttingDown = false;
	const signalCleanupHandlers: Array<() => void> = [];
	let ptyServer: PtyServer | undefined;
	// Start the local PTY-over-WebSocket server for the Terminal pane. We await
	// only the socket bind (fast, never blocks on node-pty, which loads lazily
	// per connection) so `ptyPort` is ready before the first get_state. Any
	// failure is non-fatal — ptyPort stays undefined and the pane degrades.
	try {
		ptyServer = await startPtyServer({ cwd: process.cwd() });
	} catch { /* PTY server unavailable; terminal pane degrades */ }

	// ----------------------------------------------------------------------
	// Scheduler — fires the user's saved tasks by dispatching them to the
	// facade. One engine per RPC process; the engine reads/writes
	// ~/.pizza/main/scheduler/tasks.json (or per-workspace when the sidecar
	// was launched in a non-main workspace). Engine is disposed during
	// shutdown so no orphan timers fire after the sidecar exits.
	// ----------------------------------------------------------------------
	// Main has its own event store and workspace ID, but its scheduler
	// lock and wake marker live in the dedicated main scope.
	const descriptor = facade.getProjection().getDescriptor();
	const isMain = Boolean(facade.mainAgent);
	const schedulerScope: "main" | "workspace" = isMain ? "main" : "workspace";
	const schedulerWorkspaceId = isMain ? undefined : descriptor.workspace_id;

	// ----------------------------------------------------------------------
	// Both scheduled tasks and delegation replies can temporarily activate a
	// different session. Serialize the entire switch / run / restore sequence.
	let sessionQueue = Promise.resolve();
	// UI snapshots during a background turn must keep reporting the chat
	// the user is viewing. Agent tools use the actual active projection.
	let foregroundSession: SessionProjection | undefined;
	const displayedSession = () => foregroundSession ?? facade.getProjection();
	const foregroundPrompts = new Set<Promise<void>>();
	const trackForegroundPrompt = (promise: Promise<void>): void => {
		foregroundPrompts.add(promise);
		void promise.finally(() => {
			foregroundPrompts.delete(promise);
		});
	};
	const enqueueSessionWork = <T>(run: () => Promise<T>, background = true): Promise<T> => {
		const result = sessionQueue.then(async () => {
			// prompt() can still be running input extensions before isRunning
			// becomes true. Do not switch threads underneath those hooks.
			await Promise.allSettled([...foregroundPrompts]);
			await facade.waitForIdle();
			if (background) foregroundSession = facade.getProjection();
			try {
				return await run();
			} finally {
				foregroundSession = undefined;
			}
		});
		sessionQueue = result.then(() => {}, () => {});
		return result;
	};
	const processes = options?.processes;
	let bash: { controller: AbortController; runId?: string } | undefined;
	if (processes) {
		processes.userSession = () => displayedSession().getDescriptor().session_id;
		processes.onCompletion = task => enqueueSessionWork(async () => {
			const manager = facade.runtime.sessionManager;
			if (!manager || !task.sessionId || !manager.getSession(task.sessionId)) return;
			const previous = manager.getActiveSessionId();
			const background = { background: true } as const;
			try {
				manager.switchToExistingSession(task.sessionId, "process completion", background);
				facade.runtime.refreshSystemPromptForCurrentSession();
				const message = processFollowUpPrompt(task);
				await facade.prompt(message, undefined, undefined, { source: "agent", sessionId: task.sessionId });
			} finally {
				const restoreTo = foregroundSession?.getDescriptor().session_id ?? previous;
				if (restoreTo && restoreTo !== task.sessionId && manager.getActiveSessionId() !== restoreTo) {
					manager.switchToExistingSession(restoreTo, "process notification delivered", background);
					facade.runtime.refreshSystemPromptForCurrentSession();
				}
			}
		});
	}

	const dispatchBackgroundPrompt = async (
		target: import("../protocol/index.js").SessionTarget,
		prompt: string,
		reason: string,
	): Promise<{ eventId?: string; sessionId?: string; error?: string }> => {
		try {
			let dispatchedUserMessageId: string | undefined;
			let promptSessionId: string | undefined;
			const sessionManager = facade.runtime.sessionManager;
			let previousActiveSessionId: string | undefined;
			let taskTargetNewSessionId: string | undefined;
			let taskTargetPinnedSessionId: string | undefined;
			if (target.kind === "new") {
				previousActiveSessionId = sessionManager?.getActiveSessionId();
				try {
					const created = sessionManager?.createSession("schedule", target.purpose || undefined);
					const newSessionId = created?.session_id;
					if (!newSessionId) {
						return { error: "sessionManager unavailable; cannot create new session" };
					}
					taskTargetNewSessionId = newSessionId;
				} catch (e) {
					return { error: `createSession failed: ${e instanceof Error ? e.message : String(e)}` };
				}
			} else if (target.kind === "pinned") {
				if (!target.sessionId) {
					return { error: "pinned session target is missing sessionId" };
				}
				if (!sessionManager) {
					return { error: "sessionManager unavailable; cannot switch to pinned session" };
				}
				previousActiveSessionId = sessionManager.getActiveSessionId();
				try {
					sessionManager.switchToExistingSession(target.sessionId, reason, {
						background: true,
					});
					facade.runtime.refreshSystemPromptForCurrentSession();
					taskTargetPinnedSessionId = sessionManager.getActiveSessionId();
				} catch (e) {
					return { error: `switch pinned session failed: ${e instanceof Error ? e.message : String(e)}` };
				}
			}
			const beforeSequence = facade.runtime.store.head_sequence;
			const unsub = facade.subscribe((event) => {
				if (event.type === "USER_MESSAGE") {
					const payload = event.payload as { content?: unknown };
					if (event.sequence > beforeSequence && extractMessageText(payload.content) === prompt) {
						dispatchedUserMessageId = event.event_id;
					}
				}
			});
			try {
				await facade.prompt(prompt, undefined, undefined, { source: "scheduler" });
				promptSessionId = sessionManager?.getActiveSessionId();
			} finally {
				unsub();
				const restoreTo = foregroundSession?.getDescriptor().session_id ?? previousActiveSessionId;
				if ((target.kind === "new" || target.kind === "pinned") && restoreTo && sessionManager) {
					try {
						sessionManager.switchToExistingSession(restoreTo, `${reason} complete`, {
							background: true,
						});
						facade.runtime.refreshSystemPromptForCurrentSession();
					} catch {
						/* The previous session may have been removed; ignore. */
					}
				}
			}
			const sessionId = promptSessionId ?? taskTargetNewSessionId ?? taskTargetPinnedSessionId ?? sessionManager?.getActiveSessionId();
			return { eventId: dispatchedUserMessageId, sessionId };
		} catch (e) {
			return { error: e instanceof Error ? e.message : String(e) };
		}
	};

	const schedulerDispatcher: SchedulerDispatcher = {
		dispatch: async (task) => dispatchBackgroundPrompt(
			task.sessionTarget ?? { kind: "current" },
			task.prompt,
			"scheduled task",
		),
	};
	// The engine dispatches one schedule at a time. A timeout while queued
	// must cancel only this task, never the foreground user's turn.
	let scheduleRun: { id: string; started: boolean; cancelled: boolean } | undefined;
	const scheduler = new SchedulerEngine({
		scope: schedulerScope,
		workspaceId: schedulerWorkspaceId,
		dispatcher: {
			dispatch: async (task) => {
				const run = { id: task.id, started: false, cancelled: false };
				scheduleRun = run;
				try {
					return await enqueueSessionWork(async () => {
						if (run.cancelled) return { error: "schedule cancelled before dispatch" };
						run.started = true;
						return schedulerDispatcher.dispatch(task);
					});
				} finally {
					scheduleRun = undefined;
				}
			},
			abort: (taskId) => {
				if (scheduleRun?.id !== taskId) return;
				scheduleRun.cancelled = true;
				if (scheduleRun.started) facade.abort();
			},
		},
		listener: (event) => {
			// Forward scheduler lifecycle events over the rpc_event stream so
			// the UI can render the "⏰ task fired" notice + history in real time.
			if (event.type === "task.fired") {
				const p = event.payload as { taskId: string; at: number; sessionId?: string };
				writeRawStdout(serializeJsonLine({
					type: SCHEDULED_TASK_FIRED,
					event_id: `evt_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
					payload: { taskId: p.taskId, at: p.at, sessionId: p.sessionId, scope: schedulerScope, workspaceId: schedulerWorkspaceId },
				}));
			} else if (event.type === "task.completed") {
				writeRawStdout(serializeJsonLine({
					type: SCHEDULED_TASK_COMPLETED,
					event_id: `evt_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
					payload: event.payload,
				}));
			}
		},
	});
	scheduler.load();
	facade.dreaming?.start(() => scheduler.canDispatch && foregroundPrompts.size === 0 && !foregroundSession);
	// The UI and the agent's _radar command share the attached event store.
	let radar: RadarEngine | undefined;
	const log = facade.runtime.getRadarLog?.();
	if (log) {
		try {
			radar = new RadarEngine(
				log,
				radarMarker(schedulerWorkspaceId),
				() => scheduler.ownsDispatchScope,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				{
					cwd: facade.runtime.cwd,
					onDispatch: async (req) => enqueueSessionWork(async () => {
						if (shuttingDown) return { error: "shutting down" };
						const result = await dispatchBackgroundPrompt(
							req.sessionTarget,
							req.prompt,
							`event watch ${req.name}`,
						);
						return { sessionId: result.sessionId, error: result.error };
					}),
				},
			);
			radar.onPassive(() => {
				if (!scheduler.canDispatch) scheduler.reload();
			});
			options?.setRadarEngine?.(radar);
			if (processes) {
				const engine = radar;
				processes.onCommand = (sessionId, command, output) =>
					engine.observeCommand(facade.runtime.cwd, sessionId, command, output);
			}
		} catch (e) {
			console.error("Radar initialization failed", e);
		}
	}
	options?.setSchedulerEngine?.(scheduler);

	const output = (obj: RpcResponse | RpcExtensionUIRequest | object) => {
		writeRawStdout(serializeJsonLine(obj));
	};

	// ---------------------------------------------------------------------
	// Extension UI bridge: forward ctx.ui.* calls to the RPC client as
	// extension_ui_request frames; resolve them on extension_ui_response.
	// Fire-and-forget methods (notify/setWidget/...) get no waiter.
	// ---------------------------------------------------------------------
	type UiWaiter = { resolve: (response: RpcExtensionUIResponse) => void };
	const extensionUiWaiters = new Map<string, UiWaiter>();
	let extensionUiCounter = 0;

	const emitUiRequest = (request: Record<string, unknown> & { method: string }): string => {
		const id = `ui_${++extensionUiCounter}`;
		output({ type: "extension_ui_request", id, ...request });
		return id;
	};

	const UI_REQUEST_TIMEOUT_MS = 5 * 60_000;
	const requestUi = (
		request: Parameters<typeof emitUiRequest>[0],
		timeoutMs?: number,
	): Promise<RpcExtensionUIResponse> => {
		return new Promise((resolve) => {
			const id = emitUiRequest(request);
			const timer = setTimeout(() => {
				extensionUiWaiters.delete(id);
				resolve({ type: "extension_ui_response", id, cancelled: true });
			}, timeoutMs ?? UI_REQUEST_TIMEOUT_MS);
			extensionUiWaiters.set(id, {
				resolve: (response) => {
					clearTimeout(timer);
					resolve(response);
				},
			});
		});
	};

	const resolveExtensionUiResponse = (response: RpcExtensionUIResponse): void => {
		const waiter = extensionUiWaiters.get(response.id);
		if (!waiter) return;
		extensionUiWaiters.delete(response.id);
		waiter.resolve(response);
	};

	const rpcUiContext: ExtensionUIContext = {
	surface: "rpc",
		select: async (title, options, opts) => {
			const res = await requestUi({ method: "select", title, options, timeout: opts?.timeout }, opts?.timeout ? opts.timeout + 5000 : undefined);
			return "value" in res ? res.value : undefined;
		},
		confirm: async (title, message, opts) => {
			const res = await requestUi({ method: "confirm", title, message, timeout: opts?.timeout }, opts?.timeout ? opts.timeout + 5000 : undefined);
			return "confirmed" in res ? res.confirmed : false;
		},
		input: async (title, placeholder, opts) => {
			const res = await requestUi({ method: "input", title, placeholder, timeout: opts?.timeout }, opts?.timeout ? opts.timeout + 5000 : undefined);
			return "value" in res ? res.value : undefined;
		},
		editor: async (title, prefill) => {
			const res = await requestUi({ method: "editor", title, prefill });
			return "value" in res ? res.value : undefined;
		},
		page: async (title, options: ExtensionPageOptions): Promise<ExtensionPageResult> => {
			const res = await requestUi({
				method: "page",
				title,
				items: options.items.map((item) => ({
					id: item.id,
					label: item.label,
					description: item.description,
					// Component previews are TUI-only; only static lines cross the wire.
					preview: Array.isArray(item.preview) ? item.preview : undefined,
				})),
				actions: options.actions,
				initialSelection: options.initialSelection,
			});
			if ("page" in res) {
				const p = res.page;
				if (p.kind === "cancel") return { kind: "cancel" };
				const item = options.items.find((i) => i.id === ("itemId" in p ? p.itemId : undefined));
				if (p.kind === "select") return item ? { kind: "select", item } : { kind: "cancel" };
				return { kind: "action", action: p.action, item };
			}
			return { kind: "cancel" };
		},
		notify: (message, notifyType) => {
			emitUiRequest({ method: "notify", message, notifyType });
		},
		setStatus: (statusKey, statusText) => {
			emitUiRequest({ method: "setStatus", statusKey, statusText });
		},
		setWidget: (widgetKey, widgetLines, options) => {
			if (typeof widgetLines === "function") return; // component factories are TUI-only
			emitUiRequest({ method: "setWidget", widgetKey, widgetLines, widgetPlacement: options?.placement, widgetMeta: options?.meta });
		},
		setTitle: (title) => {
			emitUiRequest({ method: "setTitle", title });
		},
		setEditorText: (text) => {
			emitUiRequest({ method: "set_editor_text", text });
		},
		pasteToEditor: (text) => {
			emitUiRequest({ method: "set_editor_text", text });
		},
		// No GUI equivalents — inert stubs.
		onTerminalInput: () => () => {},
		setWorkingMessage: () => {},
		setWorkingIndicator: () => {},
		setHiddenThinkingLabel: () => {},
		setFooter: () => {},
		setHeader: () => {},
		custom: async () => undefined as never,
		getEditorText: () => "",
		setEditorComponent: () => {},
		get theme() {
			return theme;
		},
		getAllThemes: () => [],
		getTheme: () => undefined,
		setTheme: () => ({ success: false, error: "Theme switching is handled by the GUI" }),
		getToolsExpanded: () => false,
		setToolsExpanded: () => {},
	};

	facade.extensionRunner?.setUIContext(rpcUiContext);

	const success = <T extends RpcCommand["type"]>(
		id: string | undefined,
		command: T,
		data?: object | null,
	): RpcResponse => {
		if (data === undefined) {
			return { id, type: "response", command, success: true } as RpcResponse;
		}
		return { id, type: "response", command, success: true, data } as RpcResponse;
	};

	const error = (id: string | undefined, command: string, message: string): RpcResponse => {
		return { id, type: "response", command, success: false, error: message };
	};
	const waitForCompactionEnd = (): Promise<{ summary: string; first_kept_event_id: string; tokens_before: number; tokens_after?: number }> => {
		return new Promise((resolve, reject) => {
			// The reactor owns the deadline and emits ABORTED on timeout. A separate
			// response timer can report failure while the operation still succeeds.
			const unsub = facade.subscribe((event) => {
				if (event.type === "COMPACTION_END") {
					unsub();
					resolve(event.payload as { summary: string; first_kept_event_id: string; tokens_before: number; tokens_after?: number });
				} else if (event.type === "COMPACTION_ABORTED") {
					// A failed/aborted compaction emits ABORTED, not END — surface
					// the real reason ("Nothing to compact", user cancelled, ...)
					// instead of leaving the caller waiting.
					unsub();
					const payload = event.payload as { message?: string; reason?: string };
					reject(new Error(payload.message ?? payload.reason ?? "Compaction aborted"));
				}
			});
			try {
				facade.compact({ reason: "manual" });
			} catch (error) {
				unsub();
				reject(error);
			}
		});
	};

	const registerSignalHandlers = (): void => {
		const signals: NodeJS.Signals[] = ["SIGTERM"];
		if (process.platform !== "win32") {
			signals.push("SIGHUP");
		}

		for (const signal of signals) {
			const handler = () => {
				killTrackedDetachedChildren();
				void shutdown(signal === "SIGHUP" ? 129 : 143);
			};
			process.on(signal, handler);
			signalCleanupHandlers.push(() => process.off(signal, handler));
		}

		// The rpc server is a long-lived sidecar for the desktop/GUI frontend.
		// Log stray rejections instead of dying, and on a fatal error tear down
		// cleanly so the frontend sees the turn end rather than a silent exit.
		// Diagnostics go to stderr — stdout is the JSONL protocol channel.
		signalCleanupHandlers.push(
			installCrashHandlers({
				label: "rpc",
				onFatal: () => {
					killTrackedDetachedChildren();
				},
			}),
		);
	};

	let detachInput = () => {};

	let interactionDelivery: InteractionDelivery | undefined;
	let rpcDisposed = false;
	// Main can be disposed without the process exiting. In particular, an
	// old mobile host must not keep reconnecting after its session is gone.
	function disposeRpc(): void {
		if (rpcDisposed) return;
		rpcDisposed = true;
		detachInput();
		for (const cleanup of signalCleanupHandlers) cleanup();
		unsubscribe?.();
		bash?.controller.abort();
		interactionDelivery?.dispose();
		radar?.dispose();
		scheduler.dispose();
	}

	async function shutdown(exitCode = 0): Promise<never> {
		if (shuttingDown) {
			process.exit(exitCode);
		}
		shuttingDown = true;
		// If a turn is in flight, abort it so the reactor emits
		// AGENT_TURN_COMPLETED(reason="aborted") before we tear down.
		// Without this, the frontend never sees the turn end and stays
		// in the "streaming" state forever after the process exits.
		if (facade.isRunning) {
			facade.abortAll();
			// Wait briefly for the reactor to settle and write the
			// completion event to the store before we exit.
			await Promise.race([
				facade.waitForIdle(),
				new Promise<void>((resolve) => setTimeout(resolve, 3000)),
			]).catch(() => {});
		}
		disposeRpc();
		await facade.disposeAsync();
		await ptyServer?.close().catch(() => {});
		stopChrome();
		process.stdin.pause();
		process.exit(exitCode);
	}

	/**
	 * Session-structure commands (new_session / switch_session / history_tree
	 * switch-jump-fork / fork / clone / rewind) place their boundary at the
	 * store head. While an agent turn is in flight the head sits INSIDE the
	 * streaming answer: the boundary would land mid-turn and steal the rest of
	 * the answer from the session where the user asked (the new/switched-to
	 * session range swallows the response tail - attribution bug). Wait for the
	 * prompt cycle - including queued follow-ups, retries and compaction - to
	 * settle first so the boundary lands after the turn final event. Resolves
	 * immediately when the runtime is idle.
	 */
	const waitForSessionStructureIdle = async (): Promise<void> => {
		let queue: Promise<void>;
		do {
			queue = sessionQueue;
			await queue;
			await Promise.allSettled([...foregroundPrompts]);
			await facade.waitForIdle();
		} while (queue !== sessionQueue);
	};

	const hasActiveTurn = (): boolean =>
		facade.isRunning || foregroundPrompts.size > 0 || Boolean(foregroundSession);

	/** Rebuild the system prompt from the main agent's files on disk (soul, profile, memory index). */
	const reloadMainPrompt = (): void => {
		if (facade.mainAgent) facade.runtime.refreshSystemPromptForCurrentSession();
	};
	/** Recreate missing main files (e.g. the user deleted SOUL.md to start over) and load them. */
	const ensureMainFiles = (): void => {
		const main = facade.mainAgent;
		if (main && initializeMainAgent(main.mainDir, main.memoryDir)) reloadMainPrompt();
	};

	/**
	 * history_tree list cache. The event store is append-only, so a tree built
	 * at a given head_sequence stays valid until ANY new event lands (session
	 * creation, renames, titles, activity — every mutation is an event). The
	 * uncached build scans every session's event range (700ms+ on large
	 * workspaces) while the desktop history panel re-requests the same tree
	 * over and over when nothing has changed.
	 */
	let historyTreeCacheSeq = -1;
	const historyTreeCache = new Map<string, ReturnType<typeof buildHistoryTreeNodes>>();

	const account = new CloudAccount(getAgentDir(), options?.sessionStorageAgentDir);
	// Only an operator-launched desktop preview may use a second local login.
	// The renderer cannot supply a peer ID, path or token.
	const paired = isMain && process.env.PIZZA_CODEX_TEST_PROFILE ? new CloudAccount(process.env.PIZZA_CODEX_TEST_PROFILE) : undefined;
	const inference = new InferencePool(getAgentDir(), () => account.inferenceSession(), facade.modelRegistry, undefined,
		paired && (seller => paired.codexProfile(seller)));
	let modelSelection = 0;
	signalCleanupHandlers.push(() => inference.stop());
	const mobileSession: MobileMain = {
		session: () => {
			const sessionId = displayedSession().getDescriptor().session_id;
			const running = facade.runtime.isSessionRunning(sessionId);
			const turnId = running ? facade.runtime.store.query({
				session_id: sessionId, types: ["USER_MESSAGE"], reverse: true, limit: 1,
			})[0]?.event_id : undefined;
			return { sessionId, running, turnId };
		},
		// Read this thread's own visible chat only. Model context also contains
		// inherited prompts, injected summaries and background instructions.
		messages: () => facade.runtime.store.query({
			session_id: displayedSession().getDescriptor().session_id,
			types: ["USER_MESSAGE", "AGENT_MESSAGE_END"], reverse: true, limit: 80,
		}).flatMap(event => {
			const payload = event.payload as { content?: unknown; interaction_origin?: string };
			if (payload.interaction_origin === "background") return [];
			const role = event.type === "USER_MESSAGE" ? "user" as const : "assistant" as const;
			const text = extractMessageText(payload.content).slice(0, 8192);
			return text && !text.startsWith("[interaction_response]") ? [{ role, text }] : [];
		}).slice(0, 30).reverse(),
		prompt: (sessionId, text) => {
			if (foregroundSession) throw new Error("Session busy");
			recoverUnresolvedFacadeModel(facade, options);
			const turn = facade.prompt(text, undefined, undefined, { source: "rpc", sessionId });
			trackForegroundPrompt(turn.catch(() => {}));
			return turn;
		},
		stop: sessionId => facade.abort(sessionId),
		details: () => {
			const current = displayedSession().getDescriptor().session_id;
			return {
				approvals: mobileApprovals(facade.runtime, current),
				sessions: mobileSessions(facade.runtime, current, extractMessageText),
			};
		},
		decide: (sessionId, intentId, allow) => {
			const item = mobileApprovals(facade.runtime, sessionId).find(item => item.id === intentId);
			if (!item || (item.desktopOnly && allow)) return false;
			if (allow) facade.runtime.approve(intentId, { scope: "once" });
			else facade.runtime.reject(intentId);
			return true;
		},
		activate: target => {
			const manager = facade.runtime.sessionManager;
			if (!manager || foregroundSession) return false;
			if (target) {
				if (!manager.listSessions().some(d => d.session_id === target && d.status === "active")) return false;
				manager.switchToExistingSession(target, "mobile", { preserveRunningTurn: true });
				facade.runtime.refreshSystemPromptForCurrentSession();
			} else {
				facade.runtime.createSession();
			}
			return true;
		},
	};
	const mobile = isMain ? account.attachMobile(mobileSession, mobileDirectory(
		options?.sessionStorageAgentDir ?? getAgentDir(), descriptor.workspace_id, () => account.mobileGrant(),
	)) : undefined;
	const handleCommand = async (command: RpcCommand): Promise<RpcResponse | undefined> => {
		const id = command.id;
		if (command.type === "prompt" || command.type === "steer" || command.type === "follow_up") {
			const pizza = facade.model.provider === PIZZA_PROVIDER
				&& facade.modelRegistry?.find(facade.model.provider, facade.model.model_id)?.api === "pizza-inference";
			if (pizza) {
				if (!inference.selectionActive) return error(id, command.type, "Pizza account changed. Select a model again.");
				if (command.images?.length || command.files?.length) return error(id, command.type, "Pizza API preview only accepts text");
				const sessionId = displayedSession().getDescriptor().session_id;
				if (command.type !== "prompt" || command.pizzaChat?.sessionId !== sessionId || command.pizzaChat.modelId !== facade.model.model_id) {
					return error(id, command.type, "Pizza API requires an explicit desktop send in the selected chat");
				}
				if (foregroundSession || foregroundPrompts.size || facade.isRunning) return error(id, command.type, "Wait for the current turn to finish");
				const selection = modelSelection;
				await inference.prepareChat(sessionId);
				if (selection !== modelSelection || displayedSession().getDescriptor().session_id !== sessionId ||
					foregroundSession || foregroundPrompts.size || facade.isRunning) return error(id, command.type, "Chat changed or busy");
				trackForegroundPrompt(inference.withChat(command.message, () =>
					facade.prompt(command.message, undefined, undefined, { sessionId })
						.catch((e: unknown) => output(error(id, "prompt", e instanceof Error ? e.message : String(e)))), sessionId));
				return success(id, "prompt");
			}
			if (command.type === "prompt" && command.pizzaChat) return error(id, command.type, "Model changed. Select a model again.");
		}

		switch (command.type) {
			case "mobile_alerts": {
				if (!mobile || !/^ws_[0-9a-f]{12}$/.test(command.workspaceId) || !Array.isArray(command.items)) {
					return error(id, command.type, "Workspace unavailable");
				}
				mobile.pending(command.workspaceId, command.items);
				return success(id, command.type);
			}
			case "mobile_session": {
				if (isMain || command.workspaceId !== descriptor.workspace_id || !command.access || command.access !== account.mobileGrant()) {
					return error(id, command.type, "Workspace unavailable");
				}
				return success(id, command.type, handleMobile(mobileSession, command.request, () => {}));
			}
			case "inference_pool":
				if (!isMain) return error(id, command.type, "Desktop Main only");
				return success(id, command.type, await inference.request(command.request));
			case "account":
				try {
					if (command.request.op === "logout" || command.request.op === "delete") { inference.stop(); inference.deselect(); }
					return success(id, "account", await account.request(command.request));
				} catch (e) {
					return error(id, "account", e instanceof AccountError ? e.message : "unavailable");
				}
			case "delegation_reply":
				await enqueueSessionWork(() => deliverDelegationReply(facade, command.origin, command.message, command.inReplyTo));
				return success(id, "delegation_reply");
			case "prompt_audio": {
				const desc = displayedSession().getDescriptor();
				if (foregroundSession || facade.runtime.isSessionRunning(desc.session_id)) {
					return error(id, command.type, "Agent is busy");
				}
				const model = facade.modelRegistry?.find(facade.model.provider, facade.model.model_id);
				if (!model || model.id !== command.modelId || model.provider !== command.provider ||
					desc.session_id !== command.sessionId) {
					return error(id, command.type, "Voice target changed. Record again.");
				}
				try {
					const turn = beginAudioTurn(facade.runtime, model, command.audioB64);
					trackForegroundPrompt(
						facade.prompt(turn.label, undefined, undefined, { sessionId: desc.session_id })
							.catch(e => output(error(id, command.type, e instanceof Error ? e.message : String(e))))
							.finally(() => { turn.finish(); }),
					);
					return success(id, command.type);
				} catch (e) {
					return error(id, command.type, e instanceof Error ? e.message : String(e));
				}
			}

			case "prompt": {
				const targetDesc = displayedSession().getDescriptor();
				if (foregroundSession) {
					const sessionId = targetDesc.session_id;
					void enqueueSessionWork(
						() => facade.prompt(command.message, toEventImages(command.images), toEventFiles(command.files), { sessionId }),
						false,
					).catch((e: unknown) => {
						output(error(id, "prompt", e instanceof Error ? e.message : String(e)));
					});
					return success(id, "prompt");
				}
				if (facade.runtime.isSessionRunning(targetDesc.session_id)) {
					return error(id, "prompt", "agent is already processing a prompt; use steer or follow_up to queue");
				}
				trackForegroundPrompt(
					facade
						.prompt(command.message, toEventImages(command.images), toEventFiles(command.files))
						.catch((e: unknown) => {
							output(error(id, "prompt", e instanceof Error ? e.message : String(e)));
						}),
				);
				return success(id, "prompt");
			}

			case "steer":
			case "follow_up": {
				const images = toEventImages(command.images);
				const files = toEventFiles(command.files);
				const displayedSessionId = displayedSession().getDescriptor().session_id;
				if (foregroundSession) {
					void enqueueSessionWork(() => facade.prompt(command.message, images, files, { sessionId: displayedSessionId }), false)
						.catch((e: unknown) => output(error(id, command.type, e instanceof Error ? e.message : String(e))));
				} else if (command.type === "steer") {
					facade.steer(command.message, images, files, displayedSessionId);
				} else {
					facade.followUp(command.message, images, files, displayedSessionId);
				}
				return command.type === "steer" ? success(id, "steer") : success(id, "follow_up");
			}

			case "get_queued_messages":
				return success(id, "get_queued_messages", {
					entries: facade.getQueuedEntries(displayedSession().getDescriptor().session_id),
				});

			case "cancel_queued_message":
				return success(id, "cancel_queued_message", {
					removed: facade.cancelQueuedMessage(command.sourceEventId, displayedSession().getDescriptor().session_id),
				});

			case "steer_queued_message":
				return success(id, "steer_queued_message", {
					promoted: facade.steerQueuedMessage(command.sourceEventId, displayedSession().getDescriptor().session_id),
				});

			case "abort":
				facade.abort(displayedSession().getDescriptor().session_id);
				return success(id, "abort");

			case "get_state": {
				recoverUnresolvedFacadeModel(facade, options);
				const state = getFacadeSessionState(facade, displayedSession(), ptyServer?.port);
				// Local workspaces share Main's login. Do not silently route the
				// next turn to a direct provider after sign-out or account changes.
				if (state.model?.api === "pizza-inference" && !inference.selectionActive) state.model = undefined;
				return success(id, "get_state", {
					...state,
					radarWorkspaceId: radar ? descriptor.workspace_id : undefined,
					processWorkspaceId: processes ? schedulerWorkspaceId : undefined,
					activeProcessCount: processes?.activeCount,
				});
			}

			case "main_profile":
				ensureMainFiles();
				return success(id, "main_profile", { ...await loadMainProfile(facade.mainAgent), dreaming: facade.dreaming?.state });
			case "main_dreaming":
				if (!facade.dreaming) throw Error("Nightly dreams require an online Main session");
				if (typeof command.enabled !== "boolean") throw Error("Expected a boolean for enabled");
				return success(id, "main_dreaming", facade.dreaming.setEnabled(command.enabled));
			case "main_initiative": {
				if (!facade.mainAgent) throw Error("Main agent only");
				const store = facade.extensionRunner?.createContext().sessionManager.eventStore;
				if (!store) throw Error("Main initiative unavailable");
				if ("enabled" in command) throw Error("Initiative is always enabled; this endpoint is read-only");
				return {
					id,
					type: "response",
					command: "main_initiative",
					success: true,
					data: initiativeState(store),
				};
			}
			case "interaction_list":
			case "interaction_respond": {
				const ctx = facade.extensionRunner?.createContext();
				const store = ctx?.sessionManager.eventStore;
				const sessionId = displayedSession().getDescriptor().session_id;
				if (!store || !facade.extensionRunner?.getAllRegisteredCliCommands().some((c) => c.name === "_interact")) {
					throw new Error("Interaction capability is unavailable");
				}
				if (command.type === "interaction_list") {
					interactionDelivery?.resume();
					return success(id, "interaction_list", listInteractions(store, sessionId));
				}
				const result = answerInteraction(store, sessionId, command.requestId, command.answer, { deliveryRequired: true });
				await store.flush?.();
				if (facade.mainAgent && !result.duplicate) {
					await saveMainGreetingChoice(facade.mainAgent, store, sessionId, result.record).catch(() => {});
				}
				interactionDelivery?.resume();
				return success(id, "interaction_respond", result);
			}
			case "main_document_read":
				ensureMainFiles();
				return success(id, "main_document_read", await readMainDocument(facade.mainAgent, command.sourceId));
			case "main_document_write": {
				ensureMainFiles();
				const saved = await writeMainDocument(facade.mainAgent, command.sourceId, command.content, command.expectedRevision);
				// User edits to the soul / profile / memory apply to the next turn, not the next session.
				reloadMainPrompt();
				return success(id, "main_document_write", saved);
			}
			case "main_journal_list":
				return success(
					id,
					"main_journal_list",
					await listMainJournals(facade.mainAgent, command.before, command.limit),
				);
			case "main_greet": {
				const main = facade.mainAgent;
				if (!main) throw Error("Main agent only");
				const greet = (reason?: MainGreetResult["reason"]): RpcResponse =>
					success(id, "main_greet", reason ? { started: false, reason } : { started: true });
				// A deleted SOUL.md is recreated here, which marks a greeting as pending.
				ensureMainFiles();
				const soul = loadSoulFile(main.mainDir);
				if (!soul || !isSoulUninitialized(soul.content, APP_NAME)) {
					setMainGreetingPending(main.mainDir, false);
					return greet("soul_defined");
				}
				if (!isMainGreetingPending(main.mainDir)) return greet("already_greeted");
				if (facade.isRunning || foregroundSession || foregroundPrompts.size > 0) return greet("busy");
				const model = facade.modelRegistry?.find(facade.model.provider, facade.model.model_id);
				if (!model) return greet("no_model");
				if (model.api === "pizza-inference") return greet("interactions_unavailable");
				if (!facade.extensionRunner?.getAllRegisteredCliCommands().some((c) => c.name === "_interact")) {
					return greet("interactions_unavailable");
				}
				const store = facade.extensionRunner.createContext().sessionManager.eventStore;
				const sessionId = facade.runtime.getProjection().getDescriptor().session_id;
				if (store) {
					const pending = listInteractions(store, sessionId).find((record) => record.status === "pending");
					if (pending) {
						if (!isMainGreetingCard(store, sessionId, pending)) return greet("busy");
						answerInteraction(store, sessionId, pending.id, { kind: "skip" });
					}
				}
				setMainGreetingPending(main.mainDir, false);
				// Trusted app-initiated form flow: does not consume the daily initiative allowance.
				trackForegroundPrompt(
					facade
						.prompt(buildMainGreetingPrompt(command.locale), undefined, undefined, { source: "rpc", userRequestedForm: true })
						.catch((e: unknown) => output(error(id, "main_greet", e instanceof Error ? e.message : String(e)))),
				);
				return greet();
			}

			case "pet_get":
				return success(id, "pet_get", petService.catalog());
			case "pet_action":
				return success(id, "pet_action", petService.perform(command.op));

			case "set_model": {
				const selection = ++modelSelection;
				if (command.provider === PIZZA_PROVIDER && command.pizzaAccount && facade.modelRegistry) {
					if (facade.isRunning) return error(id, command.type, "Wait for the current turn to finish");
					// A slow cloud check must never win over a newer direct selection.
					const model = await inference.select(facade.modelRegistry, command.pizzaAccount, command.modelId,
						() => selection === modelSelection && !facade.isRunning, command.pizzaRoute, displayedSession().getDescriptor().session_id);
					if (selection !== modelSelection) return error(id, command.type, "Model selection superseded");
					if (facade.isRunning) return error(id, command.type, "Wait for the current turn to finish");
					// An opt-in for this desktop workspace must not become a global CLI default.
					facade.runtime.setModel(model.provider, model.id, model.contextWindow);
					options?.setLlmClient?.();
					return success(id, command.type, { ...model, audioInput: false });
				}
				const models = facade.modelRegistry?.getAvailable() ?? [];
				const model = models.find((m) => m.provider === command.provider && m.id === command.modelId);
				if (!model || model.api === "pizza-inference") {
					return error(id, "set_model", `Model not found: ${command.provider}/${command.modelId}`);
				}
				if (facade.model.provider === PIZZA_PROVIDER) inference.deselect(displayedSession().getDescriptor().session_id);
				facade.setModel(model);
				return success(id, "set_model", { ...model, audioInput: supportsAudioInput(model) });
			}

			case "get_available_models": {
				// Return ALL models, annotated with hasAuth so the UI can show
				// unconfigured models as disabled rather than hiding them.
				// With authOnly, only configured models are sent (the UI hides the
				// rest anyway); `total` still lets it tell "no API key configured"
				// apart from "no models at all".
				const registry = facade.modelRegistry;
				const all = registry?.getAll() ?? [];
				const models = all
					.filter(m => m.api !== "pizza-inference")
					.map((m) => ({
						id: m.id,
						name: m.name,
						api: m.api,
						audioInput: supportsAudioInput(m),
						provider: m.provider,
						reasoning: (m as { reasoning?: boolean }).reasoning,
						contextWindow: (m as { contextWindow?: number }).contextWindow,
						hasAuth: registry ? registry.hasConfiguredAuth(m) : true,
					}))
					.filter((m) => !command.authOnly || m.hasAuth);
				return success(id, "get_available_models", { models, total: all.length });
			}

			case "test_model": {
				const registry = facade.modelRegistry;
				const model = registry?.find(command.provider, command.modelId);
				if (!model || model.api === "pizza-inference") {
					return error(id, "test_model", `Model not found: ${command.provider}/${command.modelId}`);
				}
				const result = await testModel(registry!, model);
				return success(id, "test_model", result);
			}

			case "cycle_model": {
				modelSelection++;
				const models = facade.modelRegistry?.getAvailable() ?? [];
				if (models.length === 0) {
					return success(id, "cycle_model", null);
				}
				const current = facade.model;
				const currentIndex = models.findIndex(
					(model) => model.provider === current.provider && model.id === current.model_id,
				);
				if (models.length === 1 && currentIndex === 0) {
					return success(id, "cycle_model", null);
				}
				const model = models[(currentIndex + 1) % models.length] ?? models[0]!;
				facade.setModel(model);
				return success(id, "cycle_model", {
					model,
					thinkingLevel: (facade.thinkingLevel ?? "off") as RpcSessionState["thinkingLevel"],
					isScoped: false,
				});
			}

			case "set_thinking_level":
				facade.thinkingLevel = command.level;
				return success(id, "set_thinking_level");

			case "cycle_thinking_level": {
				const levels = ["off", "minimal", "low", "medium", "high", "xhigh"] as const;
				const current = facade.thinkingLevel ?? "off";
				const index = levels.findIndex((level) => level === current);
				const level = levels[(index + 1) % levels.length] ?? "off";
				facade.thinkingLevel = level;
				return success(id, "cycle_thinking_level", { level });
			}

			case "compact": {
				const result = await waitForCompactionEnd();
				return success(id, "compact", {
					summary: result.summary,
					firstKeptEntryId: result.first_kept_event_id,
					tokensBefore: result.tokens_before,
					tokensAfter: result.tokens_after,
				});
			}

			case "get_messages": {
				// Pagination over the projection's (cached) message array. The
				// array is append-stable within a fixed session structure, so
				// absolute indexes are valid cursors — until a compaction or
				// rewind reshapes it, which the structureToken detects.
				const projection = displayedSession();
				const descriptor = projection.getDescriptor();
				const built = projection.buildContext();
				const all = built.messages;
				const structureToken = [
					descriptor.session_id,
					descriptor.summary_event_id ?? "",
				].join("|");
				const drifted = command.structureToken !== undefined && command.structureToken !== structureToken;
				const total = all.length;
				let end = total;
				if (!drifted && typeof command.before === "number" && Number.isFinite(command.before)) {
					end = Math.max(0, Math.min(total, Math.floor(command.before)));
				}
				let start = 0;
				if (typeof command.limit === "number" && Number.isFinite(command.limit) && command.limit > 0) {
					start = Math.max(0, end - Math.floor(command.limit));
				}
				return success(id, "get_messages", {
					messages: all.slice(start, end),
					total,
					start,
					structureToken,
					...(drifted ? { reset: true } : {}),
				});
			}

			case "get_last_assistant_text":
				return success(id, "get_last_assistant_text", {
					text: getLastAssistantText(displayedSession().buildContext().messages),
				});

			case "rewind": {
				const sessionManager = facade.runtime.sessionManager;
				if (!sessionManager) {
					return error(id, "rewind", "Projection session manager is not available");
				}
				if (command.targetEventId) {
					await waitForSessionStructureIdle();
					const event = facade.runtime.store.get(command.targetEventId);
					if (!event) {
						return error(id, "rewind", `Event not found: ${command.targetEventId}`);
					}
					sessionManager.forkAt(command.targetEventId);
				}
				// No target: no-op, eternal conversation auto-continues
				const desc = displayedSession().getDescriptor();
				return success(id, "rewind", { cancelled: false, sessionId: desc.session_id });
			}

			case "switch_session": {
				const sessionManager = facade.runtime.sessionManager;
				if (!sessionManager) {
					return error(id, "switch_session", "Projection session manager is not available");
				}
				const busy = hasActiveTurn();
				const desc = sessionManager.switchToExistingSession(
					resolveSessionId(facade, command.sessionPath),
					command.reason,
					busy ? { preserveRunningTurn: true } : undefined,
				);
				if (foregroundSession) {
					foregroundSession = sessionManager.getSessionProjection(desc.session_id) ?? foregroundSession;
				}
				facade.runtime.refreshSystemPromptForCurrentSession();
				return success(id, "switch_session", { cancelled: false, sessionId: desc.session_id });
			}

			case "fork": {
				await waitForSessionStructureIdle();
				const event = facade.runtime.store.get(command.entryId);
				if (!event) {
					return error(id, "fork", `Event not found: ${command.entryId}`);
				}
				facade.runtime.fork(command.entryId);
				return success(id, "fork", {
					text:
						event.type === "USER_MESSAGE" ? extractMessageText((event.payload as { content?: unknown }).content) : "",
					cancelled: false,
				});
			}

			case "clone": {
				await waitForSessionStructureIdle();
				const leafId = getFacadeLeafEventId(facade);
				if (!leafId) {
					return error(id, "clone", "Cannot clone session: no current entry selected");
				}
				facade.runtime.fork(leafId);
				return success(id, "clone", { cancelled: false });
			}

			case "get_fork_messages":
				return success(id, "get_fork_messages", { messages: getFacadeForkMessages(facade, displayedSession()) });

			case "get_session_stats":
				return success(id, "get_session_stats", getFacadeSessionStats(displayedSession()));

			case "set_auto_compaction":
				facade.settingsManager.setCompactionEnabled(command.enabled);
				return success(id, "set_auto_compaction");

			case "get_commands": {
				// Same pool the TUI's `/` autocomplete draws from: extension
				// commands, prompt templates and (when enabled) skill commands.
				const commands: RpcSlashCommand[] =
					facade.extensionRunner?.getRegisteredCommands().map((command) => ({
						name: command.invocationName,
						description: command.description,
						source: "extension" as const,
						sourceInfo: command.sourceInfo,
					})) ?? [];
				for (const prompt of facade.resourceLoader?.getPrompts().prompts ?? []) {
					commands.push({
						name: prompt.name,
						description: prompt.description,
						source: "prompt",
						...(prompt.argumentHint && { argumentHint: prompt.argumentHint }),
						sourceInfo: prompt.sourceInfo,
					});
				}
				if (facade.settingsManager.getEnableSkillCommands()) {
					for (const skill of facade.resourceLoader?.getSkills().skills ?? []) {
						commands.push({
							name: `skill:${skill.name}`,
							description: skill.description,
							source: "skill",
							sourceInfo: skill.sourceInfo,
						});
					}
				}
				return success(id, "get_commands", { commands });
			}

			case "history_tree": {
				const sessionManager = facade.runtime.sessionManager;
				if (!sessionManager) {
					return error(id, "history_tree", "Projection session manager is not available");
				}
				const store = facade.runtime.store;
				switch (command.action) {
					case "list": {
						if (store.head_sequence !== historyTreeCacheSeq) {
							historyTreeCache.clear();
							historyTreeCacheSeq = store.head_sequence;
						}
						const runningIds = new Set(facade.runtime.getRunningSessionIds());
						const annotateStreaming = (list: ReturnType<typeof buildHistoryTreeNodes>) =>
							runningIds.size === 0
								? list
								: list.map((node) => (runningIds.has(node.session_id) ? { ...node, is_streaming: true } : node));
						const cacheKey = `${displayedSession().getDescriptor().session_id}:${command.query ?? ""}`;
						const cached = historyTreeCache.get(cacheKey);
						if (cached) {
							return success(id, "history_tree", { action: "list", nodes: annotateStreaming(cached) });
						}
						let nodes = buildHistoryTreeNodes(
							sessionManager.listSessions(),
							displayedSession().getDescriptor().session_id,
							store,
						);
						if (command.query) {
							const q = command.query.toLowerCase();
							nodes = nodes.filter(
								(n) =>
									n.name?.toLowerCase().includes(q) ||
									n.title?.toLowerCase().includes(q) ||
									n.snippet?.toLowerCase().includes(q) ||
									n.session_id.toLowerCase().includes(q),
							);
						}
						historyTreeCache.set(cacheKey, nodes);
						return success(id, "history_tree", { action: "list", nodes: annotateStreaming(nodes) });
					}
					case "view": {
						const projection = sessionManager.getSessionProjection(command.sessionId);
						if (!projection) {
							return success(id, "history_tree", { action: "view", view: null });
						}
						const descriptor = projection.getDescriptor();
						const previews = projection
							.buildContext()
							.messages.map((m) => formatMessagePreview(m))
							.filter((line): line is string => line !== undefined);
						const maxMessages = command.maxMessages ?? 40;
						return success(id, "history_tree", {
							action: "view",
							view: {
								session_id: descriptor.session_id,
								name: descriptor.name,
								messages: previews.slice(-maxMessages),
								message_count: previews.length,
							},
						});
					}
					case "switch": {
						const busy = hasActiveTurn();
						const desc = sessionManager.switchToExistingSession(
							command.sessionId,
							command.reason,
							busy ? { preserveRunningTurn: true } : undefined,
						);
						if (foregroundSession) {
							foregroundSession = sessionManager.getSessionProjection(desc.session_id) ?? foregroundSession;
						}
						facade.runtime.refreshSystemPromptForCurrentSession();
						return success(id, "history_tree", {
							action: "switch",
							session_id: desc.session_id,
						});
					}
					case "jump": {
						const busy = hasActiveTurn();
						const result = sessionManager.jumpToSession(
							command.sessionId,
							command.reason,
							busy ? { preserveRunningTurn: true } : undefined,
						);
						if (foregroundSession) {
							foregroundSession = sessionManager.getSessionProjection(result.descriptor.session_id) ?? foregroundSession;
						}
						facade.runtime.refreshSystemPromptForCurrentSession();
						return success(id, "history_tree", {
							action: "jump",
							session_id: result.descriptor.session_id,
							reopened: result.reopened,
						});
					}
					case "fork": {
						const busy = hasActiveTurn();
						const desc = sessionManager.forkFromSession(command.sessionId, {
							preserveHistory: false,
							...(busy ? { preserveRunningTurn: true } : {}),
						});
						if (foregroundSession) {
							foregroundSession = sessionManager.getSessionProjection(desc.session_id) ?? foregroundSession;
						}
						facade.runtime.refreshSystemPromptForCurrentSession();
						return success(id, "history_tree", { action: "fork", session_id: desc.session_id });
					}
					case "rename": {
						sessionManager.renameSession(command.sessionId, command.name);
						return success(id, "history_tree", { action: "rename", ok: true });
					}
					default: {
						const unknown = command as { action?: string };
						return error(id, "history_tree", `Unknown history_tree action: ${unknown.action}`);
					}
				}
			}

			case "get_events": {
				const store = facade.runtime.store;
				const eventTypes = command.eventTypes as EventType[] | undefined;
				const afterSequence = typeof command.afterSequence === "number" ? command.afterSequence : undefined;
				const events = (command.sessionScoped
					? getFacadeSessionEvents(facade, displayedSession(), eventTypes)
					: store.query({ types: eventTypes, after_sequence: afterSequence })
				).filter((e) => afterSequence === undefined || e.sequence > afterSequence);
				const limit = command.limit ?? 1000;
				const sliced = events.length > limit ? events.slice(-limit) : events;
				return success(id, "get_events", {
					events: sliced.map((e) => ({
						event_id: e.event_id,
						sequence: e.sequence,
						type: e.type,
						timestamp: e.timestamp,
						actor_id: e.actor_id,
						caused_by: e.caused_by,
						session_id: e.session_id,
						payload: e.payload,
					})),
				});
			}

			case "get_context_memories": {
				const descriptor = displayedSession().getDescriptor();
				const memoryStore = new PersonalMemoryStore();
				const memories = await memoryStore.list({
					sessionId: descriptor.session_id,
					workspaceId: descriptor.workspace_id,
				});
				return success(id, "get_context_memories", {
					memories: memories.map((memory) => ({
						id: memory.id,
						kind: memory.kind,
						text: memory.text,
						scope: memory.scope,
						...(memory.sourceEventId ? { sourceEventId: memory.sourceEventId } : {}),
						confidence: memory.confidence,
						createdAt: memory.createdAt,
						updatedAt: memory.updatedAt,
						...(memory.expiresAt !== undefined ? { expiresAt: memory.expiresAt } : {}),
					})),
				});
			}

			case "set_auto_retry":
				return success(id, "set_auto_retry");

			case "abort_retry":
				facade.abort();
				return success(id, "abort_retry");

			case "process": {
				if (!processes || !schedulerWorkspaceId) return error(id, "process", "Background tasks unavailable");
				if (!workspaceIdMatches(command.workspaceId, schedulerWorkspaceId)) return error(id, "process", "Workspace mismatch");
				if (command.request.op === "stop" && bash?.runId && command.request.id === bash.runId) {
					bash.controller.abort();
					return success(id, "process", { tasks: processes.list() });
				}
				return success(id, "process", await processes.handle(command.request));
			}

			case "bash": {
				if (bash) return error(id, "bash", "A shell command is already running");
				bash = { controller: new AbortController(), runId: command.runId };
				try {
					const observer = isMain && !processes
						? radar?.commandObserver(facade.runtime.cwd, displayedSession().getDescriptor().session_id, command.command)
						: undefined;
					const operations = processes?.foreground(command.command, "user", 10000, command.runId) ?? createLocalBashOperations();
					const result = await executeBashWithOperations(command.command, facade.runtime.cwd, operations, { signal: bash.controller.signal });
					if (!result.cancelled && result.exitCode === 0) observer?.(() => result.output);
					return success(id, "bash", result);
				} finally {
					bash = undefined;
				}
			}

			case "abort_bash":
				if (bash && (!command.runId || command.runId === bash.runId)) bash.controller.abort();
				return success(id, "abort_bash");

			// Desktop dictation: the webview records audio with MediaRecorder and
			// posts it here; we run the same voice pipeline the channel adapters
			// use so settings.json `voice` (groq / openai-compatible / cli) is
			// honored consistently. Device-local dictation bypasses this RPC.
			case "transcribe_audio": {
				const { createVoicePipeline } = await import("../channels/voice.js");
				const pipeline = createVoicePipeline(getAgentDir());
				if (!pipeline.enabled) {
					return error(
						id,
						"transcribe_audio",
						"voice transcription not configured (set voice.provider in settings.json)",
					);
				}
				const audio = Buffer.from(command.audioB64, "base64");
				if (audio.length === 0) return error(id, "transcribe_audio", "empty audio payload");
				if (audio.length > 25 * 1024 * 1024) return error(id, "transcribe_audio", "audio too large (>25MB)");
				try {
					const result = await pipeline.transcribe({
						audio,
						format: command.format || "webm",
						durationMs: command.durationMs,
					});
					if (!result?.text) return error(id, "transcribe_audio", "clip skipped (duration out of range)");
					return success(id, "transcribe_audio", { text: result.text, provider: result.provider });
				} catch (e) {
					return error(id, "transcribe_audio", e instanceof Error ? e.message : String(e));
				}
			}

			case "export_html": {
				const descriptor = displayedSession().getDescriptor();
				const sessionRef = makeSessionRef(descriptor.workspace_id, descriptor.session_id);
				const path = await exportFromFile(sessionRef, command.outputPath);
				return success(id, "export_html", { path });
			}

			case "set_steering_mode":
				return success(id, "set_steering_mode");

			case "set_follow_up_mode":
				return success(id, "set_follow_up_mode");
			case "approve":
			case "reject": {
				// Another desktop window or phone may have already responded.
				const runtime = facade.runtime;
				const session = runtime.store.get(command.intentEventId)?.session_id;
				if (!session || !runtime.pendingApprovalIds(session).includes(command.intentEventId)) {
					return error(id, command.type, "Approval is no longer pending");
				}
				if (command.type === "approve") runtime.approve(command.intentEventId);
				else runtime.reject(command.intentEventId);
				return success(id, command.type);
			}

			case "get_git_commit_co_author":
				return success(id, command.type, { enabled: facade.settingsManager.getGlobalGitCommitCoAuthor() });
			case "set_git_commit_co_author": {
				if (typeof command.enabled !== "boolean") return error(id, command.type, "Expected a boolean");
				const settings = facade.settingsManager;
				if (!await settings.setGitCommitCoAuthor(command.enabled)) return error(id, command.type, "Could not save Git attribution");
				return success(id, command.type, { enabled: settings.getGlobalGitCommitCoAuthor() });
			}
			case "set_safe_mode": {
				const enabled = !!command.enabled;
				facade.runtime.setSafeMode(enabled);
				facade.settingsManager.setSafeMode(enabled);
				return success(id, "set_safe_mode", { safeMode: facade.runtime.isSafeMode });
			}
			case "set_approval_policy": {
				const policy = (command as unknown as { policy: "auto" | "on" | "off" }).policy;
				const safeMode = policy === "on" ? true : policy === "off" ? false : undefined;
				facade.runtime.setSafeMode(safeMode);
				facade.settingsManager.setSafeMode(safeMode === undefined ? "auto" : safeMode);
				// "auto" is the two-state UI approval mode: reset gates to the
				// standard set (unknown + dangerous gated, all else auto-runs) so
				// behavior matches the label regardless of stale gate overrides.
				if (policy === "auto") {
					const gates = { writes: false, edits: false, shellModerate: false, unknown: true };
					facade.settingsManager.setApprovalGates(gates);
					facade.runtime.setApprovalGates(gates);
				}
				return success(id, "set_approval_policy", { approvalPolicy: policy });
			}
			case "get_approval_policy": {
				const raw = facade.settingsManager.getSafeModeSetting();
				const policy = raw === true ? ("on" as const) : raw === false ? ("off" as const) : ("auto" as const);
				return success(id, "get_approval_policy", { approvalPolicy: policy });
			}
			case "get_approval_gates": {
				return success(id, "get_approval_gates", { gates: facade.settingsManager.getApprovalSettings() });
			}
			case "set_approval_gates": {
				const gates = (
					command as unknown as {
						gates: { writes?: boolean; edits?: boolean; shellModerate?: boolean; unknown?: boolean };
					}
				).gates;
				facade.settingsManager.setApprovalGates(gates);
				facade.runtime.setApprovalGates(gates);
				return success(id, "set_approval_gates", { gates: facade.settingsManager.getApprovalSettings() });
			}
			case "get_scheduler_policy": {
				return success(id, "get_scheduler_policy", { policy: facade.settingsManager.getSchedulerPolicy() });
			}
			case "set_scheduler_policy": {
				const policy = (command as unknown as { policy: import("../protocol/index.js").SchedulerPolicy }).policy;
				facade.settingsManager.setSchedulerPolicy(policy);
				return success(id, "set_scheduler_policy", { policy: facade.settingsManager.getSchedulerPolicy() });
			}
			case "get_network": {
				return success(id, "get_network", { network: facade.settingsManager.getNetworkSettings() });
			}
			case "set_network": {
				const network = (command as unknown as { network: import("../protocol/index.js").NetworkSettings }).network;
				facade.settingsManager.setNetworkSettings(network ?? {});
				return success(id, "set_network", { network: facade.settingsManager.getNetworkSettings() });
			}
		case "new_session": {
			await refreshSkillsFromDisk(facade);
			const sessionManager = facade.runtime.sessionManager;
			const desc = facade.runtime.createSession();
			const sessionId = desc?.session_id ?? sessionManager?.getActiveSessionId() ?? "";
			if (foregroundSession && sessionId) {
				foregroundSession = sessionManager?.getSessionProjection(sessionId) ?? foregroundSession;
			}
			return success(id, "new_session", { sessionId });
		}

		case "get_skills": {
			// Same as new_session: the GUI skills panel reads from the loader, so
			// refresh from disk first to reflect newly installed skills.
			await refreshSkillsFromDisk(facade);
			const enableSkills = facade.settingsManager.getEnableSkillCommands();
			// Disabled skills are reported too (with enabled: false) so a UI can list
			// and re-enable them; callers that only want active skills filter on `enabled`.
			const skills = enableSkills ? buildSkillInfos(facade) : [];
			return success(id, "get_skills", { skills });
		}

		case "set_skill_enabled": {
			const loader = facade.resourceLoader;
			if (!loader?.setSkillEnabled) {
				return error(id, "set_skill_enabled", "This session cannot toggle skills.");
			}
			if (!loader.setSkillEnabled(command.skillName, command.enabled)) {
				return error(id, "set_skill_enabled", `Unknown skill: ${command.skillName}`);
			}
			// Rebuild tools + system prompt so the change applies to the next turn.
			// Sessions without an extension runner have no tool rebuild hook and
			// need a reload to pick the change up.
			facade.extensionRunner?.refreshTools();
			return success(id, "set_skill_enabled", {
				name: command.skillName,
				enabled: command.enabled,
				requiresReload: !facade.extensionRunner,
			});
		}

		case "delete_skill": {
			const loader = facade.resourceLoader;
			if (!loader?.deleteSkill) {
				return error(id, "delete_skill", "This session cannot delete skills.");
			}
			if (!loader.deleteSkill(command.skillName)) {
				return error(
					id,
					"delete_skill",
					`Cannot delete skill: ${command.skillName} (unknown, built-in, or package-provided)`,
				);
			}
			// Same as set_skill_enabled: rebuild tools so the next turn no longer
				// offers the deleted skill.
			facade.extensionRunner?.refreshTools();
			return success(id, "delete_skill", { name: command.skillName });
		}

		case "install_skill": {
			// Marketplace install: fetch the skill's directory from its GitHub
			// repo into ~/.agents/skills (the shared user skills dir), then
			// re-scan so this session and the skills panel see it without a restart.
			const skillsDir = facade.resourceLoader?.getUserSkillsDir?.();
			if (!skillsDir) {
				return error(id, "install_skill", "This session cannot install skills.");
			}
			try {
				const installed = await installSkillFromGitHub({
					source: command.source,
					slug: command.slug,
					skillsDir,
				});
				await refreshSkillsFromDisk(facade);
				return success(id, "install_skill", installed);
			} catch (e) {
				return error(id, "install_skill", e instanceof Error ? e.message : String(e));
			}
		}

		case "mcp_command": {
			const runner = facade.extensionRunner;
			const builtin = runner?.getAllRegisteredCliCommands().find((item) => item.name === "_agentcli");
				if (!runner || !builtin)
					return error(id, "mcp_command", "MCP extension is disabled. Enable it in Extensions first.");
			if (!Array.isArray(command.args) || command.args.some((arg) => typeof arg !== "string")) {
				return error(id, "mcp_command", "Expected an array of command arguments");
			}
			try {
					const result = await builtin.execute(
						crypto.randomUUID(),
						builtin.parseArguments!(command.args, undefined, {}),
						undefined,
						undefined,
						runner.createContext(),
					);
					const text = result.content
						.filter((item) => item.type === "text")
						.map((item) => item.text)
						.join("\n");
				return success(id, "mcp_command", { text });
			} catch (cause) {
				return error(id, "mcp_command", cause instanceof Error ? cause.message : String(cause));
			}
		}

		case "get_extensions": {
			const extensions = await buildExtensionInfos(facade);
			return success(id, "get_extensions", { extensions });
		}

		case "get_extension_menus": {
			// Serialize registered extension menus: value/visible callbacks are
			// evaluated here so the frontend gets plain data.
			const menus = (facade.extensionRunner?.getMenus() ?? []).map((menu) => {
				let data: Record<string, unknown> | undefined;
				try {
					data = typeof menu.data === "function" ? menu.data() : menu.data;
				} catch {
					data = undefined;
				}
				return {
				id: menu.id,
				label: menu.label,
				description: menu.description,
				data,
				items: menu.items
					.filter((item) => {
						try {
							return item.visible?.() !== false;
						} catch {
							return true;
						}
					})
					.map((item) => {
						let value: string | undefined;
						try {
							value = item.getValue?.();
						} catch {
							value = undefined;
						}
						return {
							id: item.id,
							label: item.label,
							description: item.description,
							value,
							command: item.command,
							uiCommand: item.uiCommand,
						};
					}),
				};
			});
			return success(id, "get_extension_menus", { menus });
		}

		case "get_themes": {
			const themes = buildThemeInfos(facade);
			return success(id, "get_themes", { themes });
		}

		case "set_extension_enabled": {
			// extensionId is a built-in id or an installed package's source.
			if (getBuiltinExtensionInfo(command.extensionId)) {
				facade.settingsManager.setBuiltinExtensionDisabled(command.extensionId, !command.enabled);
			} else if (!facade.resourceLoader?.setConfiguredPackageEnabled?.(command.extensionId, command.enabled)) {
				return error(
					id,
					"set_extension_enabled",
					`Not a built-in extension or installed plugin package: ${command.extensionId}`,
				);
			}
			// Toggling changes which extensions are loaded; that only takes full
			// effect after the session reloads its resources.
			return success(id, "set_extension_enabled", {
				id: command.extensionId,
				enabled: command.enabled,
				requiresReload: true,
			});
		}

		case "install_extension": {
			const result = await runExtensionLifecycle(facade, command.extensionId, "install");
			return success(id, "install_extension", {
				extensionId: command.extensionId,
				ok: result.ok,
				message: result.message,
				installed: result.installed,
			});
		}

		case "uninstall_extension": {
			const result = await runExtensionLifecycle(facade, command.extensionId, "uninstall");
			return success(id, "uninstall_extension", {
				extensionId: command.extensionId,
				ok: result.ok,
				message: result.message,
				installed: result.installed,
			});
		}

		case "install_package": {
			if (!facade.resourceLoader?.installConfiguredPackage) {
				return error(id, "install_package", "Package installation is not available in this mode");
			}
			await facade.resourceLoader.installConfiguredPackage(command.source);
			// Resources the package contributes (extensions, skills, ...) only
			// become active after the session reloads its resources.
			return success(id, "install_package", { source: command.source, installed: true, requiresReload: true });
		}

		case "remove_package": {
			const removed = await facade.resourceLoader?.removeConfiguredPackage?.(command.source);
			if (!removed) {
				return error(id, "remove_package", `Package not configured: ${command.source}`);
			}
			// Resources the package contributed (themes, skills, ...) stay loaded
			// until the session reloads its resources.
			return success(id, "remove_package", { source: command.source, removed: true, requiresReload: true });
		}

		case "get_extension_permissions": {
				return success(id, "get_extension_permissions", await getExtensionPermissions(facade, command.extensionId));
		}

		case "recheck_extension_permissions": {
			return success(
				id,
				"recheck_extension_permissions",
				await getExtensionPermissions(facade, command.extensionId, true),
			);
		}

		case "open_extension_permission_settings": {
				const result = await openExtensionPermissionSettings(facade, command.extensionId, command.permissionKind);
			return success(id, "open_extension_permission_settings", {
				extensionId: command.extensionId,
				ok: result.ok,
				message: result.message,
			});
		}

		case "reload_providers": {
			// Credentials may be written to auth.json out-of-band (e.g. by the
			// desktop Tauri bridge). Reload the in-memory cache so model auth
			// resolution picks up the latest keys instead of a stale cache or an
			// env-var fallback. Also refresh the model registry so hasAuth flags
			// and any provider baseUrl overrides are recomputed.
			const registry = facade.modelRegistry;
			if (registry?.authStorage) {
				registry.authStorage.reload();
				registry.refresh();
				inference.checkSources();
			}
			// If the facade's current model no longer resolves — either the
			// placeholder (provider="none", set at startup when no API key was
			// configured) or a model whose provider was removed/reconfigured in
			// models.json while the agent kept running — try to resolve a real
			// model now that credentials have been reloaded. This is critical
			// for gateway mode where restart_sidecar can't respawn the agent
			// process — without this, get_state keeps returning model=undefined
			// and the GUI bounces the user back to the setup page forever.
			recoverUnresolvedFacadeModel(facade, options);
			return success(id, "reload_providers", {
				providers: registry?.authStorage?.list() ?? [],
			});
		}

			case "radar": {
				if (!radar) return error(id, "radar", "Event watches require a local SQLite workspace");
				if (!workspaceIdMatches(command.workspaceId, descriptor.workspace_id)) return error(id, "radar", "Workspace mismatch");
				if (command.request.op === "suggest") return success(id, "radar", await radarSuggestions(facade.runtime.cwd));
				return success(id, "radar", await radar.handle(command.request, displayedSession().getDescriptor().session_id));
			}
			case "schedule_list": {
				return success(id, "schedule_list", { tasks: scheduler.list() });
			}

			case "schedule_create": {
				const t = command.task;
				// The scope on the wire wins, but we validate it matches the engine.
				if (t.scope !== schedulerScope) {
					return error(id, "schedule_create", `Scope mismatch: sidecar is ${schedulerScope}, task is ${t.scope}`);
				}
				if (t.scope === "workspace") {
					if (!workspaceIdMatches(t.workspaceId, schedulerWorkspaceId)) {
						return error(
							id,
							"schedule_create",
							`Workspace mismatch: sidecar is ${schedulerWorkspaceId}, task is ${t.workspaceId}`,
						);
					}
				}
				const policy = facade.settingsManager.getSchedulerPolicy();
				const r = scheduler.create({
					name: t.name,
					prompt: t.prompt,
					schedule: t.schedule,
					enabled: t.enabled,
					createdBy: t.createdBy ?? "user",
					sourceText: t.sourceText,
					startAt: t.startAt,
					endAt: t.endAt,
					sessionTarget: fillPinnedSessionTarget(t.sessionTarget ?? policy.defaultSessionTarget, () =>
						displayedSession().getDescriptor().session_id,
					),
					concurrencyPolicy: t.concurrencyPolicy ?? policy.concurrency,
					timeoutMinutes: t.timeoutMinutes ?? policy.timeoutMinutes,
				});
				if (!r.ok) return error(id, "schedule_create", r.error);
				return success(id, "schedule_create", { task: r.task });
			}

			case "schedule_update": {
				if (command.scope !== schedulerScope) {
					return error(id, "schedule_update", `Scope mismatch`);
				}
				if (command.scope === "workspace") {
					if (!workspaceIdMatches(command.workspaceId, schedulerWorkspaceId)) {
						return error(id, "schedule_update", `Workspace mismatch`);
					}
				}
				const r = scheduler.update(
					command.taskId,
					fillPinnedSessionTargetPatch(command.patch, () => displayedSession().getDescriptor().session_id),
				);
				if (!r.ok) return error(id, "schedule_update", r.error);
				return success(id, "schedule_update", { task: r.task });
			}

			case "schedule_delete": {
				if (command.scope !== schedulerScope) {
					return error(id, "schedule_delete", `Scope mismatch`);
				}
				if (command.scope === "workspace") {
					if (!workspaceIdMatches(command.workspaceId, schedulerWorkspaceId)) {
						return error(id, "schedule_delete", `Workspace mismatch`);
					}
				}
				const r = scheduler.delete(command.taskId);
				if (!r.ok) return error(id, "schedule_delete", r.error);
				return success(id, "schedule_delete", { ok: true, taskId: command.taskId });
			}

			case "schedule_run_now": {
				if (command.scope !== schedulerScope) {
					return error(id, "schedule_run_now", `Scope mismatch`);
				}
				if (command.scope === "workspace") {
					if (!workspaceIdMatches(command.workspaceId, schedulerWorkspaceId)) {
						return error(id, "schedule_run_now", `Workspace mismatch`);
					}
				}
				const r = await scheduler.runNow(command.taskId);
				if (!r.ok) return error(id, "schedule_run_now", r.error);
				return success(id, "schedule_run_now", { fired: true, taskId: r.taskId, at: r.at });
			}

			case "schedule_reload": {
				const reloaded = scheduler.reload();
				return success(id, "schedule_reload", { reloaded });
			}

			case "doctor_scan": {
				const { scanPizzaHome } = await import("../../src/core/doctor.js");
				const report = scanPizzaHome();
				const byCat = new Map<string, { count: number; bytes: number; cleanable: boolean; note: string; samples: string[] }>();
				for (const f of report.findings) {
					const agg = byCat.get(f.category) ?? { count: 0, bytes: 0, cleanable: f.cleanable, note: f.note, samples: [] };
					agg.count += 1;
					agg.bytes += f.bytes;
					if (agg.samples.length < 5) agg.samples.push(f.path);
					byCat.set(f.category, agg);
				}
				return success(id, "doctor_scan", {
					pizzaHome: report.pizzaHome,
					categories: Array.from(byCat.entries()).map(([category, agg]) => ({ category, ...agg })),
					totalBytes: report.totalBytes,
					cleanableBytes: report.cleanableBytes,
				});
			}

			case "doctor_clean": {
				const { scanPizzaHome, cleanFindings } = await import("../../src/core/doctor.js");
				const report = scanPizzaHome();
				const { removed } = cleanFindings(report);
				return success(id, "doctor_clean", { removed: removed.length });
			}

			case "schedule_history": {
				if (command.scope !== schedulerScope) {
					return error(id, "schedule_history", `Scope mismatch`);
				}
				if (command.scope === "workspace") {
					if (!workspaceIdMatches(command.workspaceId, schedulerWorkspaceId)) {
						return error(id, "schedule_history", `Workspace mismatch`);
					}
				}
				const runs = scheduler.history(command.taskId, command.limit ?? 50);
				return success(id, "schedule_history", { runs });
			}

			case "browser_get_state": {
				const session = displayedSession().getDescriptor().session_id;
				const supported = process.platform === "darwin" || process.platform === "linux" || process.platform === "win32";
				const backend = chromeFor(session);
				return success(id, "browser_get_state", {
					session, supported,
					state: backend?.state() ?? "disconnected",
					permissionDenied: (backend as { filePermissionDenied?: boolean } | undefined)?.filePermissionDenied === true,
				});
			}
			case "browser_connect": {
				const session = displayedSession().getDescriptor().session_id;
				if (command.session !== session) return error(id, command.type, "Session changed");
				if (facade.settingsManager.getDisabledBuiltinExtensions().has("agent-browser")) {
					return error(id, command.type, "Enable Chrome browser control in Extensions first");
				}
				await startPairing(session);
				return success(id, command.type);
			}
			case "browser_emergency_stop": {
				stopChrome();
				return success(id, command.type);
			}

			default: {
				const unknownCommand = command as { type: string };
				return error(id, unknownCommand.type, `Unknown command: ${unknownCommand.type}`);
			}
		}
	};

	const handleInputLine = async (line: string) => {
		let parsed: unknown;
		try {
			parsed = JSON.parse(line);
		} catch (parseError: unknown) {
			output(
				error(
					undefined,
					"parse",
					`Failed to parse command: ${parseError instanceof Error ? parseError.message : String(parseError)}`,
				),
			);
			return;
		}

		if (
			typeof parsed === "object" &&
			parsed !== null &&
			"type" in parsed &&
			parsed.type === "extension_ui_response"
		) {
			resolveExtensionUiResponse(parsed as RpcExtensionUIResponse);
			return;
		}

		const command = parsed as RpcCommand;
		try {
			const response = await handleCommand(command);
			if (response) {
				output(response);
			}
		} catch (commandError: unknown) {
			output(
				error(
					command.id,
					command.type,
					commandError instanceof Error ? commandError.message : String(commandError),
				),
			);
		}
	};

	// Resume durable answers after restart, after a busy turn, or when their chat becomes active.
	const interactionStore = facade.extensionRunner?.createContext().sessionManager.eventStore;
	interactionDelivery = interactionStore
		? new InteractionDelivery(interactionStore, facade, cause => output({
			type: "extension_ui_request", id: crypto.randomUUID(), method: "notify",
			message: String(cause), notifyType: "error",
		}))
		: undefined;
	interactionDelivery?.resume();
	let lastPending = "[]";
	const unsubscribeEvents = facade.subscribe((event) => {
		output(event);
		mobile?.changed();
		if ((mobile || process.env.PIZZA_GATEWAY_SOCKET) &&
			["INTENT_TOOL_CALL", "USER_APPROVAL", "USER_REJECTION", "TOOL_EXECUTION_END", "AGENT_TURN_COMPLETED"].includes(event.type)) {
			// Let the reactor finish registering/clearing its live waiter first.
			setImmediate(() => {
				if (rpcDisposed) return;
				const items = facade.runtime.getRunningSessionIds().flatMap(sessionId =>
					facade.runtime.pendingApprovalIds(sessionId).map(intentId => ({ sessionId, intentId })));
				const key = JSON.stringify(items);
				if (lastPending === key) return;
				lastPending = key;
				mobile?.pending("main", items);
				if (process.env.PIZZA_GATEWAY_SOCKET) output({ type: "mobile_pending", payload: { active: items.length, items } });
			});
		}
	});
	const unsubscribePet = petService.subscribe((snapshot) => output({ type: "pet_state", ...snapshot }));
	unsubscribe = () => { mobile?.close(); unsubscribeEvents(); unsubscribePet(); };
	registerSignalHandlers();

	const onInputEnd = () => {
		void shutdown();
	};
	process.stdin.on("end", onInputEnd);
	detachInput = (() => {
		const detachJsonl = attachJsonlLineReader(process.stdin, (line) => {
			void handleInputLine(line);
		});
		return () => {
			detachJsonl();
			process.stdin.off("end", onInputEnd);
		};
	})();
	facade.addDisposer(disposeRpc);

	// Warm the login-shell PATH lazily after startup so the first shell command
	// doesn't wait on interactive rc files, without stalling initial boot.
	if (process.env.PIZZA_LOGIN_SHELL_PATH === undefined) {
		const warmPathTimer = setTimeout(() => {
			void import("../../src/utils/login-shell-path.js")
				.then(({ prefetchLoginShellPath }) => prefetchLoginShellPath())
				.catch(() => {});
		}, 1500);
		warmPathTimer.unref?.();
	}

	return new Promise(() => {});
}

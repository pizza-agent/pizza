/**
 * SessionFacade
 *
 * Lightweight event-sourced session entry point for modes and extensions.
 * It owns no transcript state; conversation data is read from EventStore
 * projections through EventSourcedRuntime.
 */

import { readFileSync } from "node:fs";
import type { Model } from "@earendil-works/pi-ai/compat";
import type { EventBase, ImageContent, FileAttachment } from "../event-store/types.js";
import type { SubscribeOptions } from "../event-store/store.js";
import type { ExtensionRunner, ResolvedCommand, InputSource } from "../extensions/index.js";
import { expandPromptTemplate } from "../context/prompt-templates.js";
import { stripFrontmatter } from "../../utils/frontmatter.js";
import type { ModelRegistry } from "../models/model-registry.js";
import type { ResourceLoader } from "../config/resource-loader.js";
import type { SessionProjection } from "../projection/session-projection.js";
import type { SettingsManager } from "../config/settings-manager.js";
import { isPersistableThinkingLevel } from "../config/settings-manager.js";
import type { ModelConfig, ToolDefinition } from "../runtime/llm-types.js";
import type { RuntimeCompactOptions } from "../runtime/runtime.js";
import { EventSourcedRuntime } from "../runtime/runtime.js";
import type { MainDreaming } from "../scheduler/dreaming.js";
import { interactionOrigin } from "../interaction/initiative.js";

export interface MainAgentRoots { mainDir: string; memoryDir: string }

/** Metadata supplied by trusted callers, outside model-generated tool arguments. */
export interface SessionPromptOptions {
	source?: InputSource;
	/** Refuse delivery when the active conversation changes across an await. */
	threadId?: string;
	/** The caller has an explicit request for a form; ordinary prompts remain rate-limited. */
	userRequestedForm?: boolean;
}

export interface SessionFacadeConfig {
	mainAgent?: MainAgentRoots;
	dreaming?: MainDreaming;
	runtime: EventSourcedRuntime;
	settingsManager: SettingsManager;
	extensionRunner?: ExtensionRunner;
	modelRegistry?: ModelRegistry;
	resourceLoader?: ResourceLoader;
	/** Full tool definitions (with renderers) currently available, e.g. the cli tool. */
	getToolDefinitions?: () => import("../extensions/types.js").ToolDefinition<any, any>[];
	disposers?: Array<() => void>;
}

export type SessionFacadeEventListener = (event: EventBase) => void;

/** Render queued content (string or content blocks) as display text. */
function queuedContentToText(content: string | unknown[]): string {
	if (typeof content === "string") return content;
	return content
		.map((block) => {
			if (block && typeof block === "object" && "text" in block && typeof (block as { text: unknown }).text === "string") {
				return (block as { text: string }).text;
			}
			return "";
		})
		.filter(Boolean)
		.join("\n");
}


export class SessionFacade {
	readonly mainAgent: MainAgentRoots | undefined;
	readonly dreaming?: MainDreaming;
	readonly runtime: EventSourcedRuntime;
	readonly settingsManager: SettingsManager;
	readonly extensionRunner: ExtensionRunner | undefined;
	readonly modelRegistry: ModelRegistry | undefined;
	readonly resourceLoader: ResourceLoader | undefined;
	private disposers: Array<() => void>;
	private readonly getToolDefinitions: () => import("../extensions/types.js").ToolDefinition<any, any>[];
	private disposed = false;
	private disposeAsyncPromise: Promise<void> | undefined;

	constructor(config: SessionFacadeConfig) {
		this.mainAgent = config.mainAgent;
		this.dreaming = config.dreaming;
		this.runtime = config.runtime;
		this.settingsManager = config.settingsManager;
		this.extensionRunner = config.extensionRunner;
		this.modelRegistry = config.modelRegistry;
		this.resourceLoader = config.resourceLoader;
		this.getToolDefinitions = config.getToolDefinitions ?? (() => []);
		this.disposers = config.disposers ?? [];
	}

	/** Full definition (with TUI renderers) of an available tool, e.g. "cli". */
	getToolDefinition(name: string): import("../extensions/types.js").ToolDefinition<any, any> | undefined {
		return this.getToolDefinitions().find((definition) => definition.name === name);
	}

	subscribe(listener: SessionFacadeEventListener, options?: SubscribeOptions): () => void {
		return this.runtime.subscribe(listener, options);
	}

	/**
	 * `/<name> [args]` interception — the pre-event-sourced AgentSession ran
	 * this inside prompt()/steer()/followUp() and it was dropped in the
	 * refactor, so `/desktop install`-style extension commands reached the
	 * model as plain text. Order matches the original:
	 *   1. extension commands execute in-process (no LLM turn)
	 *   2. the `input` extension event may transform or swallow the input
	 *   3. `/skill:<name>` and prompt templates expand to their file content
	 */
	async prompt(
		text: string,
		images?: ImageContent[],
		files?: FileAttachment[],
		options?: SessionPromptOptions,
	): Promise<void> {
		if (options?.threadId && this.runtime.getProjection().getDescriptor().thread_id !== options.threadId) {
			throw Error("Interaction target thread is not active");
		}
		if (await this.executeExtensionCommand(text)) return;

		let currentText = text;
		let currentImages = images;
		const runner = this.extensionRunner;
		if (runner?.hasHandlers("input")) {
			// The event-store and pi-ai ImageContent types describe the same
			// blocks but differ in the mime field name — cast at the boundary.
			const inputResult = await runner.emitInput(
				currentText,
				currentImages as unknown as import("@earendil-works/pi-ai/compat").ImageContent[] | undefined,
				options?.source ?? "interactive",
			);
			if (inputResult.action === "handled") return;
			if (inputResult.action === "transform") {
				currentText = inputResult.text;
				currentImages = (inputResult.images ?? currentImages) as unknown as ImageContent[] | undefined;
			}
		}

		const origin = this.mainAgent ? interactionOrigin(text, options?.source, options?.userRequestedForm) : undefined;
		return this.runtime.prompt(this.expandSlashText(currentText), currentImages, files, options?.threadId, origin);
	}

	steer(text: string, images?: ImageContent[], files?: FileAttachment[], threadId?: string): void {
		// Extension commands cannot be queued behind a running turn — execute
		// them immediately instead of steering the raw "/name" text into it.
		if (this.resolveExtensionCommand(text)) {
			void this.executeExtensionCommand(text);
			return;
		}
		this.runtime.steer(this.expandSlashText(text), images, files, this.mainAgent ? interactionOrigin(text) : undefined, threadId);
	}

	followUp(text: string, images?: ImageContent[], files?: FileAttachment[], threadId?: string): void {
		if (this.resolveExtensionCommand(text)) {
			void this.executeExtensionCommand(text);
			return;
		}
		this.runtime.followUp(this.expandSlashText(text), images, files, this.mainAgent ? interactionOrigin(text) : undefined, threadId);
	}

	/** Resolve `/name` (first token) to a registered extension command. */
	private resolveExtensionCommand(text: string): ResolvedCommand | undefined {
		const runner = this.extensionRunner;
		if (!runner || !text.startsWith("/")) return undefined;
		const spaceIndex = text.indexOf(" ");
		const commandName = spaceIndex === -1 ? text.slice(1) : text.slice(1, spaceIndex);
		return runner.getCommand(commandName);
	}

	/** Execute an extension command in-process. True when the input matched one. */
	private async executeExtensionCommand(text: string): Promise<boolean> {
		const command = this.resolveExtensionCommand(text);
		const runner = this.extensionRunner;
		if (!command || !runner) return false;
		const spaceIndex = text.indexOf(" ");
		const args = spaceIndex === -1 ? "" : text.slice(spaceIndex + 1);
		try {
			await command.handler(args, runner.createCommandContext());
		} catch (error) {
			runner.emitError({
				extensionPath: `command:${command.name}`,
				event: "command",
				error: error instanceof Error ? error.message : String(error),
			});
		}
		return true;
	}

	/** Expand `/skill:<name>` into its `<skill>` block; pass through when unknown. */
	private expandSkillCommand(text: string): string {
		if (!text.startsWith("/skill:")) return text;
		const loader = this.resourceLoader;
		if (!loader) return text;
		const spaceIndex = text.indexOf(" ");
		const skillName = spaceIndex === -1 ? text.slice(7) : text.slice(7, spaceIndex);
		const args = spaceIndex === -1 ? "" : text.slice(spaceIndex + 1).trim();
		const skill = loader.getSkills().skills.find((s) => s.name === skillName);
		if (!skill) return text;
		try {
			const body = stripFrontmatter(readFileSync(skill.filePath, "utf-8")).trim();
			const block = `<skill name="${skill.name}" location="${skill.filePath}">\nReferences are relative to ${skill.baseDir}.\n\n${body}\n</skill>`;
			return args ? `${block}\n\n${args}` : block;
		} catch (error) {
			this.extensionRunner?.emitError({
				extensionPath: skill.filePath,
				event: "skill_expansion",
				error: error instanceof Error ? error.message : String(error),
			});
			return text;
		}
	}

	/** Expand `/skill:` commands and `/name` prompt templates in user input. */
	private expandSlashText(text: string): string {
		if (!text.startsWith("/")) return text;
		let expanded = this.expandSkillCommand(text);
		const templates = this.resourceLoader?.getPrompts().prompts;
		if (templates && templates.length > 0) {
			expanded = expandPromptTemplate(expanded, [...templates]);
		}
		return expanded;
	}

	/** Queued steer/follow-up texts (for pending-message display). Empty when idle. */
	getQueuedMessages(threadId?: string): { steering: string[]; followUp: string[] } {
		const entries = this.runtime.getPendingFollowUps(threadId);
		return {
			steering: entries.filter((e) => e.kind === "steer").map((e) => queuedContentToText(e.content)),
			followUp: entries.filter((e) => e.kind === "followUp").map((e) => queuedContentToText(e.content)),
		};
	}

	/**
	 * Queued entries WITH their source event ids — the id is the handle for
	 * per-item cancellation (GUI pending strip). Entries queued without a
	 * source event (rare: legacy replay) have no id and cannot be cancelled
	 * individually.
	 */
	getQueuedEntries(threadId?: string): Array<{ kind: "steer" | "followUp"; text: string; sourceEventId?: string }> {
		return this.runtime.getPendingFollowUps(threadId).map((e) => ({
			kind: e.kind,
			text: queuedContentToText(e.content),
			sourceEventId: e.sourceEventId,
		}));
	}

	/** Cancel ONE queued entry by source event id. True when removed. */
	cancelQueuedMessage(sourceEventId: string, threadId?: string): boolean {
		return this.runtime.cancelQueuedFollowUp(sourceEventId, threadId);
	}

	/**
	 * Promote ONE queued entry to a steer: interrupt the running turn and
	 * deliver it now instead of waiting for the turn to finish. True when the
	 * entry was found and injected.
	 */
	steerQueuedMessage(sourceEventId: string, threadId?: string): boolean {
		return this.runtime.steerQueuedFollowUp(sourceEventId, threadId);
	}

	/** Clear the runtime's pending queue; returns the cleared texts by kind. */
	clearQueuedMessages(threadId?: string): { steering: string[]; followUp: string[] } {
		const cleared = this.runtime.clearQueuedFollowUps(threadId);
		return {
			steering: cleared.steering.map((e) => queuedContentToText(e.content)),
			followUp: cleared.followUp.map((e) => queuedContentToText(e.content)),
		};
	}

	abort(threadId?: string): void {
		this.runtime.abort(threadId);
	}

	abortAll(): void {
		this.runtime.abortAll();
	}

	compact(options?: RuntimeCompactOptions): void {
		this.runtime.compact(options);
	}

	waitForIdle(): Promise<void> {
		return this.runtime.waitForIdle();
	}

	get isRunning(): boolean {
		return this.runtime.isRunning;
	}

	get signal(): AbortSignal | undefined {
		return this.runtime.signal;
	}

	getProjection(): SessionProjection {
		return this.runtime.getProjection();
	}

	get model(): ModelConfig {
		return this.runtime.getModel();
	}

	set model(model: ModelConfig) {
		this.setModel(model);
	}

	setModel(model: ModelConfig | Model<any>, thinkingLevel?: string): void {
		const modelId = "model_id" in model ? model.model_id : model.id;
		// Pass the new window so the runtime can re-pin its context budget —
		// registry lookup covers callers that hand us a bare ModelConfig.
		const contextWindow =
			"contextWindow" in model && typeof model.contextWindow === "number" && model.contextWindow > 0
				? model.contextWindow
				: this.modelRegistry?.find(model.provider, modelId)?.contextWindow;
		this.runtime.setModel(model.provider, modelId, contextWindow);
		this.persistModel(model.provider, modelId);

		const nextThinkingLevel = thinkingLevel ?? ("thinking_level" in model ? model.thinking_level : undefined);
		if (nextThinkingLevel !== undefined) {
			this.runtime.setThinkingLevel(nextThinkingLevel);
			this.persistThinkingLevel(nextThinkingLevel);
		}
	}

	get thinkingLevel(): string | undefined {
		return this.runtime.getThinkingLevel();
	}

	set thinkingLevel(level: string | undefined) {
		if (level !== undefined) {
			this.runtime.setThinkingLevel(level);
			this.persistThinkingLevel(level);
		}
	}

	/**
	 * Persist the user's model choice as the global default so the next sidecar
	 * launch picks it up. Best-effort: a settings-write error is warned but never
	 * thrown, because the in-memory state has already been updated by
	 * `runtime.setModel` above and we don't want to break the current turn over
	 * a disk-side failure.
	 */
	private persistModel(provider: string, modelId: string): void {
		try {
			this.settingsManager.setDefaultModelAndProvider(provider, modelId);
		} catch (e) {
			console.warn(
				`[pizza] failed to persist model preference (${provider}/${modelId}): ${
					e instanceof Error ? e.message : String(e)
				}`,
			);
		}
	}

	/**
	 * Persist the user's thinking-level choice as the global default. Same
	 * best-effort semantics as {@link persistModel}. The `as never` cast avoids
	 * pulling the ThinkingLevel union into this file just for the setter type.
	 */
	private persistThinkingLevel(level: string): void {
		try {
			this.settingsManager.setDefaultThinkingLevel(level as never);
		} catch (e) {
			console.warn(
				`[pizza] failed to persist thinking-level preference (${level}): ${
					e instanceof Error ? e.message : String(e)
				}`,
			);
		}
	}

	get tools(): ToolDefinition[] {
		return this.runtime.getTools();
	}

	set tools(tools: ToolDefinition[]) {
		this.runtime.setTools(tools);
	}

	get systemPrompt(): string {
		return this.runtime.getSystemPrompt();
	}

	set systemPrompt(prompt: string) {
		this.runtime.setSystemPrompt(prompt);
	}

	disposeAsync(): Promise<void> {
		// Idempotent: several shutdown paths (print mode, main's finally,
		// signal handlers) may each call this; session_shutdown must fire once.
		this.disposeAsyncPromise ??= this._disposeAsync();
		return this.disposeAsyncPromise;
	}

	private async _disposeAsync(): Promise<void> {
		// Emit session_shutdown so extensions can release external resources
		// (MCP child processes, sockets, helper sessions). Without this they
		// leak and keep the event loop — and the process — alive past
		// one-shot commands like `pizza -p`.
		let emitShutdown: Promise<void> | undefined;
		try {
			const runner = this.extensionRunner;
			if (runner?.hasHandlers("session_shutdown")) {
				emitShutdown = Promise.resolve(runner.emit({ type: "session_shutdown", reason: "quit" })).catch(
					() => {},
				);
			}
		} catch {
			// Shutdown-time handler failures must not block disposal.
		}
		this.dispose();
		// Extension cleanup (e.g. MCP server close) runs concurrently with
		// the runtime teardown instead of serially, and the whole phase is
		// bounded so a wedged handler cannot stall process exit.
		// The bound timer is cleared once teardown settles — a pending timer
		// would otherwise hold the event loop open for the full bound.
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			await Promise.race([
				Promise.all([emitShutdown ?? Promise.resolve(), this.runtime.disposeAsync()]),
				new Promise<void>((resolve) => {
					timer = setTimeout(resolve, 5000);
				}),
			]);
		} finally {
			clearTimeout(timer);
		}
	}

	/** Register resources created after the facade (RPC delivery, transports, etc.). */
	addDisposer(dispose: () => void): void {
		if (this.disposed) dispose();
		else this.disposers.push(dispose);
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		this.dreaming?.dispose();
		// A throwing disposer must not skip the remaining cleanups — the
		// runtime.dispose() at the end is what actually closes the event
		// store, and skipping it leaks the SQLite handle.
		for (const dispose of this.disposers.splice(0)) {
			try {
				dispose();
			} catch (e) {
				console.warn(`[pizza] session dispose hook failed: ${e instanceof Error ? e.message : String(e)}`);
			}
		}
		this.runtime.dispose();
	}
}
/**
 * Event-Sourced Runtime
 *
 * Top-level runtime that assembles EventStore + SessionManager + Reactor.
 * Provides unified interface for UI layers.
 */

import { compactWithDeadline } from "./compaction-deadline.js";

import type { AgentMessage } from "../agent/types.js";
import type { InteractionOrigin } from "../event-store/events.js";
import type { EventBase, ImageContent, FileAttachment } from "../event-store/types.js";
import type { EventStore, SubscribeOptions } from "../event-store/store.js";
import type { SessionDescriptor } from "../projection/types.js";
import type { ToolRegistry, ApprovalHandler, ResolvedToolCall } from "../intent/types.js";
import type { LLMClient, ModelConfig, ToolDefinition } from "./llm-types.js";
import { SqliteEventStore } from "../event-store/sqlite-store.js";
import { SessionScopedStore } from "../event-store/session-scoped-store.js";
import { SessionStore, isSessionStore } from "../event-store/session-store.js";
import { deriveWorkspaceId, getEventDatabasePath } from "../event-store/workspace.js";
import { SessionManager } from "../projection/session-manager.js";
import { SessionProjection } from "../projection/session-projection.js";
import { TimelineProjection, type TimelineQueryOptions } from "../projection/timeline-projection.js";
import { IntentClassifier, needsRuntimeApproval, type ClassifierConfig } from "../intent/classifier.js";
import { Reactor } from "./reactor.js";
import { generateRunId, TurnState } from "./turn-state.js";
import type { CheckpointRef, RuntimeAdapter, RuntimeStatus } from "./types.js";
import { LocalRuntimeAdapter } from "./local-runtime.js";
import { CompactionEngine, type CompactionEngineSettings } from "../compaction/compaction-engine.js";
import { getAgentDir } from "../../config.js";
import { parseSessionRef } from "../session/session-ref.js";

// ============================================================================
// Runtime Configuration
// ============================================================================

export interface EventSourcedRuntimeConfig {
	/** Working directory (used to derive workspace_id) */
	cwd: string;
	/** Agent directory for storage */
	agentDir?: string;
	/** SQLite database path for events (overrides default) */
	storagePath?: string;
	/** Pre-configured EventStore (optional, will create if not provided) */
	store?: EventStore;
	/** Close the configured store when this runtime is disposed. */
	ownsStore?: boolean;
	/** Session ID for event isolation. When set, every appended event carries the current session id. */
	sessionId?: string | (() => string | undefined);
	/** Pre-configured SessionManager (optional, will create if not provided) */
	sessionManager?: SessionManager;
	/** Classifier configuration */
	classifierConfig?: ClassifierConfig;
	/** Tool registry */
	toolRegistry: ToolRegistry;
	/** Runtime adapter for deterministic tool execution and checkpoints */
	runtimeAdapter?: RuntimeAdapter;
	/** Approval handler for UI */
	approvalHandler?: ApprovalHandler;
	/** Authoritative pre-execution tool gate; see ReactorConfig.beforeToolCall. */
	beforeToolCall?: import("./reactor.js").ToolCallGate;
	/** LLM client */
	llmClient: LLMClient;
	/** System prompt */
	systemPrompt: string;
	/** Model configuration */
	model: ModelConfig;
	/** Tools available to the agent */
	tools: ToolDefinition[];
	/** Context token budget */
	contextBudget?: number;
	/** Retry policy (default: DefaultRetryPolicy). */
	retryPolicy?: import("./policies.js").RetryPolicy;
	/** Whether assistant messages that complete with stop_reason=error should be retried by the reactor. */
	retryAssistantErrorCompletions?: boolean;
	/** Compaction policy (default: NoopCompactionPolicy). */
	compactionPolicy?: import("./policies.js").CompactionPolicy;
	/** Settings for the default event-sourced compaction engine. Ignored when compactionPolicy is provided. */
	compactionEngineSettings?: CompactionEngineSettings;
	/**
	 * Optional callback to rebuild the system prompt when the active session
	 * changes (split/fork/jump). Returns the updated system prompt string.
	 */
	refreshSystemPrompt?: () => string;
	/**
	 * Run at the start of each user-prompt turn (before the first LLM round).
	 * Extension host: fire before_agent_start hooks here so system-prompt
	 * injections apply to the turn. Forwarded to the reactor.
	 */
	beforeAgentStart?: (payload: {
		prompt: string;
		images?: unknown[];
	}) => Promise<{ systemPrompt?: string } | undefined>;
	/** Forwarded to ReactorConfig.streamingToolExecution (default: true). */
	streamingToolExecution?: boolean;
}

export interface RuntimeCompactOptions {
	reason?: "manual" | "threshold" | "overflow";
	token_count?: number;
}

// ============================================================================
// Event-Sourced Runtime
// ============================================================================

/**
 * EventSourcedRuntime - the primary LLM execution engine.
 *
 * Assembles EventStore + SessionManager + Reactor.
 * Provides unified interface for UI layers.
 */
interface ActiveTurn {
	sessionId: string;
	reactor: Reactor;
	turnState: TurnState;
	subscription?: () => void;
	resolveSettled?: () => void;
}

export class EventSourcedRuntime {
	readonly store: EventStore;
	readonly sessionManager: SessionManager | undefined;
	readonly runtimeAdapter: RuntimeAdapter;
	readonly classifier: IntentClassifier;
	private config: EventSourcedRuntimeConfig;
	private readonly ownsStore: boolean;
	/**
	 * Largest provider-observed prompt size for the CURRENT model (input +
	 * cache_read + cache_write — tokens actually present in the context).
	 * This is hard evidence of the model’s real serving capacity. When the
	 * catalog contextWindow is understated (e.g. swe-2 catalog reported 262k
	 * while the endpoint serves 440k+), this floor prevents both truncation
	 * and the compaction threshold from acting on the wrong number. Reset on
	 * model change because capacity evidence is per-model.
	 */
	private observedContextMax = 0;
	/** Snapshot of the declared context window taken at construction — the
	 * pristine basis for the compaction threshold. config.contextBudget is
	 * deliberately mutable (the observed-capacity callback widens it so
	 * truncation never chops context the provider already accepted), so it
	 * cannot serve as the declared term anymore. */
	private declaredContextBudget: number;
	getRadarLog(): import("../radar/engine.js").RadarLog | undefined {
		const store = this.rawStore;
		if (!(store instanceof SqliteEventStore)) return undefined;
		return {
			read: after_sequence => store.query({ types: ["RADAR_CHANGED"], after_sequence }),
			append: (payload, sequence) => store.appendBatch([{
				type: "RADAR_CHANGED", actor_id: "runtime", payload,
				correlation_id: payload.watchEvents?.[0]?.id
					?? payload.watch?.id
					?? payload.deletedWatch
					?? payload.items[0]?.id
					?? payload.rule?.id
					?? payload.pull?.id
					?? payload.deleted
					?? "radar",
			}], { type: "RADAR_CHANGED", sequence })[0],
		};
	}

	private readonly rawStore: EventStore;

	/** Working directory for this runtime */
	get cwd(): string { return this.config.cwd; }
	/** Agent data directory */
	get agentDir(): string { return this.config.agentDir ?? getAgentDir(); }
	private _disposed = false;
	/** Unique run id stamped onto RUNTIME_STARTED and queued follow-ups. */
	private readonly _runId = generateRunId();
	/** Workspace-wide session-approved tool categories ("Always allow"). */
	private readonly _allowedCategories = new Set<string>();
	/** Per-session turn state (follow-ups, retries, trackers, approvals). */
	private readonly _turnStates = new Map<string, TurnState>();
	/** Currently active turns, keyed by session_id. Multiple sessions may stream concurrently. */
	private readonly _activeTurns = new Map<string, ActiveTurn>();
	/** Sessions that entered prompt() and are awaiting pre-flight flush/compaction. */
	private readonly _pendingSessions = new Set<string>();
	/** In-flight compaction started while no reactor was alive (idle /compact). */
	private _idleCompaction: Promise<void> | undefined;
	private _idleCompactionAbort: AbortController | undefined;
	private _turnCompletionWaiters: Array<() => void> = [];

	private _getTurnState(sessionId?: string): TurnState {
		const key = sessionId ?? this.getProjection().getDescriptor().session_id;
		let state = this._turnStates.get(key);
		if (!state) {
			state = new TurnState(this._runId, this._allowedCategories);
			this._turnStates.set(key, state);
		}
		return state;
	}

	private _resolveTargetTurn(sessionId?: string): ActiveTurn | undefined {
		if (sessionId) return this._activeTurns.get(sessionId);
		const activeSession = this.getProjection().getDescriptor().session_id;
		const exact = this._activeTurns.get(activeSession);
		if (exact) return exact;
		if (!this.sessionManager && this._activeTurns.size === 1) {
			return this._activeTurns.values().next().value;
		}
		return undefined;
	}

	private _appendForSession(event: import("../event-store/store.js").EventAppendInput, sessionId?: string): EventBase {
		if (sessionId && (this.sessionManager || this.config.sessionId)) {
			return this.rawStore.append({ ...event, session_id: sessionId });
		}
		return this.store.append(event);
	}
	constructor(config: EventSourcedRuntimeConfig) {
		this.config = config;
		// Pristine declared window — the compaction threshold basis. config
		// .contextBudget is intentionally mutable (widened by the observed-
		// capacity callback) and therefore can no longer serve as "declared".
		this.declaredContextBudget = config.contextBudget ?? 128000;
		this.ownsStore = config.ownsStore ?? !config.store;

		// 1. Create or use provided EventStore
		const workspaceId = deriveWorkspaceId(config.cwd);
		const rawStore = config.store ?? new SqliteEventStore(
			workspaceId,
			config.storagePath ?? getEventDatabasePath(workspaceId, config.agentDir),
		);
		this.rawStore = rawStore;
		this.store = new SessionScopedStore(
			rawStore,
			config.sessionId ?? (() => this.sessionManager?.getActiveSessionId() ?? "default"),
		);

		this.runtimeAdapter = config.runtimeAdapter ?? new LocalRuntimeAdapter({
			workspace_id: this.store.workspace_id,
			cwd: config.cwd,
			agentDir: config.agentDir,
			toolRegistry: config.toolRegistry,
		});

		// 2. Create or use provided SessionManager (optional for migration)
		this.sessionManager = config.sessionManager ?? (config.sessionManager !== undefined ? new SessionManager(
			this.store,
			isSessionStore(rawStore) ? (rawStore as SessionStore) : undefined,
		) : undefined);

		// 3. Create IntentClassifier
		this.classifier = new IntentClassifier(config.classifierConfig);

		this.store.append({
			actor_id: "runtime",
			type: "RUNTIME_STARTED",
			payload: {
				runtime_id: this.runtimeAdapter.runtime_id,
				kind: this.runtimeAdapter.kind,
				cwd: config.cwd,
				// Unique per boot: short-lived turn-state events (e.g.
				// USER_FOLLOWUP_QUEUED) reference it so replay can tell this
				// run's queue entries from previous runs' dead buffers.
				run_id: this._runId,
			},
		});
	}

	/**
				payload: { content: text, images, files },
	 */
	async prompt(
		text: string, images?: ImageContent[], files?: FileAttachment[], expectedSessionId?: string,
		interactionOrigin?: InteractionOrigin,
	): Promise<void> {
		const initialDesc = this.getProjection().getDescriptor();
		const initialSessionId = expectedSessionId ?? initialDesc.session_id;
		if (this._activeTurns.has(initialSessionId) || this._pendingSessions.has(initialSessionId)) {
			throw new Error(
				"EventSourcedRuntime is already processing a prompt. Use steer() or followUp() to queue messages, or wait for completion.",
			);
		}

		let reservedSessionId: string | undefined = initialSessionId;
		this._pendingSessions.add(reservedSessionId);

		let activeTurn: ActiveTurn | undefined;
		let rejectStorage!: (error: Error) => void;
		const storageFailure = new Promise<never>((_resolve, reject) => { rejectStorage = reject; });
		void storageFailure.catch(() => {});
		const unsubscribeStorage = this.rawStore.onPersistenceError?.((error) => {
			activeTurn?.reactor.interrupt();
			rejectStorage(error);
		});
		try {
			if (this.store.flush) await this.store.flush();
			else if (this.rawStore.flush) await this.rawStore.flush();
			await this._idleCompaction?.catch(() => {});
			if (expectedSessionId && this.getProjection().getDescriptor().session_id !== expectedSessionId) {
				throw Error("Interaction target session is not active");
			}
			this.refreshSystemPromptForCurrentSession();
			const projection = this.getProjection();
			const descriptor = projection.getDescriptor();
			const turnSessionId = descriptor.session_id;
			if (reservedSessionId && reservedSessionId !== turnSessionId) {
				this._pendingSessions.delete(reservedSessionId);
				reservedSessionId = undefined;
			}
			if (this._activeTurns.has(turnSessionId) || (reservedSessionId !== turnSessionId && this._pendingSessions.has(turnSessionId))) {
				throw new Error(
					"EventSourcedRuntime is already processing a prompt. Use steer() or followUp() to queue messages, or wait for completion.",
				);
			}
			reservedSessionId = turnSessionId;
			this._pendingSessions.add(turnSessionId);

			const turnState = this._getTurnState(turnSessionId);
			let pinnedSessionId = turnSessionId;
			const turnStore: EventStore = new SessionScopedStore(this.rawStore, () => pinnedSessionId);

			const reactor = new Reactor({
				turnState,
				store: turnStore,
				projection,
				llmClient: this.config.llmClient,
				classifier: this.classifier,
				toolRegistry: this.config.toolRegistry,
				resolveToolCall: (toolName, args, toolCallId) =>
					this.config.toolRegistry.get(toolName)?.resolve?.(args, toolCallId),
				approvalHandler: this.config.approvalHandler,
				beforeToolCall: this.config.beforeToolCall,
				runtimeAdapter: this.runtimeAdapter,
				systemPrompt: this.config.systemPrompt,
				model: this.config.model,
				contextBudget: this.config.contextBudget ?? 128000,
				getContextBudget: () => this.config.contextBudget ?? 128000,
				tools: this.config.tools,
				retryPolicy: this.config.retryPolicy,
				retryAssistantErrorCompletions: this.config.retryAssistantErrorCompletions,
				compactionPolicy: this._buildCompactionPolicy(projection, turnStore),
				onObservedContextTokens: (tokens) => {
					if (Number.isFinite(tokens) && tokens > this.observedContextMax) {
						this.observedContextMax = tokens;
					}
					if (Number.isFinite(tokens) && tokens > (this.config.contextBudget ?? 128000)) {
						this.config.contextBudget = tokens;
					}
				},
				sessionManager: this.sessionManager,
				onProjectionChanged: (nextProj) => {
					if (!activeTurn) return;
					const nextDesc = nextProj.getDescriptor();
					const prevSession = activeTurn.sessionId;
					activeTurn.sessionId = nextDesc.session_id;
					pinnedSessionId = nextDesc.session_id;
					if (prevSession !== nextDesc.session_id) {
						if (this._activeTurns.get(prevSession) === activeTurn) {
							this._activeTurns.delete(prevSession);
						}
						this._activeTurns.set(nextDesc.session_id, activeTurn);
					}
				},
				refreshSystemPrompt: this.config.refreshSystemPrompt,
				beforeAgentStart: this.config.beforeAgentStart,
				streamingToolExecution: this.config.streamingToolExecution,
			});

			activeTurn = {
				sessionId: descriptor.session_id,
				reactor,
				turnState,
			};
			this._activeTurns.set(turnSessionId, activeTurn);
			this._pendingSessions.delete(turnSessionId);
			reservedSessionId = undefined;

			await reactor.start();

			let promptSessionId: string | undefined;
			const settledPromise = this._waitUntilSettled(() => activeTurn?.sessionId ?? promptSessionId, activeTurn);

			if (expectedSessionId && this.getProjection().getDescriptor().session_id !== expectedSessionId) {
				throw Error("Interaction target session is not active");
			}
			const userMessage = turnStore.append({
				actor_id: "user",
				type: "USER_MESSAGE",
				payload: { content: text, images, files, ...(interactionOrigin && { interaction_origin: interactionOrigin }) },
			});
			promptSessionId = userMessage.session_id;

			if (this.rawStore.onPersistenceError) await Promise.race([settledPromise, storageFailure]);
			else await settledPromise;
			if (this.store.flush) await this.store.flush();
			else if (this.rawStore.flush) await this.rawStore.flush();
		} finally {
			unsubscribeStorage?.();
			if (reservedSessionId) this._pendingSessions.delete(reservedSessionId);
			if (activeTurn) {
				activeTurn.subscription?.();
				activeTurn.subscription = undefined;
				activeTurn.reactor.stop();
				if (this._activeTurns.get(activeTurn.sessionId) === activeTurn) {
					this._activeTurns.delete(activeTurn.sessionId);
				}
				activeTurn.resolveSettled = undefined;
			}
			if (this._activeTurns.size === 0 && this._pendingSessions.size === 0) {
				this._resolveIdleWaiters();
			}
		}
	}

	/** Check if any turn is currently processing. */
	get isRunning(): boolean {
		return this._activeTurns.size > 0;
	}

	/** Check whether a specific session (or any session when omitted) is currently running. */
	isSessionRunning(sessionId?: string): boolean {
		if (sessionId) return this._activeTurns.has(sessionId) || this._pendingSessions.has(sessionId);
		return this._activeTurns.size > 0 || this._pendingSessions.size > 0;
	}

	/** Snapshot of all session IDs currently running turns in this workspace. */
	getRunningSessionIds(): string[] {
		return Array.from(this._activeTurns.keys());
	}

	get isCompacting(): boolean {
		if (this._idleCompaction) return true;
		for (const turn of this._activeTurns.values()) {
			if (turn.reactor.isCompacting) return true;
		}
		return false;
	}

	get signal(): AbortSignal | undefined {
		return this._resolveTargetTurn()?.reactor.signal;
	}

	/**
	 * Resolve when all current prompt cycles and idle compactions are fully settled.
	 */
	waitForIdle(): Promise<void> {
		if (this._activeTurns.size === 0 && this._pendingSessions.size === 0 && !this._idleCompaction) {
			return Promise.resolve();
		}
		return new Promise((resolve) => {
			this._turnCompletionWaiters.push(resolve);
		});
	}

	private _resolveIdleWaiters(): void {
		const waiters = this._turnCompletionWaiters.splice(0);
		for (const resolve of waiters) resolve();
	}

	/**
	 * Interrupt execution for a specific session (defaults to the active session).
	 */
	abort(sessionId?: string): void {
		const turn = this._resolveTargetTurn(sessionId);
		const targetSession = sessionId ?? turn?.sessionId ?? this.getProjection().getDescriptor().session_id;
		this._appendForSession({
			actor_id: "user",
			type: "USER_INTERRUPT",
			payload: {},
		}, targetSession);
		turn?.reactor.interrupt();
		this._idleCompactionAbort?.abort();
	}

	/** Interrupt all running turns (used during shutdown / disposal). */
	abortAll(): void {
		for (const turn of [...this._activeTurns.values()]) {
			this._appendForSession({
				actor_id: "user",
				type: "USER_INTERRUPT",
				payload: {},
			}, turn.sessionId);
			turn.reactor.interrupt();
		}
		this._idleCompactionAbort?.abort();
	}

	/**
	 * Inject a steer message — interrupts the current turn and delivers the message
	 * as a follow-up after the current turn settles.
	 */
	steer(text: string, images?: ImageContent[], files?: FileAttachment[], origin?: InteractionOrigin, sessionId?: string): void {
		const targetSession = sessionId ?? this.getProjection().getDescriptor().session_id;
		if (!this.isSessionRunning(targetSession)) {
			this.prompt(text, images, files, sessionId, origin).catch((err: unknown) => {
				if (err instanceof Error && err.message.includes("already processing")) {
					this.followUp(text, images, files, origin, sessionId);
				}
			});
			return;
		}
		this._appendForSession({
			actor_id: "user",
			type: "USER_INTERRUPT",
			payload: { content: text, images, files, reason: "steer", ...(origin && { interaction_origin: origin }) },
		}, targetSession);
	}

	/** Queued follow-up/steer entries for the active session (or a specific session). */
	get pendingFollowUps(): Array<{ kind: "steer" | "followUp"; content: string | unknown[]; sourceEventId?: string }> {
		return this.getPendingFollowUps();
	}

	getPendingFollowUps(sessionId?: string): Array<{ kind: "steer" | "followUp"; content: string | unknown[]; sourceEventId?: string }> {
		return this._resolveTargetTurn(sessionId)?.reactor.pendingFollowUps ?? [];
	}

	clearQueuedFollowUps(sessionId?: string): {
		steering: Array<{ content: string | unknown[]; sourceEventId?: string }>;
		followUp: Array<{ content: string | unknown[]; sourceEventId?: string }>;
	} {
		const turn = this._resolveTargetTurn(sessionId);
		const entries = turn?.reactor.pendingFollowUps ?? [];
		if (entries.length === 0) return { steering: [], followUp: [] };

		turn?.reactor.clearFollowUpQueue();
		const droppedIds = entries
			.map((e) => e.sourceEventId)
			.filter((id): id is string => typeof id === "string");
		if (droppedIds.length > 0) {
			this._appendForSession({
				actor_id: "runtime",
				type: "USER_FOLLOWUP_DROPPED",
				payload: { dropped_event_ids: droppedIds, reason: "user_clear" },
			}, turn?.sessionId ?? sessionId);
		}
		return {
			steering: entries.filter((e) => e.kind === "steer").map(({ content, sourceEventId }) => ({ content, sourceEventId })),
			followUp: entries.filter((e) => e.kind === "followUp").map(({ content, sourceEventId }) => ({ content, sourceEventId })),
		};
	}

	cancelQueuedFollowUp(sourceEventId: string, sessionId?: string): boolean {
		return this._takeQueuedFollowUp(sourceEventId, "user_cancel", sessionId) !== undefined;
	}

	steerQueuedFollowUp(sourceEventId: string, sessionId?: string): boolean {
		const turn = this._resolveTargetTurn(sessionId);
		const targetSession = turn?.sessionId ?? sessionId;
		const entry = this._takeQueuedFollowUp(sourceEventId, "promoted_to_steer", targetSession);
		if (!entry) return false;
		if (!turn) {
			const text = typeof entry.content === "string"
				? entry.content
				: entry.content
					.map((b) => (b && typeof b === "object" && "text" in b && typeof (b as { text: unknown }).text === "string" ? (b as { text: string }).text : ""))
					.filter(Boolean)
					.join("\n");
			this.steer(text, entry.images as ImageContent[] | undefined, undefined, undefined, targetSession);
			return true;
		}
		const interruptEvent = this._appendForSession({
			actor_id: "user",
			type: "USER_INTERRUPT",
			payload: { content: entry.content, images: entry.images, reason: "steer" },
		}, turn.sessionId);
		turn.reactor.promoteFollowUpToFront(interruptEvent.event_id);
		return true;
	}

	private _takeQueuedFollowUp(
		sourceEventId: string,
		reason: "user_cancel" | "promoted_to_steer",
		sessionId?: string,
	): import("./turn-state.js").FollowUpEntry | undefined {
		const turn = this._resolveTargetTurn(sessionId);
		const entry = turn?.reactor.takeFollowUp(sourceEventId);
		if (entry) {
			this._appendForSession({
				actor_id: "runtime",
				type: "USER_FOLLOWUP_DROPPED",
				payload: { dropped_event_ids: [sourceEventId], reason },
			}, turn?.sessionId ?? sessionId);
		}
		return entry;
	}

	followUp(text: string, images?: ImageContent[], files?: FileAttachment[], origin?: InteractionOrigin, sessionId?: string): void {
		const targetSession = sessionId ?? this.getProjection().getDescriptor().session_id;
		this._appendForSession({
			actor_id: "user",
			type: "USER_FOLLOWUP_QUEUED",
			payload: { content: text, images, files, run_id: this._runId, ...(origin && { interaction_origin: origin }) },
		}, targetSession);
	}

	compact(options?: RuntimeCompactOptions): void {
		const projection = this.getProjection();
		const targetSession = projection.getDescriptor().session_id;
		const requested = this._appendForSession({
			actor_id: "user",
			type: "COMPACTION_REQUESTED",
			payload: {
				reason: options?.reason ?? "manual",
				token_count: options?.token_count ?? 0,
			},
		}, targetSession);
		if (!this._activeTurns.has(targetSession) && !this._idleCompaction) {
			this._idleCompaction = this._runIdleCompaction(
				targetSession,
				projection,
				requested.event_id,
				options?.reason ?? "manual",
				options?.token_count ?? 0,
			)
				.finally(() => {
					this._idleCompaction = undefined;
					this._idleCompactionAbort = undefined;
					if (this._activeTurns.size === 0 && this._pendingSessions.size === 0) {
						this._resolveIdleWaiters();
					}
				});
		}
	}

	/**
	 * Execute a compaction outside any prompt cycle. Mirrors the reactor's
	 * _onCompactionRequested handling (START → policy.compact → END/ABORTED)
	 * so projections see the same event shapes regardless of who ran it.
	 *
	 * NEVER rejects: dispose() may close the store while a compaction is in
	 * flight (shutdown between two of its appends), and every append below
	 * then throws "database is not open". A rejection here used to escape as
	 * an unhandled promise rejection (vitest fails the run on it). A
	 * compaction that dies at shutdown is simply abandoned — the
	 * COMPACTION_REQUESTED event stays in the log and the next run can
	 * compact again.
	 */
	private async _runIdleCompaction(
		targetSession: string,
		projection: SessionProjection,
		causedBy: string,
		reason: "manual" | "threshold" | "overflow",
		tokenCount: number,
	): Promise<void> {
		const abortController = new AbortController();
		this._idleCompactionAbort = abortController;
		const compactionStore = new SessionScopedStore(this.rawStore, targetSession);
		try {
			compactionStore.append({
				actor_id: "compactor",
				type: "COMPACTION_START",
				payload: { token_count: tokenCount },
				caused_by: causedBy,
			});
			const policy = this._buildCompactionPolicy(projection, compactionStore);
			const previousThinking = this.config.model.thinking_level;
			let outcome;
			try {
				this.config.model.thinking_level = "off";
				outcome = await compactWithDeadline(policy, reason, abortController);
			} finally {
				this.config.model.thinking_level = previousThinking;
			}
			compactionStore.append({
				actor_id: "compactor",
				type: "COMPACTION_END",
				payload: { ...outcome },
				caused_by: causedBy,
			});
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			try {
				compactionStore.append({
					actor_id: "compactor",
					type: "COMPACTION_ABORTED",
					payload: {
						reason: abortController.signal.reason?.name === "TimeoutError" ? "timeout" : abortController.signal.aborted ? "user_cancelled" : "error",
						message: msg,
						token_count: tokenCount,
					},
					caused_by: causedBy,
				});
			} catch (appendErr) {
				const appendMsg = appendErr instanceof Error ? appendErr.message : String(appendErr);
				console.warn(`Idle compaction failed (${msg}) and its COMPACTION_ABORTED event could not be recorded: ${appendMsg}`);
			}
		}
	}

	private _buildCompactionPolicy(projection: SessionProjection, store: EventStore = this.store): import("./policies.js").CompactionPolicy {
		return this.config.compactionPolicy ?? new CompactionEngine({
			store,
			projection,
			llmClient: this.config.llmClient,
			model: this.config.model,
			getContextWindow: () => {
				// An explicitly configured engine window is authoritative —
				// observed evidence must not extend it.
				const explicit = this.config.compactionEngineSettings?.contextWindow;
				if (explicit) return explicit;
				// Otherwise the threshold basis is the largest of:
				//   declared  — the catalog/resolved window (possibly understated),
				//   observed  — the largest prompt the provider already served.
				// NOT observed + reserve: the trigger is window×95%, and prompt
				// estimates are capped near observed by the truncation budget, so
				// a +reserve margin would put the trigger ~1.2× above anything
				// reachable and silently disable auto-compaction whenever
				// observed ≳ declared but < ~19×reserve. The observed frontier
				// itself is the better basis — with an accurate catalog this
				// reduces to declared exactly.
				return Math.max(this.declaredContextBudget, this.observedContextMax);
			},
			settings: {
				contextWindow: this.config.contextBudget ?? 128000,
				...this.config.compactionEngineSettings,
			},
		});
	}

	setModel(provider: string, modelId: string, contextWindow?: number): void {
		const previous_provider = this.config.model.provider;
		const previous_model_id = this.config.model.model_id;
		this.config.model.provider = provider;
		this.config.model.model_id = modelId;
		// Keep the context budget in sync with the newly selected model. The
		// budget is resolved once at facade creation (contextWindow of the
		// model resolved at that moment) and every consumer — reactor
		// buildContext truncation and the compaction-engine threshold check —
		// reads this same field. Without this, switching to a model with a
		// smaller window leaves the budget pinned to the old (larger) window
		// and threshold compaction can never fire.
		if (typeof contextWindow === "number" && contextWindow > 0) {
			this.config.contextBudget = contextWindow;
			// New declared basis for the compaction threshold — the old
			// model’s window must not outlive the switch.
			this.declaredContextBudget = contextWindow;
		}
		// Capacity evidence is per-model: discard it on switch, or an old
		// model’s observed serving size would delay the new model’s
		// compaction threshold by exactly that amount.
		this.observedContextMax = 0;
		this.store.append({
			actor_id: "user",
			type: "MODEL_CHANGED",
			payload: {
				provider,
				model_id: modelId,
				previous_provider,
				previous_model_id,
			},
		});
	}

	/**
	 * Replace the LLM client at runtime. Used when the facade was created
	 * without a model (first-run setup mode, llmClient=undefined) and a real
	 * model is later configured via reload_providers — without this the reactor
	 * would call into a null client and crash on the first prompt.
	 */
	setLlmClient(llmClient: LLMClient): void {
		this.config.llmClient = llmClient;
	}

	/** Current client, including a provider configured after startup. */
	getLlmClient(): LLMClient | undefined {
		return this.config.llmClient;
	}

	getModel(): ModelConfig {
		return { ...this.config.model };
	}

	setThinkingLevel(level: string): void {
		const previous_level = this.config.model.thinking_level;
		this.config.model.thinking_level = level;
		this.store.append({
			actor_id: "user",
			type: "THINKING_LEVEL_CHANGED",
			payload: { level, previous_level },
		});
	}

	getThinkingLevel(): string | undefined {
		return this.config.model.thinking_level;
	}

	getProjection(): SessionProjection {
		return this.sessionManager?.getActiveSession() ?? this._createDefaultProjection();
	}

	/** Nested calls must honor the same live approval gates as top-level calls. */
	requiresToolApproval(name: string, args: Record<string, unknown>, resolved?: ResolvedToolCall): boolean {
		const intent = this.classifier.classify(name, args, resolved);
		return needsRuntimeApproval(intent.requires_approval, intent, this._allowedCategories);
	}

	getTools(): ToolDefinition[] {
		return [...this.config.tools];
	}

	setTools(tools: ToolDefinition[]): void {
		this.config.tools.splice(0, this.config.tools.length, ...tools);
		this.store.append({
			actor_id: "user",
			type: "USER_CONFIG_CHANGE",
			payload: { key: "tools", old_value: undefined, new_value: tools.map((tool) => tool.name) },
		});
	}

	getSystemPrompt(): string {
		return this.config.systemPrompt;
	}

	/**
	 * Replace the system prompt. `silent: true` skips the USER_CONFIG_CHANGE
	 * event — use it for per-turn transient injections (beforeAgentStart
	 * hooks rebuild the prompt every turn), otherwise each turn persists the
	 * full old+new prompt (~40KB) to the event log as fake user config churn.
	 */
	setSystemPrompt(prompt: string, options?: { silent?: boolean }): void {
		const old_value = this.config.systemPrompt;
		if (old_value === prompt) return;
		this.config.systemPrompt = prompt;
		if (options?.silent) return;
		this.store.append({
			actor_id: "user",
			type: "USER_CONFIG_CHANGE",
			payload: { key: "systemPrompt", old_value, new_value: prompt },
		});
	}

	setApprovalHandler(approvalHandler: ApprovalHandler): void {
		this.config.approvalHandler = approvalHandler;
	}
	/**
	 * Toggle safe mode at runtime. When on, risky tool calls require explicit
	 * user approval before executing. Pass `undefined` to defer to the
	 * per-category require_approval_* gates the runtime was configured with.
	 */
	setSafeMode(enabled: boolean | undefined): void {
		this.classifier.setSafeMode(enabled);
	}

	/** Update per-category approval gates live (effective when safe mode is auto). */
	setApprovalGates(gates: { writes?: boolean; edits?: boolean; shellModerate?: boolean; unknown?: boolean }): void {
		this.classifier.setApprovalGates(gates);
	}

	/** Whether safe mode is currently active. */
	get isSafeMode(): boolean {
		return this.classifier.isSafeMode;
	}

	private _createDefaultProjection(): SessionProjection {
		const desc: SessionDescriptor = {
			session_id: "default",
			workspace_id: this.store.workspace_id,
			created_by: "user_explicit",
			status: "active",
			created_at: Date.now(),
		};
		return new SessionProjection(this.store, desc);
	}

	/**
	 * Wait until the reactor has settled — i.e. an AGENT_TURN_COMPLETED fires AND
	 * no further USER_MESSAGE has been appended in the same tick (e.g. by follow-up draining).
	 */
	private _waitUntilSettled(sessionId?: () => string | undefined, turn?: ActiveTurn): Promise<void> {
		return new Promise<void>((resolve) => {
			if (turn) turn.resolveSettled = resolve;
			let pendingCheck = false;
			const unsub = this.store.subscribe(
				(event) => {
					const expectedSession = sessionId?.();
					if (expectedSession && event.session_id && event.session_id !== expectedSession) return;
					if (pendingCheck) return;
					pendingCheck = true;
					queueMicrotask(() => {
						pendingCheck = false;
						const reactor = turn?.reactor;
						const followUpsRemaining = reactor?.pendingFollowUpCount ?? 0;
						if (followUpsRemaining > 0) return;
						const retriesRemaining = reactor?.pendingRetryCount ?? 0;
						if (retriesRemaining > 0) return;
						if (reactor?.isCompacting) return;
						const sid = sessionId?.();
						const lastMsg = this.store.query({ types: ["USER_MESSAGE"], session_id: sid, reverse: true, limit: 1 })[0];
						const lastCompleted = this.store.query({
							types: ["AGENT_TURN_COMPLETED"],
							session_id: sid,
							reverse: true,
							limit: 1,
						})[0];
						if (lastMsg && lastCompleted && lastMsg.sequence > lastCompleted.sequence) return;
						unsub();
						resolve();
					});
				},
				{ types: ["AGENT_TURN_COMPLETED", "COMPACTION_END", "COMPACTION_ABORTED"] },
			);
			if (turn) turn.subscription = unsub;
		});
	}

	/** Only live, unresolved requests are actionable, never historical intents. */
	pendingApprovalIds(sessionId: string): string[] {
		const turn = this._activeTurns.get(sessionId);
		return turn ? [...turn.turnState.pendingApprovals.keys()] : [];
	}

	approve(intentEventId: string, options?: { scope?: "once" | "session"; category?: string }): void {
		const intentEvent = this.rawStore.get(intentEventId);
		this._appendForSession({
			actor_id: "user",
			type: "USER_APPROVAL",
			payload: {
				intent_event_id: intentEventId,
				scope: options?.scope ?? "once",
				category: options?.category,
			},
		}, intentEvent?.session_id);
	}

	reject(intentEventId: string): void {
		const intentEvent = this.rawStore.get(intentEventId);
		this._appendForSession({
			actor_id: "user",
			type: "USER_REJECTION",
			payload: { intent_event_id: intentEventId },
		}, intentEvent?.session_id);
	}

	/**
	 * Subscribe to real-time events (for UI).
	 */
	subscribe(handler: (event: EventBase) => void, options?: SubscribeOptions): () => void {
		return this.store.subscribe(handler, options);
	}

	/**
	 * Query the activity timeline (for UI rendering).
	 */
	getTimeline(options?: TimelineQueryOptions) {
		const projection = new TimelineProjection(this.store);
		return projection.query(options);
	}

	/**
	 * Fork session at a specific event. See SessionProjection.fork() —
	 * this creates a BRANCH VIEW starting at the event, not a rewind:
	 * post-event history stays inside the view because a contiguous
	 * event range cannot exclude descendants.
	 */
	fork(eventId: string): SessionDescriptor {
		const desc = this.sessionManager?.forkAt(eventId) as any;
		this.refreshSystemPromptForCurrentSession();
		return desc;
	}

	/**
	 * Switch to a different session.
	 */
	switchSession(sessionId: string): void {
		const parsed = parseSessionRef(sessionId);
		if (parsed.workspaceId && parsed.workspaceId !== this.store.workspace_id) {
			throw new Error(`Session belongs to a different workspace: ${parsed.workspaceId}`);
		}
		this.sessionManager?.switchToExistingSession(parsed.sessionId, "switch session");
		this.refreshSystemPromptForCurrentSession();
	}

	/**
	 * Create a new session.
	 */
	createSession(name?: string): SessionDescriptor {
		const desc = this.sessionManager?.createSession("user_explicit", name) as any;
		this.refreshSystemPromptForCurrentSession();
		return desc;
	}

	/**
	 * Rebuild prompt fragments that depend on the active session. This keeps
	 * session breadcrumbs fresh even when the UI changes sessions between turns.
	 */
	refreshSystemPromptForCurrentSession(): string {
		if (!this.config.refreshSystemPrompt) return this.config.systemPrompt;
		this.config.systemPrompt = this.config.refreshSystemPrompt();
		return this.config.systemPrompt;
	}

	/**
	 * Get current session descriptor.
	 */
	getCurrentSession(): SessionDescriptor | undefined {
		const sessionId = this.sessionManager?.getActiveSessionId();
		return sessionId ? this.sessionManager?.getSession(sessionId) : undefined;
	}

	// NOTE: checkpoints exist only at this API level — there is currently
	// no UI entry point that calls createCheckpoint/restoreCheckpoint. The
	// machinery is wired end-to-end (adapter + CHECKPOINT_* events) but is
	// dormant until a command or mode opts in.
	async createCheckpoint(label?: string): Promise<CheckpointRef> {
		const checkpoint = await this.runtimeAdapter.createCheckpoint({
			cwd: this.config.cwd,
			event_head: this.store.head,
			event_head_sequence: this.store.head_sequence,
			label,
		});
		this.store.append({
			actor_id: "runtime",
			type: "CHECKPOINT_CREATED",
			payload: checkpoint,
			caused_by: this.store.head,
		});
		return checkpoint;
	}

	async restoreCheckpoint(checkpoint: CheckpointRef): Promise<void> {
		try {
			await this.runtimeAdapter.restoreCheckpoint(checkpoint);
			this.store.append({
				actor_id: "runtime",
				type: "CHECKPOINT_RESTORED",
				payload: checkpoint,
				caused_by: checkpoint.event_head,
			});
		} catch (error) {
			this.store.append({
				actor_id: "runtime",
				type: "CHECKPOINT_FAILED",
				payload: {
					checkpoint,
					error_message: error instanceof Error ? error.message : String(error),
				},
				caused_by: checkpoint.event_head,
			});
			throw error;
		}
	}

	async getRuntimeStatus(): Promise<RuntimeStatus> {
		return this.runtimeAdapter.getStatus();
	}

	/**
	 * Dispose the runtime.
	 */
	async disposeAsync(): Promise<void> {
		// Mid-turn disposal (SIGTERM in print mode, rpc shutdown) used to close
		// the SQLite store under the live reactor: its next append crashed the
		// process with a raw "database is not open" stack. Interrupt the turn
		// and give it a bounded window to settle before closing anything.
		if (this.isRunning) {
			try {
				this.abortAll();
			} catch {
				// abort() appends USER_INTERRUPT — a broken store must not block disposal
			}
			await Promise.race([this.waitForIdle(), new Promise<void>((resolve) => setTimeout(resolve, 2000))]);
		}
		this.dispose();
		if (this.ownsStore) await this.rawStore.closeAsync?.();
	}

	dispose(): void {
		if (this._disposed) return;
		this._disposed = true;
		// Cancel an in-flight idle compaction before the store goes away. Its
		// remaining appends then fail closed inside _runIdleCompaction (which
		// never rejects), so nothing escapes as an unhandled rejection here.
		this._idleCompactionAbort?.abort();
		this.sessionManager?.dispose();
		if (this.ownsStore) {
			(this.rawStore as { close?: () => void }).close?.();
		}
	}
}

// ============================================================================
// Factory
// ============================================================================

/**
 * Create an EventSourcedRuntime from existing components.
 */
/**
 * Create an EventSourcedRuntime from existing components.
 *
 * Note: This factory bypasses the constructor to allow injection of
 * pre-configured EventStore and SessionManager instances.
 */
export function createEventSourcedRuntime(
	store: EventStore,
	sessionManager: SessionManager,
	config: Omit<EventSourcedRuntimeConfig, "cwd" | "storagePath">,
): EventSourcedRuntime {
	return new EventSourcedRuntime({
		cwd: store.workspace_id, // workspace_id is used as cwd proxy
		store,
		sessionManager,
		toolRegistry: config.toolRegistry,
		classifierConfig: config.classifierConfig,
		runtimeAdapter: config.runtimeAdapter,
		approvalHandler: config.approvalHandler,
		beforeToolCall: config.beforeToolCall,
		llmClient: config.llmClient,
		systemPrompt: config.systemPrompt,
		model: config.model,
		tools: config.tools,
		contextBudget: config.contextBudget,
		retryPolicy: config.retryPolicy,
		compactionPolicy: config.compactionPolicy,
		compactionEngineSettings: config.compactionEngineSettings,
		refreshSystemPrompt: config.refreshSystemPrompt,
	});
}

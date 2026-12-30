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
import { ThreadScopedStore } from "../event-store/thread-scoped-store.js";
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
	/** Thread ID for event isolation. When set, every appended event carries the current thread id. */
	threadId?: string | (() => string | undefined);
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
	threadId: string;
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
	/** Per-thread turn state (follow-ups, retries, trackers, approvals). */
	private readonly _turnStates = new Map<string, TurnState>();
	/** Currently active turns, keyed by thread_id. Multiple threads may stream concurrently. */
	private readonly _activeTurns = new Map<string, ActiveTurn>();
	/** Threads that entered prompt() and are awaiting pre-flight flush/compaction. */
	private readonly _pendingThreads = new Set<string>();
	/** In-flight compaction started while no reactor was alive (idle /compact). */
	private _idleCompaction: Promise<void> | undefined;
	private _idleCompactionAbort: AbortController | undefined;
	private _turnCompletionWaiters: Array<() => void> = [];

	private _getTurnState(threadId?: string): TurnState {
		const key = threadId ?? this.getProjection().getDescriptor().thread_id;
		let state = this._turnStates.get(key);
		if (!state) {
			state = new TurnState(this._runId, this._allowedCategories);
			this._turnStates.set(key, state);
		}
		return state;
	}

	private _resolveTargetTurn(threadId?: string): ActiveTurn | undefined {
		if (threadId) return this._activeTurns.get(threadId);
		const activeThread = this.getProjection().getDescriptor().thread_id;
		const exact = this._activeTurns.get(activeThread);
		if (exact) return exact;
		if (!this.sessionManager && this._activeTurns.size === 1) {
			return this._activeTurns.values().next().value;
		}
		return undefined;
	}

	private _appendForThread(event: import("../event-store/store.js").EventAppendInput, threadId?: string): EventBase {
		if (threadId && (this.sessionManager || this.config.threadId)) {
			return this.rawStore.append({ ...event, thread_id: threadId });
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
		this.store = config.threadId ? new ThreadScopedStore(rawStore, config.threadId) : rawStore;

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
		text: string, images?: ImageContent[], files?: FileAttachment[], expectedThreadId?: string,
		interactionOrigin?: InteractionOrigin,
	): Promise<void> {
		const initialDesc = this.getProjection().getDescriptor();
		const initialThreadId = expectedThreadId ?? initialDesc.thread_id;
		if (
			initialDesc.event_range.end_event_id === "HEAD" &&
			(this._activeTurns.has(initialThreadId) || this._pendingThreads.has(initialThreadId))
		) {
			throw new Error(
				"EventSourcedRuntime is already processing a prompt. Use steer() or followUp() to queue messages, or wait for completion.",
			);
		}

		let reservedThreadId: string | undefined;
		if (initialDesc.event_range.end_event_id === "HEAD") {
			reservedThreadId = initialThreadId;
			this._pendingThreads.add(reservedThreadId);
		}

		let activeTurn: ActiveTurn | undefined;
		let rejectStorage!: (error: Error) => void;
		const storageFailure = new Promise<never>((_resolve, reject) => { rejectStorage = reject; });
		void storageFailure.catch(() => {});
		const unsubscribeStorage = this.rawStore.onPersistenceError?.((error) => {
			activeTurn?.reactor.interrupt();
			rejectStorage(error);
		});
		try {
			if (this.rawStore.flush) await this.rawStore.flush();
			// An idle-triggered compaction (compact() with no live reactor) may
			// still be running; the new turn must not race it — both rewrite the
			// same context boundary.
			await this._idleCompaction?.catch(() => {});
			if (expectedThreadId && this.getProjection().getDescriptor().thread_id !== expectedThreadId) {
				throw Error("Interaction target thread is not active");
			}
			this.sessionManager?.ensureActiveSessionWritable("prompt from historical session");
			this.refreshSystemPromptForCurrentSession();
			// Lazy-create the reactor and start it. Reactor lives only as long as the prompt cycle.
			const projection = this.getProjection();
			const descriptor = projection.getDescriptor();
			const turnThreadId = descriptor.thread_id;
			if (reservedThreadId && reservedThreadId !== turnThreadId) {
				this._pendingThreads.delete(reservedThreadId);
				reservedThreadId = undefined;
			}
			if (this._activeTurns.has(turnThreadId) || (reservedThreadId !== turnThreadId && this._pendingThreads.has(turnThreadId))) {
				throw new Error(
					"EventSourcedRuntime is already processing a prompt. Use steer() or followUp() to queue messages, or wait for completion.",
				);
			}
			reservedThreadId = turnThreadId;
			this._pendingThreads.add(turnThreadId);

			const turnState = this._getTurnState(turnThreadId);
			let pinnedThreadId = turnThreadId;
			const turnStore: EventStore =
				this.sessionManager || this.config.threadId
					? new ThreadScopedStore(this.rawStore, () => pinnedThreadId)
					: this.store;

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
					// Record the largest prompt the provider demonstrably served.
					// This is the strongest evidence of the real context window —
					// stronger than the model catalog, which can understate it.
					if (Number.isFinite(tokens) && tokens > this.observedContextMax) {
						this.observedContextMax = tokens;
					}
					// Also widen the truncation budget so buildContext never chops
					// history the provider already accepted.
					if (Number.isFinite(tokens) && tokens > (this.config.contextBudget ?? 128000)) {
						this.config.contextBudget = tokens;
					}
				},
				sessionManager: this.sessionManager,
				onProjectionChanged: (nextProj) => {
					if (!activeTurn) return;
					const nextDesc = nextProj.getDescriptor();
					const prevThread = activeTurn.threadId;
					activeTurn.sessionId = nextDesc.session_id;
					activeTurn.threadId = nextDesc.thread_id;
					pinnedThreadId = nextDesc.thread_id;
					if (prevThread !== nextDesc.thread_id) {
						if (this._activeTurns.get(prevThread) === activeTurn) {
							this._activeTurns.delete(prevThread);
						}
						this._activeTurns.set(nextDesc.thread_id, activeTurn);
					}
				},
				refreshSystemPrompt: this.config.refreshSystemPrompt,
				beforeAgentStart: this.config.beforeAgentStart,
			});

			activeTurn = {
				sessionId: descriptor.session_id,
				threadId: turnThreadId,
				reactor,
				turnState,
			};
			this._activeTurns.set(turnThreadId, activeTurn);
			this._pendingThreads.delete(turnThreadId);
			reservedThreadId = undefined;

			await reactor.start();

			let promptThreadId: string | undefined;
			const settledPromise = this._waitUntilSettled(() => activeTurn?.threadId ?? promptThreadId, activeTurn);

			if (expectedThreadId && this.getProjection().getDescriptor().thread_id !== expectedThreadId) {
				throw Error("Interaction target thread is not active");
			}
			// Append the user message on this turn's pinned store — its reactor will pick it up.
			const userMessage = turnStore.append({
				actor_id: "user",
				type: "USER_MESSAGE",
				payload: { content: text, images, files, ...(interactionOrigin && { interaction_origin: interactionOrigin }) },
			});
			promptThreadId = userMessage.thread_id;

			if (this.rawStore.onPersistenceError) await Promise.race([settledPromise, storageFailure]);
			else await settledPromise;
			if (this.rawStore.flush) await this.rawStore.flush();
		} finally {
			unsubscribeStorage?.();
			if (reservedThreadId) this._pendingThreads.delete(reservedThreadId);
			if (activeTurn) {
				activeTurn.subscription?.();
				activeTurn.subscription = undefined;
				activeTurn.reactor.stop();
				if (this._activeTurns.get(activeTurn.threadId) === activeTurn) {
					this._activeTurns.delete(activeTurn.threadId);
				}
				activeTurn.resolveSettled = undefined;
			}
			if (this._activeTurns.size === 0 && this._pendingThreads.size === 0) {
				this._resolveIdleWaiters();
			}
		}
	}

	/**
	 * Check if any turn is currently processing.
	 */
	get isRunning(): boolean {
		return this._activeTurns.size > 0;
	}

	/** Check whether a specific thread (or any thread when omitted) is currently running. */
	isThreadRunning(threadId?: string): boolean {
		if (threadId) return this._activeTurns.has(threadId) || this._pendingThreads.has(threadId);
		return this._activeTurns.size > 0 || this._pendingThreads.size > 0;
	}

	/** Check whether a specific session is currently executing an active turn. */
	isSessionRunning(sessionId?: string, threadId?: string): boolean {
		if (sessionId) {
			for (const turn of this._activeTurns.values()) {
				if (turn.sessionId === sessionId) return true;
			}
			return false;
		}
		return this.isThreadRunning(threadId);
	}

	/** Snapshot of all session IDs currently running turns in this workspace. */
	getRunningSessionIds(): string[] {
		return Array.from(this._activeTurns.values()).map((t) => t.sessionId);
	}

	/** Snapshot of all thread IDs currently running turns in this workspace. */
	getRunningThreadIds(): Set<string> {
		const ids = new Set<string>(this._activeTurns.keys());
		for (const id of this._pendingThreads) ids.add(id);
		return ids;
	}

	/** Resolve the running session ID for a given thread, if a turn is active on it. */
	getRunningSessionForThread(threadId?: string): string | undefined {
		if (!threadId) return undefined;
		return this._activeTurns.get(threadId)?.sessionId;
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
		if (this._activeTurns.size === 0 && this._pendingThreads.size === 0 && !this._idleCompaction) {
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
	 * Interrupt execution for a specific thread (defaults to the active thread).
	 */
	abort(threadId?: string): void {
		const turn = this._resolveTargetTurn(threadId);
		const targetThread = threadId ?? turn?.threadId ?? this.getProjection().getDescriptor().thread_id;
		this._appendForThread({
			actor_id: "user",
			type: "USER_INTERRUPT",
			payload: {},
		}, targetThread);
		turn?.reactor.interrupt();
		// Cancel a compaction running outside a prompt cycle (idle /compact).
		this._idleCompactionAbort?.abort();
	}

	/** Interrupt all running turns (used during shutdown / disposal). */
	abortAll(): void {
		for (const turn of [...this._activeTurns.values()]) {
			this._appendForThread({
				actor_id: "user",
				type: "USER_INTERRUPT",
				payload: {},
			}, turn.threadId);
			turn.reactor.interrupt();
		}
		this._idleCompactionAbort?.abort();
	}

	/**
	 * Inject a steer message — interrupts the current turn and delivers the message
	 * as a follow-up after the current turn settles.
	 */
	steer(text: string, images?: ImageContent[], files?: FileAttachment[], origin?: InteractionOrigin, threadId?: string): void {
		const targetThread = threadId ?? this.getProjection().getDescriptor().thread_id;
		if (!this.isThreadRunning(targetThread)) {
			// Idle: there is no turn to interrupt and no live reactor to pick up a
			// bare USER_MESSAGE — run it as a normal prompt cycle so it is actually
			// answered. If we lose a race with a concurrent prompt(), queue it as a
			// follow-up instead. Only the already-processing race is downgraded —
			// real prompt failures (LLM/tool errors) must not be silently re-queued.
			this.prompt(text, images, files, threadId, origin).catch((err: unknown) => {
				if (err instanceof Error && err.message.includes("already processing")) {
					this.followUp(text, images, files, origin, threadId);
				}
			});
			return;
		}
		this._appendForThread({
			actor_id: "user",
			type: "USER_INTERRUPT",
			payload: { content: text, images, files, reason: "steer", ...(origin && { interaction_origin: origin }) },
		}, targetThread);
	}

	/** Queued follow-up/steer entries for the active thread (or a specific thread). */
	get pendingFollowUps(): Array<{ kind: "steer" | "followUp"; content: string | unknown[]; sourceEventId?: string }> {
		return this.getPendingFollowUps();
	}

	getPendingFollowUps(threadId?: string): Array<{ kind: "steer" | "followUp"; content: string | unknown[]; sourceEventId?: string }> {
		return this._resolveTargetTurn(threadId)?.reactor.pendingFollowUps ?? [];
	}

	/**
	 * Clear the pending follow-up queue and record a USER_FOLLOWUP_DROPPED event so
	 * reactor restarts do not resurrect the cleared messages. Returns the cleared
	 * entries split by kind (for the UI to restore them into the editor).
	 */
	clearQueuedFollowUps(threadId?: string): {
		steering: Array<{ content: string | unknown[]; sourceEventId?: string }>;
		followUp: Array<{ content: string | unknown[]; sourceEventId?: string }>;
	} {
		const turn = this._resolveTargetTurn(threadId);
		const entries = turn?.reactor.pendingFollowUps ?? [];
		if (entries.length === 0) return { steering: [], followUp: [] };

		turn?.reactor.clearFollowUpQueue();
		const droppedIds = entries
			.map((e) => e.sourceEventId)
			.filter((id): id is string => typeof id === "string");
		if (droppedIds.length > 0) {
			this._appendForThread({
				actor_id: "runtime",
				type: "USER_FOLLOWUP_DROPPED",
				payload: { dropped_event_ids: droppedIds, reason: "user_clear" },
			}, turn?.threadId ?? threadId);
		}
		return {
			steering: entries.filter((e) => e.kind === "steer").map(({ content, sourceEventId }) => ({ content, sourceEventId })),
			followUp: entries.filter((e) => e.kind === "followUp").map(({ content, sourceEventId }) => ({ content, sourceEventId })),
		};
	}

	/**
	 * Cancel ONE queued follow-up by its source event id. Removes it from the
	 * in-memory queue and records a USER_FOLLOWUP_DROPPED event so reactor
	 * restarts do not resurrect it. Returns true when an entry was removed.
	 */
	cancelQueuedFollowUp(sourceEventId: string, threadId?: string): boolean {
		return this._takeQueuedFollowUp(sourceEventId, "user_cancel", threadId) !== undefined;
	}

	/**
	 * Promote ONE queued follow-up to a steer: remove it from the queue (with a
	 * USER_FOLLOWUP_DROPPED so it cannot be resurrected or double-delivered) and
	 * re-inject its content via steer() — which interrupts the running turn and
	 * delivers the message immediately after it settles. Returns false when the
	 * entry is gone (already drained into a turn or cancelled) — in that case
	 * nothing is injected: the message is either already being answered or was
	 * deliberately removed.
	 */
	steerQueuedFollowUp(sourceEventId: string, threadId?: string): boolean {
		const turn = this._resolveTargetTurn(threadId);
		const targetThread = turn?.threadId ?? threadId;
		const entry = this._takeQueuedFollowUp(sourceEventId, "promoted_to_steer", targetThread);
		if (!entry) return false;
		if (!turn) {
			// Idle: nothing to interrupt — same fallback as steer(-while-idle).
			const text = typeof entry.content === "string"
				? entry.content
				: entry.content
					.map((b) => (b && typeof b === "object" && "text" in b && typeof (b as { text: unknown }).text === "string" ? (b as { text: string }).text : ""))
					.filter(Boolean)
					.join("\n");
			this.steer(text, entry.images as ImageContent[] | undefined, undefined, undefined, targetThread);
			return true;
		}
		// Mid-turn: append USER_INTERRUPT ourselves (steer path) so we know the
		// event id. Store subscribers run synchronously, so by the time append
		// returns, the reactor has re-queued the content at the END of the
		// follow-up queue keyed by this event id — promote it to the FRONT,
		// otherwise "send NOW" would paradoxically run last behind every other
		// queued message (the drain delivers front-first).
		const interruptEvent = this._appendForThread({
			actor_id: "user",
			type: "USER_INTERRUPT",
			payload: { content: entry.content, images: entry.images, reason: "steer" },
		}, turn.threadId);
		turn.reactor.promoteFollowUpToFront(interruptEvent.event_id);
		return true;
	}

	/** Atomically remove a queued entry by source event id, recording WHY. */
	private _takeQueuedFollowUp(
		sourceEventId: string,
		reason: "user_cancel" | "promoted_to_steer",
		threadId?: string,
	): import("./turn-state.js").FollowUpEntry | undefined {
		const turn = this._resolveTargetTurn(threadId);
		const entry = turn?.reactor.takeFollowUp(sourceEventId);
		if (entry) {
			this._appendForThread({
				actor_id: "runtime",
				type: "USER_FOLLOWUP_DROPPED",
				payload: { dropped_event_ids: [sourceEventId], reason },
			}, turn?.threadId ?? threadId);
		}
		return entry;
	}

	/**
	 * Queue a follow-up message — delivered after the current turn naturally completes.
	 * If the runtime is not processing, queues it for the next prompt.
	 */
	followUp(text: string, images?: ImageContent[], files?: FileAttachment[], origin?: InteractionOrigin, threadId?: string): void {
		const targetThread = threadId ?? this.getProjection().getDescriptor().thread_id;
		this._appendForThread({
			actor_id: "user",
			type: "USER_FOLLOWUP_QUEUED",
			payload: { content: text, images, files, run_id: this._runId, ...(origin && { interaction_origin: origin }) },
		}, targetThread);
	}

	/**
	 * Request context compaction. The active reactor handles this immediately when
	 * running; otherwise the request is recorded for the event stream.
	 */
	compact(options?: RuntimeCompactOptions): void {
		const targetThread = this.getProjection().getDescriptor().thread_id;
		const requested = this._appendForThread({
			actor_id: "user",
			type: "COMPACTION_REQUESTED",
			payload: {
				reason: options?.reason ?? "manual",
				token_count: options?.token_count ?? 0,
			},
		}, targetThread);
		// A live reactor consumes COMPACTION_REQUESTED via its subscription. With
		// no reactor on this thread (idle — the common case for a manual /compact between turns)
		// the event used to be recorded and silently never handled. Run the
		// compaction inline instead so idle /compact actually compacts.
		if (!this._activeTurns.has(targetThread) && !this._idleCompaction) {
			this._idleCompaction = this._runIdleCompaction(requested.event_id, options?.reason ?? "manual", options?.token_count ?? 0)
				.finally(() => {
					this._idleCompaction = undefined;
					this._idleCompactionAbort = undefined;
					if (this._activeTurns.size === 0 && this._pendingThreads.size === 0) {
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
	private async _runIdleCompaction(causedBy: string, reason: "manual" | "threshold" | "overflow", tokenCount: number): Promise<void> {
		const abortController = new AbortController();
		this._idleCompactionAbort = abortController;
		try {
			this.store.append({
				actor_id: "compactor",
				type: "COMPACTION_START",
				payload: { token_count: tokenCount },
				caused_by: causedBy,
			});
			const policy = this._buildCompactionPolicy(this.getProjection());
			// Summarization is mechanical — it must not burn the session
			// thinking budget. thinking:max can spend the whole completion
			// budget on reasoning and return stop_reason:"length" with an
			// empty body ("Summarization produced an empty summary" observed
			// live). Force thinking off for the compaction call and restore
			// the level afterwards.
			const previousThinking = this.config.model.thinking_level;
			let outcome;
			try {
				this.config.model.thinking_level = "off";
				outcome = await compactWithDeadline(policy, reason, abortController);
			} finally {
				this.config.model.thinking_level = previousThinking;
			}
			this.store.append({
				actor_id: "compactor",
				type: "COMPACTION_END",
				payload: { ...outcome },
				caused_by: causedBy,
			});
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			try {
				this.store.append({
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
				// The store is already closed (runtime disposed mid-compaction) —
				// there is nothing left to record the abort on. Expected at
				// shutdown; not an error.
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
			thread_id: "default",
			workspace_id: this.store.workspace_id,
			event_range: { start_event_id: "ORIGIN", end_event_id: "HEAD" },
			created_by: "user_explicit",
			created_at: Date.now(),
		};
		return new SessionProjection(this.store, desc);
	}

	/**
	 * Wait until the reactor has settled — i.e. an AGENT_TURN_COMPLETED fires AND
	 * no further USER_MESSAGE has been appended in the same tick (e.g. by follow-up draining).
	 */
	private _waitUntilSettled(threadId?: () => string | undefined, turn?: ActiveTurn): Promise<void> {
		return new Promise<void>((resolve) => {
			if (turn) turn.resolveSettled = resolve;
			let pendingCheck = false;
			const unsub = this.store.subscribe(
				(event) => {
					const expectedThread = threadId?.();
					if (expectedThread && event.thread_id && event.thread_id !== expectedThread) return;
					if (pendingCheck) return;
					pendingCheck = true;
					queueMicrotask(() => {
						pendingCheck = false;
						const reactor = turn?.reactor;
						const followUpsRemaining = reactor?.pendingFollowUpCount ?? 0;
						if (followUpsRemaining > 0) return;
						const retriesRemaining = reactor?.pendingRetryCount ?? 0;
						if (retriesRemaining > 0) return;
						// A compaction triggered by the completed turn may still be running —
						// the runtime is not idle until it finishes (it may deliver follow-ups
						// queued while it ran).
						if (reactor?.isCompacting) return;
						// Scope to this prompt's thread so concurrent threads on the same
						// store cannot stall (or prematurely settle) this wait.
						const thread = threadId?.();
						const lastMsg = this.store.query({ types: ["USER_MESSAGE"], thread_id: thread, reverse: true, limit: 1 })[0];
						const lastCompleted = this.store.query({
							types: ["AGENT_TURN_COMPLETED"],
							thread_id: thread,
							reverse: true,
							limit: 1,
						})[0];
						if (lastMsg && lastCompleted && lastMsg.sequence > lastCompleted.sequence) return;
						unsub();
						resolve();
					});
				},
				// COMPACTION_END/ABORTED re-run the check so we don't hang when compaction
				// outlives the last AGENT_TURN_COMPLETED.
				{ types: ["AGENT_TURN_COMPLETED", "COMPACTION_END", "COMPACTION_ABORTED"] },
			);
			if (turn) turn.subscription = unsub;
		});
	}

	/**
	 * Approve a pending intent.
	 */
	approve(intentEventId: string, options?: { scope?: "once" | "session"; category?: string }): void {
		const intentEvent = this.rawStore.get(intentEventId);
		this._appendForThread({
			actor_id: "user",
			type: "USER_APPROVAL",
			payload: {
				intent_event_id: intentEventId,
				scope: options?.scope ?? "once",
				category: options?.category,
			},
		}, intentEvent?.thread_id);
	}

	/**
	 * Reject a pending intent.
	 */
	reject(intentEventId: string): void {
		const intentEvent = this.rawStore.get(intentEventId);
		this._appendForThread({
			actor_id: "user",
			type: "USER_REJECTION",
			payload: { intent_event_id: intentEventId },
		}, intentEvent?.thread_id);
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

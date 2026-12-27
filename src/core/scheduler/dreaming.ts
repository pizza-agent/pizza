import type { MainDreamState } from "../../../packages/protocol/index.js";
import { collectDreamTurns, DREAM_PROMPT, prepareDream } from "../agent/dream.js";
import type { DreamRunEvent } from "../event-store/events.js";
import type { EventStore } from "../event-store/store.js";
import type { EventType, TokenUsage } from "../event-store/types.js";
import type { LLMClient, ModelConfig } from "../runtime/llm-types.js";
import type { MainAgentRoots } from "../session/session-facade.js";
import { pendingDream, readDreamState, writeDreamState } from "./dream-state.js";

const activity: EventType[] = [
	"USER_MESSAGE", "USER_INTERRUPT", "USER_FOLLOWUP_QUEUED", "AGENT_TURN_REQUESTED",
	"AGENT_TURN_COMPLETED", "COMPACTION_REQUESTED", "COMPACTION_START", "COMPACTION_END",
];

interface DreamOptions {
	roots: MainAgentRoots;
	store: EventStore;
	busy: () => boolean;
	model: () => ModelConfig;
	client: () => LLMClient | undefined;
}

/** Owned by Main's persistent session. This calls the model directly, never
 * starting an agent turn, loading tools or changing the user's active thread. */
export class MainDreaming {
	private timer?: ReturnType<typeof setInterval>;
	private active?: AbortController;
	private disposed = false;
	private canDispatch = () => true;

	constructor(private readonly options: DreamOptions) {}

	get state(): MainDreamState {
		const state = readDreamState(this.options.roots.mainDir);
		if (state.status === "running" && !this.active) state.status = "interrupted";
		return state;
	}

	setEnabled(enabled: boolean): MainDreamState {
		const state = { ...this.state, enabled };
		if (!enabled && state.status === "running") state.status = "interrupted";
		writeDreamState(this.options.roots.mainDir, state);
		if (!enabled) this.active?.abort();
		return state;
	}

	start(canDispatch = () => true): void {
		if (this.timer || this.disposed) return;
		this.canDispatch = canDispatch;
		const check = () => {
			void this.tick().catch(() => console.warn("[dreaming] Could not persist the nightly review status"));
		};
		this.timer = setInterval(check, 60_000);
		this.timer.unref();
		check();
	}

	dispose(): void {
		this.disposed = true;
		clearInterval(this.timer);
		this.active?.abort();
	}

	private record(payload: DreamRunEvent["payload"]): void {
		const { usage: _usage, ...summary } = payload;
		const { store, roots } = this.options;
		writeDreamState(roots.mainDir, { enabled: this.state.enabled, ...summary });
		store.append({ type: "DREAM_RUN", actor_id: "runtime", payload });
	}

	async tick(now = Date.now()): Promise<void> {
		if (this.disposed || this.active || !this.canDispatch() || this.options.busy()) return;
		const { store, roots } = this.options;
		const day = pendingDream(roots.mainDir, now);
		if (!day) return;
		const last = store.query({ types: activity, reverse: true, limit: 1 })[0];
		if (last && now - last.timestamp < 30 * 60_000) return;
		const previous = store.query({ types: ["DREAM_RUN"], reverse: true, limit: 1 })[0] as DreamRunEvent | undefined;
		if (previous && previous.payload.date >= day.date) {
			const { usage: _usage, ...summary } = previous.payload;
			writeDreamState(roots.mainDir, { enabled: true, ...summary });
			return;
		}

		const { date } = day;
		const controller = new AbortController();
		this.active = controller;
		const unsubscribe = store.subscribe(() => controller.abort(), { types: activity });
		const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(120_000)]);
		let usage: TokenUsage | undefined;
		try {
			const turns = collectDreamTurns(store, day);
			// Claim the date synchronously before any async work. Never bill for
			// another try after interruption, failure or a process restart.
			this.record({ date, status: "running" });
			const dream = await prepareDream(roots, day, store, turns, signal);
			signal.throwIfAborted();
			if (!dream) {
				this.record({ date, status: "completed" });
				return;
			}
			if (!this.canDispatch() || this.options.busy()) controller.abort();
			signal.throwIfAborted();
			if (!turns.length) {
				// Exact deduplication and explicit expiry require no provider.
				const counts = await dream.save();
				this.record({ date, status: counts ? "completed" : "empty", ...counts });
				return;
			}
			const client = this.options.client();
			if (!client) throw new Error("No model configured");
			const result = await client.complete({
				model: this.options.model(), tools: [], maxTokens: 2048, disableThinking: true, signal,
				systemPrompt: DREAM_PROMPT, messages: [{ role: "user", content: dream.input(), timestamp: now }],
			});
			usage = result.usage;
			if (!this.canDispatch() || this.options.busy()) controller.abort();
			signal.throwIfAborted();
			if (result.stopReason !== "stop") throw new Error("Incomplete review");
			const text = result.content.filter(block => block.type === "text").map(block => block.text).join("");
			const counts = await dream.save(text);
			this.record({ date, status: "completed", ...counts, usage });
		} catch {
			if (!this.disposed) this.record({ date, status: controller.signal.aborted ? "interrupted" : "failed", usage });
		} finally {
			unsubscribe();
			this.active = undefined;
		}
	}
}

import { describe, expect, it } from "vitest";
import { SqliteEventStore } from "../src/core/event-store/sqlite-store.js";
import { SessionScopedStore } from "../src/core/event-store/session-scoped-store.js";
import { SessionProjection } from "../src/core/projection/session-projection.js";
import { CompactionEngine } from "../src/core/compaction/compaction-engine.js";
import type { LLMClient, LLMResponse } from "../src/core/runtime/llm-types.js";
import type { SessionDescriptor } from "../src/core/projection/types.js";
import type { EventStore } from "../src/core/event-store/store.js";

function makeStore(name: string): EventStore & { close(): void } {
	const raw = new SqliteEventStore(name, ":memory:");
	const scoped = new SessionScopedStore(raw, "sess_test");
	return Object.assign(scoped, { close: () => raw.close() });
}

function createProjection(store: EventStore): SessionProjection {
	const descriptor: SessionDescriptor = {
		session_id: "sess_test",
		workspace_id: store.workspace_id,
		created_by: "user_explicit",
		status: "active",
		created_at: Date.now(),
	};
	return new SessionProjection(store, descriptor);
}

function appendAssistant(store: EventStore, text: string): void {
	store.append({
		actor_id: "coder_agent",
		type: "AGENT_MESSAGE_END",
		payload: {
			content: [{ type: "text", text }],
			model: { provider: "test", model_id: "test" },
			usage: { input: 100, output: 50, cache_read: 0, cache_write: 0, total: 150, cost: 0 },
			stop_reason: "stop",
		},
	});
}

function appendToolRound(store: EventStore, id: string, path: string, output: string) {
	store.append({
		actor_id: "coder_agent",
		type: "AGENT_MESSAGE_END",
		payload: {
			content: [{ type: "tool_call", id, name: "read", arguments: { path } }],
			model: { provider: "test", model_id: "test" },
			usage: { input: 0, output: 0, cache_read: 0, cache_write: 0, total: 0, cost: 0 },
			stop_reason: "tool_use",
		},
	});
	return store.append({
		actor_id: "runtime",
		type: "TOOL_EXECUTION_END",
		payload: { tool_call_id: id, tool_name: "read", result: [{ type: "text", text: output }], is_error: false, duration_ms: 1 },
	});
}

function appendWriteRound(store: EventStore, id: string, content: string) {
	const call = store.append({
		actor_id: "coder_agent",
		type: "AGENT_MESSAGE_END",
		payload: {
			content: [
				{
					type: "tool_call",
					id,
					name: "cli",
					arguments: { command: `_write src/generated.ts --content ${content}` },
				},
			],
			model: { provider: "test", model_id: "test" },
			usage: { input: 0, output: 0, cache_read: 0, cache_write: 0, total: 0, cost: 0 },
			stop_reason: "tool_use",
		},
	});
	store.append({
		actor_id: "runtime",
		type: "TOOL_EXECUTION_END",
		payload: { tool_call_id: id, tool_name: "cli", result: [{ type: "text", text: "wrote 40000 bytes" }], is_error: false, duration_ms: 1 },
	});
	return call;
}

function failingLlm(): LLMClient & { calls: number } {
	const client = {
		calls: 0,
		async complete(): Promise<LLMResponse> {
			client.calls++;
			return {
				content: [{ type: "text", text: "## Goal\nLLM summary" }],
				provider: "test",
				model: "test",
				usage: { input: 1, output: 1, cache_read: 0, cache_write: 0, total: 2, cost: 0 },
				stopReason: "stop",
			};
		},
	};
	return client;
}

function toolResultTexts(projection: SessionProjection): string[] {
	return projection
		.buildContext()
		.messages.filter((m) => m.role === "toolResult")
		.map((m) => (m as { content: Array<{ text?: string }> }).content.map((c) => c.text ?? "").join(""));
}

describe("CompactionEngine tool-result masking", () => {
	function seed(store: SqliteEventStore) {
		store.append({ actor_id: "user", type: "USER_MESSAGE", payload: { content: "read the files" } });
		const big = appendToolRound(store, "call_big", "src/big.ts", "x".repeat(40_000));
		const small = appendToolRound(store, "call_small", "src/small.ts", "tiny");
		store.append({ actor_id: "user", type: "USER_MESSAGE", payload: { content: "now continue" } });
		const recent = appendToolRound(store, "call_recent", "src/recent.ts", "y".repeat(2_000));
		appendAssistant(store, "done");
		return { big, small, recent };
	}

	it("hybrid: masks old large tool results without calling the LLM when that is enough", async () => {
		const store = makeStore("compaction-mask");
		const { big } = seed(store);
		const llm = failingLlm();
		const projection = createProjection(store);
		const engine = new CompactionEngine({
			store,
			projection,
			llmClient: llm,
			model: { provider: "test", model_id: "test" },
			settings: { contextWindow: 20_000, reserveTokens: 0, keepRecentTokens: 1_000 },
		});

		const outcome = await engine.compact("threshold", new AbortController().signal);

		expect(llm.calls).toBe(0);
		expect(outcome.mode).toBe("mask");
		expect(outcome.masked_count).toBe(1);
		expect(outcome.tokens_after!).toBeLessThan(outcome.tokens_before);

		store.append({ actor_id: "compactor", type: "COMPACTION_END", payload: { ...outcome } });
		const texts = toolResultTexts(projection);
		expect(texts[0]).toContain("Tool result cleared");
		expect(texts[0]).toContain('path="src/big.ts"');
		expect(texts[1]).toBe("tiny");
		expect(texts[2]).toBe("y".repeat(2_000));
		// No LLM summary is injected and the raw stored event is untouched,
		// but the mask COMPACTION_END itself stays in the projection as a
		// compactionSummary boundary card — it is the only persistent evidence
		// the compaction happened (mask compaction is instantaneous, so the
		// "Auto-compacting…" loader never becomes visible to the user).
		const messages = projection.buildContext().messages;
		expect(messages.some((m) => m.role === "compactionSummary")).toBe(true);
		expect(messages.filter((m) => m.role === "user")).toHaveLength(2);
		expect((store.get(big.event_id)!.payload as { result: Array<{ text: string }> }).result[0]!.text).toHaveLength(40_000);
		store.close();
	});

	it("hybrid: falls back to LLM summary when masking is not enough", async () => {
		const store = makeStore("compaction-mask-fallback");
		seed(store);
		const llm = failingLlm();
		const engine = new CompactionEngine({
			store,
			projection: createProjection(store),
			llmClient: llm,
			model: { provider: "test", model_id: "test" },
			settings: { contextWindow: 100, reserveTokens: 0, keepRecentTokens: 100 },
		});

		const outcome = await engine.compact("threshold", new AbortController().signal);

		expect(llm.calls).toBe(1);
		expect(outcome.mode).toBeUndefined();
		expect(outcome.summary).toContain("LLM summary");
		store.close();
	});

	it("hybrid: masks large old tool-call arguments while keeping the path", async () => {
		const store = makeStore("compaction-arg-mask");
		store.append({ actor_id: "user", type: "USER_MESSAGE", payload: { content: "write the generated file" } });
		const content = "x".repeat(40_000);
		const callEvent = appendWriteRound(store, "call_write", content);
		appendAssistant(store, "done");

		const engine = new CompactionEngine({
			store,
			projection: createProjection(store),
			llmClient: failingLlm(),
			model: { provider: "test", model_id: "test" },
			settings: { contextWindow: 20_000, reserveTokens: 0, keepRecentTokens: 1 },
		});

		const outcome = await engine.compact("threshold", new AbortController().signal);
		expect(outcome.mode).toBe("mask");
		expect(outcome.masked_count).toBe(0);
		expect(outcome.masked_args_count).toBe(1);
		expect(outcome.summary).toContain("1 old tool-call argument set(s)");
		expect(outcome.tokens_after!).toBeLessThan(outcome.tokens_before / 4);

		store.append({ actor_id: "compactor", type: "COMPACTION_END", payload: { ...outcome } });
		const messages = createProjection(store).buildContext().messages;
		const call = messages
			.filter((message) => message.role === "assistant")
			.flatMap((message) => (message as { content: Array<{ type: string; arguments?: Record<string, unknown> }> }).content)
			.find((block) => block.type === "toolCall");
		expect(call).toBeDefined();
		const command = String((call!.arguments as { command: string }).command);
		expect(command).toContain("_write src/generated.ts");
		expect(command).toContain("chars cleared from old context");
		expect(command).not.toContain(content);

		const raw = store.get(callEvent.event_id)!;
		const rawCall = (raw.payload as { content: Array<{ arguments: { command: string } }> }).content[0]!;
		expect(rawCall.arguments.command).toContain(content);
		store.close();
	});

	it("a mask-mode COMPACTION_END does not bound a later summary", async () => {
		// Regression: findLastIndex previously treated ANY COMPACTION_END as the
		// compactable boundary — including mask-mode ones. A mask followed by a
		// summary would then "summarize" only the few events after the mask and
		// return tokens_after LARGER than tokens_before.
		const store = makeStore("compaction-mask-boundary");
		store.append({ actor_id: "user", type: "USER_MESSAGE", payload: { content: "important old request" } });
		appendAssistant(store, "old answer");
		store.append({
			actor_id: "compactor",
			type: "COMPACTION_END",
			payload: {
				mode: "mask",
				summary: "Cleared 1 old tool result(s)",
				first_kept_event_id: "whatever",
				mask_before_event_id: "whatever",
				tokens_before: 5000,
				tokens_after: 4000,
			},
		});
		store.append({ actor_id: "user", type: "USER_MESSAGE", payload: { content: "new context ".repeat(80) } });
		appendAssistant(store, "new answer ".repeat(40));
		const recent = store.append({ actor_id: "user", type: "USER_MESSAGE", payload: { content: "recent request" } });
		appendAssistant(store, "recent answer");

		let prompt = "";
		const llmClient: LLMClient = {
			async complete(request): Promise<LLMResponse> {
				const message = request.messages[0];
				prompt = typeof message.content === "string" ? message.content : message.content.map((block) => "text" in block ? block.text : "").join("\n");
				return {
					content: [{ type: "text", text: "summary" }],
					provider: "test",
					model: "test",
					usage: { input: 1, output: 1, cache_read: 0, cache_write: 0, total: 2, cost: 0 },
					stopReason: "stop",
				};
			},
		};

		const engine = new CompactionEngine({
			store,
			projection: createProjection(store),
			llmClient,
			model: { provider: "test", model_id: "test" },
			settings: { keepRecentTokens: 10, strategy: "summary" },
		});

		const result = await engine.compact("manual", new AbortController().signal);

		// The pre-mask "important old request" must still be inside the
		// summarized range — not excluded by the mask-mode boundary.
		expect(prompt).toContain("important old request");
		expect(result.first_kept_event_id).toBe(recent.event_id);
		expect(result.tokens_after).toBeLessThan(result.tokens_before);
		store.close();
	});

	it("summary strategy never masks", async () => {
		const store = makeStore("compaction-summary-only");
		seed(store);
		const llm = failingLlm();
		const engine = new CompactionEngine({
			store,
			projection: createProjection(store),
			llmClient: llm,
			model: { provider: "test", model_id: "test" },
			settings: { contextWindow: 20_000, reserveTokens: 0, keepRecentTokens: 1_000, strategy: "summary" },
		});

		const outcome = await engine.compact("manual", new AbortController().signal);
		expect(llm.calls).toBe(1);
		expect(outcome.mode).toBeUndefined();
		store.close();
	});

	it("mask boundaries never move backwards across compactions", async () => {
		const store = makeStore("compaction-mask-monotonic");
		const { recent } = seed(store);
		const projection = createProjection(store);
		store.append({
			actor_id: "compactor",
			type: "COMPACTION_END",
			payload: { mode: "mask", summary: "", first_kept_event_id: "", tokens_before: 0, mask_before_event_id: recent.event_id, mask_min_chars: 500 },
		});
		store.append({
			actor_id: "compactor",
			type: "COMPACTION_END",
			payload: { mode: "mask", summary: "", first_kept_event_id: "", tokens_before: 0, mask_before_event_id: store.query({ types: ["USER_MESSAGE"] })[0]!.event_id, mask_min_chars: 500 },
		});
		const texts = toolResultTexts(projection);
		expect(texts[0]).toContain("Tool result cleared");
		expect(texts[2]).toBe("y".repeat(2_000));
		store.close();
	});
});

describe("CompactionEngine", () => {
	it("generates a summary and returns an event boundary without deleting events", async () => {
		const store = makeStore("compaction-engine");
		const oldMessage = "old context ".repeat(80);
		const first = store.append({ actor_id: "user", type: "USER_MESSAGE", payload: { content: oldMessage } });
		appendAssistant(store, "old answer ".repeat(40));
		const kept = store.append({ actor_id: "user", type: "USER_MESSAGE", payload: { content: "recent request" } });
		appendAssistant(store, "recent answer");

		let prompt = "";
		const llmClient: LLMClient = {
			async complete(request): Promise<LLMResponse> {
				const message = request.messages[0];
				prompt = typeof message.content === "string" ? message.content : message.content.map((block) => "text" in block ? block.text : "").join("\n");
				return {
					content: [{ type: "text", text: "## Goal\nSummarized old context" }],
					provider: "test",
					model: "test",
					usage: { input: 1, output: 1, cache_read: 0, cache_write: 0, total: 2, cost: 0 },
					stopReason: "stop",
				};
			},
		};

		const engine = new CompactionEngine({
			store,
			projection: createProjection(store),
			llmClient,
			model: { provider: "test", model_id: "test" },
			settings: { keepRecentTokens: 10 },
		});

		const result = await engine.compact("manual", new AbortController().signal);

		expect(result.summary).toContain("Summarized old context");
		expect(result.first_kept_event_id).toBe(kept.event_id);
		expect(result.tokens_before).toBeGreaterThan(0);
		expect(result.tokens_after).toBeGreaterThan(0);
		expect(store.get(first.event_id)).toBeDefined();
		expect(prompt).toContain("<conversation>");
		expect(prompt).toContain(oldMessage.trim());
		store.close();
	});

	it("updates an existing compaction summary on subsequent compactions", async () => {
		const store = makeStore("compaction-engine-previous");
		const kept = store.append({ actor_id: "user", type: "USER_MESSAGE", payload: { content: "kept old request" } });
		store.append({
			actor_id: "compactor",
			type: "COMPACTION_END",
			payload: {
				summary: "Previous summary",
				first_kept_event_id: kept.event_id,
				tokens_before: 5000,
				tokens_after: 500,
			},
		});
		store.append({ actor_id: "user", type: "USER_MESSAGE", payload: { content: "new context ".repeat(80) } });
		appendAssistant(store, "new answer ".repeat(40));
		const recent = store.append({ actor_id: "user", type: "USER_MESSAGE", payload: { content: "recent request" } });
		appendAssistant(store, "recent answer");

		let prompt = "";
		const llmClient: LLMClient = {
			async complete(request): Promise<LLMResponse> {
				const message = request.messages[0];
				prompt = typeof message.content === "string" ? message.content : message.content.map((block) => "text" in block ? block.text : "").join("\n");
				return {
					content: [{ type: "text", text: "Updated summary" }],
					provider: "test",
					model: "test",
					usage: { input: 1, output: 1, cache_read: 0, cache_write: 0, total: 2, cost: 0 },
					stopReason: "stop",
				};
			},
		};

		const engine = new CompactionEngine({
			store,
			projection: createProjection(store),
			llmClient,
			model: { provider: "test", model_id: "test" },
			settings: { keepRecentTokens: 10 },
		});

		const result = await engine.compact("threshold", new AbortController().signal);

		expect(result.summary).toBe("Updated summary");
		expect(result.first_kept_event_id).toBe(recent.event_id);
		expect(prompt).toContain("<previous-summary>");
		expect(prompt).toContain("Previous summary");
		store.close();
	});
});

describe("tool-result masking projection semantics", () => {
	function maskEnd(store: SqliteEventStore, beforeId: string, minChars: number) {
		store.append({
			actor_id: "compactor",
			type: "COMPACTION_END",
			payload: { mode: "mask", summary: "", first_kept_event_id: "", tokens_before: 0, mask_before_event_id: beforeId, mask_min_chars: minChars },
		});
	}

	it("a later mask with a higher min-chars does not un-mask earlier results", () => {
		const store = makeStore("mask-min-chars");
		store.append({ actor_id: "user", type: "USER_MESSAGE", payload: { content: "go" } });
		appendToolRound(store, "c1", "a.ts", "m".repeat(800));
		const next = store.append({ actor_id: "user", type: "USER_MESSAGE", payload: { content: "next" } });
		maskEnd(store, next.event_id, 500);
		maskEnd(store, next.event_id, 5_000);
		expect(toolResultTexts(createProjection(store))[0]).toContain("Tool result cleared");
		store.close();
	});

	it("a summary compaction after a mask keeps masking the retained range and injects only the summary", () => {
		const store = makeStore("mask-then-summary");
		store.append({ actor_id: "user", type: "USER_MESSAGE", payload: { content: "old" } });
		const kept = store.append({ actor_id: "user", type: "USER_MESSAGE", payload: { content: "kept" } });
		appendToolRound(store, "c1", "a.ts", "m".repeat(800));
		const next = store.append({ actor_id: "user", type: "USER_MESSAGE", payload: { content: "next" } });
		maskEnd(store, next.event_id, 500);
		store.append({
			actor_id: "compactor",
			type: "COMPACTION_END",
			payload: { summary: "S", first_kept_event_id: kept.event_id, tokens_before: 1, tokens_after: 1 },
		});

		const projection = createProjection(store);
		const messages = projection.buildContext().messages;
		// Two boundary cards: the mask compaction's own marker plus the
		// summary compaction. The summary remains the context boundary —
		// nothing before first_kept_event_id leaks through.
		expect(messages.filter((m) => m.role === "compactionSummary")).toHaveLength(2);
		expect(messages.filter((m) => m.role === "compactionSummary" && m.summary === "S")).toHaveLength(1);
		expect(JSON.stringify(messages)).not.toContain('"old"');
		expect(toolResultTexts(projection)[0]).toContain("Tool result cleared");
		store.close();
	});

	it("tool_use / tool_result pairing survives masking", () => {
		const store = makeStore("mask-pairing");
		store.append({ actor_id: "user", type: "USER_MESSAGE", payload: { content: "go" } });
		appendToolRound(store, "c1", "a.ts", "m".repeat(800));
		const next = store.append({ actor_id: "user", type: "USER_MESSAGE", payload: { content: "next" } });
		maskEnd(store, next.event_id, 500);
		const messages = createProjection(store).buildContext().messages;
		const assistantIdx = messages.findIndex((m) => m.role === "assistant");
		const result = messages[assistantIdx + 1] as { role: string; toolCallId: string };
		expect(result.role).toBe("toolResult");
		expect(result.toolCallId).toBe("c1");
		store.close();
	});
});

describe("degenerate window/reserve edge cases", () => {
	it("does not degenerate the threshold to zero when reserve exceeds the window", async () => {
		const { CompactionEngine } = await import("../src/core/compaction/compaction-engine.js");
		const engine = new CompactionEngine({
			projection: { buildContext: () => ({ messages: [], events: [], contextPrefixEventCount: 0 }) } as any,
			llmClient: {} as any,
			model: { provider: "t", model_id: "m" } as any,
			getContextWindow: () => 16000,
			settings: { reserveTokens: 16384 }, // bigger than the window
		});
		const t = engine.threshold();
		// uncapped: (16000-16384)/16000 → clamps to 0 → always fires
		expect(t).toBeGreaterThan(0);
		expect(t).toBeLessThanOrEqual(1);
	});

	it("uses a proportional reserve when reserveTokens is not configured", async () => {
		const { CompactionEngine } = await import("../src/core/compaction/compaction-engine.js");
		const engine = new CompactionEngine({
			projection: { buildContext: () => ({ messages: [], events: [], contextPrefixEventCount: 0 }) } as any,
			llmClient: {} as any,
			model: { provider: "t", model_id: "m" } as any,
			getContextWindow: () => 524288,
			settings: {},
		});
		// Default reserve is 20% of the window → trigger at 80%, not at
		// window − 16k (~97%) which used to delay compaction until the
		// context was effectively full on large-window models.
		expect(engine.threshold()).toBeCloseTo(0.8, 5);
	});

	it("explicit reserveTokens still wins over the proportional default", async () => {
		const { CompactionEngine } = await import("../src/core/compaction/compaction-engine.js");
		const engine = new CompactionEngine({
			projection: { buildContext: () => ({ messages: [], events: [], contextPrefixEventCount: 0 }) } as any,
			llmClient: {} as any,
			model: { provider: "t", model_id: "m" } as any,
			getContextWindow: () => 100000,
			settings: { reserveTokens: 10000 },
		});
		expect(engine.threshold()).toBeCloseTo(0.9, 5);
	});

	it("shouldCompact reserves 20% of the window by default", async () => {
		const { shouldCompact } = await import("../src/core/compaction/compaction.js");
		const settings = { enabled: true, keepRecentTokens: 10000 };
		// window 100000 → trigger above 80000 tokens.
		expect(shouldCompact(79000, 100000, settings)).toBe(false);
		expect(shouldCompact(81000, 100000, settings)).toBe(true);
	});

	it("shouldCompact stays false-ish until real usage under a tiny window", async () => {
		const { shouldCompact } = await import("../src/core/compaction/compaction.js");
		const settings = { enabled: true, reserveTokens: 16384 };
		// With an uncapped reserve this is `tokens > -384` — always true.
		// Capped at 80% of the window the cutoff is 3200.
		expect(shouldCompact(2000, 16000, settings)).toBe(false);
		expect(shouldCompact(15000, 16000, settings)).toBe(true);
	});
});

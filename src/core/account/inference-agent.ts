import { randomUUID } from "node:crypto";
import { createAssistantMessageEventStream, getModels, streamSimple, type Api, type Context, type Model,
	type SimpleStreamOptions, type AssistantMessage } from "@earendil-works/pi-ai/compat";
import type { NativeRoute } from "../../../packages/protocol/inference.js";
import type { AffinityBook } from "./inference-affinity.js";
import { nativePayload } from "../../../packages/protocol/inference-wire.js";

export interface PizzaTurn {
	text: string;
	sessionId: string;
	calls: number;
	pending?: Map<string, string>;
	messages?: Context["messages"];
}

// Never rebuild a signed transcript from unrelated workspace events.
export class PizzaAgent {
	private history: Context["messages"] = [];
	private sessionId?: string;
	private affinity: string = randomUUID();
	private readonly api: Api;
	private readonly template?: Model<Api>;

	constructor(private readonly route: NativeRoute, private readonly id: string, private readonly book?: AffinityBook) {
		const protocol = route.protocol;
		this.api = protocol === "openai-codex-responses" ? "openai-responses" : protocol;
		const provider = protocol === "anthropic-messages" ? "anthropic" : protocol === "openai-completions"
			? "deepseek" : protocol === "openai-codex-responses" ? "openai-codex" : "openai";
		this.template = getModels(provider).find(m => m.id === id);
	}

	private context(turn: PizzaTurn, context: Context): Context {
		const cli = context.tools?.find(t => t.name === "cli");
		if (!cli || !turn.sessionId) throw Error("Pizza Agent requires the desktop CLI");
		const messages = context.messages;
		if (!turn.calls) {
			const last = messages.at(-1);
			if (last?.role !== "user" || last.content !== turn.text || !turn.text) throw Error("Expected an explicit Pizza Agent prompt");
			if (this.sessionId !== turn.sessionId) {
				const saved = this.book?.read(turn.sessionId);
				const restore = saved?.model === this.id && saved.route.route === this.route.route &&
					saved.route.protocol === this.route.protocol;
				this.history = restore ? saved.history : [];
				this.affinity = restore ? saved.id : randomUUID();
			}
			this.sessionId = turn.sessionId;
			turn.messages = [...this.history, { role: "user", content: turn.text, timestamp: last.timestamp }];
		} else {
			const ids = turn.pending;
			if (!ids?.size || !turn.messages || this.sessionId !== turn.sessionId) throw Error("Unexpected Pizza Agent follow-up");
			const results = messages.slice(-ids.size);
			if (results.length !== ids.size) throw Error("Missing CLI result");
			const expected = new Set(ids.keys());
			for (const result of results) {
				if (result.role !== "toolResult" || result.toolName !== "cli" || !expected.delete(result.toolCallId) ||
					result.content.some(b => b.type !== "text")) throw Error("Unexpected CLI result");
				turn.messages.push({ role: "toolResult", toolName: "cli", toolCallId: ids.get(result.toolCallId)!,
					content: result.content.map(b => ({ type: "text", text: b.type === "text" ? b.text : "" })),
					isError: result.isError, timestamp: result.timestamp });
			}
			turn.pending = undefined;
		}
		if (++turn.calls > 12) throw Error("Pizza Agent reached 12 inferences. Send a new message to continue.");
		return {
			systemPrompt: "You are a helpful assistant. Answer directly whenever possible. Use the cli function on the user's computer only when the task requires it. Commands require approval. Use _read, _write, _edit or shell commands. Respect rejected operations. Never ask for secrets.",
			tools: [{ ...cli, description: "Run a command on the user's computer after local approval." }],
			messages: turn.messages,
		};
	}

	stream(turn: PizzaTurn, model: Model<Api>, context: Context, options: SimpleStreamOptions | undefined,
		send: (body: string, signal: AbortSignal) => Promise<Response>) {
		const route = this.route;
		// A fixed CLI declaration works across Responses versions. Avoid the
		// optional mid-transcript tool registration and tool-search features.
		const compat = this.api === "openai-responses" ? { ...this.template?.compat,
			supportsAdditionalTools: false, supportsToolSearch: false, supportsOpenAIGrammarTools: false } : this.template?.compat;
		const native: Model<Api> = { ...model, api: this.api, compat,
			thinkingLevelMap: this.template?.thinkingLevelMap };
		const messages = this.context(turn, context);
		const request = streamSimple(native, messages, {
			apiKey: "pizza-session", transport: "sse", maxRetries: 0, signal: options?.signal,
			reasoning: route.reasoning ? options?.reasoning : undefined, cacheRetention: "short",
			maxTokens: Math.min(options?.maxTokens ?? route.maxOutput, route.maxOutput),
			fetch: async (input, init) => {
				const req = new Request(input, init);
				if (req.method !== "POST") throw Error("Invalid native request");
				const body = await req.json() as { max_tokens: number; thinking?: { type: string; budget_tokens: number } };
				// The Anthropic SDK adds the thinking budget to max_tokens.
				if (route.protocol === "anthropic-messages" && body.max_tokens > route.maxOutput) {
					body.max_tokens = route.maxOutput;
					if (body.thinking?.type === "enabled") {
						if (route.maxOutput < 2048) delete body.thinking;
						else body.thinking.budget_tokens = Math.min(body.thinking.budget_tokens, route.maxOutput - 1024);
					}
				}
				const payload = nativePayload(route, model.id, body);
				return send(JSON.stringify({ version: 2, affinity: this.affinity, route: route.route, protocol: route.protocol, model: model.id, payload }), req.signal);
			},
		});
		const out = createAssistantMessageEventStream();
		// Different providers can return identical call IDs. The EventStore
		// and the approval UI need unique IDs, while upstream expects its own.
		const prefix = randomUUID();
		const local = (reply: AssistantMessage): AssistantMessage => ({ ...reply, content: reply.content.map((block, i) => {
			if (block.type === "toolCall") return { ...block, id: prefix + "-" + i };
			if (block.type === "thinking") return { type: "thinking", thinking: block.thinking };
			return { type: "text", text: block.text };
		}) });
		const fail = (message: AssistantMessage, reason: string) => {
			out.push({ type: "error", reason: "error", error: { ...message, content: [], stopReason: "error", errorMessage: reason } });
		};
		void (async () => {
			for await (const event of request) {
				if (event.type === "done") {
					const reply = event.message;
					const calls = reply.content.filter(block => block.type === "toolCall");
					const ids = calls.map(call => call.id);
					if (calls.some(c => !c.id || c.name !== "cli" || c.argumentsError || typeof c.arguments.command !== "string")
						|| new Set(ids).size !== ids.length || (calls.length > 0 && event.reason !== "toolUse")) {
						return fail(reply, "Invalid Pizza Agent CLI call");
					}
					turn.messages!.push(reply);
					if (calls.length) {
						turn.pending = new Map();
						reply.content.forEach((block, i) => {
							if (block.type === "toolCall") turn.pending!.set(prefix + "-" + i, block.id);
						});
					}
					else {
						this.history = turn.messages!;
						this.book?.save(turn.sessionId, { id: this.affinity, route, model: this.id, history: this.history });
					}
					out.push({ ...event, message: local(reply) });
				} else if (event.type === "error") {
					out.push({ ...event, error: { ...event.error, content: [] } });
				} else if (event.type === "toolcall_end") {
					out.push({ ...event, partial: local(event.partial), toolCall: { ...event.toolCall, id: prefix + "-" + event.contentIndex } });
				} else out.push({ ...event, partial: local(event.partial) });
			}
		})().catch(async () => fail(await request.result(), "Interrupted Pizza Agent stream"));
		return out;
	}
}

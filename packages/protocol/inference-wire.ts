// Shared by the desktop adapters and the Worker. Keep this module portable:
// no Node APIs, model SDK, authentication material or upstream URLs.
import type { CacheRates, InferenceProtocol, NativeCapabilities, NativeRoute } from "./inference.js";

const protocols = ["openai-responses", "openai-codex-responses", "openai-completions", "anthropic-messages"];
const count = (v: unknown, cap: number): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0 && v <= cap;
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

export function capabilities(v: unknown): NativeCapabilities | undefined {
	if (!object(v) || typeof v.protocol !== "string" || !protocols.includes(v.protocol) ||
		typeof v.tools !== "boolean" || typeof v.reasoning !== "boolean" ||
		!count(v.contextWindow, 65536) || !v.contextWindow || !count(v.maxOutput, 4096) || !v.maxOutput) return;
	return { protocol: v.protocol as InferenceProtocol, tools: v.tools, reasoning: v.reasoning,
		contextWindow: v.contextWindow, maxOutput: v.maxOutput };
}

export function opaqueId(value: unknown): value is string {
	return typeof value === "string" && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(value);
}

export function validRoute(v: unknown): v is NativeRoute {
	return !!capabilities(v) && object(v) && opaqueId(v.route);
}

// Preview tariffs, independent of the upstream's currency or subscription.
export function cacheRates(model: string): CacheRates {
	if (/^(deepseek[-/]|.*\/deepseek-)/i.test(model)) return { read: 0.1, write: 1 };
	if (/^(claude[-/]|.*\/claude-)/i.test(model)) return { read: 0.1, write: 1.25 };
	return { read: 0.25, write: 1.25 };
}

// One rounding step to the nearest 0.001 point, once per completed inference.
export function chargeUnits(usage: { input: number; output: number; cacheRead?: number; cacheWrite?: number }, rates?: CacheRates) {
	const { input, output, cacheRead = 0, cacheWrite = 0 } = usage;
	if (!rates) return input + 4 * output;
	const raw = input - cacheRead - cacheWrite;
	if (raw < 0 || cacheRead < 0 || cacheWrite < 0) throw Error("Overlapping cache usage");
	return Math.round(((raw + 4 * output) * 100 + cacheRead * Math.round(100 * rates.read)
		+ cacheWrite * Math.round(100 * rates.write)) / 100);
}

function check(ok: unknown): asserts ok {
	if (!ok) throw Error("Invalid Pizza native stream or payload");
}

// Only local function declarations. Never allow hosted tools, remote files,
// previous-response references, callbacks, or arbitrary provider options.
export function nativePayload(caps: NativeCapabilities, model: string, body: unknown): Record<string, unknown> {
	check(caps.tools && object(body) && body.model === model && body.stream === true);
	const anthropic = caps.protocol === "anthropic-messages";
	const chat = caps.protocol === "openai-completions";
	const responses = !anthropic && !chat;
	const items = responses ? body.input : body.messages;
	check(Array.isArray(items) && items.length > 0 && items.length <= 512);
	const blocks = anthropic ? ["text", "thinking", "redacted_thinking", "tool_use", "tool_result"]
		: responses ? ["input_text", "output_text", "refusal"] : ["text"];
	for (const item of items) {
		check(object(item));
		if (responses && item.type === "reasoning") {
			check(typeof item.encrypted_content === "string");
			continue;
		}
		if (responses && (item.type === "function_call" || item.type === "function_call_output")) {
			check(typeof item.call_id === "string" && (item.type === "function_call"
				? item.name === "cli" && typeof item.arguments === "string" : typeof item.output === "string"));
			continue;
		}
		check(!item.type || item.type === "message");
		check(["user", "assistant", "developer", "system", ...(chat ? ["tool"] : [])].includes(String(item.role)));
		if (chat && item.tool_calls !== undefined) {
			check(Array.isArray(item.tool_calls) && item.tool_calls.every(t => t?.type === "function" && t.function?.name === "cli"));
		}
		if (item.content == null && chat && item.tool_calls) continue;
		if (typeof item.content === "string") continue;
		check(Array.isArray(item.content) && item.content.every(b => b && blocks.includes(b.type) &&
			(b.type !== "tool_use" || b.name === "cli") && (b.type !== "tool_result" || typeof b.content === "string" ||
				(Array.isArray(b.content) && b.content.every((x: { type: string }) => x?.type === "text")))));
	}
	const tools = body.tools;
	check(Array.isArray(tools) && tools.length === 1 && object(tools[0]));
	const tool = tools[0];
	check(anthropic ? tool.name === "cli" && (!tool.type || tool.type === "custom") && object(tool.input_schema)
		: tool.type === "function" && (chat ? object(tool.function) && tool.function.name === "cli" : tool.name === "cli"));
	// Strip SDK-added or caller-provided breakpoints before applying gateway policy.
	const result: Record<string, unknown> = { model, stream: true, tools, [responses ? "input" : "messages"]: items };
	const limit = body.max_output_tokens ?? body.max_completion_tokens ?? body.max_tokens ?? caps.maxOutput;
	check(count(limit, caps.maxOutput) && limit > 0);
	if (anthropic) {
		result.max_tokens = limit;
		if (body.system !== undefined) {
			check(typeof body.system === "string" || (Array.isArray(body.system) && body.system.every(b => b?.type === "text")));
			result.system = body.system;
		}
	} else if (chat) {
		result[body.max_completion_tokens ? "max_completion_tokens" : "max_tokens"] = limit;
		result.stream_options = { include_usage: true };
	} else {
		result.store = false;
		result.max_output_tokens = limit;
		if (caps.reasoning) result.include = ["reasoning.encrypted_content"];
	}
	if (caps.reasoning) {
		for (const field of responses ? ["reasoning"] : chat ? ["reasoning_effort", "thinking"] : ["thinking", "output_config"]) {
			if (body[field] !== undefined) result[field] = body[field];
		}
		if (result.thinking !== undefined) {
			check(object(result.thinking) && ["enabled", "disabled", "adaptive"].includes(String(result.thinking.type)));
			if (result.thinking.budget_tokens !== undefined) check(count(result.thinking.budget_tokens, limit - 1));
		}
	}
	if (anthropic) {
		const strip = (part: unknown) => {
			if (!object(part)) return part;
			const { cache_control: _policy, ...rest } = part;
			return rest;
		};
		result.tools = tools.map(strip);
		result.messages = items.map(m => ({ ...m, content: Array.isArray(m.content) ? m.content.map(strip) : m.content }));
		if (Array.isArray(result.system)) result.system = result.system.map(strip);
	}
	return result;
}

/** Apply hints only after the last schema check. A caller cannot choose
 * another user's cache key or request long-lived hosted storage. */
export function withCacheHints(protocol: InferenceProtocol, body: Record<string, unknown>, key: string) {
	check(opaqueId(key));
	if (protocol === "openai-codex-responses" || protocol === "openai-responses") {
		return { ...body, prompt_cache_key: key };
	}
	if (protocol === "anthropic-messages") {
		return { ...body, cache_control: { type: "ephemeral" } };
	}
	// DeepSeek's prefix cache works on the message sequence itself.
	return body;
}

export interface MeteredUsage {
	input: number; output: number; reasoning: number; cacheRead: number; cacheWrite: number;
}

// Read usage from the terminal vendor events. A tool-only response is a
// complete inference. Its text can legitimately be empty.
export class NativeMeter {
	private input = 0;
	private output = 0;
	private reasoning = 0;
	private cacheRead = 0;
	private cacheWrite = 0;
	private started = false;
	private content = false;
	private finished = false;
	private terminal = false;
	private readonly toolNames = new Map<number, string>();

	constructor(private readonly caps: NativeCapabilities, private readonly model: string) {}

	private verifyModel(actual: unknown) {
		check(typeof actual === "string" && (actual === this.model ||
			(actual.startsWith(this.model) && /^-\d{4}-\d{2}-\d{2}$/.test(actual.slice(this.model.length)))));
		this.started = true;
	}

	accept(event: unknown): MeteredUsage | undefined {
		check(!this.terminal);
		if (this.caps.protocol === "openai-completions" && event === "[DONE]") return this.finish();
		check(object(event) && !event.error && event.type !== "error");
		const type = event.type;
		if (this.caps.protocol === "openai-completions") {
			if (event.model) this.verifyModel(event.model);
			check(Array.isArray(event.choices) && event.choices.length <= 1);
			const choice = event.choices[0];
			if (choice) {
				check(!this.finished && choice.index === 0);
				if (choice.delta?.content) this.content = true;
				if (choice.delta?.tool_calls) {
					check(Array.isArray(choice.delta.tool_calls));
					for (const call of choice.delta.tool_calls) {
						check(count(call?.index, 63));
						const name = (this.toolNames.get(call.index) ?? "") + (call.function?.name ?? "");
						check("cli".startsWith(name));
						this.toolNames.set(call.index, name);
					}
				}
				if (choice.finish_reason) {
					check(["stop", "length", "tool_calls"].includes(choice.finish_reason));
					if (this.toolNames.size || choice.finish_reason === "tool_calls") {
						check(choice.finish_reason === "tool_calls" && this.toolNames.size && [...this.toolNames.values()].every(n => n === "cli"));
						this.content = true;
					}
					this.finished = true;
				}
			}
			if (object(event.usage)) {
				const u = event.usage;
				check(count(u.prompt_tokens, 65536) && count(u.completion_tokens, this.caps.maxOutput));
				this.input = u.prompt_tokens;
				this.output = u.completion_tokens;
				const read = (object(u.prompt_tokens_details) ? u.prompt_tokens_details.cached_tokens : undefined) ?? u.prompt_cache_hit_tokens ?? 0;
				const reasoning = (object(u.completion_tokens_details) ? u.completion_tokens_details.reasoning_tokens : undefined) ?? 0;
				check(count(read, this.input) && count(reasoning, this.output));
				this.cacheRead = read;
				this.reasoning = reasoning;
			}
			return;
		}
		check(typeof type === "string" && /^[a-z_.]{1,90}$/.test(type));
		if (this.caps.protocol === "anthropic-messages") {
			if (type === "message_start") {
				check(!this.started && object(event.message) && object(event.message.usage));
				this.verifyModel(event.message.model);
				const u = event.message.usage;
				const read = u.cache_read_input_tokens ?? 0, write = u.cache_creation_input_tokens ?? 0;
				check(count(u.input_tokens, 65536) && count(read, 65536) && count(write, 65536));
				this.cacheRead = read;
				this.cacheWrite = write;
				this.input = u.input_tokens + read + write;
			} else if (type === "content_block_start") {
				check(object(event.content_block));
				const block = event.content_block;
				check(["text", "thinking", "redacted_thinking", "tool_use"].includes(String(block.type)));
				if (block.type === "tool_use") { check(block.name === "cli"); this.content = true; }
				if (block.type === "text" && block.text) this.content = true;
			} else if (type === "content_block_delta" && object(event.delta) && event.delta.text) this.content = true;
			else if (type === "message_delta") {
				check(object(event.usage) && count(event.usage.output_tokens, this.caps.maxOutput) && object(event.delta));
				this.output = event.usage.output_tokens;
				this.finished = ["end_turn", "max_tokens", "stop_sequence", "tool_use"].includes(String(event.delta.stop_reason));
			} else if (type === "message_stop") return this.finish();
			return;
		}
		check(type.startsWith("response.") && type !== "response.failed");
		if (type === "response.created" && object(event.response)) this.verifyModel(event.response.model);
		if (type === "response.output_text.delta" || type === "response.refusal.delta") this.content ||= !!event.delta;
		if (type === "response.output_item.done" || type === "response.output_item.added") {
			check(object(event.item) && ["message", "function_call", "reasoning"].includes(String(event.item.type)));
			if (event.item.type === "function_call" && type === "response.output_item.done") {
				check(event.item.name === "cli" && typeof event.item.call_id === "string");
				this.content = true;
			}
		}
		if (type !== "response.completed" && type !== "response.incomplete") return;
		const r = event.response;
		check(object(r) && !r.error && type === "response." + r.status && object(r.usage));
		this.verifyModel(r.model);
		const u = r.usage;
		check(count(u.input_tokens, 65536) && count(u.output_tokens, this.caps.maxOutput));
		this.input = u.input_tokens;
		this.output = u.output_tokens;
		const read = (object(u.input_tokens_details) ? u.input_tokens_details.cached_tokens : undefined) ?? 0;
		const write = (object(u.input_tokens_details) ? u.input_tokens_details.cache_write_tokens : undefined) ?? 0;
		const reasoning = (object(u.output_tokens_details) ? u.output_tokens_details.reasoning_tokens : undefined) ?? 0;
		check(count(read, this.input) && count(write, this.input) && count(reasoning, this.output));
		this.cacheRead = read;
		this.cacheWrite = write;
		this.reasoning = reasoning;
		this.finished = r.status === "completed" || (object(r.incomplete_details) && r.incomplete_details.reason === "max_output_tokens");
		return this.finish();
	}

	private finish(): MeteredUsage {
		check(this.started && this.content && this.finished && this.input > 0 && this.input <= 65536 &&
			this.output > 0 && this.cacheRead + this.cacheWrite <= this.input);
		this.terminal = true;
		return { input: this.input, output: this.output, reasoning: this.reasoning, cacheRead: this.cacheRead, cacheWrite: this.cacheWrite };
	}
}

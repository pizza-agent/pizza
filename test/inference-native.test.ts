import { describe, expect, it } from "vitest";
import type { NativeCapabilities } from "../packages/protocol/inference.js";
import { cacheRates, chargeUnits, withCacheHints, capabilities, NativeMeter, nativePayload, validRoute } from "../packages/protocol/inference-wire.js";

const caps: NativeCapabilities = { protocol: "openai-responses", contextWindow: 65536, tools: true, reasoning: true, maxOutput: 4096 };
const model = "gpt-5.6-luna";
const payload = { model, stream: true, store: true, input: [{ role: "user", content: "hello" }],
	tools: [{ type: "function", name: "cli", parameters: { type: "object" } }] };
const usage = { input_tokens: 32, output_tokens: 11, input_tokens_details: { cached_tokens: 8, cache_write_tokens: 2 },
	output_tokens_details: { reasoning_tokens: 7 } };
const completed = { type: "response.completed", response: { model, status: "completed", usage } };
const delta = { type: "response.output_text.delta", delta: "hello" };

describe("Native Pizza wire", () => {
	it("publishes only validated capabilities and an opaque route", () => {
		expect(capabilities({ ...caps, key: "never", url: "never" })).toEqual(caps);
		expect(capabilities({ ...caps, protocol: "unknown" })).toBeUndefined();
		expect(capabilities({ ...caps, maxOutput: 4097 })).toBeUndefined();
		expect(validRoute({ ...caps, route: "seller" })).toBe(false);
		expect(validRoute({ ...caps, route: "ae7c669e-5a29-4d95-8e2e-f2438a607ce1" })).toBe(true);
	});
	it("does not forward credentials, persistent sessions or arbitrary options", () => {
		const body = nativePayload(caps, model, { ...payload, headers: { Authorization: "never" },
			previous_response_id: "never", metadata: { id: "never" }, baseUrl: "never", background: true });
		expect(body).toEqual({ ...payload, store: false, max_output_tokens: 4096, include: ["reasoning.encrypted_content"] });
	});
	it("applies only trusted cache hints at the last hop", () => {
		const key = "ae7c669e-5a29-4d95-8e2e-f2438a607ce1";
		const clean = nativePayload(caps, model, { ...payload, prompt_cache_key: "caller", prompt_cache_retention: "24h" });
		expect(clean).not.toHaveProperty("prompt_cache_key");
		expect(clean).not.toHaveProperty("prompt_cache_retention");
		expect(withCacheHints("openai-codex-responses", clean, key)).toEqual({ ...clean, prompt_cache_key: key });
		expect(() => withCacheHints("openai-responses", clean, "caller")).toThrow();
		expect(withCacheHints("openai-completions", clean, key)).toBe(clean);
		const block = { type: "text", text: "example", cache_control: { type: "ephemeral", ttl: "1h" } };
		const messages = nativePayload({ ...caps, protocol: "anthropic-messages" }, model, { model, stream: true,
			system: [block], messages: [{ role: "user", content: [block] }],
			tools: [{ name: "cli", input_schema: {}, cache_control: block.cache_control }] });
		expect(JSON.stringify(messages)).not.toContain("cache_control");
		expect(withCacheHints("anthropic-messages", messages, key)).toEqual({ ...messages, cache_control: { type: "ephemeral" } });
	});
	it("charges disjoint input categories, rounding once, and keeps legacy totals", () => {
		const sample = { input: 1000, output: 50, cacheRead: 800, cacheWrite: 100 };
		expect(chargeUnits(sample)).toBe(1200);
		expect(chargeUnits(sample, cacheRates("deepseek-flash"))).toBe(480);
		expect(chargeUnits(sample, cacheRates("claude-haiku-4-5"))).toBe(505);
		expect(chargeUnits(sample, cacheRates(model))).toBe(625);
		expect(chargeUnits({ input: 2, output: 0, cacheRead: 1, cacheWrite: 1 }, cacheRates(model))).toBe(2);
		expect(() => chargeUnits({ ...sample, cacheRead: 901 }, cacheRates(model))).toThrow();
	});
	it.each([
		{ stream: false }, { model: "other" }, { max_output_tokens: 4097 }, { tools: [{ type: "web_search" }] },
		{ tools: [{ type: "function", name: "unknown" }] }, { input: [{ type: "item_reference", id: "from-other-account" }] },
		{ input: [{ role: "user", content: [{ type: "input_file", file_id: "file" }] }] },
	])("rejects unsupported inputs %j", invalid => {
		expect(() => nativePayload(caps, model, { ...payload, ...invalid })).toThrow();
	});
	it("accepts a tool-only turn exactly once with disjoint cache and reasoning detail", () => {
		const meter = new NativeMeter(caps, model);
		expect(meter.accept({ type: "response.output_item.done",
			item: { type: "function_call", name: "cli", call_id: "c", arguments: '{"command":"pwd"}' } })).toBeUndefined();
		expect(meter.accept(completed)).toEqual({ input: 32, output: 11, cacheRead: 8, cacheWrite: 2, reasoning: 7 });
		expect(() => meter.accept(completed)).toThrow();
	});
	it.each([
		{ model: "another" }, { status: "failed" }, { usage: undefined }, { usage: { ...usage, input_tokens: 9 } },
		{ usage: { ...usage, output_tokens: 6 } }, { usage: { ...usage, input_tokens: 65537 } },
	])("rejects inconsistent terminal responses %j", invalid => {
		const meter = new NativeMeter(caps, model);
		meter.accept(delta);
		expect(() => meter.accept({ ...completed, response: { ...completed.response, ...invalid } })).toThrow();
	});
	it("cannot settle an empty or interrupted stream", () => {
		expect(() => new NativeMeter(caps, model).accept(completed)).toThrow();
		const chat = new NativeMeter({ ...caps, protocol: "openai-completions" }, model);
		chat.accept({ model, choices: [{ index: 0, delta: { content: "partial" } }] });
		expect(() => chat.accept("[DONE]")).toThrow();
		const claude = new NativeMeter({ ...caps, protocol: "anthropic-messages" }, model);
		expect(() => claude.accept({ type: "message_stop" })).toThrow();
	});
});

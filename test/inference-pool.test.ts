import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AffinityBook } from "../src/core/account/inference-affinity.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Type } from "@sinclair/typebox";
import { getModels, type AssistantMessage, type Context, type UserMessage } from "@earendil-works/pi-ai/compat";
import { AuthStorage } from "../src/core/auth/auth-storage.js";
import { ModelRegistry } from "../src/core/models/model-registry.js";
import { checkCodexAccess, infer, resolveNodeSource, sourceFor, type Source } from "../src/core/account/inference-source.js";
import { validNode } from "../src/core/account/inference-node.js";
import { InferencePool, PIZZA_PROVIDER } from "../src/core/account/inference-pool.js";
import { PizzaAgent } from "../src/core/account/inference-agent.js";

const route = { protocol: "openai-completions", contextWindow: 64000, maxOutput: 4096,
	tools: true, reasoning: false, route: "ae7c669e-5a29-4d95-8e2e-f2438a607ce1" } as const;
const selected = { ...getModels("deepseek")[0], provider: PIZZA_PROVIDER, id: "sample", baseUrl: "https://example.org", maxTokens: 4096 };
const tools: Context["tools"] = [{ name: "cli", description: "private description",
	parameters: Type.Object({ command: Type.String() }) }];

const user = (content: UserMessage["content"]): UserMessage => ({ role: "user", content, timestamp: 1 });
const reply = (provider = PIZZA_PROVIDER): AssistantMessage => ({
	role: "assistant", api: "openai-completions", provider, model: "sample", stopReason: "stop", timestamp: 2,
	content: [{ type: "thinking", thinking: "private reasoning" }, { type: "text", text: "reply" }],
	usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
});

afterEach(() => {
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
});

describe("Pizza desktop inference", () => {
	it("only replays turns from this selection and session, never the local projection", async () => {
		const agent = new PizzaAgent(route, selected.id);
		const sent: string[] = [];
		const send = async (body: string) => {
			sent.push(body);
			return new Response('data: {"choices":[{"index":0,"delta":{"content":"OK"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
				{ headers: { "content-type": "text/event-stream" } });
		};
		for (const [sessionId, text] of [["one", "first"], ["one", "next"], ["two", "other"]]) {
			const context: Context = { tools, systemPrompt: "private system", messages: [
				user("private topic"), reply(), user("private direct request"), reply("direct"),
				user([{ type: "text", text: "[Attached file: /private]" }]), reply(), user(text),
			] };
			const before = structuredClone(context.messages);
			const stream = agent.stream({ sessionId, text, calls: 0 }, selected, context, undefined, send);
			const answer = await stream.result();
			expect(answer.stopReason, answer.errorMessage).toBe("stop");
			expect(context.messages).toEqual(before);
		}
		expect(sent).toHaveLength(3);
		expect(sent.join("")).not.toContain("private");
		expect(sent[1]).toContain("first");
		expect(sent[2]).not.toMatch(/first|next/);
	});

	it("resumes the same authorization across chats and restarts, sealed to the login", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pizza-book-"));
		const book = new AffinityBook(dir, "local-token");
		const first = new PizzaAgent(route, selected.id, book);
		async function ask(agent: PizzaAgent, sessionId: string, text: string) {
			let body = "";
			const answer = await agent.stream({ sessionId, text, calls: 0 }, selected,
				{ tools, messages: [user(text)] }, undefined, async request => {
					body = request;
					return new Response('data: {"choices":[{"index":0,"delta":{"content":"OK"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
						{ headers: { "content-type": "text/event-stream" } });
				}).result();
			expect(answer.stopReason, answer.errorMessage).toBe("stop");
			expect(body).not.toContain(sessionId);
			return { affinity: JSON.parse(body).affinity as string, body };
		}
		try {
			const a = await ask(first, "chat-one", "private-one");
			const b = await ask(first, "chat-two", "private-two");
			expect(b.affinity).not.toEqual(a.affinity);
			expect(b.body).not.toContain("private-one");
			const back = await ask(first, "chat-one", "returned");
			expect(back.affinity).toEqual(a.affinity);
			expect(back.body).toContain("private-one");
			expect(back.body).not.toContain("private-two");
			const cache = join(dir, "inference-cache");
			expect(readdirSync(cache)).toHaveLength(2);
			for (const file of readdirSync(cache)) {
				expect(file).toMatch(/^[a-f0-9]{64}\.bin$/);
				expect(readFileSync(join(cache, file)).includes("private-")).toBe(false);
				if (process.platform !== "win32") expect(statSync(join(cache, file)).mode & 0o777).toBe(0o600);
			}
			expect(new AffinityBook(dir, "other-login").read("chat-one")).toBeUndefined();
			const restarted = new AffinityBook(dir, "local-token");
			const resume = await ask(new PizzaAgent(route, selected.id, restarted), "chat-one", "again");
			expect(resume.affinity).toEqual(a.affinity);
			expect(resume.body).toContain("returned");
			const changed = await ask(new PizzaAgent({ ...route, route: "bed9ce40-1bab-4af9-a4ee-b063737e619f" },
				selected.id, restarted), "chat-one", "new-authorization");
			expect(changed.affinity).not.toEqual(a.affinity);
			expect(changed.body).not.toMatch(/private-|returned|again/);
			restarted.forget("chat-one");
			expect(new AffinityBook(dir, "local-token").read("chat-one")).toBeUndefined();
		} finally { rmSync(dir, { recursive: true, force: true }); }
	});

	it("rejects implicit, transformed and multimodal prompts before sending", () => {
		const agent = new PizzaAgent(route, selected.id);
		const send = vi.fn();
		const run = (text: string, messages: Context["messages"]) =>
			agent.stream({ sessionId: "one", text, calls: 0 }, selected, { tools, messages }, undefined, send);
		expect(() => run("", [])).toThrow();
		expect(() => run("/skill:test", [user("expanded skill")])).toThrow();
		expect(() => run("image", [user([{ type: "image", data: "x", mimeType: "image/png" }])])).toThrow();
		expect(send).not.toHaveBeenCalled();
	});

	it("never downgrades to a text-only node when no tool-capable route is available", async () => {
		vi.stubEnv("PIZZA_OFFLINE", "0");
		const pool = new InferencePool(".", () => ({ owner: "a", token: "secret", url: "http://127.0.0.1:8787" }));
		const models = [undefined, { ...route, tools: false }, route].map((native, i) => ({ id: "m" + i, availability: "ready", native }));
		vi.stubGlobal("fetch", vi.fn(async () => Response.json({ enabled: true, models })));
		const { catalog } = await pool.request({ op: "catalog" });
		expect(catalog?.models.map(m => m.availability)).toEqual(["noCapacity", "noCapacity", "ready"]);
		const registry = ModelRegistry.inMemory(AuthStorage.inMemory());
		await expect(pool.select(registry, "a", "m0")).rejects.toThrow("unavailable");
		await expect(pool.select(registry, "a", "m1")).rejects.toThrow("unavailable");
	});

	it("checks per-model concurrency without requiring any daily limit", () => {
		const config = { model: "local", provider: "direct", limit: 1 };
		expect(validNode(config)).toBe(true);
		expect(validNode({ ...config, limit: 4 })).toBe(true);
		for (const bad of [{ model: "" }, { provider: "" }, { provider: "pizza-api" }, { limit: 5 }, { limit: 0 }, { limit: 1.5 }]) {
			expect(validNode({ ...config, ...bad })).toBe(false);
		}
	});

	it("never opens a connection or exposes a session in offline mode", async () => {
		vi.stubEnv("PIZZA_OFFLINE", "1");
		const http = vi.fn();
		vi.stubGlobal("fetch", http);
		const pool = new InferencePool(".", () => ({ owner: "a", token: "secret", url: "http://127.0.0.1:8787" }));
		for (const op of ["local", "status", "catalog", "enable"] as const) {
			expect(await pool.request({ op, owner: "a" })).toMatchObject({ serving: false, busy: 0, error: "offline" });
		}
		expect(http).not.toHaveBeenCalled();
	});
});


describe("Desktop direct model offers", () => {
	const key = "test-credential-with-suffix-7K2m";
	it("binds a Codex offer to an independent OpenAI API connection with the same model ID", async () => {
		const id = "gpt-5.6-luna";
		const oauth = { type: "oauth" as const, access: "personal-access", refresh: "personal-refresh", expires: Date.now() + 60000 };
		const auth = AuthStorage.inMemory({ "openai-codex": oauth });
		const registry = ModelRegistry.inMemory(auth);
		const pool = new InferencePool(".", () => undefined, registry);
		const personal = await pool.request({ op: "local" });
		expect(personal.canConnectCodex).toBe(true);
		expect(personal.offers?.find(o => o.model === id)).toMatchObject({ codex: true, disabled: "subscription", serving: false });
		auth.set("openai", { type: "api_key", key });
		const connected = await pool.request({ op: "local" });
		expect(connected.canConnectCodex).toBe(false);
		const api = connected.offers?.find(o => o.provider === "openai" && o.model === id);
		expect(api).toMatchObject({ codex: true, serving: false, keySuffix: "7K2m" });
		expect(api?.revision).toBeTruthy();
		expect(sourceFor(registry, registry.find("openai", id)!).source?.url).toBe("https://api.openai.com/v1/responses");
		expect(connected.offers?.find(o => o.provider === "openai-codex" && o.model === id)?.revision).toBeUndefined();
		expect(auth.get("openai-codex")).toEqual(oauth);
		expect(JSON.stringify(connected)).not.toMatch(/personal-access|personal-refresh|test-credential/);
	});
	it("binds a private Codex node to a single login without leaking the credential or profile", async () => {
		vi.stubEnv("PIZZA_OFFLINE", "0");
		const id = "gpt-5.6-luna";
		const provider = "openai-codex";
		const oauth = { type: "oauth" as const, access: "personal-access", refresh: "personal-refresh", expires: Date.now() + 60000 };
		const auth = AuthStorage.inMemory({ [provider]: oauth, openai: { type: "api_key", key } });
		const registry = ModelRegistry.inMemory(auth);
		let profile: string | undefined = "a".repeat(64);
		const pool = new InferencePool(".", () => ({ owner: "seller", token: "token", url: "https://example.invalid" }),
			registry, undefined, () => profile);
		const local = async () => (await pool.request({ op: "local" })).offers!;
		const find = async () => (await local()).find(o => o.provider === provider && o.model === id)!;
		const paired = await find();
		expect(paired).toMatchObject({ native: { protocol: "openai-codex-responses", tools: true }, serving: false });
		expect(paired.revision).toBeTruthy();
		expect(paired.keySuffix).toBeUndefined();
		expect(JSON.stringify(paired)).not.toContain(profile);
		expect(JSON.stringify(paired)).not.toMatch(/personal-access|personal-refresh|test-credential/);
		const model = registry.find(provider, id)!;
		expect(resolveNodeSource(registry, { ...model, baseUrl: "https://example.org" }, profile).disabled).toBe("unsupported");
		expect(resolveNodeSource(registry, model, "not-a-profile").source).toBeUndefined();
		const api = (await local()).find(o => o.provider === "openai" && o.model === id)!;
		expect(api.native?.protocol).toBe("openai-responses");
		expect(api.revision).not.toEqual(paired.revision);
		profile = "b".repeat(64);
		expect((await find()).revision).not.toEqual(paired.revision);
		profile = undefined;
		expect((await find()).disabled).toBe("subscription");
		profile = "a".repeat(64);
		auth.set(provider, { ...oauth, access: "changed" });
		expect((await find()).revision).not.toEqual(paired.revision);
		auth.set(provider, { ...oauth, expires: Date.now() - 1 });
		expect((await find()).disabled).toBe("credential");
		auth.set(provider, { type: "api_key", key });
		expect((await find()).revision).toBeUndefined();
	});

	it("checks OpenAI model metadata only when publishing and honors a pause during the check", async () => {
		vi.stubEnv("PIZZA_OFFLINE", "0");
		const registry = ModelRegistry.inMemory(AuthStorage.inMemory({ openai: { type: "api_key", key } }));
		const pool = new InferencePool(".", () => ({ owner: "alice", token: "test-token", url: "https://example.invalid" }), registry);
		const id = "gpt-5.6-luna";
		const status = {
			dynamic: false, enabled: true, models: [{ id, availability: "noCapacity" }], balance: 100000,
			today: { calls: 0, earned: 0 }, week: { orders: 0, purchases: 0, earned: 0, spent: 0, fees: 0 }, spending: [], earnings: [],
		};
		const http = vi.fn(async (url: string, _init: RequestInit) => url.endsWith("/status")
			? Response.json(status) : new Response(null, { status: 404 }));
		vi.stubGlobal("fetch", http);
		const local = await pool.request({ op: "local" });
		expect(http).not.toHaveBeenCalled();
		const revision = local.offers!.find(o => o.model === id)!.revision!;
		const request = { op: "start", owner: "alice", authorized: true, revision,
			config: { provider: "openai", model: id, limit: 1 } } as const;
		expect(await pool.request(request)).toMatchObject({ error: "modelAccess", serving: false });
		expect(http.mock.calls[1]).toMatchObject(["https://api.openai.com/v1/models/" + id, {
			headers: { Authorization: "Bearer " + key }, redirect: "error",
		}]);
		expect(http.mock.calls[1][1].body).toBeUndefined();
		http.mockImplementationOnce(async () => Response.json(status)).mockImplementationOnce(async () => {
			await pool.request({ op: "pause", local: true });
			return Response.json({ id });
		});
		expect(await pool.request(request)).toMatchObject({ error: "changed", serving: false });
	});

	it("never probes custom origins and rejects mismatched or retired OpenAI models", async () => {
		const http = vi.fn();
		vi.stubGlobal("fetch", http);
		const registry = ModelRegistry.inMemory(AuthStorage.inMemory({ openai: { type: "api_key", key } }));
		const id = "gpt-5.6-luna";
		const api = sourceFor(registry, registry.find("openai", id)!).source!;
		await checkCodexAccess({ ...api, url: "https://example.invalid/v1/responses" });
		expect(http).not.toHaveBeenCalled();
		http.mockResolvedValueOnce(Response.json({ id: "other" }))
			.mockResolvedValueOnce(Response.json({ id, shutdown_date: "2020-01-01" }))
			.mockResolvedValueOnce(Response.json({ id: id + "-2026-05-19" }));
		expect(await checkCodexAccess(api)).toBe("modelAccess");
		expect(await checkCodexAccess(api)).toBe("modelAccess");
		expect(await checkCodexAccess(api)).toBeUndefined();
	});

	it("reads and pauses local offers without waiting for a stalled Pizza endpoint", async () => {
		vi.stubEnv("PIZZA_OFFLINE", "0");
		const registry = ModelRegistry.inMemory(AuthStorage.inMemory({ deepseek: { type: "api_key", key } }));
		const pool = new InferencePool(".", () => ({ owner: "alice", token: "test-token", url: "https://example.invalid" }), registry);
		let release!: (value: Response) => void;
		const http = vi.fn(() => new Promise<Response>(resolve => { release = resolve; }));
		vi.stubGlobal("fetch", http);
		const pending = pool.request({ op: "status" });
		for (const op of ["local", "pause"] as const) {
			const local = await pool.request({ op, local: true });
			expect(local.pool).toBeUndefined();
			expect(local.offers?.find(m => m.model === "deepseek-flash")).toMatchObject({ keySuffix: "7K2m", serving: false });
			expect(JSON.stringify(local)).not.toContain(key);
		}
		expect(http).toHaveBeenCalledTimes(1);
		release(new Response("Bad gateway", { status: 502 }));
		expect(await pending).toMatchObject({ error: "unavailable", serving: false });
	});

	it("contains invalid cloud responses without losing local provider data", async () => {
		vi.stubEnv("PIZZA_OFFLINE", "0");
		const registry = ModelRegistry.inMemory(AuthStorage.inMemory({ deepseek: { type: "api_key", key } }));
		const pool = new InferencePool(".", () => ({ owner: "alice", token: "test-token", url: "https://example.invalid" }), registry);
		for (const data of [null, { enabled: true, models: [null] }, { enabled: true, models: [], spending: [], earnings: [] }]) {
			vi.stubGlobal("fetch", async () => Response.json(data));
			const state = await pool.request({ op: "status" });
			expect(state.error).toBe("unavailable");
			expect(state.pool).toBeUndefined();
			expect(state.offers?.some(o => o.provider === "deepseek")).toBe(true);
		}
	});

	it("uses the registry, never exports secrets and pins the exact model and credentials", async () => {
		const auth = AuthStorage.inMemory({ deepseek: { type: "api_key", key } });
		const registry = ModelRegistry.inMemory(auth);
		const flash = registry.find("deepseek", "deepseek-flash")!;
		const pro = registry.find("deepseek", "deepseek-v4-pro")!;
		const source = sourceFor(registry, flash).source!;
		expect(source.url).toBe("https://api.deepseek.com/chat/completions");
		expect(sourceFor(registry, pro).source?.revision).not.toBe(source.revision);
		expect(sourceFor(registry, { ...flash, baseUrl: "http://example.org" }).source).toBeUndefined();
		const state = await new InferencePool(".", () => undefined, registry).request({ op: "status" });
		expect(state.offers?.find(o => o.model === flash.id)).toMatchObject({ keySuffix: "7K2m", serving: false, revision: source.revision });
		expect(JSON.stringify(state)).not.toContain(key);
		expect(JSON.stringify(state)).not.toContain(source.url);
		auth.set("deepseek", { type: "api_key", key: key + "-changed" });
		expect(sourceFor(registry, flash).source?.revision).not.toBe(source.revision);
		auth.set("deepseek", { type: "oauth", access: key, refresh: key, expires: 0 });
		expect(sourceFor(registry, flash)).toEqual({ disabled: "subscription" });
		auth.remove("deepseek");
		expect(sourceFor(registry, flash).source).toBeUndefined();
	});

	const source: Source = { api: "openai-completions", model: "deepseek-flash", url: "https://example.org/v1/chat/completions",
		key, maxTokens: 4096, deepseek: true, revision: "fixture", credentialId: "test" };
	const messages = [{ role: "user", content: "hello", url: "ignore", tools: ["ignore"] }];
	function upstream(events: unknown[]) {
		const body = events.map(e => "data: " + (typeof e === "string" ? e : JSON.stringify(e)) + "\n\n").join("");
		const http = vi.fn(async (_url: string, _options: RequestInit) =>
			new Response(body, { headers: { "Content-Type": "text/event-stream" } }));
		vi.stubGlobal("fetch", http);
		return http;
	}
	it("does not settle mislabeled, failed, or inconsistent Responses streams", async () => {
		const model = "gpt-5.3-codex";
		const approved = { ...source, model, api: "openai-responses" as const, deepseek: false };
		for (const response of [
			{ model: "gpt-5.3-codex-other" },
			{ model: undefined },
			{ status: "failed" },
			{ usage: { input_tokens: 9, output_tokens: 3, output_tokens_details: { reasoning_tokens: 4 } } },
		]) {
			upstream([{ type: "response.output_text.delta", delta: "hi" },
				{ type: "response.completed", response: { status: "completed", model, usage: { input_tokens: 9, output_tokens: 3 }, ...response } }]);
			const emit = vi.fn();
			await expect(infer(approved, messages, new AbortController().signal, emit)).rejects.toThrow();
			expect(emit).not.toHaveBeenCalledWith(expect.objectContaining({ type: "done" }));
		}
	});
	it("sends only plain text using the authorized local API key and never forwards reasoning or tool data", async () => {
		const http = upstream([{ choices: [{ delta: { content: "reply", reasoning_content: "ignore" }, finish_reason: "stop" }] },
			{ usage: { prompt_tokens: 10, completion_tokens: 3 } }, "[DONE]"]);
		const emit = vi.fn();
		await infer(source, messages, new AbortController().signal, emit);
		expect(http.mock.calls[0][0]).toBe(source.url);
		const options = http.mock.calls[0][1];
		expect(options.redirect).toBe("error");
		expect(options.headers).toMatchObject({ Authorization: "Bearer " + key });
		expect(JSON.parse(String(options.body))).toEqual({ model: source.model, messages: [{ role: "user", content: "hello" }],
			stream: true, stream_options: { include_usage: true }, thinking: { type: "disabled" }, max_tokens: 4096 });
		expect(emit.mock.calls).toEqual([[{ type: "text", text: "reply" }], [{ type: "done", input: 10, output: 3, length: false }]]);
		await expect(infer(source, [{ role: "system", content: "ignore" }], new AbortController().signal, emit)).rejects.toThrow();
		expect(http).toHaveBeenCalledTimes(1);
	});
	it("handles Responses and Messages terminal usage without leaking extra events", async () => {
		for (const api of ["openai-responses", "anthropic-messages"] as const) {
			const http = upstream(api === "openai-responses" ? [
				{ type: "response.output_text.delta", delta: "reply" },
				{ type: "response.completed", response: { status: "completed", usage: { input_tokens: 10, output_tokens: 3 } } },
			] : [
				{ type: "message_start", message: { usage: { input_tokens: 8, cache_read_input_tokens: 2 } } },
				{ type: "content_block_delta", delta: { type: "text_delta", text: "reply" } },
				{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } },
				{ type: "message_stop" },
			]);
			const emit = vi.fn();
			await infer({ ...source, api }, messages, new AbortController().signal, emit);
			expect(emit.mock.calls).toEqual([[{ type: "text", text: "reply" }], [{ type: "done", input: 10, output: 3,
				...(api === "anthropic-messages" ? { cacheRead: 2, cacheWrite: 0 } : {}), length: false }]]);
			expect(http.mock.calls[0][1].headers).toMatchObject(api === "openai-responses" ? { Authorization: "Bearer " + key } : { "x-api-key": key });
		}
	});
});

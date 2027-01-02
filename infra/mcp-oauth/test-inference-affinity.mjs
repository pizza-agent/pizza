import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { completeSimple } from "@earendil-works/pi-ai/compat";
import { AuthStorage } from "../../src/core/auth/auth-storage.ts";
import { ModelRegistry } from "../../src/core/models/model-registry.ts";
import { InferencePool } from "../../src/core/account/inference-pool.ts";

export async function testAffinity(temp, buyer, primary, other, waitFor) {
	const model = "deepseek-flash", protocol = "openai-completions";
	const calls = [];
	const release = new Map();
	const make = async (session, limit) => {
		const registry = ModelRegistry.inMemory(AuthStorage.inMemory({ deepseek: { type: "api_key", key: "unused" } }));
		const source = {
			native: { protocol, contextWindow: 65536, tools: true, reasoning: false, maxOutput: 4096 },
			revision: randomUUID(), credentialId: randomUUID(),
			runNative: async (payload, signal, emit, key) => {
				const text = payload.messages.at(-1).content;
				calls.push({ seller: session.owner, text, key, users: payload.messages.filter(m => m.role === "user").map(m => m.content) });
				assert.equal(payload.prompt_cache_key, undefined);
				const event = data => emit({ type: "native", event: data });
				event({ model, choices: [{ index: 0, delta: { content: "ok" } }] });
				if (text.startsWith("hold")) await new Promise(resolve => {
					release.set(text, resolve);
					signal.addEventListener("abort", resolve, { once: true });
				});
				if (signal.aborted) return;
				event({ model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
				event({ model, choices: [], usage: { prompt_tokens: 100, completion_tokens: 5, prompt_cache_hit_tokens: 80 } });
				event("[DONE]");
			},
		};
		const pool = new InferencePool(temp, () => session, registry, () => ({ source }));
		const start = await pool.request({ op: "start", owner: session.owner, authorized: true,
			config: { model, provider: "deepseek", limit }, revision: source.revision });
		assert.ok(start.serving, start.error);
		return pool;
	};
	const client = new InferencePool(temp, () => buyer);
	const choice = async preferred => (await client.request({ op: "catalog" }, preferred)).catalog?.models.find(m => m.id === model)?.native?.route;
	const initial = (await client.request({ op: "enable", owner: buyer.owner })).pool;
	const a = await make(primary, 1);
	let b;
	try {
		const route = await choice();
		assert.ok(route);
		const affinity = randomUUID();
		const send = (text, key = randomUUID(), chat = affinity) => fetch(buyer.url + "/native", {
			method: "POST", headers: { Authorization: "Bearer " + buyer.token, "Idempotency-Key": key },
			body: JSON.stringify({ model, protocol, version: 2, route, affinity: chat, payload: {
				model, stream: true, messages: [{ role: "user", content: text }],
				prompt_cache_key: "untrusted", tools: [{ type: "function", function: { name: "cli" } }],
			} }),
		});
		const first = send("hold1");
		await waitFor(() => release.has("hold1"));
		b = await make(other, 2);
		const alternate = await choice();
		assert.ok(alternate && alternate !== route);
		assert.equal(await choice(route), route);
		const queued = send("next");
		await delay(80);
		const cancelKey = randomUUID();
		const cancelled = send("cancelled", cancelKey);
		await delay(100);
		assert.equal(calls.length, 1);
		await fetch(buyer.url + "/cancel", { method: "POST", headers: { Authorization: "Bearer " + buyer.token, "Idempotency-Key": cancelKey } });
		assert.equal((await cancelled).status, 409);
		release.get("hold1")();
		assert.match(await (await first).text(), /DONE/);
		assert.match(await (await queued).text(), /DONE/);
		assert.deepEqual(calls.map(c => c.text), ["hold1", "next"]);
		assert.ok(calls[0].key && calls[0].key !== affinity && calls[0].key === calls[1].key);
		const node = a.nodes.get(model);
		const previous = node.socket;
		previous.terminate();
		await waitFor(() => !node.serving);
		const recovered = await send("after reconnect");
		assert.equal(recovered.status, 200);
		assert.match(await recovered.text(), /DONE/);
		assert.notEqual(node.socket, previous);
		assert.equal(calls.at(-1).key, calls[0].key);
		assert.match(await (await send("other chat", randomUUID(), randomUUID())).text(), /DONE/);
		assert.notEqual(calls.at(-1).key, calls[0].key);
		const held = send("hold2");
		await waitFor(() => release.has("hold2"));
		const start = Date.now();
		assert.equal((await send("timed out")).status, 503);
		assert.ok(Date.now() - start >= 7800 && Date.now() - start < 12000);
		release.get("hold2")();
		assert.match(await (await held).text(), /DONE/);
		assert.ok(calls.every(c => c.seller === primary.owner));
		assert.equal(calls.length, 5);
		const after = (await client.request({ op: "status" })).pool;
		assert.equal(initial.balance - after.balance, 5 * 48);
		assert.ok(after.spending.slice(0, 5).some(r => r.waitMs >= 100));
		assert.ok(after.spending.slice(0, 5).every(r => r.cacheRead === 80 && r.fee === 4 && r.units === 48));
		// Exercise actual consumer routing across tabs and a fresh desktop client.
		const registry = ModelRegistry.inMemory(AuthStorage.inMemory());
		const ask = async (pool, selected, session, text) => {
			await pool.prepareChat(session);
			const reply = await pool.withChat(text, () => completeSimple(selected, {
				tools: [{ name: "cli", description: "cli", parameters: { type: "object", properties: { command: { type: "string" } } } }],
				messages: [{ role: "user", content: text, timestamp: Date.now() }],
			}, { apiKey: "pizza-session", maxRetries: 0 }), session);
			assert.equal(reply.content[0]?.text, "ok", reply.errorMessage);
			return calls.at(-1);
		};
		const selected = await client.select(registry, buyer.owner, model, undefined, route, "chat-a");
		const original = await ask(client, selected, "chat-a", "a-first");
		assert.equal(original.seller, primary.owner);
		const block = send("hold3");
		await waitFor(() => release.has("hold3"));
		const fresh = await ask(client, selected, "chat-b", "b-first");
		assert.equal(fresh.seller, other.owner);
		assert.deepEqual(fresh.users, ["b-first"]);
		assert.notEqual(fresh.key, original.key);
		release.get("hold3")();
		assert.match(await (await block).text(), /DONE/);
		const back = await ask(client, selected, "chat-a", "a-second");
		assert.equal(back.key, original.key);
		assert.deepEqual(back.users, ["a-first", "a-second"]);
		const next = new InferencePool(temp, () => buyer);
		const resumed = await next.select(registry, buyer.owner, model, undefined, alternate, "chat-a");
		const restored = await ask(next, resumed, "chat-a", "a-third");
		assert.equal(restored.key, original.key);
		assert.deepEqual(restored.users, ["a-first", "a-second", "a-third"]);
		assert.equal(restored.seller, primary.owner);
		console.log("PASS: fresh chat routed to standby, original chat restored after switch and restart");
		console.log("PASS: load balancing, pinned queue, timeout, cancel, reconnect, isolated keys and discounted settlement");
	} finally { a.stop(); b?.stop(); }
}

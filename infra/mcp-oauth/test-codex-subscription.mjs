// Only imported by the explicit live test. One operator, a temporary Worker,
// two synthetic accounts, and fixed prompts. No general-purpose listener.
import assert from "node:assert/strict";
import { cacheRates, chargeUnits } from "../../packages/protocol/inference-wire.ts";
import { randomInt } from "node:crypto";
import { join } from "node:path";
import { CloudAccount } from "../../src/core/account/cloud-account.ts";
import { AuthStorage } from "../../src/core/auth/auth-storage.ts";
import { ModelRegistry } from "../../src/core/models/model-registry.ts";
import { InferencePool } from "../../src/core/account/inference-pool.ts";
import { resolveNodeSource } from "../../src/core/account/inference-source.ts";
import { NativeMeter } from "../../packages/protocol/inference-wire.ts";

export async function withSubscription(id, temp, session, count, validateRequest, exercise) {
	assert.match(session.url, /^http:\/\/127\.0\.0\.1:\d+\/api\/account\/pool$/);
	const auth = AuthStorage.create();
	const provider = "openai-codex";
	assert.equal(auth.get(provider)?.type, "oauth");
	const access = await auth.getApiKey(provider, { includeFallback: false });
	assert.ok(access && auth.get(provider)?.access === access);
	const registry = ModelRegistry.inMemory(AuthStorage.inMemory({ [provider]: auth.get(provider) }));
	const model = registry.find(provider, id);
	assert.equal(model?.api, "openai-codex-responses");
	assert.equal(model.baseUrl, "https://chatgpt.com/backend-api");
	assert.equal(resolveNodeSource(registry, model).disabled, "subscription");
	const paired = new CloudAccount(join(temp, "buyer"));
	const results = [];
	let fault, calls = 0;
	const seller = new InferencePool(temp, () => session, registry, (registry, candidate, profile) => {
		if (candidate.id !== id || candidate.provider !== provider || !auth.reload() || auth.get(provider)?.access !== access)
			return { disabled: "subscription" };
		const { source, disabled } = resolveNodeSource(registry, candidate, profile);
		if (!source) return { disabled };
		return { source: { ...source, runNative: async (payload, signal, emit, cacheKey) => {
			try {
				const turn = calls++;
				assert.ok(turn < count);
				assert.equal(payload.model, id);
				assert.equal(payload.store, false);
				assert.deepEqual(payload.tools.map(t => t.name), ["cli"]);
				await validateRequest(payload, turn);
				const start = Date.now();
				let first, chunks = 0;
				const meter = new NativeMeter(source.native, id);
				await source.runNative(payload, signal, msg => {
					if (msg.event.type === "response.output_text.delta") { first ??= Date.now(); chunks++; }
					const usage = meter.accept(msg.event);
					if (usage) results.push({ ...usage, chunks, firstMs: first && first - start, totalMs: Date.now() - start });
					emit(msg);
				}, cacheKey);
			} catch (error) { fault = error; throw error; }
		} } };
	}, owner => paired.codexProfile(owner));
	const heartbeat = setInterval(() => void seller.request({ op: "heartbeat" }), 10000);
	try {
		await exercise({ seller, results, failure: () => fault, hasSecret: data => JSON.stringify(data).includes(access) });
		assert.equal(calls, count);
		assert.equal(results.length, count);
	} finally { clearInterval(heartbeat); seller.stop(); }
}

export async function testSubscription(id, temp, session, buyer, waitFor) {
	const provider = "openai-codex";
	const value = randomInt(1000, 9000);
	const prompts = [
		`In JavaScript, const x = ${value}; what is x? Reply with just the integer.`,
		"Using the same x from the preceding turn, what is x + 1? Reply with just the integer.",
	];
	const catalog = async () => (await buyer.pool({ op: "catalog" })).catalog.models.find(m => m.id === id)?.availability;
	await withSubscription(id, temp, session, prompts.length, async (payload, turn) => {
		assert.equal(await catalog(), "noCapacity", "The single slot must be occupied during inference");
		const users = payload.input.filter(i => i.role === "user").map(i =>
			typeof i.content === "string" ? i.content : i.content.map(c => c.text).join(""));
		assert.deepEqual(users, prompts.slice(0, turn + 1));
		assert.ok(!payload.input.some(i => i.type === "function_call_output" || i.type === "function_call"));
		if (turn) assert.ok(payload.input.some(i => i.role === "assistant" && JSON.stringify(i.content).includes(String(value))));
	}, async ({ seller, failure, results, hasSecret }) => {
		const { owner } = await buyer.pool({ op: "local" });
		assert.ok(owner && owner !== session.owner);
		const initial = (await buyer.pool({ op: "enable", owner })).pool;
		assert.equal(await catalog(), "noCapacity");
		const state = await seller.request({ op: "status" });
		const offer = state.offers.find(o => o.model === id && o.provider === provider);
		assert.ok(offer?.revision && !offer.keySuffix && !hasSecret(state));
		const config = { provider, model: id, limit: 1 };
		const request = { op: "start", owner: state.owner, config, revision: offer.revision };
		assert.equal((await seller.request({ ...request, authorized: false })).error, "invalid");
		assert.equal((await seller.request({ ...request, authorized: true })).serving, true);
		assert.equal(await catalog(), "ready");
		assert.equal((await seller.request({ op: "catalog" })).catalog.models[0].availability, "noCapacity");
		await buyer.send({ type: "set_model", provider: "pizza-api", modelId: id, pizzaAccount: owner });
		const selected = await buyer.send({ type: "get_state" });
		assert.equal(selected.model.provider, "pizza-api");
		assert.equal(selected.model.id, id);
		console.log("PASS: Codex subscription selected through isolated Pizza pool", id);
		for (const [turn, message] of prompts.entries()) {
			await buyer.send({ type: "prompt", message, pizzaChat: { sessionId: selected.sessionId, modelId: id } });
			const row = await waitFor(async () => {
				if (failure()) throw failure();
				const info = await buyer.send({ type: "account", request: { op: "refresh", local: true } });
				return info.localUsage.rows.find(r => r.provider === "pizza-api" && r.model === id && r.calls === turn + 1);
			}, 125000);
			const reply = (await buyer.send({ type: "get_messages", limit: 2 })).messages.at(-1);
			assert.equal(reply.role, "assistant");
			assert.equal(reply.content.filter(c => c.type === "text").map(c => c.text).join("").trim(), String(value + turn));
			assert.equal(row.input + row.cacheRead + row.cacheWrite, results.reduce((n, r) => n + r.input, 0));
			assert.equal(row.output, results.reduce((n, r) => n + r.output, 0));
			const { spending, balance } = (await buyer.pool({ op: "status" })).pool;
			const { earnings } = (await seller.request({ op: "status" })).pool;
			assert.equal(spending.length, turn + 1);
			assert.equal(earnings.length, spending.length);
			assert.equal(balance, initial.balance - spending.reduce((n, r) => n + r.units, 0));
			const { input, output, reasoning } = results[turn];
			const units = chargeUnits(results[turn], cacheRates(id));
			const net = units - Math.floor(units / 10);
			for (const receipt of [spending[0], earnings[0]]) {
				assert.equal(receipt.id, spending[0].id);
				assert.equal(receipt.model, id);
				assert.equal(receipt.protocol, "openai-codex-responses");
				assert.deepEqual([receipt.input, receipt.output, receipt.reasoning], [input, output, reasoning]);
			}
			assert.equal(spending[0].units, units);
			assert.equal(earnings[0].units, net);
			assert.equal(await catalog(), "ready");
			console.log("PASS: turn", turn + 1, { ...results[turn], charged: units / 1000, earned: net / 1000 });
		}
		assert.equal((await seller.request({ op: "pause", local: true })).serving, false);
		await waitFor(async () => (await catalog()) === "noCapacity");
		await assert.rejects(buyer.send({ type: "set_model", provider: "pizza-api", modelId: id, pizzaAccount: owner }));
		console.log("PASS: context, capacity, usage, matched receipts, pause and no fallback");
	});
}

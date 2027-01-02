// Isolated Worker + real buyer RPC. Only --codex-agent uses a live provider.
// No model-selected command can be approved here outside this exact fixture.
import assert from "node:assert/strict";
import { cacheRates, chargeUnits } from "../../packages/protocol/inference-wire.ts";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { AuthStorage } from "../../src/core/auth/auth-storage.ts";
import { ModelRegistry } from "../../src/core/models/model-registry.ts";
import { InferencePool } from "../../src/core/account/inference-pool.ts";
import { CloudAccount } from "../../src/core/account/cloud-account.ts";
import { withSubscription } from "./test-codex-subscription.mjs";

const commands = ["cat calc.cjs", "echo 'module.exports = (a, b) => a + b' > calc.cjs", "node check.cjs"];
const ask = "Fix the broken JavaScript add function in calc.cjs. Use the cli tool exactly three times, one per round. " +
	"Run these exact commands in this order (no modifications, no other commands):\n" + commands.join("\n") +
	"\nAfter reading the actual test result, respond with only the printed success code.";
const state = async buyer => (await buyer.pool({ op: "status" })).pool;
const events = async buyer => (await buyer.send({ type: "get_events", eventTypes: [
	"INTENT_TOOL_CALL", "AGENT_MESSAGE_END", "AGENT_TURN_COMPLETED", "TOOL_EXECUTION_END", "LLM_CALL_REQUESTED", "AGENT_MESSAGE_START", "AGENT_ERROR", "AGENT_TURN_END",
] })).events;
export async function runAgentTask(temp, buyer, chat, id, waitFor, failure, live) {
	const folder = join(temp, "buyer", ".pizza", "main");
	await mkdir(folder, { recursive: true });
	const code = "PASS-" + randomUUID().slice(0, 8);
	await writeFile(join(folder, "calc.cjs"), "module.exports = (a, b) => a - b\n");
	await writeFile(join(folder, "check.cjs"), 'require("node:assert/strict").equal(require("./calc.cjs")(2,3),5);console.log("' + code + '");\n');
	const cursor = (await events(buyer)).at(-1)?.sequence ?? 0;
	await buyer.send({ type: "prompt", pizzaChat: { sessionId: chat.sessionId, modelId: id }, message: ask });
	const approvals = new Set();
	await waitFor(async () => {
		if (failure()) throw failure();
		const log = (await events(buyer)).filter(e => e.sequence > cursor);
		for (const e of log) {
			if (e.type === "AGENT_MESSAGE_END" && e.payload.stop_reason === "error") {
				throw Error("Agent error: " + e.payload.error_message?.slice(0, 240));
			}
			if (e.type === "INTENT_TOOL_CALL" && !approvals.has(e.event_id)) {
				assert.equal(e.payload.tool_name, "cli");
				assert.equal(e.payload.requires_approval, true);
				assert.equal(e.payload.arguments.command, commands[approvals.size]);
				assert.equal(log.filter(r => r.type === "TOOL_EXECUTION_END").length, approvals.size);
				await buyer.send({ type: "approve", intentEventId: e.event_id });
				approvals.add(e.event_id);
			}
		}
		return log.find(e => e.type === "AGENT_TURN_COMPLETED");
	}, live ? 150000 : 15000);
	assert.equal(approvals.size, 3);
	assert.equal((await readFile(join(folder, "calc.cjs"), "utf8")).trim(), "module.exports = (a, b) => a + b");
	const answer = (await buyer.send({ type: "get_messages", limit: 2 })).messages.at(-1);
	assert.equal(answer.role, "assistant");
	assert.ok(answer.content.some(c => c.type === "text" && c.text.includes(code)), "Test result missing from answer");
	return code;
}

async function exercise(temp, seller, buyer, config, waitFor, failure, live = false) {
	const { model: id, provider } = config;
	const { owner } = await buyer.pool({ op: "local" });
	const initial = (await buyer.pool({ op: "enable", owner })).pool;
	const current = await seller.request({ op: "status" });
	const offer = current.offers.find(o => o.model === id && o.provider === provider);
	assert.ok(offer?.revision && offer.native.tools);
	const start = { op: "start", config, owner: current.owner, authorized: true, revision: offer.revision };
	const started = await seller.request(start);
	assert.ok(started.serving, started.error);
	const choice = async () => (await buyer.pool({ op: "catalog" })).catalog.models.find(m => m.id === id);
	const { native } = await choice();
	assert.equal(native.protocol, offer.native.protocol);
	const selection = { type: "set_model", provider: "pizza-api", modelId: id, pizzaAccount: owner };
	await assert.rejects(buyer.send({ ...selection, pizzaRoute: randomUUID() }));
	await buyer.send(selection);
	const chat = await buyer.send({ type: "get_state" });
	assert.equal(chat.model.provider, "pizza-api");
	assert.doesNotMatch(chat.model.name, /^Agent · /);
	const code = await runAgentTask(temp, buyer, chat, id, waitFor, failure, live);
	const final = await state(buyer);
	const spent = final.spending.slice(0, 4);
	assert.equal(final.spending.length, initial.spending.length + 4);
	const income = (await seller.request({ op: "status" })).pool.earnings;
	for (const r of spent) {
		assert.equal(r.protocol, native.protocol);
		assert.equal(r.model, id);
		assert.deepEqual(r.rates, cacheRates(id));
		assert.equal(r.units, chargeUnits(r, r.rates));
		assert.equal(r.fee, Math.floor(r.units / 10));
		assert.ok(r.firstTokenMs >= 0);
		const earned = income.find(e => e.id === r.id);
		assert.equal(earned.units, r.units - Math.floor(r.units / 10));
		assert.equal(earned.cacheRead, r.cacheRead);
		assert.equal(earned.cacheWrite, r.cacheWrite);
		if (!live) {
			assert.equal(r.cacheRead, 7);
			assert.equal(r.cacheWrite, provider === "anthropic" ? 3 : 0);
			assert.equal(r.input, 37);
		}
	}
	assert.equal(final.balance, initial.balance - spent.reduce((sum, r) => sum + r.units, 0));
	if (!live) {
		const after = (await events(buyer)).at(-1).sequence;
		await buyer.send({ type: "prompt", message: "Repeat the success code.", pizzaChat: { sessionId: chat.sessionId, modelId: id } });
		await waitFor(async () => {
			if (failure()) throw failure();
			const log = (await events(buyer)).filter(e => e.sequence > after);
			assert.ok(!log.some(e => e.type === "INTENT_TOOL_CALL"));
			return log.some(e => e.type === "AGENT_TURN_COMPLETED");
		});
		const reply = (await buyer.send({ type: "get_messages", limit: 2 })).messages.at(-1);
		assert.ok(reply.content.some(c => c.text === code));
		assert.equal((await state(buyer)).spending.length, final.spending.length + 1);
		console.log("PASS: follow-up question on the same selection, one inference and no command");
	}
	if (provider === "deepseek" && !live) {
		const after = (await events(buyer)).at(-1).sequence;
		await buyer.send({ type: "prompt", message: "Test rejecting a command.", pizzaChat: { sessionId: chat.sessionId, modelId: id } });
		const pending = await waitFor(async () => {
			if (failure()) throw failure();
			return (await events(buyer)).find(e => e.sequence > after && e.type === "INTENT_TOOL_CALL");
		});
		await buyer.send({ type: "reject", intentEventId: pending.event_id });
		await waitFor(async () => {
			if (failure()) throw failure();
			return (await events(buyer)).some(e => e.sequence > after && e.type === "AGENT_TURN_COMPLETED");
		});
		await assert.rejects(readFile(join(temp, "buyer", ".pizza", "main", "never-created.txt")), { code: "ENOENT" });
		assert.equal((await state(buyer)).spending.length, final.spending.length + 3);
		console.log("PASS: explicit denial prevented execution and returned the rejection to the model");
	}
	await seller.request({ op: "pause", local: true });
	await waitFor(async () => !(await choice()).native);
	assert.ok((await seller.request(start)).serving);
	await assert.rejects(buyer.send({ ...selection, pizzaRoute: native.route }), /node changed/);
	const changed = (await choice()).native;
	assert.notEqual(native.route, changed.route);
	// Check the Worker independently of the model selector. No new request
	// may reach a replacement node on the old lease, even for the same ID.
	const session = new CloudAccount(join(temp, "buyer")).inferenceSession();
	assert.match(session.url, /^http:\/\/127\.0\.0\.1:\d+\/api\/account\/pool$/);
	const probe = route => fetch(session.url + "/native", {
		method: "POST", redirect: "error",
		headers: { Authorization: "Bearer " + session.token, "Idempotency-Key": randomUUID() },
		body: JSON.stringify({ model: id, protocol: native.protocol, version: 2, route, payload: { tools: [{ type: "web_search" }] } }),
	});
	assert.equal((await probe(native.route)).status, 409);
	assert.equal((await probe(changed.route)).status, 400);
	console.log("PASS", id, native.protocol, "approved read, edit, test, result, stale route refused", {
		charged: (initial.balance - final.balance) / 1000, earned: income.slice(0,4).reduce((s,r) => s + r.units, 0) / 1000,
		input: spent.reduce((s,r) => s + r.input, 0), output: spent.reduce((s,r) => s + r.output, 0),
		reasoning: spent.reduce((s,r) => s + r.reasoning, 0), cacheRead: spent.reduce((s,r) => s + r.cacheRead, 0),
	});
}

export async function testCodexAgent(id, temp, session, buyer, waitFor) {
	await withSubscription(id, temp, session, 4, (payload, turn) => {
		assert.ok(JSON.stringify(payload.input).includes(ask.split(".")[0]));
		assert.equal(payload.input.filter(i => i.type === "function_call_output").length, turn);
	}, ({ seller, failure }) => exercise(temp, seller, buyer, { model: id, provider: "openai-codex", limit: 1 }, waitFor, failure, true));
}

export async function testNative(temp, session, buyer, waitFor) {
	for (const [provider, model, path] of [["deepseek", "deepseek-flash", "/v1/chat/completions"],
		["openai", "gpt-5.6-luna", "/v1/responses"], ["anthropic", "claude-haiku-4-5", "/v1/messages"]]) {
		let step = 0, failure, firstKey;
		const key = "provider-only-fixture-key";
		const upstream = createServer(async (req, res) => {
			try {
				assert.equal(req.url, path);
				assert.equal(provider === "anthropic" ? req.headers["x-api-key"] : req.headers.authorization, provider === "anthropic" ? key : "Bearer " + key);
				let raw = "";
				for await (const bytes of req) raw += bytes;
				const body = JSON.parse(raw);
				assert.equal(body.model, model);
				assert.equal(body.tools.length, 1);
				if (provider === "openai") {
					assert.match(body.prompt_cache_key, /^[a-f0-9-]{36}$/);
					firstKey ??= body.prompt_cache_key;
					assert.equal(body.prompt_cache_key, firstKey);
				} else if (provider === "anthropic") assert.deepEqual(body.cache_control, { type: "ephemeral" });
				else assert.equal(body.prompt_cache_key, undefined);
				assert.ok(!raw.includes("fixture-key") && !raw.includes(temp));
				if (step === 4) assert.match(raw, /Repeat the success code/);
				if (step && step !== 4 && step !== 5) assert.ok(raw.includes("call-" + (step - 1)), "Missing previous tool call ID");
				if (step === 6) assert.match(raw, /rejected by user/);
				if (step && provider === "anthropic") assert.ok(raw.includes("signed-block"), "Missing Anthropic signature");
				if (step && provider === "openai") assert.ok(raw.includes("encrypted-state"), "Missing encrypted reasoning");
				// Deliberately reuse call IDs across different providers in one workspace.
				const index = step++, id = "call-" + index, command = index === 5 ? "echo rejected > never-created.txt" : commands[index];
				const args = JSON.stringify({ command });
				const text = index === 6 ? "Stopped" : command ? undefined : raw.match(/PASS-[0-9a-f]{8}/)?.[0];
				assert.ok(command || text, "Missing CLI output");
				res.writeHead(200, { "Content-Type": "text/event-stream" });
				const emit = (e) => res.write((e.type ? "event: " + e.type + "\n" : "") + "data: " + JSON.stringify(e) + "\n\n");
				if (provider === "deepseek") {
					const send = (delta, finish_reason = null) => emit({ model, choices: [{ index: 0, delta, finish_reason }] });
					send({ role: "assistant", reasoning_content: "fixture" });
					send(command ? { tool_calls: [{ index: 0, id, type: "function", function: { name: "cli", arguments: args } }] } : { content: text });
					send({}, command ? "tool_calls" : "stop");
					emit({ model, choices: [], usage: { prompt_tokens: 37, completion_tokens: 15, prompt_tokens_details: { cached_tokens: 7 },
						completion_tokens_details: { reasoning_tokens: 3 }, total_tokens: 52 } });
					return res.end("data: [DONE]\n\n");
				}
				if (provider === "anthropic") {
					emit({ type: "message_start", message: { id, type: "message", model, role: "assistant", content: [],
						usage: { input_tokens: 27, cache_read_input_tokens: 7, cache_creation_input_tokens: 3, output_tokens: 1 } } });
					emit({ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } });
					emit({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "fixture" } });
					emit({ type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "signed-block" } });
					emit({ type: "content_block_stop", index: 0 });
					emit({ type: "content_block_start", index: 1, content_block: command ? { type: "tool_use", id, name: "cli", input: {} } : { type: "text", text: "" } });
					emit({ type: "content_block_delta", index: 1, delta: command ? { type: "input_json_delta", partial_json: args } : { type: "text_delta", text } });
					emit({ type: "content_block_stop", index: 1 });
					emit({ type: "message_delta", delta: { stop_reason: command ? "tool_use" : "end_turn" }, usage: { output_tokens: 15 } });
					emit({ type: "message_stop" });
					return res.end();
				}
				const thought = { id: "rs_" + index, type: "reasoning", encrypted_content: "encrypted-state", summary: [] };
				const item = command ? { type: "function_call", id: "fc_" + index, call_id: id, name: "cli", arguments: "" }
					: { id: "msg_" + index, role: "assistant", type: "message", content: [], phase: "final_answer" };
				emit({ type: "response.created", response: { model, id } });
				emit({ type: "response.output_item.added", item: thought, output_index: 0 });
				emit({ type: "response.output_item.done", item: thought, output_index: 0 });
				emit({ type: "response.output_item.added", item, output_index: 1 });
				if (command) {
					emit({ type: "response.function_call_arguments.delta", item_id: item.id, delta: args, output_index: 1 });
					item.arguments = args;
				} else {
					emit({ type: "response.content_part.added", output_index: 1, content_index: 0, part: { type: "output_text", text: "", annotations: [] } });
					emit({ type: "response.output_text.delta", output_index: 1, content_index: 0, delta: text });
					item.content.push({ type: "output_text", text, annotations: [] });
				}
				emit({ type: "response.output_item.done", item, output_index: 1 });
				emit({ type: "response.completed", response: { id, model, status: "completed", output: [thought, item],
					usage: { input_tokens: 37, input_tokens_details: { cached_tokens: 7 }, output_tokens: 15,
						output_tokens_details: { reasoning_tokens: 3 }, total_tokens: 52 } } });
				res.end();
			} catch (error) { failure = error; res.destroy(); }
		});
		await new Promise(resolve => upstream.listen(0, "127.0.0.1", resolve));
		await writeFile(join(temp, "models.json"), JSON.stringify({ providers: { [provider]: {
			baseUrl: "http://127.0.0.1:" + upstream.address().port + "/v1",
		} } }));
		const registry = ModelRegistry.create(AuthStorage.inMemory({ [provider]: { type: "api_key", key } }), join(temp, "models.json"));
		assert.ok(registry.find(provider, model)?.baseUrl.startsWith("http://127.0.0.1:"));
		const seller = new InferencePool(temp, () => session, registry);
		try {
			await exercise(temp, seller, buyer, { model, provider, limit: 1 }, waitFor, () => failure);
			assert.equal(step, provider === "deepseek" ? 7 : 5);
		} finally {
			seller.stop();
			upstream.closeAllConnections();
			upstream.close();
		}
	}
}

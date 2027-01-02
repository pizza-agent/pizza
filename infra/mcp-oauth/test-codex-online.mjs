// Explicit opt-in. Two real Pizza logins on this machine, one personal Codex
// subscription or DeepSeek API key, real upstream usage and preview receipts.
// --cache runs three turns sharing a synthetic long prefix. Never run by default.
import assert from "node:assert/strict";
import { cacheRates, chargeUnits } from "../../packages/protocol/inference-wire.ts";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { getAgentDir } from "../../src/config.ts";
import { CloudAccount } from "../../src/core/account/cloud-account.ts";
import { desktopRPC } from "./test-inference-rpc.mjs";
import { runAgentTask } from "./test-inference-native.mjs";

const [flag, second, model] = process.argv.slice(2);
const cache = flag === "--cache";
const deepseek = cache && model === "deepseek-flash";
assert.ok((cache || flag === "--run") && second && model && !process.env.PIZZA_ACCOUNT_URL && process.env.PIZZA_OFFLINE !== "1",
	"Requires (--run|--cache) <second-local-profile> <model> and production networking");
const sellerDir = await realpath(getAgentDir());
const buyerDir = await realpath(second);
const owner = dir => new CloudAccount(dir).inferenceSession()?.owner;
assert.ok(owner(sellerDir) && owner(buyerDir) && owner(sellerDir) !== owner(buyerDir), "Need two signed-in Pizza profiles");
const provider = deepseek ? "deepseek" : "openai-codex";
const protocol = deepseek ? "openai-completions" : "openai-codex-responses";
const pick = catalog => catalog.models.find(m => m.id === model);
const sum = (rows, key) => rows.reduce((total, row) => total + row[key], 0);
const temp = await mkdtemp(join(tmpdir(), "pizza-codex-live-"));
const sellerHome = join(temp, "seller"), buyerHome = join(temp, "buyer");
await Promise.all([mkdir(sellerHome), mkdir(buyerHome)]);
const seller = desktopRPC(sellerHome, { agentDir: sellerDir, paired: deepseek ? undefined : buyerDir });
const buyer = desktopRPC(buyerHome, { agentDir: buyerDir });
const target = { provider, model };
let heartbeat, failure, started = false;
async function waitFor(test, timeout = 15000) {
	const deadline = Date.now() + timeout;
	do {
		if (failure) throw failure;
		const result = await test();
		if (result) return result;
		await delay(200);
	} while (Date.now() < deadline);
	throw Error("Timed out during online Codex verification");
}
async function pause() {
	clearInterval(heartbeat);
	const stopped = await seller.pool({ op: "pause", target, local: true });
	assert.ok(!stopped.serving && !stopped.busy);
	started = false;
}
try {
	const [before, initial] = await Promise.all([seller.pool({ op: "status" }), buyer.pool({ op: "status" })]);
	assert.ok(before.pool && initial.pool?.enabled && before.owner !== initial.owner, "Check preview access and buyer activation");
	assert.equal(pick(initial.pool)?.availability, "noCapacity", "Model already available or not listed");
	const offer = before.offers.find(o => o.provider === provider && o.model === model);
	assert.ok(offer?.native?.protocol === protocol && offer.revision && (deepseek || !offer.keySuffix), offer?.disabled || "No eligible model on this profile");
	console.log("Online profiles verified", provider, model);
	const result = await seller.pool({ op: "start", config: { ...target, limit: offer.limit }, owner: before.owner,
		authorized: true, revision: offer.revision });
	started = result.serving;
	assert.ok(started && result.activeCount === 1, result.error || "Failed to publish");
	heartbeat = setInterval(() => {
		void seller.pool({ op: "heartbeat" }).then(state => {
			if (!state.serving) failure = Error("Subscription node disconnected");
		}).catch(e => { failure = e; });
	}, 10000);
	assert.equal(pick((await seller.pool({ op: "catalog" })).catalog).availability, "noCapacity");
	const choice = pick((await buyer.pool({ op: "catalog" })).catalog);
	assert.equal(choice?.native?.protocol, protocol);
	const selection = { type: "set_model", provider: "pizza-api", pizzaAccount: initial.owner, modelId: model, pizzaRoute: choice.native.route };
	await buyer.send(selection);
	const chat = await buyer.send({ type: "get_state" });
	assert.equal(chat.model.provider, "pizza-api");
	assert.equal(chat.model.id, model);
	console.log("Online buyer selected the pinned route. Seller cannot buy its own supply.");
	const pizzaChat = { sessionId: chat.sessionId, modelId: model };
	const history = async () => (await buyer.send({ type: "get_events", eventTypes: [
		"INTENT_TOOL_CALL", "AGENT_TURN_COMPLETED", "AGENT_MESSAGE_END",
	] })).events;
	const question = async (message, expected) => {
		const cursor = (await history()).at(-1)?.sequence ?? 0;
		const start = Date.now();
		await buyer.send({ type: "prompt", message, pizzaChat });
		await waitFor(async () => {
			const events = (await history()).filter(e => e.sequence > cursor);
			assert.ok(!events.some(e => e.type === "INTENT_TOOL_CALL"), "Unexpected command");
			const error = events.find(e => e.type === "AGENT_MESSAGE_END" && e.payload.stop_reason === "error");
			if (error) throw Error("Inference failed: " + error.payload.error_message?.slice(0, 120));
			return events.some(e => e.type === "AGENT_TURN_COMPLETED");
		}, 130000);
		const reply = (await buyer.send({ type: "get_messages", limit: 2 })).messages.at(-1);
		assert.ok(reply.role === "assistant" && reply.content.some(c => c.text?.trim() === expected), "Unexpected response");
		console.log("Verified direct answer without commands", Date.now() - start, "ms");
	};
	const nonce = "PIZZA-" + randomUUID().slice(0, 8);
	if (cache) {
		const prefix = Array.from({ length: 1000 }, (_, i) => "Record #" + (10000 + i) + ": stable green tree.").join("\n");
		await question("No tools. Memorize this verification code " + nonce + ". Here are synthetic records.\n" +
			prefix + "\nReply only with the verification code, no formatting or explanation.", nonce);
		for (let i = 2; i <= 3; i++) {
			await delay(2500);
			await question("Check " + i + ". Repeat only the original verification code. No commands or formatting.", nonce);
		}
	} else {
		await question("Reply with just this exact verification code: " + nonce, nonce);
		const start = Date.now();
		const code = await runAgentTask(temp, buyer, chat, model, waitFor, () => failure, true);
		console.log("Approved three exact commands, confirmed file repair and verified test result", code, Date.now() - start, "ms");
		await question("What success code did the test print? Reply with just the PASS- code from that test. No commands.", code);
	}
	await pause();
	await waitFor(async () => pick((await buyer.pool({ op: "catalog" })).catalog)?.availability === "noCapacity");
	await assert.rejects(buyer.send(selection), /unavailable|changed/);
	console.log("Paused. The old route is no longer selectable.");
	const [sales, purchases, account] = await Promise.all([seller.pool({ op: "status" }), buyer.pool({ op: "status" }),
		buyer.send({ type: "account", request: { op: "refresh", local: true } })]);
	const receipts = purchases.pool.spending.filter(r => !initial.pool.spending.some(old => old.id === r.id));
	assert.equal(receipts.length, cache ? 3 : 6);
	if (cache) {
		for (const r of [...receipts].sort((a,b) => a.at - b.at)) {
			console.log(JSON.stringify({ model, input: r.input, output: r.output, read: r.cacheRead, write: r.cacheWrite,
				hitPct: +(100 * r.cacheRead / r.input).toFixed(1), firstMs: r.firstTokenMs, queueMs: r.waitMs, units: r.units }));
			assert.ok(r.input >= 8192 && r.firstTokenMs >= 0 && r.waitMs >= 0);
		}
	}
	const earnings = [];
	for (const r of receipts) {
		assert.ok(r.protocol === protocol && r.model === model);
		assert.deepEqual(r.rates, cacheRates(model));
		assert.equal(r.units, chargeUnits(r, r.rates));
		const sale = sales.pool.earnings.find(row => row.id === r.id);
		assert.ok(sale && !before.pool.earnings.some(row => row.id === sale.id));
		for (const k of ["model", "protocol", "input", "output", "cacheRead", "cacheWrite", "reasoning", "firstTokenMs", "waitMs"]) assert.equal(sale[k], r[k]);
		assert.equal(sale.units, r.units - Math.floor(r.units / 10));
		earnings.push(sale);
	}
	const charged = sum(receipts, "units"), earned = sum(earnings, "units");
	assert.equal(initial.pool.balance - purchases.pool.balance, charged);
	assert.equal(sales.pool.week.earned - before.pool.week.earned, earned);
	const rows = account.localUsage.rows.filter(r => r.provider === "pizza-api" && r.model === model);
	assert.equal(sum(rows, "calls"), receipts.length);
	assert.equal(sum(rows, "input") + sum(rows, "cacheRead") + sum(rows, "cacheWrite"), sum(receipts, "input"));
	assert.equal(sum(rows, "output"), sum(receipts, "output"));
	console.log("PASS online paired settlement and local usage", {
		requests: receipts.length, input: sum(receipts, "input"), output: sum(receipts, "output"),
		cacheRead: sum(receipts, "cacheRead"), reasoning: sum(receipts, "reasoning"),
		spent: charged / 1000, earned: earned / 1000, fees: (charged - earned) / 1000,
		balance: purchases.pool.balance / 1000, receiptIds: receipts.map(r => r.id),
	});
} finally {
	clearInterval(heartbeat);
	if (started) await pause().catch(() => {});
	await Promise.all([seller.close(), buyer.close()]);
	await rm(temp, { recursive: true, force: true });
}

// At repo root: npm run build && node --import tsx infra/mcp-oauth/test-inference-runtime.mjs
// No live credentials or models by default. --codex-subscription <id> runs
// just the isolated two-turn check using the operator's own Codex login.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { desktopRPC } from "./test-inference-rpc.mjs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { chargeUnits } from "../../packages/protocol/inference-wire.ts";
import { completeSimple, streamSimple } from "@earendil-works/pi-ai/compat";
import { clerkBindings, mockClerk } from "./test-account-runtime.mjs";
import { AuthStorage } from "../../src/core/auth/auth-storage.ts";
import { ModelRegistry } from "../../src/core/models/model-registry.ts";
import { InferencePool } from "../../src/core/account/inference-pool.ts";
import { CloudAccount } from "../../src/core/account/cloud-account.ts";
import { resolveNodeSource } from "../../src/core/account/inference-source.ts";

// Optional last step uses an explicitly selected loopback endpoint in place
// of the simulated upstream. All accounts and Pizza services remain isolated.
const livePort = Number(process.env.PIZZA_TEST_LOCAL_PORT);
const liveModel = process.env.PIZZA_TEST_LOCAL_MODEL;
const agent = process.argv[2] === "--codex-agent";
const native = process.argv[2] === "--native";
const subscription = agent || process.argv[2] === "--codex-subscription" ? process.argv[3] : undefined;
if (agent || process.argv[2] === "--codex-subscription") {
	assert.ok(subscription && !liveModel && process.env.PIZZA_OFFLINE !== "1", "Specify a Codex model ID and enable network access");
}
if (liveModel || process.env.PIZZA_TEST_LOCAL_PORT) {
	assert.ok(liveModel && Number.isInteger(livePort) && livePort >= 1024 && livePort <= 65535);
}
const model = liveModel || "deepseek-flash";
const second = "deepseek-v4-pro";
const codex = "gpt-5.6-luna";
const codexNamed = "gpt-5.3-codex";
const codexKey = "fixture-openai-secret-5678";
const provider = liveModel ? "custom-fixture" : "deepseek";
const credential = "fixture-secret-key-1234";
async function connectSource(dir, port, key = credential) {
	const connection = { baseUrl: "http://127.0.0.1:" + port + "/v1", api: "openai-completions",
		models: [{ id: model, name: "DeepSeek V4.1 Flash" }, { id: second, name: "DeepSeek V4 Pro" }] };
	await writeFile(join(dir, "models.json"), JSON.stringify({ providers: { [provider]: connection } }));
	await writeFile(join(dir, "auth.json"), JSON.stringify({ [provider]: { type: "api_key", key } }));
}
function approve(state, config) {
	const item = state.offers.find(o => o.provider === config.provider && o.model === config.model);
	assert.ok(item?.revision, JSON.stringify(state));
	return { op: "start", config, revision: item.revision, authorized: true, owner: state.owner };
}
const availability = (catalog, id = model) => catalog.models.find(m => m.id === id)?.availability;
async function waitFor(check, timeout = 5000) {
	const until = Date.now() + timeout;
	do {
		const result = await check();
		if (result) return result;
		await new Promise(resolve => setTimeout(resolve, 100));
	} while (Date.now() < until);
	throw Error("Timed out waiting for " + check);
}
const temp = await mkdtemp(join(tmpdir(), "pizza-pool-"));
const script = (await build({
	entryPoints: [fileURLToPath(new URL("cloudflare.mjs", import.meta.url))],
	format: "esm", platform: "node", bundle: true, external: ["cloudflare:*"], write: false,
})).outputFiles[0].text;
const members = ["buyer", "seller", "standby"].map(name =>
	createHash("sha256").update(clerkBindings.CLERK_FRONTEND_API_URL + "/user_" + name).digest("hex")).join(",");
const runtime = new Miniflare(convertV4MiniflareOptions({
	modules: true, script, compatibilityDate: "2026-11-14", compatibilityFlags: ["nodejs_compat"],
	durableObjects: {
		PIZZA_ACCOUNTS: { className: "PizzaAccount", useSQLite: true },
		INFERENCE_POOL: { className: "PizzaInferencePool", useSQLite: true },
	},
	ratelimits: { ACCOUNT_RATE_LIMITER: { namespace_id: "497012346", simple: { limit: 200, period: 60 } } },
	bindings: { ...clerkBindings, PIZZA_POOL_MODELS: subscription || [model, second, codex, codexNamed, ...(native ? ["claude-haiku-4-5"] : [])].join(","), PIZZA_POOL_MEMBERS: members },
	outboundService: mockClerk,
}));

let calls = 0, cancelled = false;
const upstream = createServer(async (req, res) => {
	let raw = "";
	for await (const chunk of req) raw += chunk;
	const body = JSON.parse(raw);
	if (req.url === "/v1/responses") {
		assert.equal(req.headers.authorization, "Bearer " + codexKey);
		assert.ok([codex, codexNamed].includes(body.model));
		assert.equal(body.stream, true);
		assert.equal(body.store, false);
		const modern = !!body.tools?.length;
		if (modern) assert.deepEqual(body.tools.map(t => t.name), ["cli"]);
		else assert.deepEqual(body.tools, []);
		assert.equal(body.max_output_tokens, 4096);
		assert.ok(body.input.every(item => ["user", "assistant"].includes(item.role) || (modern && ["system", "developer"].includes(item.role))));
		assert.doesNotMatch(raw, /private-fixture|must-not-forward/);
		const last = body.input.at(-1).content;
		const resolved = last === "wrong-model" ? "gpt-other" : body.model + "-2026-01-01";
		res.writeHead(200, { "Content-Type": "text/event-stream" });
		const sse = event => res.write("event: " + event.type + "\r\ndata: " + JSON.stringify(event) + "\r\n\r\n");
		const item = { id: "msg_example", type: "message", role: "assistant", content: [] };
		sse({ type: "response.created", response: { id: "resp_example", model: resolved } });
		if (modern) {
			sse({ type: "response.output_item.added", output_index: 0, item });
			sse({ type: "response.content_part.added", output_index: 0, content_index: 0, part: { type: "output_text", text: "", annotations: [] } });
		} else sse({ type: "response.reasoning_summary_text.delta", delta: "private-fixture" });
		for (const delta of ["Codex ", "OK"]) sse({ type: "response.output_text.delta", output_index: 0, content_index: 0, delta });
		item.content.push({ type: "output_text", text: "Codex OK", annotations: [] });
		if (modern) sse({ type: "response.output_item.done", output_index: 0, item });
		sse({ type: "response.completed", response: { id: "resp_example", model: resolved, status: "completed", output: [item],
			usage: { input_tokens: 30, output_tokens: 12, total_tokens: 42, output_tokens_details: { reasoning_tokens: 8 } } } });
		return res.end();
	}
	assert.equal(req.url, "/v1/chat/completions");
	if (req.headers.authorization === "Bearer rejected-fixture-key") {
		res.writeHead(401);
		return res.end("private-fixture");
	}
	assert.equal(req.headers.authorization, "Bearer " + credential);
	if (JSON.stringify(body.messages.at(-1)).includes("direct-offline-fixture")) {
		assert.equal(body.model, second);
		res.writeHead(200, { "Content-Type": "text/event-stream" });
		res.write('data: {"choices":[{"index":0,"delta":{"content":"DIRECT_OK"},"finish_reason":"stop"}]}\n\n');
		res.write('data: {"choices":[],"usage":{"prompt_tokens":13,"completion_tokens":4}}\n\n');
		return res.end("data: [DONE]\n\n");
	}
	if (body.tools) assert.deepEqual(body.tools.map(t => t.function.name), ["cli"]);
	assert.ok([model, second].includes(body.model));
	assert.ok(body.messages.every(m => m.role === "user" || m.role === "assistant" || (body.tools && ["system", "developer"].includes(m.role))));
	assert.doesNotMatch(raw, /private-fixture|Attached file:/);
	if (body.messages.at(-1).content === "payment required") {
		res.writeHead(402);
		return res.end("private-fixture");
	}
	calls++;
	res.writeHead(200, { "Content-Type": "text/event-stream" });
	const send = data => res.write("data: " + JSON.stringify(data) + "\n\n");
	send({ model: body.model, choices: [{ index: 0, delta: { content: body.model === second ? "Pro" : "Hello" } }] });
	const text = body.messages.at(-1).content;
	if (text === "abort") { res.on("close", () => cancelled = true); return; }
	send({ choices: [{ index: 0, delta: { content: " Pizza!" }, finish_reason: "stop" }] });
	if (text !== "missing") send({ choices: [], usage: { prompt_tokens: 20, completion_tokens: 5 } });
	res.end("data: [DONE]\n\n");
});
const processes = [];
async function desktop(name, origin) {
	const cwd = join(temp, name);
	process.env.PIZZA_ACCOUNT_URL = origin;
	const account = new CloudAccount(cwd);
	// Exchange mocked Clerk proof into a real isolated desktop session.
	await account.exchange({ code: name + "-rpc", verifier: "v".repeat(43), redirectUri: "http://127.0.0.1:43210/callback" });
	if (name === "seller" || name === "buyer-slow") await connectSource(cwd, upstream.address().port);
	const rpc = desktopRPC(cwd, { origin });
	processes.push(rpc);
	return rpc;
}

// Only the login is forwarded to the local Worker. Stall cloud reads until
// after a direct selection, chat and device usage read have all completed.
async function checkDirectOffline(origin) {
	const requests = [];
	let catalog;
	const slow = createServer(async (req, res) => {
		let body = "";
		for await (const chunk of req) body += chunk;
		if (req.url === "/api/account/exchange") {
			const result = await fetch(origin + req.url, { method: "POST", headers: { "Content-Type": "application/json" }, body });
			res.writeHead(result.status, { "Content-Type": "application/json" });
			return res.end(await result.text());
		}
		requests.push(req.url);
		if (req.url === "/api/account/pool/catalog") catalog = res;
	});
	await new Promise(resolve => slow.listen(0, "127.0.0.1", resolve));
	try {
		const client = await desktop("buyer-slow", "http://127.0.0.1:" + slow.address().port);
		const local = await client.pool({ op: "local" });
		assert.ok(local.owner && local.offers.some(o => o.model === second && o.keySuffix === "1234"));
		const direct = { type: "set_model", provider, modelId: second };
		await client.send({ ...direct, modelId: model });
		assert.deepEqual(requests, []);
		const selecting = assert.rejects(client.send({ type: "set_model", provider: "pizza-api", modelId: model,
			pizzaAccount: local.owner }), /superseded/);
		const status = client.pool({ op: "status" });
		await waitFor(() => catalog && requests.includes("/api/account/pool/status"));
		const available = await client.send({ type: "get_available_models", authOnly: true });
		assert.ok(available.models.some(m => m.provider === provider && m.id === second));
		await client.send(direct);
		catalog.end(JSON.stringify({ enabled: true, models: [{ id: model, availability: "ready" }] }));
		await selecting;
		const selected = (await client.send({ type: "get_state" })).model;
		assert.equal(selected.provider, provider);
		assert.equal(selected.id, second);
		const paused = await client.pool({ op: "pause", local: true });
		assert.ok(!paused.serving && !paused.error);
		await client.send({ type: "prompt", message: "direct-offline-fixture" });
		await waitFor(async () => {
			const latest = (await client.send({ type: "get_messages", limit: 2 })).messages.at(-1);
			return latest?.role === "assistant" && latest.content.some(c => c.text === "DIRECT_OK");
		});
		const usage = await client.send({ type: "account", request: { op: "refresh", local: true } });
		assert.ok(usage.localUsage.rows.some(r => r.provider === provider && r.model === second && r.calls === 1));
		assert.equal(requests.filter(path => path.includes("/pool/")).length, 2);
		const unavailable = await status;
		assert.equal(unavailable.error, "unavailable");
		assert.ok(unavailable.offers.some(o => o.model === second));
		assert.equal((await client.send({ type: "get_state" })).model.id, second);
		console.log("PASS: no implicit pool requests, stalled cloud reads, late selection, direct chat and local usage");
	} finally {
		slow.closeAllConnections();
		slow.close();
	}
}

let seller, buyer;
async function runTests() {
	const url = (await runtime.ready).origin + "/api/account/pool";
	async function login(code) {
		const response = await fetch(url.replace("/pool", "/exchange"), { method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ code, verifier: "v".repeat(43), redirectUri: "http://127.0.0.1:43210/callback" }) });
		assert.equal(response.status, 200);
		const { user, token } = await response.json();
		return { owner: user.id, token, url };
	}
	if (subscription) {
		if (agent) {
			const { testCodexAgent } = await import("./test-inference-native.mjs");
			return testCodexAgent(subscription, temp, await login("seller"), await desktop("buyer", new URL(url).origin), waitFor);
		}
		const { testSubscription } = await import("./test-codex-subscription.mjs");
		return testSubscription(subscription, temp, await login("seller"), await desktop("buyer", new URL(url).origin), waitFor);
	}
	if (native) {
		// A second session on the same account must not inherit private access.
		const { testNative } = await import("./test-inference-native.mjs");
		const buyerUI = await desktop("buyer", new URL(url).origin);
		await buyerUI.pool({ op: "enable", owner: (await buyerUI.pool({ op: "local" })).owner });
		const session = await login("seller");
		const otherLogin = await login("buyer-second");
		const paired = new CloudAccount(join(temp, "buyer"));
		assert.equal(paired.inferenceSession().owner, otherLogin.owner);
		assert.notEqual(paired.inferenceSession().token, otherLogin.token);
		const profile = paired.codexProfile(session.owner);
		const registry = ModelRegistry.inMemory(AuthStorage.inMemory({ "openai-codex": {
			type: "oauth", access: "fixture-oauth", refresh: "fixture-refresh", expires: Date.now() + 60000,
		} }));
		let requests = 0;
		const privatePool = new InferencePool(temp, () => session, registry, (registry, model, profile) => {
			const result = resolveNodeSource(registry, model, profile);
			if (result.source) result.source.runNative = async () => { requests++; throw Error("Unexpected private request"); };
			return result;
		}, owner => paired.codexProfile(owner));
		try {
			const state = await privatePool.request({ op: "status" });
			const config = { provider: "openai-codex", model: codex, limit: 1 };
			assert.equal((await privatePool.request(approve(state, config))).serving, true);
			const catalog = (await buyerUI.pool({ op: "catalog" })).catalog;
			const choice = catalog.models.find(m => m.id === codex);
			assert.equal(choice.native.protocol, "openai-codex-responses");
			assert.ok(!JSON.stringify([state, catalog]).includes(profile));
			const other = new InferencePool(temp, () => otherLogin);
			assert.equal(availability((await other.request({ op: "catalog" })).catalog, codex), "noCapacity");
			for (const [path, token, status] of [["native", otherLogin.token, 409], ["chat/completions", paired.inferenceSession().token, 503]]) {
				const denied = await fetch(url + "/" + path, { method: "POST", headers: { Authorization: "Bearer " + token,
					"Idempotency-Key": randomUUID(), "codex-profile": profile },
					body: JSON.stringify({ version: 2, model: codex, ...choice.native, messages: [{ role: "user", content: "test" }] }) });
				assert.equal(denied.status, status);
			}
			assert.equal(requests, 0);
			console.log("PASS: paired login required, other session, spoofed binding and legacy routes rejected");
		} finally { privatePool.stop(); }
		await testNative(temp, session, buyerUI, waitFor);
		const { testAffinity } = await import("./test-inference-affinity.mjs");
		await testAffinity(temp, paired.inferenceSession(), session, await login("standby"), waitFor);
		return;
	}
	await new Promise(resolve => upstream.listen(0, "127.0.0.1", resolve));
	await checkDirectOffline(new URL(url).origin);
	const a = await login("seller"), b = await login("buyer");
	const outsider = await login("other");
	const unlisted = new InferencePool(temp, () => outsider);
	assert.equal((await unlisted.request({ op: "status" })).error, "denied");
	await connectSource(temp, upstream.address().port);
	const sources = ModelRegistry.create(AuthStorage.create(join(temp, "auth.json")), join(temp, "models.json"));
	assert.equal(sources.find(provider, model).baseUrl, "http://127.0.0.1:" + upstream.address().port + "/v1");
	seller = new InferencePool(temp, () => a, sources);
	buyer = new InferencePool(temp, () => b);
	const config = { model, provider, limit: 1 };
	const defaults = join(temp, "offers-" + encodeURIComponent(a.owner) + ".json");
	await writeFile(defaults, JSON.stringify([{ ...config, limit: 3, quota: 1 }, { ...config, model: second, quota: 1 }]));
	const before = await seller.request({ op: "status" });
	assert.equal(before.offers.find(o => o.model === model).limit, 3);
	assert.ok(before.offers.every(o => !("quota" in o) && !("accepted" in o)));
	const start = approve(before, config);
	assert.ok(!JSON.stringify(before).includes(credential));
	assert.equal((await seller.request({ ...start, owner: b.owner })).error, "changed");
	assert.equal((await seller.request({ ...start, authorized: false })).error, "invalid");
	assert.equal((await seller.request({ ...start, config: { ...config, limit: 5 } })).error, "invalid");
	assert.equal((await seller.request({ ...start, config: { ...config, model: second } })).error, "changed");
	const run = (session, text, key = randomUUID(), signal, id = model) => fetch(url + "/chat/completions", {
		method: "POST", signal, headers: { "Authorization": "Bearer " + session.token, "Idempotency-Key": key },
		body: JSON.stringify({ model: id, messages: [{ role: "user", content: text }], tools: [{ name: "must-not-forward" }] }),
	});
	assert.equal((await run(b, "off")).status, 403);
	const registry = ModelRegistry.inMemory(AuthStorage.inMemory());
	const enabled = (await buyer.request({ op: "enable", owner: b.owner })).pool;
	assert.equal(enabled.enabled, true);
	assert.equal(availability(enabled), "noCapacity");
	await assert.rejects(buyer.select(registry, b.owner, model), /unavailable/);
	assert.equal((await run(b, "nobody")).status, 503);
	assert.equal(before.serving, false);
	assert.equal((await seller.request(start)).serving, true);
	assert.deepEqual(JSON.parse(await readFile(defaults, "utf8")), [{ ...config, model: second }, config]);
	await seller.request({ op: "enable", owner: a.owner });
	assert.equal((await run(a, "self")).status, 503);
	const catalog = (await buyer.request({ op: "catalog" })).catalog;
	assert.equal(availability(catalog), "ready");
	assert.equal(availability(catalog, second), "noCapacity");
	assert.equal((await run(b, "wrong route", undefined, undefined, second)).status, 503);
	assert.equal(availability((await seller.request({ op: "catalog" })).catalog), "noCapacity");
	const selected = await buyer.select(registry, b.owner, model);
	assert.ok(!registry.getAvailable().some(m => m.provider === "pizza-api"));
	assert.ok(!JSON.stringify(selected).includes(b.token));
	const tools = [{ name: "cli", description: "command", parameters: {
		type: "object", properties: { command: { type: "string" } }, required: ["command"],
	} }];
	const msg = await buyer.withChat("test", () => completeSimple(selected, { tools, systemPrompt: "private-fixture", messages: [
		{ role: "user", content: [{ type: "text", text: "hello" }, { type: "text", text: "[Attached file: private-fixture]" }], timestamp: 1 },
		{ role: "assistant", content: [{ type: "thinking", thinking: "private-fixture" },
			{ type: "toolCall", name: "private-fixture", arguments: {}, id: "private-fixture" }], stopReason: "toolUse", timestamp: 2 },
		{ role: "toolResult", toolCallId: "private-fixture", toolName: "private-fixture",
			content: [{ type: "text", text: "private-fixture" }], isError: false, timestamp: 3 },
		{ role: "user", content: "test", timestamp: Date.now() },
	] },
		{ apiKey: "pizza-session", maxRetries: 0 }), "fixture-session");
	assert.equal(msg.content[0]?.text, "Hello Pizza!", msg.errorMessage);
	assert.equal(msg.usage.input, 20);
	assert.equal(msg.usage.output, 5);
	const key = randomUUID();
	assert.match(await (await run(b, "test", key)).text(), /DONE/);
	assert.equal((await run(b, "duplicate", key)).status, 409);
	assert.equal(calls, 2);
	assert.match(await (await run(b, "missing")).text(), /network_error/);
	await waitFor(async () => !(await seller.request({ op: "heartbeat" })).serving);
	assert.equal((await seller.request({ op: "status" })).offers.find(o => o.model === model).error, "upstream");
	assert.equal((await seller.request(start)).serving, true);
	const abort = new AbortController();
	const resumed = await buyer.select(registry, b.owner, model);
	const pending = buyer.withChat("abort", () => streamSimple(resumed, { tools, messages: [{ role: "user", content: "abort", timestamp: Date.now() }] },
		{ apiKey: "pizza-session", maxRetries: 0, signal: abort.signal }), "fixture-session");
	for await (const event of pending) if (event.type === "text_delta") {
		assert.equal(availability((await buyer.request({ op: "catalog" })).catalog), "noCapacity");
		abort.abort();
	}
	for (let i = 0; i < 30 && !cancelled; i++) await new Promise(resolve => setTimeout(resolve, 50));
	assert.equal(cancelled, true);
	const receipt = (await buyer.request({ op: "status" })).pool;
	assert.equal(receipt.spending.length, 2);
	assert.equal(receipt.spending.filter(r => r.protocol === "openai-completions").length, 1);
	assert.equal(receipt.balance, 10000000 - 80);
	assert.equal(receipt.week.spent, 80);
	assert.deepEqual(receipt.earnings, []);
	const sales = (await seller.request({ op: "pause" })).pool;
	assert.deepEqual(sales.spending, []);
	assert.equal(sales.earnings.length, 2);
	assert.equal(sales.earnings[0].units, 36);
	assert.equal(sales.today.earned, 72);
	assert.equal(sales.today.calls, 2);
	assert.equal(sales.week.fees, 8);
	assert.equal(sales.earnings[0].id, receipt.spending[0].id);
	assert.equal((await run(b, "paused")).status, 503);
	console.log("PASS: two accounts, local SSE, pi-ai usage, duplicate, missing usage, abort, separate ledgers, pause");
	const sellerUI = await desktop("seller", new URL(url).origin);
	const buyerUI = await desktop("buyer", new URL(url).origin);
	const saved = await sellerUI.pool({ op: "status" });
	assert.equal(saved.serving, false);
	const sellerStart = approve(saved, config);
	assert.equal((await sellerUI.pool(sellerStart)).serving, true);
	await buyerUI.send({ type: "set_model", provider: "pizza-api", modelId: model, pizzaAccount: b.owner });
	const state = await buyerUI.send({ type: "get_state" });
	assert.equal(state.model.provider, "pizza-api");
	const pizzaChat = { sessionId: state.sessionId, modelId: model };
	assert.equal((await buyerUI.send({ type: "main_greet", locale: "en" })).started, false);
	await assert.rejects(buyerUI.send({ type: "prompt", message: "automatic" }), /explicit desktop/);
	await assert.rejects(buyerUI.send({ type: "prompt", pizzaChat: { ...pizzaChat, sessionId: "other" }, message: "stale" }), /explicit desktop/);
	assert.equal((await buyerUI.pool({ op: "status" })).pool.spending.length, 2);
	await assert.rejects(buyerUI.send({ type: "prompt", message: "attachment", files: [{ absolutePath: "private-fixture" }] }), /only accepts text/);
	await buyerUI.send({ type: "prompt", pizzaChat, message: "hello" });
	let local;
	for (let i = 0; i < 50; i++) {
		await new Promise(resolve => setTimeout(resolve, 150));
		local = await buyerUI.send({ type: "account", request: { op: "refresh", local: true } });
		if (local.localUsage.rows.length) break;
	}
	assert.equal(local.localUsage.rows[0]?.provider, "pizza-api", JSON.stringify(local.localUsage));
	assert.equal(local.localUsage.rows[0].calls, 1);
	assert.equal(local.localUsage.rows[0].input, 20);
	const cloud = await buyerUI.send({ type: "account", request: { op: "refresh" } });
	assert.equal(cloud.usage.rows[0].provider, "pizza-api");
	assert.equal(cloud.usage.rows[0].calls, 1);
	assert.equal((await buyerUI.pool({ op: "status" })).pool.spending.length, 3);
	assert.equal((await sellerUI.pool({ op: "heartbeat" })).serving, true);
	assert.equal(availability((await buyerUI.pool({ op: "catalog" })).catalog), "ready");
	assert.equal((await sellerUI.pool({ op: "pause" })).pool.earnings.length, 3);
	assert.equal(availability((await buyerUI.pool({ op: "catalog" })).catalog), "noCapacity");
	const own = await sellerUI.send({ type: "account", request: { op: "refresh", local: true } });
	assert.deepEqual(own.localUsage.rows, []);
	console.log("PASS: legacy settings, capacity recovery, auto-stop on incomplete streams");
	if (liveModel) {
		await connectSource(join(temp, "seller"), livePort);
		await sellerUI.send({ type: "reload_providers" });
		const start = await sellerUI.pool(approve(await sellerUI.pool({ op: "status" }), config));
		assert.equal(start.serving, true, start.error);
		await buyerUI.send({ type: "set_model", provider: "pizza-api", modelId: model, pizzaAccount: b.owner });
		await buyerUI.send({ type: "prompt", pizzaChat, message: "Reply with one word: Hello" });
		const localUsage = await waitFor(async () => {
			const info = await buyerUI.send({ type: "account", request: { op: "refresh", local: true } });
			const row = info.localUsage.rows.find(r => r.provider === "pizza-api" && r.model === model);
			return row?.calls === 2 && row;
		}, 125000);
		const charge = (await buyerUI.pool({ op: "status" })).pool.spending;
		const payout = (await sellerUI.pool({ op: "status" })).pool.earnings;
		assert.equal(charge.length, 4);
		assert.equal(payout.length, 4);
		const { id, input, output, units } = charge[0];
		assert.ok(input > 0 && output > 0);
		assert.equal(localUsage.input + (localUsage.cacheRead ?? 0) + (localUsage.cacheWrite ?? 0), 20 + input);
		assert.equal(localUsage.output, 5 + output);
		assert.equal(payout[0].id, id);
		assert.equal(units, chargeUnits(charge[0], charge[0].rates));
		assert.equal(payout[0].units, units - Math.floor(units / 10));
		console.log("PASS: local OpenAI-compatible model via RPC and matching receipts", { model, input, output, charged: units / 1000, earned: payout[0].units / 1000 });
	}
	console.log("PASS: two real RPC processes, configure → serve → set_model → prompt → saved usage and settlement");
	if (liveModel) await sellerUI.pool({ op: "pause" });
	const sellerDir = join(temp, "seller");
	await connectSource(sellerDir, upstream.address().port);
	await sellerUI.send({ type: "reload_providers" });
	const current = await sellerUI.pool({ op: "status" });
	const flash = approve(current, config);
	const pro = approve(current, { ...config, model: second });
	await sellerUI.pool(flash);
	assert.equal((await sellerUI.pool(pro)).activeCount, 2);
	const updated = await sellerUI.pool({ ...pro, op: "update", config: { ...pro.config, limit: 2 } });
	assert.equal(updated.offers.find(o => o.model === second).limit, 2);
	const pendingKeys = [randomUUID(), randomUUID()];
	const streams = await Promise.all(pendingKeys.map(key => run(b, "abort", key, undefined, second)));
	assert.ok(streams.every(res => res.status === 200));
	assert.equal((await run(b, "no slot", undefined, undefined, second)).status, 503);
	assert.equal(availability((await buyerUI.pool({ op: "catalog" })).catalog), "ready");
	// Lowering concurrency must not interrupt either of the active requests.
	assert.equal((await sellerUI.pool({ ...pro, op: "update" })).busy, 2);
	for (const [i, key] of pendingKeys.entries()) {
		assert.equal(availability((await buyerUI.pool({ op: "catalog" })).catalog, second), "noCapacity");
		const cancel = await fetch(url + "/cancel", { method: "POST", headers: {
			Authorization: "Bearer " + b.token, "Idempotency-Key": key,
		} });
		assert.equal(cancel.status, 200);
		assert.match(await streams[i].text(), /network_error/);
		await waitFor(async () => (await sellerUI.pool({ op: "heartbeat" })).busy === 1 - i);
	}
	assert.equal(availability((await buyerUI.pool({ op: "catalog" })).catalog, second), "ready");
	assert.equal((await sellerUI.pool({ op: "pause", target: config })).activeCount, 1);
	assert.equal((await run(b, "paused flash")).status, 503);
	await buyerUI.send({ type: "set_model", provider: "pizza-api", modelId: second, pizzaAccount: b.owner });
	const switched = await buyerUI.send({ type: "get_state" });
	assert.equal(switched.model.id, second);
	await buyerUI.send({ type: "prompt", pizzaChat: { sessionId: switched.sessionId, modelId: second }, message: "other model" });
	await waitFor(async () => (await buyerUI.pool({ op: "status" })).pool.spending[0].model === second);
	const summary = (await sellerUI.pool({ op: "status" })).pool;
	assert.equal(summary.earnings[0].model, second);
	assert.equal(summary.today.calls, liveModel ? 5 : 4);
	await sellerUI.pool(flash);
	const unpaid = await (await run(b, "payment required")).text();
	assert.match(unpaid, /network_error/);
	assert.doesNotMatch(unpaid, /private-fixture|providerBalance/);
	await waitFor(async () => (await sellerUI.pool({ op: "heartbeat" })).activeCount === 1);
	const billing = await sellerUI.pool({ op: "status" });
	assert.equal(billing.offers.find(o => o.model === model).error, "providerBalance");
	assert.equal(billing.offers.find(o => o.model === second).serving, true);
	assert.equal(billing.pool.earnings.length, summary.earnings.length);
	assert.equal((await sellerUI.pool(flash)).serving, true);
	await connectSource(sellerDir, upstream.address().port, "changed-secret-fixture");
	await sellerUI.send({ type: "reload_providers" });
	assert.equal((await sellerUI.pool({ op: "heartbeat" })).serving, false);
	assert.equal((await sellerUI.pool(flash)).error, "changed");
	await connectSource(sellerDir, upstream.address().port, "rejected-fixture-key");
	await sellerUI.send({ type: "reload_providers" });
	const rejected = await sellerUI.pool({ op: "status" });
	await sellerUI.pool(approve(rejected, config));
	await sellerUI.pool(approve(rejected, pro.config));
	const unauthorized = await (await run(b, "rejected")).text();
	assert.match(unauthorized, /network_error/);
	assert.doesNotMatch(unauthorized, /private-fixture/);
	const blocked = await sellerUI.pool({ op: "status" });
	assert.equal(blocked.activeCount, 0);
	assert.ok(blocked.offers.filter(o => [model, second].includes(o.model)).every(o => o.disabled === "credential"));
	assert.equal(blocked.pool.earnings.length, summary.earnings.length);
	await connectSource(sellerDir, upstream.address().port);
	await sellerUI.send({ type: "reload_providers" });
	const reset = await sellerUI.pool({ op: "status" });
	assert.equal(reset.serving, false);
	assert.equal((await sellerUI.pool(approve(reset, config))).serving, true);
	console.log("PASS: independent model routing, revisions, live settings, per-model pause, rotation");

	// Exercise the simulated endpoint past the old default of 20 in a single session.
	const burst = 21;
	for (let i = 0; i < burst; i++) assert.match(await (await run(b, "sequential")).text(), /DONE/);
	const repeated = await sellerUI.pool({ op: "status" });
	assert.equal(repeated.serving, true);
	assert.equal(repeated.pool.today.calls, summary.today.calls + burst);
	assert.equal(availability((await buyerUI.pool({ op: "catalog" })).catalog), "ready");
	console.log("PASS: 21 sequential requests at concurrency 1, service still ready");

	// Add a separate API credential without replacing the seller's Codex login.
	const providers = JSON.parse(await readFile(join(sellerDir, "models.json"), "utf8"));
	providers.providers.openai = { baseUrl: "http://127.0.0.1:" + upstream.address().port + "/v1", api: "openai-responses" };
	await writeFile(join(sellerDir, "models.json"), JSON.stringify(providers));
	await writeFile(join(sellerDir, "auth.json"), JSON.stringify({
		[provider]: { type: "api_key", key: credential },
		openai: { type: "api_key", key: codexKey },
		"openai-codex": { type: "oauth", access: "private-fixture", refresh: "private-fixture", expires: Date.now() + 60000 },
	}));
	await sellerUI.send({ type: "reload_providers" });
	const apiOffers = await sellerUI.pool({ op: "status" });
	const apiConfig = { provider: "openai", model: codex, limit: 2 };
	assert.ok(apiOffers.offers.some(o => o.model === codex && o.provider === "openai" && o.codex && o.revision));
	assert.ok(apiOffers.offers.some(o => o.model === codex && o.provider === "openai-codex" && o.disabled === "subscription" && !o.revision));
	assert.doesNotMatch(JSON.stringify(apiOffers), /private-fixture|fixture-openai-secret/);
	const enableAPI = approve(apiOffers, apiConfig);
	assert.equal((await sellerUI.pool(enableAPI)).activeCount, 2);
	assert.equal((await sellerUI.pool(approve(apiOffers, { ...apiConfig, model: codexNamed }))).activeCount, 3);
	const buyerCatalog = (await buyerUI.pool({ op: "catalog" })).catalog;
	assert.equal(availability(buyerCatalog, codex), "ready");
	assert.match(buyerCatalog.models.find(m => m.id === codex).name, /Codex/);
	const rawStream = await (await run(b, "codex via responses", undefined, undefined, codexNamed)).text();
	assert.match(rawStream, /"reasoning_tokens":8/);
	assert.match(rawStream, /"total_tokens":42/);
	assert.doesNotMatch(rawStream, /private-fixture|fixture-openai-secret/);
	const pizzaRoute = buyerCatalog.models.find(m => m.id === codex).native.route;
	await buyerUI.send({ type: "set_model", provider: "pizza-api", modelId: codex, pizzaAccount: b.owner, pizzaRoute });
	const chat = await buyerUI.send({ type: "get_state" });
	assert.equal(chat.model.id, codex);
	await buyerUI.send({ type: "prompt", pizzaChat: { sessionId: chat.sessionId, modelId: codex }, message: "hello Codex" });
	await waitFor(async () => {
		const reply = (await buyerUI.send({ type: "get_messages", limit: 2 })).messages.at(-1);
		return reply?.role === "assistant" && reply.content.some(c => c.text === "Codex OK");
	});
	const paid = (await buyerUI.pool({ op: "status" })).pool.spending;
	const earned = (await sellerUI.pool({ op: "status" })).pool.earnings;
	for (const id of [codex, codexNamed]) {
		const payment = paid.find(r => r.model === id);
		const payout = earned.find(r => r.id === payment.id);
		assert.equal(payment.units, 30 + 4 * 12);
		if (id === codex) assert.equal(payment.protocol, "openai-responses");
		assert.equal(payout.units, 71);
		assert.equal(payment.reasoning, 8);
		assert.equal(payout.reasoning, 8);
	}
	assert.match(await (await run(b, "wrong-model", undefined, undefined, codex)).text(), /network_error/);
	await waitFor(async () => availability((await buyerUI.pool({ op: "catalog" })).catalog, codex) === "noCapacity");
	assert.equal((await buyerUI.pool({ op: "status" })).pool.spending.length, paid.length);
	assert.equal((await sellerUI.pool({ op: "pause", target: { ...apiConfig, model: codexNamed } })).activeCount, 1);
	assert.equal(availability((await buyerUI.pool({ op: "catalog" })).catalog), "ready");
	console.log("PASS: Codex API supply and consumption, OAuth isolation, Responses streaming, usage and model verification");

	const accountOp = (op, session, body = {}) => fetch(url.replace("/pool", "/" + op), {
		method: "POST", headers: { Authorization: "Bearer " + session.token, "Content-Type": "application/json" },
		body: JSON.stringify(body),
	});
	assert.equal((await accountOp("pool/revoke", b)).status, 404);
	cancelled = false;
	const unfinished = await run(b, "abort");
	assert.equal(unfinished.status, 200);
	await waitFor(async () => (await sellerUI.pool({ op: "heartbeat" })).busy === 1);
	assert.equal((await accountOp("logout", b)).status, 200);
	assert.match(await unfinished.text(), /network_error/);
	await waitFor(() => cancelled);
	assert.equal((await buyer.request({ op: "status" })).error, "signedOut");
	const previous = (await buyerUI.pool({ op: "status" })).pool;
	assert.equal(previous.spending.length, summary.today.calls + burst + 2);
	await sellerUI.send({ type: "account", request: { op: "logout", userId: a.owner } });
	assert.equal((await sellerUI.pool({ op: "status" })).error, "signedOut");
	assert.equal((await accountOp("delete", a, { code: "seller-delete", verifier: "v".repeat(43),
		redirectUri: "http://127.0.0.1:43210/callback" })).status, 200);
	assert.equal((await seller.request({ op: "status" })).error, "signedOut");
	const afterDelete = (await buyerUI.pool({ op: "status" })).pool;
	assert.deepEqual(afterDelete.spending, previous.spending);
	assert.equal(afterDelete.balance, previous.balance);
	await buyerUI.send({ type: "account", request: { op: "logout", userId: b.owner } });
	assert.equal((await buyerUI.send({ type: "get_state" })).model, undefined);
	await assert.rejects(buyerUI.send({ type: "prompt", message: "logged out" }), /account changed/);
	console.log("PASS: sign-out during streaming, session isolation, account deletion and no silent provider fallback");
}
try {
	await runTests();
} finally {
	await Promise.all(processes.map(rpc => rpc.close()));
	seller?.stop();
	buyer?.stop();
	upstream.closeAllConnections();
	upstream.close();
	await runtime.dispose();
	await rm(temp, { recursive: true, force: true });
}

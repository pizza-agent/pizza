import { DurableObject } from "cloudflare:workers";
import { createHash } from "node:crypto";
import { cacheRates, chargeUnits, capabilities, nativePayload, NativeMeter, opaqueId } from "../../packages/protocol/inference-wire.ts";

// Closed preview. Units are thousandths of a test point, never money. One
// receipt is the source of both account views. No prompts in SQL.
const GRANT = 10_000_000;
const INPUT_LIMIT = 65536;
const OUTPUT_LIMIT = 4096;
const HOLD = INPUT_LIMIT * 1.25 + 4 * OUTPUT_LIMIT;
const WAIT_MS = 8000;
// Domain-separated, opaque routing IDs. Never expose a grant, actor or local session ID.
function scopedId(...parts) {
	const hex = createHash("sha256").update(JSON.stringify(parts)).digest("hex");
	return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20, 32)].join("-");
}
const MAX_BODY = 256 * 1024;
const json = (body, status = 200) => Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
const failure = (code, status = 400) => json({ error: { message: code } }, status);
const valid = (n, max) => Number.isSafeInteger(n) && n > 0 && n <= max;
const validModel = id => typeof id === "string" && /^[a-zA-Z0-9~][a-zA-Z0-9_.:/@~+-]{0,127}$/.test(id);
const encoder = new TextEncoder();
const dayStart = () => Math.floor(Date.now() / 86400000) * 86400000;

async function read(request) {
	const reader = request.body?.getReader();
	if (!reader) return null;
	const decoder = new TextDecoder();
	let size = 0, text = "";
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			size += value.byteLength;
			if (size > MAX_BODY) { await reader.cancel(); return null; }
			text += decoder.decode(value, { stream: true });
		}
		return JSON.parse(text + decoder.decode());
	} catch { return null; }
}

// Never relay client headers, URLs, tools, attachments or provider-specific options.
function messagesOnly(body) {
	if (!Array.isArray(body?.messages) || !valid(body.messages.length, 512)) return;
	const messages = [];
	for (const { role, content } of body.messages.map(m => m || {})) {
		if (role !== "user" && role !== "assistant") return;
		const parts = Array.isArray(content) ? content : [{ type: "text", text: content }];
		if (!parts.every(p => p?.type === "text" && typeof p.text === "string")) return;
		messages.push({ role, content: parts.map(p => p.text).join("\n") });
	}
	return messages;
}

export class PizzaInferencePool extends DurableObject {
	nodes = new Map();
	pending = new Map();	waiting = new Map();
	cancelled = new Map();
	revoked = new Map();

	constructor(ctx, env) {
		super(ctx, env);
		this.sql = ctx.storage.sql;
		const allow = (env.PIZZA_POOL_MODELS || env.PIZZA_POOL_MODEL || "").trim();
		this.dynamic = allow === "*";
		this.models = new Set(allow.split(",").map(s => s.trim()).filter(validModel));
		this.sql.exec(`CREATE TABLE IF NOT EXISTS buyers (id TEXT PRIMARY KEY);
			CREATE TABLE IF NOT EXISTS receipts (
				id TEXT PRIMARY KEY, buyer TEXT, seller TEXT, client_key TEXT, model TEXT, at INTEGER,
				input INTEGER, output INTEGER, charged INTEGER, fee INTEGER, UNIQUE(buyer, client_key));
			CREATE INDEX IF NOT EXISTS sales ON receipts(seller, at);
			CREATE INDEX IF NOT EXISTS purchases ON receipts(buyer, at);`);
		// Additive migration. Existing receipts and clients need no backfill.
		this.sql.exec(`CREATE TABLE IF NOT EXISTS receipt_reasoning (
			receipt_id TEXT PRIMARY KEY REFERENCES receipts(id) ON DELETE CASCADE,
			tokens INTEGER NOT NULL CHECK(tokens > 0))`);
		this.sql.exec(`CREATE TABLE IF NOT EXISTS receipt_native (
			receipt_id TEXT PRIMARY KEY REFERENCES receipts(id) ON DELETE CASCADE,
			protocol TEXT, cache_read INTEGER NOT NULL, cache_write INTEGER NOT NULL)`);
		this.sql.exec(`CREATE TABLE IF NOT EXISTS receipt_pricing (
			receipt_id TEXT PRIMARY KEY REFERENCES receipts(id) ON DELETE CASCADE,
			read_rate INTEGER NOT NULL, write_rate INTEGER NOT NULL, first_ms INTEGER, wait_ms INTEGER NOT NULL)`);
	}

	balance(actor) {
		return GRANT - this.sql.exec("SELECT COALESCE(SUM(charged),0) AS spent FROM receipts WHERE buyer=?", actor).one().spent;
	}

	accepts(id) {
		return validModel(id) && (this.dynamic || this.models.has(id));
	}

	hasFunds(actor, balance) {
		const inflight = [...this.pending.values()].filter(p => p.buyer === actor);
		return balance >= HOLD * (inflight.length + 1);
	}

	// Private call from AccountStore. A device logout applies only to that
	// session. Account deletion also removes the link to the other party's receipts.
	revoke(actor, session) {
		this.revoked.set(session || actor, Date.now() + 120000);
		for (const item of this.waiting.values()) if (item.buyer === actor && (!session || item.session === session)) item.wake?.();
		for (const node of this.nodes.values()) {
			if (node.actor !== actor || (session && node.session !== session)) continue;
			this.nodes.delete(node.key);
			node.socket.close(1008, "Session ended");
		}
		for (const [id, job] of this.pending) {
			if ((job.buyer === actor && (!session || job.session === session)) ||
				(job.node.actor === actor && (!session || job.node.session === session))) this.cancel(id);
		}
		if (!session) {
			this.ctx.storage.transactionSync(() => {
				this.sql.exec("DELETE FROM buyers WHERE id=?", actor);
				// Account deletion still covers dormant counters on pre-upgrade storage.
				for (const table of ["model_dispatch", "daily_dispatch"]) {
					if (this.sql.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", table).toArray().length)
						this.sql.exec(`DELETE FROM ${table} WHERE seller=?`, actor);
				}
				this.sql.exec("UPDATE receipts SET buyer=NULL, client_key=NULL WHERE buyer=?", actor);
				this.sql.exec("UPDATE receipts SET seller=NULL WHERE seller=?", actor);
				this.sql.exec("DELETE FROM receipts WHERE buyer IS NULL AND seller IS NULL");
			});
			for (const key of this.cancelled.keys()) if (key.startsWith(actor + ":")) this.cancelled.delete(key);
		}
		return json({ ok: true });
	}

	async fetch(request) {
		const path = new URL(request.url).pathname;
		const actor = request.headers.get("actor");
		const session = request.headers.get("session");
		const profile = request.headers.get("codex-profile");
		// Cover an already authenticated request whose body or seller validation
		// is still in flight when the account is revoked.
		for (const [name, expires] of this.revoked) if (expires <= Date.now()) this.revoked.delete(name);
		if (actor && path === "/revoke") return this.revoke(actor, session);
		if (!actor || !session || (!this.dynamic && !this.models.size)) return failure("unconfigured", 503);
		const authorized = () => !this.revoked.has(actor) && !this.revoked.has(session);
		if (!authorized()) return failure("Session ended", 401);
		if (path === "/node") return this.connect(actor, request.headers);
		if (path === "/enable") this.sql.exec("INSERT OR IGNORE INTO buyers VALUES (?)", actor);
		const enabled = this.sql.exec("SELECT 1 FROM buyers WHERE id=?", actor).toArray().length === 1;
		if (path === "/status" || path === "/enable" || path === "/catalog") {
			const balance = enabled ? this.balance(actor) : 0;
			const low = enabled && !this.hasFunds(actor, balance);
			const ids = new Set(this.models);
			const ready = new Set();
			const routes = new Map();
			const preferred = path === "/catalog" && request.body ? (await read(request))?.preferred : undefined;
			for (const node of this.nodes.values()) {
				if (node.seen < Date.now() - 45000 || node.stopping || node.actor === actor || (node.profile && node.profile !== profile)) continue;
				ids.add(node.model);
				const pinned = node.native && opaqueId(preferred) && preferred === node.native.route;
				if (!pinned && !this.available(node, actor)) continue;
				ready.add(node.model);
				if (low || !node.native?.tools) continue;
				// Preserve the chosen authorization. Otherwise prefer the paired
				// login, then the lowest utilization. Randomize equally idle nodes.
				const rank = (pinned ? -4 : 0) + (node.profile ? -2 : 0) + this.load(node) / node.limit;
				const best = routes.get(node.model);
				if (!best || rank < best.rank) routes.set(node.model, { rank, count: 1, native: node.native });
				else if (rank === best.rank && Math.random() < 1 / ++best.count) best.native = node.native;
			}
			const models = [...ids].map(id => ({ id, availability: low ? "lowBalance" : ready.has(id) ? "ready" : "noCapacity",
				native: routes.get(id)?.native, rates: cacheRates(id) }));
			const catalog = { enabled, models };
			if (path === "/catalog") return json(catalog);
			const rows = (where, amount) => this.sql.exec(`SELECT id,at,model,input,output,charged,fee,${amount} AS units,
				read_rate,write_rate,first_ms,wait_ms,
				COALESCE(receipt_reasoning.tokens,0) AS reasoning, protocol,
				COALESCE(cache_read,0) AS cacheRead, COALESCE(cache_write,0) AS cacheWrite FROM receipts
				LEFT JOIN receipt_reasoning ON receipt_reasoning.receipt_id=id
				LEFT JOIN receipt_native ON receipt_native.receipt_id=id
				LEFT JOIN receipt_pricing ON receipt_pricing.receipt_id=id WHERE ${where}=? ORDER BY at DESC, receipts.rowid DESC LIMIT 50`, actor)
				.toArray().map(({ read_rate, write_rate, first_ms, wait_ms, ...row }) => ({ ...row,
					...(read_rate != null && { rates: { read: read_rate / 100, write: write_rate / 100 },
						firstTokenMs: first_ms ?? undefined, waitMs: wait_ms }) }));
			const today = dayStart();
			const week = today - 6 * 86400000;
			const sold = this.sql.exec(`SELECT COUNT(*) AS orders, COALESCE(SUM(charged-fee),0) AS earned,
				COALESCE(SUM(fee),0) AS fees, COUNT(CASE WHEN at>=? THEN 1 END) AS calls,
				COALESCE(SUM(CASE WHEN at>=? THEN charged-fee END),0) AS net
				FROM receipts WHERE seller=? AND at>=?`, today, today, actor, week).one();
			const bought = this.sql.exec(`SELECT COUNT(*) AS purchases, COALESCE(SUM(charged),0) AS spent
				FROM receipts WHERE buyer=? AND at>=?`, actor, week).one();
			return json({ ...catalog, balance,
				dynamic: this.dynamic,
				dispatches: [], // Older desktop previews read this array when opening settings.
				today: { calls: sold.calls, earned: sold.net },
				week: { ...bought, earned: sold.earned, orders: sold.orders, fees: sold.fees },
				spending: rows("buyer", "charged"), earnings: rows("seller", "charged-fee") });
		}
		const key = request.headers.get("Idempotency-Key");
		if (!/^[a-z0-9-]{16,80}$/i.test(key)) return failure("Invalid inference key");
		const requestKey = actor + ":" + key;
		for (const [name, expires] of this.cancelled) if (expires <= Date.now()) this.cancelled.delete(name);
		if (path === "/cancel") {
			this.cancelled.set(requestKey, Date.now() + 120000);
			this.waiting.get(requestKey)?.wake?.();
			for (const [id, job] of this.pending) if (job.buyer === actor && job.key === key) this.cancel(id);
			return json({ ok: true });
		}
		const native = path === "/native";
		if (!native && path !== "/chat/completions") return failure("unknown", 404);
		if (!enabled) return failure("Pizza API is not enabled", 403);
		const body = await read(request);
		const messages = native ? undefined : messagesOnly(body);
		if (!this.accepts(body?.model) || (native ? body.version !== 2 || !body.route : !messages)) return failure("Invalid inference request");
		if (native && body.affinity !== undefined) {
			if (!opaqueId(body.affinity) || !opaqueId(body.route)) return failure("Invalid affinity");
			return this.pinned(body, { actor, session, profile, key, requestKey, authorized });
		}
		let pinned = false;
		for (const node of this.nodes.values()) {
			if (node.model !== body.model || (node.profile && (!native || node.profile !== profile))) continue;
			// Legacy native clients still require an exact route match.
			if (native && (node.native?.route !== body.route || node.native.protocol !== body.protocol)) continue;
			if (native) pinned = true;
			if (!this.available(node, actor)) continue;
			let payload;
			if (native) {
				try { payload = nativePayload(node.native, body.model, body.payload); }
				catch { return failure("Unsupported native payload"); }
			}
			// Revalidate the seller at dispatch, including logout on a different window.
			const accounts = this.env.PIZZA_ACCOUNTS;
			const auth = await accounts.get(accounts.idFromName("clerk:" + node.handle)).fetch("https://account.internal/", {
				method: "POST", body: JSON.stringify({ op: "poolAccess", session: node.session }),
			});
			if (!auth.ok || (await auth.json()).id !== node.actor) { node.socket.close(); continue; }
			if (!authorized()) return failure("Session ended", 401);
			if (node.model !== body.model || !this.available(node, actor)) continue;
			if (this.cancelled.has(requestKey)) return failure("Cancelled", 409);
			if ([...this.pending.values()].some(p => p.buyer === actor && p.key === key) || this.sql.exec("SELECT 1 FROM receipts WHERE buyer=? AND client_key=?", actor, key).toArray().length)
				return failure("Duplicate inference", 409);
			if (!this.hasFunds(actor, this.balance(actor))) return failure("Insufficient test points", 402);
			return this.dispatch(node, actor, session, key, messages, payload);
		}
		if (native && !pinned) return failure("Pizza Agent node disconnected. Select the model again.", 409);
		return failure("No other Pizza API node available", 503);
	}

	load(node) {
		let used = 0;
		for (const job of this.pending.values()) if (job.node === node) used++;
		return used;
	}

	available(node, buyer) {
		if (node.actor === buyer || this.nodes.get(node.key) !== node || !node.limit || node.seen < Date.now() - 45000) return false;
		return !node.stopping && this.load(node) < node.limit;
	}

	head(route) {
		for (const entry of this.waiting.values()) if (entry.route === route) return entry;
	}

	wake(node) {
		if (node.native) this.head(node.native.route)?.wake?.();
	}

	// No slot, charge or replay while waiting. Recheck auth, route and funds
	// after every asynchronous boundary and before handing a job to a seller.
	async pinned(body, { actor, session, profile, key, requestKey, authorized }) {
		const { route, model, protocol, affinity } = body;
		const began = Date.now();
		const duplicate = () => [...this.pending.values()].some(p => p.buyer === actor && p.key === key)
			|| this.sql.exec("SELECT 1 FROM receipts WHERE buyer=? AND client_key=?", actor, key).toArray().length;
		if (this.waiting.has(requestKey) || duplicate()) return failure("Duplicate inference", 409);
		if (this.waiting.size >= 128 || [...this.waiting.values()].filter(w => w.buyer === actor).length >= 8)
			return failure("Too many waiting requests", 429);
		const entry = { buyer: actor, session, route };
		this.waiting.set(requestKey, entry);
		try {
			for (;;) {
				if (!authorized()) return failure("Session ended", 401);
				if (this.cancelled.has(requestKey)) return failure("Cancelled", 409);
				const node = [...this.nodes.values()].find(n => n.native?.route === route);
				if (node && (node.actor === actor || node.model !== model || node.native.protocol !== protocol ||
					(node.profile && node.profile !== profile) || node.stopping)) return failure("Route unavailable", 409);
				const remaining = WAIT_MS - (Date.now() - began);
				if (remaining <= 0) return node ? failure("Model busy. Retry this message.", 503)
					: failure("Node disconnected. Select the model again.", 409);
				if (!node || this.head(route) !== entry || !this.available(node, actor)) {
					await new Promise(resolve => {
						const timer = setTimeout(resolve, remaining);
						entry.wake = () => { clearTimeout(timer); resolve(); };
					});
					entry.wake = undefined;
					continue;
				}
				let payload;
				try { payload = nativePayload(node.native, model, body.payload); }
				catch { return failure("Unsupported native payload"); }
				const waitMs = Date.now() - began;
				const accounts = this.env.PIZZA_ACCOUNTS;
				const auth = await accounts.get(accounts.idFromName("clerk:" + node.handle)).fetch("https://account.internal/", {
					method: "POST", body: JSON.stringify({ op: "poolAccess", session: node.session }),
				});
				if (!auth.ok || (await auth.json()).id !== node.actor) { node.socket.close(); return failure("Node unavailable", 409); }
				if (!authorized()) return failure("Session ended", 401);
				if (this.cancelled.has(requestKey)) return failure("Cancelled", 409);
				if (!this.available(node, actor)) continue;
				if (duplicate()) return failure("Duplicate inference", 409);
				if (!this.hasFunds(actor, this.balance(actor))) return failure("Insufficient test points", 402);
				const cacheKey = scopedId("cache-v1", actor, route, model, protocol, affinity);
				return this.dispatch(node, actor, session, key, undefined, payload, { cacheKey, waitMs, began });
			}
		} finally {
			this.waiting.delete(requestKey);
			this.head(route)?.wake?.();
		}
	}

	// Only upstream failures drain a node. A busy node becomes available when a slot frees up.
	checkNode(node) {
		if (!node.stopping || this.nodes.get(node.key) !== node || [...this.pending.values()].some(p => p.node === node)) return;
		this.nodes.delete(node.key);
		try {
			node.socket.send(JSON.stringify({ type: "stopped", reason: node.stopping }));
			node.socket.close(1000, node.stopping);
		} catch { /* Peer already disconnected. */ }
	}

	connect(actor, headers) {
		const [client, socket] = Object.values(new WebSocketPair());
		const node = { socket, actor, session: headers.get("session"), handle: headers.get("handle"), limit: 0 };
		socket.accept();
		const drop = () => {
			if (this.nodes.get(node.key) === node) this.nodes.delete(node.key);
			for (const [id, job] of this.pending) if (job.node === node) this.cancel(id);
		};
		socket.addEventListener("close", drop);
		socket.addEventListener("error", drop);
		socket.addEventListener("message", ({ data }) => {
			try {
				if (this.revoked.has(actor) || this.revoked.has(node.session)) return socket.close(1008, "Session ended");
				if (typeof data !== "string" || data.length > (node.native ? 512 * 1024 : 131072)) throw Error();
				const msg = JSON.parse(data);
				// Don't turn a legacy, capped authorization into an uncapped one.
				if ((msg.type === "hello" || msg.type === "update") && "quota" in msg)
					return socket.close(1008, "Update Pizza Desktop");
				if (msg.type === "hello" && !node.limit && this.accepts(msg.model) && valid(msg.limit, 4)) {
					node.model = msg.model;
					if (msg.version === 2 && msg.native) {
						const caps = capabilities(msg.native);
						if (!caps) return socket.close(1008, "Invalid capabilities");
						// Subscription verification is only for the operator's paired login.
						// The binding lives on this connection, never in catalog data or SQL.
						if (caps.protocol === "openai-codex-responses") {
							if (typeof msg.profile !== "string" || !/^[a-f0-9]{64}$/.test(msg.profile))
								return socket.close(1008, "Missing local profile");
							node.profile = msg.profile;
						}
						const route = opaqueId(msg.grant) ? scopedId("grant-v1", actor, node.session, msg.model, caps, node.profile, msg.grant) : crypto.randomUUID();
						node.native = { ...caps, route };
					}
					node.key = JSON.stringify([actor, node.model]);
					const old = this.nodes.get(node.key);
					if (old && old.seen > Date.now() - 45000 && (!node.native || old.native?.route !== node.native.route)) return socket.close(1008, "Already serving");
					old?.socket.close();
					Object.assign(node, { limit: msg.limit, seen: Date.now() });
					this.nodes.set(node.key, node);
					socket.send(JSON.stringify({ type: "ready", profile: node.profile }));
					this.wake(node);
				} else if (msg.type === "update" && this.nodes.get(node.key) === node) {
					if (node.stopping || !valid(msg.limit, 4))
						return socket.send('{"type":"rejected"}');
					node.limit = msg.limit;
					this.wake(node);
					socket.send('{"type":"updated"}');
				} else if (msg.type === "ping" && this.nodes.get(node.key) === node) {
					node.seen = Date.now();
					socket.send('{"type":"pong"}');
				} else this.reply(node, msg);
			} catch { drop(); socket.close(1008, "Invalid response"); }
		});
		return new Response(null, { status: 101, webSocket: client });
	}

	dispatch(node, buyer, session, key, messages, payload, affinity) {
		const id = crypto.randomUUID();
		const stream = new ReadableStream({
			start: controller => {
				const timer = setTimeout(() => this.cancel(id), 120000);
				const meter = payload ? new NativeMeter(node.native, node.model) : undefined;
				this.pending.set(id, { node, buyer, session, key, controller, timer, size: 0, meter, affinity });
				try {
					node.socket.send(JSON.stringify({ type: "infer", id, model: node.model, messages, max_tokens: OUTPUT_LIMIT,
						...(payload && { version: 2, protocol: node.native.protocol, payload, profile: node.profile, cacheKey: affinity?.cacheKey }) }));
				} catch { this.cancel(id); }
			},
			cancel: () => this.cancel(id, true),
		});
		return new Response(stream, { headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-store", "X-Request-Id": id } });
	}

	cancel(id, disconnected = false) {
		const job = this.pending.get(id);
		if (!job) return;
		this.pending.delete(id);
		this.wake(job.node);
		clearTimeout(job.timer);
		try { job.node.socket.send(JSON.stringify({ type: "cancel", id })); } catch {}
		this.checkNode(job.node);
		if (!disconnected) {
			try {
				job.controller.enqueue(encoder.encode(job.meter ? 'event: error\ndata: {"type":"error","error":{"type":"api_error","message":"Pizza node interrupted"}}\n\n'
					: 'data: {"choices":[{"index":0,"delta":{},"finish_reason":"network_error"}]}\n\n'));
				job.controller.close();
			} catch { /* Reader already disconnected */ }
		}
	}

	reply(node, msg) {
		const job = this.pending.get(msg.id);
		if (!job || job.node !== node) return;
		const { controller } = job;
		if (job.meter) {
			try {
				if (msg.type !== "native") throw Error();
				const event = msg.event;
				const usage = job.meter.accept(event);
				if (job.affinity && job.firstMs === undefined && (event?.type === "response.output_text.delta" ||
					event?.type === "response.function_call_arguments.delta" || event?.type === "content_block_delta" ||
					event?.choices?.[0]?.delta?.content || event?.choices?.[0]?.delta?.tool_calls))
					job.firstMs = Math.max(0, Date.now() - job.affinity.began);
				// Preserve typed items, deltas and signatures, but not request
				// echoes, routing metadata or service-account details.
				if (event !== "[DONE]") {
					for (const part of [event, event.response, event.message]) {
						if (!part || typeof part !== "object") continue;
						for (const field of ["headers", "metadata", "organization", "organization_id", "user", "account_id",
							"project_id", "prompt_cache_key", "instructions", "tools", "safety_identifier"]) delete part[field];
					}
				}
				const label = node.native.protocol === "openai-completions" ? "" : "event: " + event.type + "\n";
				const data = encoder.encode(label + "data: " + (event === "[DONE]" ? event : JSON.stringify(event)) + "\n\n");
				if ((job.size += data.byteLength) > 4 * 1024 * 1024) throw Error();
				if (usage) this.settle(msg.id, job, usage);
				controller.enqueue(data);
				if (usage) { controller.close(); this.checkNode(node); }
			} catch { node.stopping = "upstream"; this.cancel(msg.id); }
			return;
		}
		const emit = chunk => controller.enqueue(encoder.encode("data: " + JSON.stringify({
			id: msg.id, object: "chat.completion.chunk", model: node.model, created: Math.floor(Date.now()/1000), ...chunk,
		}) + "\n\n"));
		if (msg.type === "text" && typeof msg.text === "string" && (job.size += msg.text.length) <= MAX_BODY) {
			emit({ choices: [{ index: 0, delta: { content: msg.text }, finish_reason: null }] });
			return;
		}
		const { input, output, reasoning = 0, cacheRead = 0, cacheWrite = 0 } = msg;
		if (msg.type !== "done" || !job.size || !valid(input, INPUT_LIMIT) || !valid(output, OUTPUT_LIMIT)
			|| (cacheRead !== 0 && !valid(cacheRead, input)) || (cacheWrite !== 0 && !valid(cacheWrite, input)) || cacheRead + cacheWrite > input
			|| (reasoning !== 0 && !valid(reasoning, output))) {
			node.stopping = "upstream";
			return this.cancel(msg.id);
		}
		this.settle(msg.id, job, { input, output, reasoning, cacheRead, cacheWrite });
		emit({ choices: [{ index: 0, delta: {}, finish_reason: msg.length ? "length" : "stop" }],
			usage: { prompt_tokens: input, completion_tokens: output, total_tokens: input + output,
				...(cacheRead ? { prompt_tokens_details: { cached_tokens: cacheRead } } : {}),
				...(reasoning ? { completion_tokens_details: { reasoning_tokens: reasoning } } : {}) } });
		controller.enqueue(encoder.encode("data: [DONE]\n\n"));
		controller.close();
		this.checkNode(node);
	}

	settle(id, job, { input, output, reasoning, cacheRead, cacheWrite }) {
		// Cache and reasoning counts are subsets. Never add them twice.
		const { buyer, key, node } = job;
		const rates = job.affinity ? cacheRates(node.model) : undefined;
		const charged = chargeUnits({ input, output, cacheRead, cacheWrite }, rates);
		this.ctx.storage.transactionSync(() => {
			this.sql.exec("INSERT INTO receipts VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				id, buyer, node.actor, key, node.model, Date.now(), input, output, charged, Math.floor(charged / 10));
			if (rates) this.sql.exec("INSERT INTO receipt_pricing VALUES (?, ?, ?, ?, ?)", id,
				Math.round(100 * rates.read), Math.round(100 * rates.write), job.firstMs ?? null, job.affinity.waitMs);
			if (reasoning) this.sql.exec("INSERT INTO receipt_reasoning (receipt_id,tokens) VALUES (?,?)", id, reasoning);
			if (job.meter || cacheRead || cacheWrite) this.sql.exec("INSERT INTO receipt_native VALUES (?, ?, ?, ?)",
				id, job.meter ? node.native.protocol : null, cacheRead, cacheWrite);
		});
		clearTimeout(job.timer);
		this.pending.delete(id);
		this.wake(node);
	}
}

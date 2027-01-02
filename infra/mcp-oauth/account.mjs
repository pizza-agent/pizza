import { createHash, randomBytes } from "node:crypto";
import { Webhook } from "standardwebhooks";
import { clerkConfig, clerkUser, identify, iosCallback, iosHandoffState } from "./clerk.mjs";
import { AccountRelay } from "./relay.mjs";
import { registerPhone } from "./push.mjs";
import { deliverIOSCallback, waitForIOSCallback } from "./ios-handoff.mjs";

const DAY = 86_400_000;
const AUTH = /^Bearer ([a-f0-9]{64})\.([a-f0-9]{64})$/;
const headers = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
const json = (data, status = 200) => Response.json(data, { status, headers });
const fail = (error, status = 400) => json({ error }, status);
const expired = () => fail("expired", 401);
const digest = value => createHash("sha256").update(value).digest("hex");
async function readBody(request, maxBytes = 65536) {
	const reader = request.body?.getReader();
	if (!reader) return null;
	const decoder = new TextDecoder();
	let size = 0, body = "";
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		size += value.length;
		if (size > maxBytes) { await reader.cancel(); return null; }
		body += decoder.decode(value, { stream: true });
	}
	return body + decoder.decode();
}

function accountObject(env, handle) {
	return env.PIZZA_ACCOUNTS.get(env.PIZZA_ACCOUNTS.idFromName("clerk:" + handle));
}

function inferencePool(env) {
	return env.INFERENCE_POOL.get(env.INFERENCE_POOL.idFromName("preview-v1"));
}

// The verified Clerk subject selects the same object as a desktop sign-in.
// No browser-supplied handle or device session can invoke this internal operation.
async function clerkWebhook(request, env, config) {
	if (!env.CLERK_WEBHOOK_SIGNING_SECRET) return fail("unconfigured", 503);
	const raw = await readBody(request, 256 * 1024);
	if (!raw) return fail("invalid");
	let event;
	try {
		event = new Webhook(env.CLERK_WEBHOOK_SIGNING_SECRET).verify(raw, {
			"webhook-id": request.headers.get("svix-id"),
			"webhook-signature": request.headers.get("svix-signature"),
			"webhook-timestamp": request.headers.get("svix-timestamp"),
		});
	} catch { return fail("signature", 401); }
	if (event?.type !== "user.deleted") return json({ ok: true });
	const subject = event.data?.id;
	if (typeof subject !== "string" || !/^user_[a-zA-Z0-9_-]{1,128}$/.test(subject)) return fail("invalid");
	const handle = digest(config.issuer + "/" + subject);
	return accountObject(env, handle).fetch("https://account.internal/", {
		method: "POST", body: JSON.stringify({ op: "clerkDeleted" }),
	});
}

export async function accountResponse(request, env) {
	try {
		const url = new URL(request.url);
		if (url.origin !== "https://pizza.hertzbeat.com" && !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) return fail("invalid");
		const op = url.pathname.slice("/api/account/".length);
		const config = clerkConfig(env);
		const configured = !!config && !!env.PIZZA_ACCOUNTS && !!env.ACCOUNT_RATE_LIMITER;
		if (op.startsWith("pool/") && !url.search) {
			if (!["pool/status", "pool/catalog", "pool/enable", "pool/node", "pool/chat/completions", "pool/native", "pool/cancel"].includes(op)) return fail("invalid", 404);
			// Separate authenticated namespace. No session secret or caller-supplied
			// identity reaches the dispatcher or a supplying desktop.
			if (!configured || !env.INFERENCE_POOL || !(env.PIZZA_POOL_MODELS || env.PIZZA_POOL_MODEL) || !env.PIZZA_POOL_MEMBERS) return fail("unconfigured", 503);
			const match = AUTH.exec(request.headers.get("Authorization") ?? "");
			if (!match) return expired();
			const ip = request.headers.get("CF-Connecting-IP") ?? "local";
			if (!(await env.ACCOUNT_RATE_LIMITER.limit({ key: "pool:" + ip })).success) return fail("limited", 429);
			const invited = env.PIZZA_POOL_MEMBERS.split(",").some(v => v.trim() === match[1]);
			const session = digest(match[2]);
			const auth = await accountObject(env, match[1]).fetch("https://account.internal/", {
				method: "POST", body: JSON.stringify({ op: "poolAccess", session, invited }),
			});
			if (!auth.ok) return expired();
			const { id } = await auth.json();
			if (!invited) return fail("forbidden", 403);
			const node = op === "pool/node";
			if (node ? request.method !== "GET" || request.headers.get("Upgrade")?.toLowerCase() !== "websocket"
				: request.method !== "POST") return fail("invalid", 405);
			return await inferencePool(env).fetch("https://pool.internal/" + op.slice(5), {
				method: request.method,
				headers: { actor: id, session, ...(node ? { Upgrade: "websocket", handle: match[1] }
					: { "Idempotency-Key": request.headers.get("Idempotency-Key") ?? "",
						// Derived here, never from a caller-provided identity header.
						"codex-profile": digest("pizza-codex-profile-v1:" + match[1] + "." + match[2]) }) },
				body: node ? undefined : request.body,
			});
		}
		if (op === "ios/callback") {
			if (request.method !== "GET") return fail("invalid", 405);
			const ios = clerkConfig(env, true);
			if (!ios) return fail("unconfigured", 503);
			const redirect = iosCallback(url, ios.issuer);
			const state = url.searchParams.get("state");
			if (redirect.status !== 302 || !iosHandoffState.test(state) || !configured) return redirect;
			return await deliverIOSCallback(env, request, state, redirect);
		}
		if (request.method === "GET" && op === "health" && !url.search) {
			return json({ configured }, configured ? 200 : 503);
		}
		if (!url.search && (op === "relay/desktop" || op === "relay/phone")) {
			if (!configured) return fail("unconfigured", 503);
			if (request.method !== "GET" || request.headers.get("Upgrade")?.toLowerCase() !== "websocket") return fail("invalid", 400);
			const ip = request.headers.get("CF-Connecting-IP") ?? "local";
			if (!(await env.ACCOUNT_RATE_LIMITER.limit({ key: "relay:" + ip })).success) return fail("limited", 429);
			const match = AUTH.exec(request.headers.get("Authorization") ?? "");
			if (!match) return expired();
			return await accountObject(env, match[1]).fetch("https://account.internal/relay", {
				headers: { Upgrade: "websocket", role: op.slice(6), session: digest(match[2]) },
			});
		}
		if (url.search || !["config", "exchange", "rename", "logout", "sync", "delete", "webhook", "push", "ios/result"].includes(op)) return fail("invalid", 404);
		if (request.method !== "POST") return fail("invalid", 405);
		if (!configured) return fail("unconfigured", 503);
		if (request.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase() !== "application/json") return fail("invalid", 415);
		if (op === "webhook") return await clerkWebhook(request, env, config);
		const auth = op === "exchange" || op === "delete";
		const ip = request.headers.get("CF-Connecting-IP") ?? "local";
		const bucket = op === "ios/result" ? "ios-result" : auth ? "auth" : "account";
		const limit = await env.ACCOUNT_RATE_LIMITER.limit({ key: `${bucket}:${ip}` });
		if (!limit.success) return fail("limited", 429);
		let input;
		try { input = JSON.parse(await readBody(request)); } catch { return fail("invalid"); }
		if (!input || typeof input !== "object" || Array.isArray(input)) return fail("invalid");
		if (op === "ios/result") return await waitForIOSCallback(env, input.key);
		if (op === "config") {
			const client = input.platform === "ios" ? clerkConfig(env, true) : config;
			if (client && input.platform === "ios" && input.handoff === true) client.handoff = true;
			return client ? json(client) : fail("unconfigured", 503);
		}
		const match = AUTH.exec(request.headers.get("Authorization") ?? "");
		if (op !== "exchange" && !match) return expired();
		const identity = auth ? await identify(env, input) : null;
		if (auth && !identity) return fail("authorization", 401);
		const handle = identity ? digest(config.issuer + "/" + identity.subject) : match[1];
		if (op === "delete" && handle !== match[1]) return fail("different", 403);
		// A separate namespace ensures no username or old bearer can select a Clerk profile.
		const object = accountObject(env, handle);
		return await object.fetch("https://account.internal/", {
			method: "POST", body: JSON.stringify({
				op, handle, session: match ? digest(match[2]) : null, input: auth ? identity : input,
			}),
		});
	} catch { return fail("unavailable", 503); }
}

function validUsage(row) {
	return row && typeof row.id === "string" && /^[a-f0-9]{64}$/.test(row.id)
		&& Number.isSafeInteger(row.at) && row.at > 0 && row.at <= Date.now() + DAY
		&& (row.slot === undefined || (Number.isInteger(row.slot) && row.slot >= 0 && row.slot < 96 && row.at % DAY === 0))
		&& [row.provider, row.model].every(v => typeof v === "string" && v.length > 0 && v.length <= 128)
		&& [row.input, row.output, row.cacheRead, row.cacheWrite].every(v => Number.isSafeInteger(v) && v >= 0 && v <= 1e9)
		&& Number.isFinite(row.cost) && row.cost >= 0 && row.cost <= 1e6;
}

// One Durable Object per Clerk issuer and subject. Only the Worker can call it.
export class AccountStore {
	constructor(ctx, env) {
		this.ctx = ctx;
		this.env = env;
		this.storage = ctx.storage;
		this.sql = ctx.storage.sql;
		this.relay = new AccountRelay(this);
	}

	migrate() {
		this.sql.exec(`
			CREATE TABLE IF NOT EXISTS profile (
				id TEXT PRIMARY KEY, display_name TEXT NOT NULL, created_at INTEGER NOT NULL
			);
			CREATE TABLE IF NOT EXISTS sessions (digest TEXT PRIMARY KEY, expires INTEGER NOT NULL);
			CREATE TABLE IF NOT EXISTS push_devices (
				session TEXT PRIMARY KEY REFERENCES sessions(digest) ON DELETE CASCADE,
				environment TEXT NOT NULL, token TEXT NOT NULL, registered INTEGER NOT NULL, UNIQUE(environment, token)
			);
			CREATE TABLE IF NOT EXISTS push_languages (
				session TEXT PRIMARY KEY REFERENCES push_devices(session) ON DELETE CASCADE,
				language TEXT NOT NULL
			);
			CREATE TABLE IF NOT EXISTS push_seen (id TEXT PRIMARY KEY, created INTEGER NOT NULL);
			CREATE INDEX IF NOT EXISTS push_age ON push_seen(created);
			CREATE TABLE IF NOT EXISTS usage (
				id TEXT PRIMARY KEY, day TEXT, provider TEXT, model TEXT,
				input INTEGER, output INTEGER, cache_read INTEGER, cache_write INTEGER, cost REAL
			);
			CREATE INDEX IF NOT EXISTS usage_day ON usage(day);
		`);
		const profile = this.sql.exec("PRAGMA table_info(profile)").toArray().map(column => column.name);
		if (!profile.includes("avatar_url")) this.sql.exec("ALTER TABLE profile ADD COLUMN avatar_url TEXT");
		if (!profile.includes("revision")) this.sql.exec("ALTER TABLE profile ADD COLUMN revision INTEGER NOT NULL DEFAULT 0");
		if (!this.sql.exec("PRAGMA table_info(usage)").toArray().some(column => column.name === "slot")) {
			this.sql.exec("ALTER TABLE usage ADD COLUMN slot INTEGER");
		}
	}

	poolActor() {
		// Only accounts that accessed the preview need to contact this object.
		if (!this.sql.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name='pool_member'").toArray().length) return;
		return this.sql.exec("SELECT id FROM profile").one().id;
	}

	async revokeInference(actor, session) {
		if (!actor) return;
		const response = await inferencePool(this.env).fetch("https://pool.internal/revoke", {
			method: "POST", headers: { actor, ...(session && { session }) },
		});
		if (!response.ok) throw Error("Could not revoke pool access");
	}

	async finishDeletion() {
		// A pool outage must never leave a login active after Clerk deletion.
		// The signed deletion webhook can retry the idempotent cleanup.
		const actor = await this.storage.get("pendingPoolCleanup");
		if (actor) {
			await this.revokeInference(actor);
			await this.storage.delete("pendingPoolCleanup");
		}
		return json({ ok: true });
	}

	async fetch(request) {
		if (request.headers.get("Upgrade") === "websocket") return this.relay.accept(request);
		const data = await request.json();
		if (this.sql.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name='retired'").toArray().length) {
			return data.op === "clerkDeleted" ? this.finishDeletion() : json({ error: "expired", deleted: true }, 401);
		}
		if (data.op === "delete" || data.op === "clerkDeleted") {
			return this.ctx.blockConcurrencyWhile(async () => {
				if (data.op === "delete") {
					// Both clients must present a live session and a fresh grant for its owner.
					if (!this.authorized(data.session)) return expired();
					const result = await clerkUser(this.env, data.input.subject, "DELETE");
					if (!result.ok && result.status !== 404) return fail("unavailable", 503);
				}
				const actor = this.poolActor();
				await this.storage.deleteAll();
				// An exchange verified just before deletion must not recreate the account.
				// Keep only an empty marker, with no profile, usage or device data.
				this.sql.exec("CREATE TABLE IF NOT EXISTS retired (unused INTEGER)");
				this.relay.revoke();
				if (!actor) return json({ ok: true });
				await this.storage.put("pendingPoolCleanup", actor);
				return this.finishDeletion();
			});
		}
		const result = this.storage.transactionSync(() => this.handle(data));
		if (data.op === "logout" && result.ok) {
			this.relay.revoke(data.session);
			// The login is already invalid even if the preview is temporarily unavailable.
			await this.revokeInference(this.poolActor(), data.session).catch(() => {});
		}
		return result;
	}

	authorized(session) {
		return this.sql.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name='sessions'").toArray().length
			&& this.sql.exec("SELECT 1 FROM sessions WHERE digest = ? AND expires > ?", session, Date.now()).toArray().length;
	}

	handle({ op, handle, session, input, invited }) {
		const sql = this.sql;
		const now = Date.now();
		if (op !== "exchange" && !this.authorized(session)) return expired();
		if (op === "poolAccess") {
			if (invited) sql.exec("CREATE TABLE IF NOT EXISTS pool_member (unused INTEGER)");
			return json({ id: sql.exec("SELECT id FROM profile").one().id });
		}
		// Also migrate on sync for devices already signed in before an upgrade.
		this.migrate();
		if (op === "push") {
			const result = registerPhone(this, session, input);
			return result ? json(result) : fail("invalid");
		}
		if (op === "exchange") {
			if (!sql.exec("SELECT 1 FROM profile").toArray().length) {
				sql.exec("INSERT INTO profile (id, display_name, created_at) VALUES (?, ?, ?)", crypto.randomUUID(), input.displayName, now);
			}
			// Refresh the provider photo on each sign-in without replacing an edited display name.
			sql.exec("UPDATE profile SET avatar_url = ?", input.avatarUrl ?? null);
		}
		// Serialize profile edits and summaries even when requests originate
		// from different devices or finish downloading their avatars out of order.
		if (op === "exchange" || op === "rename" || (op === "sync" && input.summary)) {
			sql.exec("UPDATE profile SET revision = MAX(revision + 1, ?)", now);
		}
		const profile = sql.exec("SELECT * FROM profile").toArray()[0];
		const user = { id: profile.id, displayName: profile.display_name, createdAt: profile.created_at, avatarUrl: profile.avatar_url ?? undefined };
		if (op === "exchange") return this.issue(user, handle, profile.revision);
		if (op === "logout") {
			sql.exec("DELETE FROM sessions WHERE digest = ?", session);
			return json({ ok: true });
		}
		if (op === "rename") {
			const name = input.displayName;
			if (typeof name !== "string" || !name.trim() || name.length > 48 || /[\x00-\x1f\x7f]/.test(name)) return fail("name");
			sql.exec("UPDATE profile SET display_name = ?", name.trim());
			return json({ user: { ...user, displayName: name.trim() }, revision: profile.revision });
		}
		if (op === "sync") return this.sync(input, user, now, profile.revision);
		return fail("invalid");
	}

	issue(user, handle, revision) {
		const secret = randomBytes(32).toString("hex");
		const expiresAt = Date.now() + 30 * DAY;
		this.sql.exec("DELETE FROM sessions WHERE expires <= ?", Date.now());
		this.sql.exec("INSERT INTO sessions VALUES (?, ?)", digest(secret), expiresAt);
		return json({ user, revision, token: `${handle}.${secret}`, expiresAt });
	}

	sync({ events, summary, slots }, user, now, revision) {
		if (!Array.isArray(events) || events.length > 64 || !events.every(validUsage)) return fail("invalid");
		const date = at => new Date(at).toISOString().slice(0, 10);
		// Thirty local days may overlap a 31st UTC date at the left edge.
		const firstDay = date(now - 30 * DAY), today = date(now);
		this.sql.exec("DELETE FROM usage WHERE day < ?", firstDay);
		for (const row of events) {
			const day = date(row.at);
			if (day < firstDay) continue;
			this.sql.exec(`INSERT OR IGNORE INTO usage (id, day, provider, model, input, output, cache_read, cache_write, cost, slot)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				row.id, day, row.provider, row.model, row.input, row.output, row.cacheRead, row.cacheWrite, row.cost, row.slot ?? null);
		}
		if (!summary) return json({ ok: true });
		const grouping = slots === true ? ", slot" : "";
		const rows = this.sql.exec(`
			SELECT day, provider, model${grouping}, COUNT(*) AS calls, SUM(input) AS input, SUM(output) AS output,
				SUM(cache_read) AS cacheRead, SUM(cache_write) AS cacheWrite, SUM(cost) AS cost
			FROM usage WHERE day BETWEEN ? AND ? GROUP BY day, provider, model${grouping} ORDER BY day
		`, slots === true ? firstDay : date(now - 29 * DAY), today).toArray();
		return json({ user, revision, usage: { today, rows } });
	}
}

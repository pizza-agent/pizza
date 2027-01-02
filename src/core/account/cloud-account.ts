import { createHash, randomBytes } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { AccountRequest, AccountSnapshot } from "../../../packages/protocol/account.js";
import { cacheProfile, type CachedProfile, type CloudProfile } from "./avatar.js";
import { loadDatabaseSync } from "../event-store/sqlite-store.js";
import type { AgentMessageEndEvent } from "../event-store/events.js";
import type { EventStore } from "../event-store/store.js";

import { AccountError, startAuthorization, type ClerkProof } from "./clerk.js";
import type { MobileDirectory } from "./mobile-session.js";
import { MobileHost, type MobileMain } from "./mobile-host.js";
import { LocalUsage, localizeUsage, SLOT_MS, usageCounters, type CloudUsage } from "./local-usage.js";
export { AccountError };

const HOST = "https://pizza.hertzbeat.com";
// Leave space for JSON escaping in the Worker’s 64 KiB request limit.
const BATCH_SIZE = 32;
const ownerDigest = (owner: string) => createHash("sha256").update(owner).digest("hex");
type DeviceSession = { user: CachedProfile; token: string; revision: number };
type CloudResult = { issuer?: string; clientId?: string; user?: CloudProfile; token?: string; expiresAt?: number; usage?: CloudUsage; revision?: number; deleted?: boolean; ok?: boolean; error?: string };

function accountOrigin(): string {
	const origin = process.env.PIZZA_ACCOUNT_URL;
	// Development Workers only. Never forward a production bearer to a different host.
	return origin && /^http:\/\/(?:127\.0\.0\.1|localhost):\d{1,5}$/.test(origin) ? origin : HOST;
}

// Project only the counters needed by the dashboard, never message contents,
// tool calls, session IDs, workspace paths or provider credentials.
function usageReport(event: AgentMessageEndEvent) {
	return {
		id: createHash("sha256").update(event.event_id).digest("hex"),
		at: Math.floor(event.timestamp / 86_400_000) * 86_400_000,
		slot: Math.floor((event.timestamp % 86_400_000) / SLOT_MS),
		...usageCounters(event.payload.model, event.payload.usage),
	};
}

/** One device login per Pizza home. All local sidecars share a durable outbox.
 * Each short SQLite operation opens its own connection. Never wait for HTTP
 * with a transaction open or let a late response replace a newer login. */
export class CloudAccount {
	private host?: MobileHost;
	private finishing = false;
	private login?: Awaited<ReturnType<typeof startAuthorization>>;
	private readonly path: string;
	private readonly origin = accountOrigin();
	private readonly localUsage: LocalUsage;

	constructor(private readonly agentDir: string, sessionStorageAgentDir = agentDir) {
		this.localUsage = new LocalUsage(sessionStorageAgentDir);
		this.path = join(agentDir, this.origin === HOST ? "account-clerk.sqlite" : "account-clerk-dev.sqlite");
	}

	private db<T>(run: (db: DatabaseSync) => T): T {
		if (!existsSync(this.path)) {
			mkdirSync(this.agentDir, { recursive: true, mode: 0o700 });
			closeSync(openSync(this.path, "a", 0o600));
		}
		const db = new (loadDatabaseSync())(this.path);
		try {
			db.exec("PRAGMA busy_timeout = 1000; PRAGMA secure_delete = ON");
			if (db.prepare("PRAGMA user_version").get()?.user_version !== 4) {
				db.exec("BEGIN IMMEDIATE");
				// Another sidecar may have migrated the file while we waited.
				const version = db.prepare("PRAGMA user_version").get()?.user_version;
				if (version === 0) db.exec(`
					CREATE TABLE IF NOT EXISTS device (
						origin TEXT PRIMARY KEY, user_id TEXT, user_json TEXT, token TEXT, expires_at INTEGER,
						usage_json TEXT, synced_at INTEGER
					);
					CREATE TABLE IF NOT EXISTS pending (
						owner TEXT, id TEXT, report TEXT, PRIMARY KEY (owner, id)
					);
				`);
				if (version === 0 || version === 1) db.exec(`
					ALTER TABLE device ADD COLUMN profile_revision INTEGER NOT NULL DEFAULT 0;
					ALTER TABLE device ADD COLUMN usage_revision INTEGER NOT NULL DEFAULT 0;
					CREATE TABLE retired_owners (digest TEXT PRIMARY KEY);
				`);
				if (version === 0 || version === 1 || version === 2) db.exec(`
					ALTER TABLE device ADD COLUMN mobile_enabled INTEGER NOT NULL DEFAULT 0;
					PRAGMA user_version = 3;
				`);
				if (version === 0 || version === 1 || version === 2 || version === 3) db.exec(`
					ALTER TABLE device ADD COLUMN mobile_grant TEXT;
					UPDATE device SET mobile_grant = lower(hex(randomblob(32))) WHERE mobile_enabled IN (1, 2);
					PRAGMA user_version = 4;
				`);
				else if (version !== 4) throw new AccountError("unavailable");
				db.exec("COMMIT");
			}
			return run(db);
		} finally { db.close(); }
	}

	// Both values came from enabled switches in earlier builds. New writes
	// are boolean. The same grant covers Main and all local workspace agents.
	private mobileAccess() {
		if (!existsSync(this.path) || process.env.PIZZA_OFFLINE === "1") return;
		const row = this.db(db => db.prepare("SELECT token, mobile_grant FROM device WHERE origin = ? AND expires_at > ? AND mobile_enabled IN (1, 2)")
			.get(this.origin, Date.now()));
		if (typeof row?.token === "string" && row.token && typeof row.mobile_grant === "string" && row.mobile_grant) {
			return { token: row.token, grant: row.mobile_grant };
		}
	}

	// Queued gateway operations must stay revoked even after the same login opts in again.
	mobileGrant(): string | undefined {
		return this.mobileAccess()?.grant;
	}

	attachMobile(main: MobileMain, directory?: MobileDirectory): MobileHost {
		this.host?.close();
		this.host = new MobileHost(this.origin, () => this.mobileAccess(), main, undefined, directory);
		this.host.connect();
		return this.host;
	}

	private session(): DeviceSession | undefined {
		if (!existsSync(this.path)) return;
		return this.db(db => {
			const row = db.prepare("SELECT user_json, token, profile_revision FROM device WHERE origin = ? AND expires_at > ?")
				.get(this.origin, Date.now());
			if (!row) return;
			return { user: JSON.parse(String(row.user_json)), token: String(row.token), revision: Number(row.profile_revision) };
		});
	}

	/** Only for the local RPC process. Never serialize this object to the UI or model registry. */
	inferenceSession() {
		const session = this.session();
		return session && { owner: session.user.id, token: session.token, url: this.origin + "/api/account/pool" };
	}

	/** Local self-test only. A non-authenticating binding to one existing Pizza
	 * login. Do not give its bearer or this binding to the renderer. */
	codexProfile(seller: string) {
		try {
			const session = this.inferenceSession();
			if (!session || session.owner === seller) return;
			return createHash("sha256").update("pizza-codex-profile-v1:" + session.token).digest("hex");
		} catch {
			// An unreadable second profile must not affect normal provider management.
			return;
		}
	}

	private snapshot(offline = false): AccountSnapshot {
		if (!existsSync(this.path)) return { user: null };
		return this.db(db => {
			const row = db.prepare(`SELECT user_json, usage_json, synced_at, mobile_enabled,
				(SELECT count(*) FROM pending WHERE owner = device.user_id) AS pending
				FROM device WHERE origin = ? AND expires_at > ?`).get(this.origin, Date.now());
			if (!row) return { user: null };
			const user: CachedProfile = JSON.parse(String(row.user_json));
			delete user.avatarUrl;
			return {
				user,
				...(this.host && { mobile: { enabled: row.mobile_enabled === 1 || row.mobile_enabled === 2, connected: this.host.connected } }),
				usage: row.usage_json ? localizeUsage(JSON.parse(String(row.usage_json))) : undefined,
				syncedAt: Number(row.synced_at) || undefined, pending: Number(row.pending), offline,
			};
		});
	}

	private forget(token: string): void {
		const result = this.db(db => db.prepare("DELETE FROM device WHERE origin = ? AND token = ?").run(this.origin, token));
		if (result.changes) this.host?.close();
	}

	// Retire an ID only after confirmed deletion. A normal logout still allows calls
	// that started under that account to finish and sync on its next sign-in.
	private retire(owner: string) {
		const removed = this.db(db => {
			db.exec("BEGIN IMMEDIATE");
			db.prepare("INSERT OR IGNORE INTO retired_owners VALUES (?)").run(ownerDigest(owner));
			db.prepare("DELETE FROM pending WHERE owner = ?").run(owner);
			const result = db.prepare("DELETE FROM device WHERE origin = ? AND user_id = ?").run(this.origin, owner);
			db.exec("COMMIT");
			return result.changes;
		});
		if (removed) this.host?.close();
	}

	private async post(op: string, body: object, session?: DeviceSession): Promise<CloudResult> {
		const token = session?.token;
		if (process.env.PIZZA_OFFLINE === "1") throw new AccountError("offline");
		let response: Response, result: CloudResult;
		try {
			response = await fetch(`${this.origin}/api/account/${op}`, {
				method: "POST", redirect: "error", signal: AbortSignal.timeout(10_000),
				headers: { "Content-Type": "application/json", ...(token && { Authorization: `Bearer ${token}` }) },
				body: JSON.stringify(body),
			});
			result = await response.json() as CloudResult;
		} catch { throw new AccountError("unavailable"); }
		if (!response.ok) {
			if (session && response.status === 401 && result.error === "expired") {
				if (result.deleted) this.retire(session.user.id);
				else this.forget(session.token);
			}
			throw new AccountError(result.error ?? "unavailable");
		}
		return result;
	}

	private async sync(session: DeviceSession, summary: boolean): Promise<boolean> {
		const { token, user } = session;
		const batch = this.db(db => db.prepare("SELECT id, report FROM pending WHERE owner = ? ORDER BY rowid LIMIT ?")
			.all(user.id, BATCH_SIZE));
		if (!batch.length && !summary) return false;
		const result = await this.post("sync", { events: batch.map(row => JSON.parse(String(row.report))), summary, slots: true }, session);
		if (summary ? result.user?.id !== user.id || !result.usage : !result.ok) throw new AccountError("unavailable");
		const profile = summary && result.user ? await cacheProfile(result.user, user) : undefined;
		this.db(db => {
			if (batch.length) {
				const params = batch.map(() => "?").join(",");
				db.prepare(`DELETE FROM pending WHERE owner = ? AND id IN (${params})`).run(user.id, ...batch.map(row => row.id));
			}
			if (summary) {
				// The Worker sequences snapshots and edits. Older Workers have no
				// revision, so only apply their snapshot to the version it read.
				const revision = result.revision ?? session.revision + 1;
				db.prepare(`UPDATE device SET
					user_json = CASE WHEN profile_revision < ? THEN ? ELSE user_json END,
					profile_revision = MAX(profile_revision, ?),
					usage_json = ?, usage_revision = ?, synced_at = ?
					WHERE origin = ? AND token = ? AND usage_revision < ?`)
					.run(revision, JSON.stringify(profile), revision, JSON.stringify(result.usage), revision, Date.now(), this.origin, token, revision);
			}
		});
		return batch.length === BATCH_SIZE;
	}

	private async exchange(proof: ClerkProof, deleteToken?: string): Promise<AccountSnapshot> {
		const session = this.session();
		if (session?.token !== deleteToken) throw new AccountError("changed");
		if (session) {
			const result = await this.post("delete", proof, session);
			if (!result.ok) throw new AccountError("unavailable");
			this.retire(session.user.id);
			return { user: null };
		}
		const { user, token, expiresAt, revision = 0 } = await this.post("exchange", proof);
		if (!user?.id || !token || !expiresAt) throw new AccountError("unavailable");
		const profile = await cacheProfile(user);
		const inserted = this.db(db => db.prepare(`
			INSERT INTO device (origin, user_id, user_json, token, expires_at, profile_revision)
			SELECT ?, ?, ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM retired_owners WHERE digest = ?)
			ON CONFLICT(origin) DO UPDATE SET user_id = excluded.user_id, user_json = excluded.user_json,
				token = excluded.token, expires_at = excluded.expires_at, usage_json = NULL, synced_at = NULL,
				mobile_enabled = 0, mobile_grant = NULL,
				profile_revision = excluded.profile_revision, usage_revision = 0
			WHERE device.expires_at <= ?
		`).run(this.origin, user.id, JSON.stringify(profile), token, expiresAt, revision, ownerDigest(user.id), Date.now()));
		if (!inserted.changes) throw new AccountError("changed");
		return this.snapshot();
	}

	async request(request: AccountRequest): Promise<AccountSnapshot> {
		if (request.op === "status") return this.snapshot();
		if (this.finishing) throw new AccountError("finishing");
		const session = this.session();
		switch (request.op) {
			case "mobile": {
				if (!this.host || typeof request.enabled !== "boolean") throw new AccountError("unavailable");
				if (!session || request.userId !== session.user.id) throw new AccountError("changed");
				const grant = request.enabled ? randomBytes(32).toString("hex") : null;
				const result = this.db(db => db.prepare("UPDATE device SET mobile_enabled = ?, mobile_grant = ? WHERE origin = ? AND token = ?")
					.run(request.enabled ? 1 : 0, grant, this.origin, session.token));
				if (!result.changes) throw new AccountError("changed");
				this.host.connect();
				return this.snapshot();
			}
			case "login":
			case "delete": {
				if (request.op === "login" ? session : !session || request.userId !== session.user.id) throw new AccountError("changed");
				const { issuer, clientId } = await this.post("config", {});
				if (!issuer || !clientId) throw new AccountError("unconfigured");
				const attempt = await startAuthorization(issuer, clientId, session?.token);
				if (this.finishing) {
					attempt.close();
					throw new AccountError("finishing");
				}
				this.login?.close();
				this.login = attempt;
				return { ...this.snapshot(), authorization: attempt.authorization };
			}
			case "cancel":
			case "finish":
			case "poll": {
				const attempt = this.login;
				if (!attempt || attempt.authorization.id !== request.attempt) throw new AccountError("authorization");
				if (request.op === "cancel") {
					this.login = undefined;
					attempt.close();
					return this.snapshot();
				}
				// Polling never commits a login or a deletion. Only finish starts
				// the irreversible exchange, after the UI has removed Cancel.
				if (request.op === "poll") {
					const ready = attempt.ready();
					return { ...this.snapshot(), authorization: { ...attempt.authorization, ...(ready && { ready }) } };
				}
				const proof = attempt.take();
				this.login = undefined;
				this.finishing = true;
				try {
					const result = await this.exchange(proof, attempt.deleteToken);
					attempt.close(true);
					return result;
				} finally { this.finishing = false; attempt.close(); }
			}
			case "refresh":
				if (!session || request.local) {
					const localUsage = await this.localUsage.read();
					return { ...this.snapshot(), localUsage };
				}
				try {
					await this.sync(session, true);
					return this.snapshot();
				} catch (e) {
					if (e instanceof AccountError && ["offline", "unavailable"].includes(e.message)) return this.snapshot(true);
					throw e;
				}
			case "rename":
			case "logout": {
				if (!session || session.user.id !== request.userId) throw new AccountError("changed");
				if (request.op === "logout") {
					this.forget(session.token);
					// Local logout must also work without a network.
					const result = await this.post("logout", {}, session).catch(() => undefined);
					return { user: null, offline: !result?.ok };
				}
				const { user, revision } = await this.post("rename", { displayName: request.displayName }, session);
				if (user?.id !== session.user.id) throw new AccountError("unavailable");
				const profile = await cacheProfile(user, session.user);
				this.db(db => db.prepare(`UPDATE device SET user_json = ?, profile_revision = COALESCE(?, profile_revision + 1)
					WHERE origin = ? AND token = ? AND (? IS NULL OR profile_revision < ?)`)
					.run(JSON.stringify(profile), revision ?? null, this.origin, session.token, revision ?? null, revision ?? null));
				return this.snapshot();
			}
			default: throw new AccountError("invalid");
		}
	}

	/** Subscribe only to newly emitted calls, never replayed history. Both
	 * message boundaries point at the same LLM_CALL_REQUESTED event. */
	watch(store: EventStore): () => void {
		const owners = new Map<string, string>();
		let closed = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const schedule = (delay: number) => {
			if (closed || timer || process.env.PIZZA_OFFLINE === "1") return;
			timer = setTimeout(async () => {
				timer = undefined;
				try {
					const session = this.session();
					if (session && await this.sync(session, false)) schedule(2000);
				} catch { schedule(60_000); }
			}, delay);
			timer.unref?.();
		};
		if (existsSync(this.path)) schedule(2000);
		const unsubscribe = store.subscribe(event => {
			const call = event.caused_by;
			if (!call) return;
			try {
				if (event.type === "AGENT_MESSAGE_START") {
					const user = this.session()?.user;
					if (user) owners.set(call, user.id);
					return;
				}
				const owner = owners.get(call);
				owners.delete(call);
				if (!owner || event.type !== "AGENT_MESSAGE_END") return;
				const report = usageReport(event as AgentMessageEndEvent);
				this.db(db => db.prepare(`INSERT OR IGNORE INTO pending
					SELECT ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM retired_owners WHERE digest = ?)`)
					.run(owner, report.id, JSON.stringify(report), ownerDigest(owner)));
				schedule(2000);
			} catch {
				// A locked or unavailable account database must never abort a turn.
				console.warn("Pizza could not record account usage.");
			}
		}, { types: ["AGENT_MESSAGE_START", "AGENT_MESSAGE_END", "LLM_CALL_FAILED"] });
		return () => { closed = true; clearTimeout(timer); unsubscribe(); };
	}
}

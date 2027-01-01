import { createHash } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CloudAccount } from "../src/core/account/cloud-account.js";
import { localDay } from "../src/core/account/local-usage.js";
import { loadDatabaseSync, SqliteEventStore } from "../src/core/event-store/sqlite-store.js";
import { getEventDatabasePath } from "../src/core/event-store/workspace.js";
import { EventSourcedRuntime } from "../src/core/runtime/runtime.js";
import { summarizeUsage, tokens } from "../apps/web/src/lib/account-usage.js";

const alice = { id: "user-a", displayName: "Alice", createdAt: 1 };
const bob = { id: "user-b", displayName: "Bob", createdAt: 2 };
const browser = globalThis.fetch;
const issuer = "https://test.clerk.accounts.dev";
const testCode = "one-use-authorization-code";
const usage = { input: 11, output: 2, cache_read: 6, cache_write: 1, total: 20, cost: 0.03 };
const model = { provider: "example", model_id: "model-a" };
const summary = { today: localDay(Date.now()), rows: [] };
const login = (user = alice) => Response.json({ user, token: `secret-${user.id}`, expiresAt: Date.now() + 3600_000 });

describe("Pizza cloud account", () => {
	let dir: string;
	let account: CloudAccount;
	let store: SqliteEventStore;
	let stop: () => void;
	const http = vi.fn<typeof fetch>();
	const start = (call: string) => store.append({ type: "AGENT_MESSAGE_START", caused_by: call, actor_id: "coder_agent", payload: { model } });
	const end = (call: string) => store.append({ type: "AGENT_MESSAGE_END", caused_by: call, actor_id: "coder_agent",
		payload: { model, usage, content: [{ type: "text", text: "private message" }] } });

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "pizza-account-"));
		http.mockReset();
		vi.stubGlobal("fetch", (url: string, init: RequestInit) => url.endsWith("/config")
			? Promise.resolve(Response.json({ issuer, clientId: "pizza" })) : http(url, init));
		vi.stubEnv("PIZZA_ACCOUNT_URL", "");
		vi.stubEnv("PIZZA_OFFLINE", "0"); // All requests hit the in-memory stub above.
		account = new CloudAccount(dir);
		store = new SqliteEventStore("test", getEventDatabasePath("test", dir), "test", { touchWorkspaceMeta: false });
		stop = account.watch(store);
	});

	afterEach(() => {
		stop();
		store.close();
		vi.unstubAllGlobals();
		vi.unstubAllEnvs();
		vi.useRealTimers();
		rmSync(dir, { recursive: true, force: true });
	});

	async function authorize(client = account, deleteId?: string) {
		const { authorization } = await client.request(deleteId ? { op: "delete", userId: deleteId } : { op: "login" });
		const url = new URL(authorization!.url);
		expect(url.origin).toBe(issuer);
		expect(url.pathname).toBe("/oauth/authorize");
		expect(url.searchParams.get("scope")).toBe("openid profile");
		expect(url.searchParams.get("code_challenge_method")).toBe("S256");
		const callback = new URL(url.searchParams.get("redirect_uri")!);
		expect(callback.hostname).toBe("127.0.0.1");
		callback.searchParams.set("state", url.searchParams.get("state")!);
		callback.searchParams.set("code", testCode);
		const reply = browser(callback);
		try {
			for (let i = 0; i < 1000; i++) {
				await setImmediate();
				const progress = await client.request({ op: "poll", attempt: authorization!.id });
				if (!progress.authorization?.ready) continue;
				const result = await client.request({ op: "finish", attempt: authorization!.id });
				const exchange = [...http.mock.calls].reverse().find(([url]) => /\/(exchange|delete)$/.test(String(url)));
				const proof = JSON.parse(String(exchange?.[1]?.body));
				expect(proof.code).toBe(testCode);
				expect(createHash("sha256").update(proof.verifier).digest("base64url")).toBe(url.searchParams.get("code_challenge"));
				const response = await reply;
				expect(response.ok).toBe(true);
				expect(response.headers.get("cache-control")).toBe("no-store");
				const html = await response.text();
				expect(html).toContain(deleteId ? "Pizza account deleted" : "Signed in to Pizza");
				expect(html).toContain("img-src data:");
				expect(html).toContain('<img src="data:image/png;base64,');
				expect(html).not.toMatch(/(?:src|href)="https?:|<script/i);
				expect(html).not.toContain(testCode);
				expect(html).not.toContain(proof.verifier);
				return result;
			}
			throw new Error("Missing loopback callback");
		} finally {
			await client.request({ op: "cancel", attempt: authorization!.id }).catch(() => {});
			await reply;
		}
	}

	it("scopes mobile opt-in to the current desktop login and keeps offline tests disconnected", async () => {
		http.mockResolvedValueOnce(login());
		const host = account.attachMobile({
			session: () => ({ sessionId: "main", running: false }), messages: () => [],
			prompt: async () => {}, stop: () => {},
		});
		expect((await authorize()).mobile).toEqual({ enabled: false, connected: false });
		vi.stubEnv("PIZZA_OFFLINE", "1");
		const enable = { op: "mobile", userId: alice.id, enabled: true } as const;
		await expect(account.request({ ...enable, userId: bob.id })).rejects.toThrow("changed");
		await expect(new CloudAccount(dir).request(enable)).rejects.toThrow("unavailable");
		expect((await account.request(enable)).mobile).toEqual({ enabled: true, connected: false });
		expect(host.connected).toBe(false);
		expect(account.mobileGrant()).toBeUndefined();
		vi.stubEnv("PIZZA_OFFLINE", "0");
		const firstGrant = account.mobileGrant();
		expect(firstGrant).toBeTruthy();
		const db = new (loadDatabaseSync())(join(dir, "account-clerk.sqlite"));
		try {
			expect(db.prepare("SELECT mobile_enabled FROM device").get()?.mobile_enabled).toBe(1);
			db.exec("UPDATE device SET mobile_enabled = 2");
			expect((await account.request({ op: "status" })).mobile).toEqual({ enabled: true, connected: false });
			expect(account.mobileGrant()).toBe(firstGrant);
		} finally { db.close(); }
		expect((await account.request({ ...enable, enabled: false })).mobile?.enabled).toBe(false);
		expect(account.mobileGrant()).toBeUndefined();
		vi.stubEnv("PIZZA_OFFLINE", "1");
		await account.request(enable);
		vi.stubEnv("PIZZA_OFFLINE", "0");
		const nextGrant = new CloudAccount(dir).mobileGrant();
		expect(nextGrant).toBeTruthy();
		expect(nextGrant).not.toBe(firstGrant);
		expect(account.mobileGrant()).toBe(nextGrant);
		expect(JSON.stringify(await account.request({ op: "status" }))).not.toContain(nextGrant);
		vi.stubEnv("PIZZA_OFFLINE", "1");
		await account.request({ op: "logout", userId: alice.id });
		vi.stubEnv("PIZZA_OFFLINE", "0");
		http.mockResolvedValueOnce(login(bob));
		expect((await authorize()).mobile?.enabled).toBe(false);
		host.close();
	});

	it.each([0, 1, 2])("preserves mobile access level %i when upgrading the v3 login cache", async level => {
		const db = new (loadDatabaseSync())(join(dir, "account-clerk.sqlite"));
		try {
			db.exec(`
				CREATE TABLE device (origin TEXT PRIMARY KEY, token TEXT, expires_at INTEGER, mobile_enabled INTEGER);
				PRAGMA user_version = 3;
			`);
			db.prepare("INSERT INTO device VALUES (?, ?, ?, ?)").run("https://pizza.hertzbeat.com", "fixture", Date.now() + 60_000, level);
			const grant = account.mobileGrant();
			if (level === 0) expect(grant).toBeUndefined();
			else expect(grant).toBeTruthy();
			expect(new CloudAccount(dir).mobileGrant()).toBe(grant);
			expect(db.prepare("PRAGMA user_version").get()?.user_version).toBe(4);
		} finally { db.close(); }
	});

	it("caches the account photo across restarts, rename and refresh, then replaces it when the provider changes it", async () => {
		const user = { ...alice, avatarUrl: "https://img.clerk.com/photo" };
		const image = (body: string) => new Response(body, { headers: { "Content-Type": "image/jpeg" } });
		const avatar = "data:image/jpeg;base64," + Buffer.from("original").toString("base64");
		http.mockResolvedValueOnce(login(user)).mockResolvedValueOnce(image("original"));
		expect((await authorize()).user).toEqual({ ...alice, avatar });
		const [url, options] = http.mock.calls[1];
		expect(String(url)).toBe("https://img.clerk.com/photo?width=160&height=160&fit=crop");
		expect(options).toMatchObject({ credentials: "omit", redirect: "error" });
		expect(new Headers(options?.headers).has("Authorization")).toBe(false);
		const restarted = new CloudAccount(dir);
		expect((await restarted.request({ op: "status" })).user).toEqual({ ...alice, avatar });
		const renamed = { ...user, displayName: "Z" };
		http.mockResolvedValueOnce(Response.json({ user: renamed }));
		expect((await restarted.request({ op: "rename", userId: alice.id, displayName: "Z" })).user?.avatar).toBe(avatar);
		http.mockResolvedValueOnce(Response.json({ user: renamed, usage: summary }));
		expect((await restarted.request({ op: "refresh" })).user?.avatar).toBe(avatar);
		expect(http).toHaveBeenCalledTimes(4);
		http.mockResolvedValueOnce(Response.json({ user: { ...renamed, avatarUrl: "https://avatars.githubusercontent.com/u/9" }, usage: summary }))
			.mockResolvedValueOnce(image("new"));
		expect((await restarted.request({ op: "refresh" })).user?.avatar).toBe("data:image/jpeg;base64,bmV3");
		http.mockResolvedValueOnce(Response.json({ user: alice, usage: summary }));
		expect((await restarted.request({ op: "refresh" })).user).toEqual(alice);
	});

	it("keeps sign-in working when a provider photo is unavailable, unsafe or too large", async () => {
		const user = { ...alice, avatarUrl: "https://lh3.googleusercontent.com/photo" };
		http.mockResolvedValueOnce(login(user)).mockRejectedValueOnce(new Error("timeout"));
		expect((await authorize()).user).toEqual(alice);
		for (const response of [
			new Response("<svg/>", { headers: { "Content-Type": "image/svg+xml" } }),
			new Response(new Uint8Array(256 * 1024 + 1), { headers: { "Content-Type": "image/png" } }),
		]) {
			http.mockResolvedValueOnce(Response.json({ user, usage: summary })).mockResolvedValueOnce(response);
			expect((await account.request({ op: "refresh" })).user).toEqual(alice);
		}
		for (const avatarUrl of ["https://img.clerk.com.evil.example/photo", "http://img.clerk.com/photo", "https://me@img.clerk.com/photo"]) {
			http.mockResolvedValueOnce(Response.json({ user: { ...alice, avatarUrl }, usage: summary }));
			expect((await account.request({ op: "refresh" })).user).toEqual(alice);
		}
		expect(http).toHaveBeenCalledTimes(9);
	});

	it("localizes the failure page without displaying provider input", async () => {
		const { authorization } = await account.request({ op: "login" });
		const url = new URL(authorization!.url);
		const callback = new URL(url.searchParams.get("redirect_uri")!);
		callback.searchParams.set("state", url.searchParams.get("state")!);
		callback.searchParams.set("error", "access_denied");
		callback.searchParams.set("error_description", "<script>private</script>");
		const response = await browser(callback, { headers: { "accept-language": "zh-CN,zh;q=0.9,en;q=0.7" } });
		const html = await response.text();
		expect(html).toContain("授权未完成");
		expect(html).toContain('lang="zh-CN"');
		expect(html).toContain("回到 Pizza 桌面端");
		expect(html).not.toContain("private");
		expect(html).not.toContain("<script>");
		await expect(account.request({ op: "poll", attempt: authorization!.id })).rejects.toThrow("authorization");
		expect(http).not.toHaveBeenCalled();
	});

	it("rejects a wrong state or issuer, supports cancellation and never exchanges those callbacks", async () => {
		const { authorization } = await account.request({ op: "login" });
		const url = new URL(authorization!.url);
		const callback = new URL(url.searchParams.get("redirect_uri")!);
		callback.searchParams.set("state", "other");
		callback.searchParams.set("code", testCode);
		expect((await browser(callback)).status).toBe(400);
		expect((await account.request({ op: "poll", attempt: authorization!.id })).authorization).toEqual(authorization);
		callback.searchParams.set("state", url.searchParams.get("state")!);
		callback.searchParams.set("iss", "https://other.example");
		expect((await browser(callback)).status).toBe(400);
		await expect(account.request({ op: "poll", attempt: authorization!.id })).rejects.toThrow("authorization");
		const next = await account.request({ op: "login" });
		await account.request({ op: "cancel", attempt: next.authorization!.id });
		await expect(account.request({ op: "poll", attempt: next.authorization!.id })).rejects.toThrow("authorization");
		expect(http).not.toHaveBeenCalled();
	});

	it("reports success if the browser deadline passes during a successful code exchange", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		http.mockImplementationOnce(async () => {
			vi.advanceTimersByTime(5 * 60_000);
			return login();
		});
		expect((await authorize()).user).toEqual(alice);
		expect(http).toHaveBeenCalledTimes(1);
	});

	it("keeps the device token out of RPC, scope checks edits and forgets rejected sessions", async () => {
		expect(await account.request({ op: "refresh" })).toEqual({ user: null, localUsage: { today: expect.any(String), rows: [] } });
		expect(http).not.toHaveBeenCalled();
		http.mockResolvedValueOnce(login());
		const signedIn = await authorize(account);
		expect(JSON.stringify(signedIn)).not.toContain("secret-");
		const path = join(dir, "account-clerk.sqlite");
		expect(readFileSync(path).includes(testCode)).toBe(false);
		if (process.platform !== "win32") expect(statSync(path).mode & 0o077).toBe(0);
		const restarted = new CloudAccount(dir);
		expect((await restarted.request({ op: "status" })).user).toEqual(alice);
		await expect(restarted.request({ op: "rename", userId: bob.id, displayName: "B" })).rejects.toThrow("changed");
		http.mockResolvedValueOnce(Response.json({ error: "expired" }, { status: 401 }));
		await expect(account.request({ op: "refresh" })).rejects.toThrow("expired");
		expect(await restarted.request({ op: "status" })).toEqual({ user: null });
	});

	it("keeps device totals across sign-in and sign-out without uploading guest calls or mixing in cloud totals", async () => {
		start("guest");
		end("guest");
		const guest = await account.request({ op: "refresh" });
		expect(guest.localUsage?.rows).toMatchObject([{ calls: 1, input: 11 }]);
		expect(http).not.toHaveBeenCalled();
		http.mockResolvedValueOnce(login());
		await authorize();
		start("alice");
		end("alice");
		const local = await account.request({ op: "refresh", local: true });
		expect(local.localUsage?.rows).toMatchObject([{ calls: 2, input: 22 }]);
		expect(local.pending).toBe(1);
		expect(http).toHaveBeenCalledTimes(1);
		http.mockResolvedValueOnce(Response.json({ user: alice, usage: summary }));
		const cloud = await account.request({ op: "refresh" });
		expect(JSON.parse(String(http.mock.calls[1][1]?.body)).events).toHaveLength(1);
		expect(cloud.usage).toEqual(summary);
		expect(cloud.localUsage).toBeUndefined();
		http.mockResolvedValueOnce(Response.json({ ok: true }));
		await account.request({ op: "logout", userId: alice.id });
		expect(await new CloudAccount(dir).request({ op: "refresh" })).toEqual({ user: null, localUsage: local.localUsage });
		expect(http).toHaveBeenCalledTimes(3);
	});

	it("queues actual runtime calls offline and retries the same identifiers without message content", async () => {
		http.mockResolvedValueOnce(login());
		await authorize(account);
		vi.stubEnv("PIZZA_OFFLINE", "1");
		const runtime = new EventSourcedRuntime({
			cwd: dir, agentDir: dir, store, model, systemPrompt: "", tools: [],
			toolRegistry: { list: () => [], get: () => undefined },
			llmClient: { complete: async () => ({ model: model.model_id, provider: model.provider,
				content: [{ type: "text", text: "private answer" }], usage, stopReason: "stop" }) },
		});
		try { await runtime.prompt("private question"); } finally { runtime.dispose(); }
		expect(await account.request({ op: "refresh" })).toMatchObject({ offline: true, pending: 1 });
		expect(http).toHaveBeenCalledTimes(1);
		vi.stubEnv("PIZZA_OFFLINE", "0");
		http.mockRejectedValueOnce(new Error("interrupted"));
		expect(await account.request({ op: "refresh" })).toMatchObject({ offline: true, pending: 1 });
		http.mockResolvedValueOnce(Response.json({ user: alice, usage: summary }));
		expect(await new CloudAccount(dir).request({ op: "refresh" })).toMatchObject({ pending: 0, usage: summary });
		const [, sync] = http.mock.calls[2];
		expect(sync?.headers).toMatchObject({ Authorization: "Bearer secret-user-a" });
		expect(sync?.body).toEqual(http.mock.calls[1][1]?.body);
		expect(JSON.parse(String(sync?.body)).events).toEqual([{
			at: expect.any(Number), slot: expect.any(Number), id: expect.stringMatching(/^[a-f0-9]{64}$/), model: model.model_id,
			provider: model.provider, input: 11, output: 2, cacheRead: 6, cacheWrite: 1, cost: 0.03,
		}]);
		vi.stubEnv("PIZZA_OFFLINE", "1");
		expect(await account.request({ op: "refresh" })).toMatchObject({ offline: true, usage: summary });
	});

	it("attributes concurrent calls to their owner at start, across logout and login in another process", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const other = new CloudAccount(dir);
		start("guest");
		http.mockResolvedValueOnce(login());
		await authorize(account);
		start("alice");
		vi.stubEnv("PIZZA_OFFLINE", "1");
		await other.request({ op: "logout", userId: alice.id });
		vi.stubEnv("PIZZA_OFFLINE", "0");
		http.mockResolvedValueOnce(login(bob));
		await authorize(other);
		start("bob");
		end("alice");
		end("guest");
		expect((await account.request({ op: "status" })).pending).toBe(0);
		end("bob");
		expect((await account.request({ op: "status" })).pending).toBe(1);
		http.mockResolvedValueOnce(Response.json({ ok: true }));
		await vi.advanceTimersByTimeAsync(2500);
		expect((await account.request({ op: "status" })).pending).toBe(0);
		expect(http.mock.calls[2][1]?.headers).toMatchObject({ Authorization: "Bearer secret-user-b" });
		http.mockResolvedValueOnce(Response.json({ ok: true })).mockResolvedValueOnce(login());
		await other.request({ op: "logout", userId: bob.id });
		expect(await authorize(account)).toMatchObject({ pending: 1 });
	});

	it("deletes local account state only after the server acknowledges deletion", async () => {
		http.mockResolvedValueOnce(login());
		await authorize(account);
		start("last");
		end("last");
		http.mockResolvedValueOnce(Response.json({ error: "authorization" }, { status: 401 }));
		await expect(authorize(account, alice.id)).rejects.toThrow("authorization");
		expect(await account.request({ op: "status" })).toMatchObject({ user: alice, pending: 1 });
		http.mockResolvedValueOnce(Response.json({ ok: true }));
		await authorize(account, alice.id);
		expect(await account.request({ op: "status" })).toEqual({ user: null });
		expect(store.query({ types: ["AGENT_MESSAGE_END"] })).toHaveLength(1);
		http.mockResolvedValueOnce(login(bob));
		expect(await authorize(account)).toMatchObject({ pending: 0 });
	});

	it("does not delete while polling and rejects cancellation once finish has started", async () => {
		http.mockResolvedValueOnce(login());
		await authorize();
		async function readyToDelete() {
			const { authorization } = await account.request({ op: "delete", userId: alice.id });
			const attempt = authorization!.id;
			const params = new URL(authorization!.url).searchParams;
			const callback = new URL(params.get("redirect_uri")!);
			callback.searchParams.set("state", params.get("state")!);
			callback.searchParams.set("code", testCode);
			const reply = browser(callback);
			for (let i = 0; i < 1000; i++) {
				await setImmediate();
				if ((await account.request({ op: "poll", attempt })).authorization?.ready) return { reply, attempt };
			}
			throw new Error("timeout");
		}
		const first = await readyToDelete();
		expect(http).toHaveBeenCalledTimes(1);
		await account.request({ op: "cancel", attempt: first.attempt });
		expect((await first.reply).ok).toBe(false);
		await expect(account.request({ op: "finish", attempt: first.attempt })).rejects.toThrow("authorization");
		expect((await account.request({ op: "status" })).user).toEqual(alice);
		const second = await readyToDelete();
		const pending = Promise.withResolvers<Response>();
		http.mockReturnValueOnce(pending.promise);
		const finish = account.request({ op: "finish", attempt: second.attempt });
		await expect(account.request({ op: "cancel", attempt: second.attempt })).rejects.toThrow("finishing");
		await expect(account.request({ op: "finish", attempt: second.attempt })).rejects.toThrow("finishing");
		pending.resolve(Response.json({ ok: true }));
		expect(await finish).toEqual({ user: null });
		expect((await second.reply).ok).toBe(true);
		expect(http).toHaveBeenCalledTimes(2);
	});

	it.each(["desktop", "webhook"])("drops late completions across processes after %s deletion", async source => {
		http.mockResolvedValueOnce(login());
		await authorize();
		start("done"); end("done");
		start("in-flight");
		const other = new CloudAccount(dir);
		if (source === "desktop") {
			http.mockResolvedValueOnce(Response.json({ ok: true }));
			await authorize(other, alice.id);
		} else {
			http.mockResolvedValueOnce(Response.json({ error: "expired", deleted: true }, { status: 401 }));
			await expect(other.request({ op: "refresh" })).rejects.toThrow("expired");
		}
		end("in-flight");
		expect(await account.request({ op: "status" })).toEqual({ user: null });
		const db = new (loadDatabaseSync())(join(dir, "account-clerk.sqlite"), { readOnly: true });
		try { expect(db.prepare("SELECT count(*) AS n FROM pending").get()?.n).toBe(0); }
		finally { db.close(); }
		expect((await account.request({ op: "refresh" })).localUsage?.rows).toMatchObject([{ calls: 2 }]);
	});

	it.each([false, true])("prevents stale refreshes from undoing a rename across processes (revisions %s)", async revisions => {
		http.mockResolvedValueOnce(login());
		await authorize();
		const pending = Promise.withResolvers<Response>();
		http.mockReturnValueOnce(pending.promise)
			.mockResolvedValueOnce(Response.json({ user: { ...alice, displayName: "New" }, revision: revisions ? 12 : undefined }));
		const before = account.request({ op: "refresh" });
		const other = new CloudAccount(dir);
		await other.request({ op: "rename", userId: alice.id, displayName: "New" });
		pending.resolve(Response.json({ user: alice, usage: summary, revision: revisions ? 11 : undefined }));
		expect((await before).user?.displayName).toBe("New");
		expect((await other.request({ op: "status" })).user?.displayName).toBe("New");
	});

	it("keeps the latest usage when two devices' summaries arrive out of order", async () => {
		http.mockResolvedValueOnce(login());
		await authorize();
		const pending = Promise.withResolvers<Response>();
		const now = Date.now();
		const row = {
			day: new Date(now).toISOString().slice(0, 10), slot: Math.floor(now / 900_000) % 96,
			provider: "example", model: "model-a", calls: 2, input: 4, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0,
		};
		http.mockReturnValueOnce(pending.promise)
			.mockResolvedValueOnce(Response.json({ user: alice, usage: { rows: [row] }, revision: 12 }));
		const first = account.request({ op: "refresh" });
		const second = await new CloudAccount(dir).request({ op: "refresh" });
		expect(second.usage?.rows).toMatchObject([{ day: localDay(now), calls: 2 }]);
		pending.resolve(Response.json({ user: alice, usage: summary, revision: 11 }));
		expect((await first).usage).toEqual(second.usage);
		expect((await account.request({ op: "status" })).usage).toEqual(second.usage);
	});

	it("upgrades the Clerk cache without exposing the token or losing pending events and UTC-only totals", async () => {
		const db = new (loadDatabaseSync())(join(dir, "account-clerk.sqlite"));
		const now = Date.now();
		const row = {
			day: new Date(now - 86_400_000).toISOString().slice(0, 10),
			provider: "example", model: "model-a", calls: 1, input: 4, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0,
		};
		try {
			db.exec(`
				CREATE TABLE device (origin TEXT PRIMARY KEY, user_id TEXT, user_json TEXT, token TEXT,
					expires_at INTEGER, usage_json TEXT, synced_at INTEGER);
				CREATE TABLE pending (owner TEXT, id TEXT, report TEXT, PRIMARY KEY (owner, id));
				PRAGMA user_version = 1;
			`);
			db.prepare("INSERT INTO device VALUES (?, ?, ?, ?, ?, ?, ?)").run("https://pizza.hertzbeat.com", alice.id,
				JSON.stringify(alice), "fixture-session", now + 3600_000, JSON.stringify({ rows: [row] }), now);
			db.prepare("INSERT INTO pending VALUES (?, ?, ?)").run(alice.id, "queued-event", "{}");
		} finally { db.close(); }
		vi.stubEnv("PIZZA_OFFLINE", "1");
		const cached = await account.request({ op: "refresh" });
		expect(cached).toMatchObject({ user: alice, offline: true, pending: 1, usage: { legacyDates: true, rows: [row] } });
		expect(JSON.stringify(cached)).not.toContain("fixture-session");
		expect((await new CloudAccount(dir).request({ op: "status" })).usage).toEqual(cached.usage);
		expect(http).not.toHaveBeenCalled();
	});

	it("never reactivates a logged-out session from an in-flight refresh", async () => {
		http.mockResolvedValueOnce(login());
		await authorize(account);
		const pending = Promise.withResolvers<Response>();
		http.mockReturnValueOnce(pending.promise).mockResolvedValueOnce(Response.json({ ok: true }));
		const refresh = account.request({ op: "refresh" });
		await account.request({ op: "logout", userId: alice.id });
		pending.resolve(Response.json({ user: alice, usage: summary }));
		expect(await refresh).toEqual({ user: null });
	});
});

it("fills UTC calendar gaps and preserves provider boundaries, cached tokens and the selected range", () => {
	const row = { provider: "one", model: "fast", calls: 2, cost: 0.5, input: 5, output: 2, cacheRead: 7, cacheWrite: 3 };
	const usage = { today: "2026-01-01", rows: [
		{ ...row, day: "2026-01-01" }, { ...row, day: "2025-12-26" }, { ...row, day: "2025-12-25" },
		{ ...row, provider: "two", day: "2026-01-01" }, { ...row, day: "2025-12-02" },
	] };
	const week = summarizeUsage(usage, 7);
	expect(week.days).toHaveLength(7);
	expect(week.days[1].calls).toBe(0);
	expect(week.total).toMatchObject({ cost: 1.5, calls: 6 });
	expect(tokens(week.total)).toBe(51);
	expect(week.models.map(m => m.calls)).toEqual([4, 2]);
	expect(summarizeUsage(usage, 30).total.calls).toBe(8);
});

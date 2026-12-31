import { testRelay } from "./test-relay-runtime.mjs";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { Webhook } from "standardwebhooks";

export const clerkBindings = {
	CLERK_FRONTEND_API_URL: "https://pizza.clerk.accounts.dev",
	CLERK_OAUTH_CLIENT_ID: "pizza-desktop",
	CLERK_IOS_OAUTH_CLIENT_ID: "pizza-ios",
	CLERK_SECRET_KEY: "test-key",
	CLERK_WEBHOOK_SIGNING_SECRET: "whsec_" + randomBytes(32).toString("base64"),
};
const issuer = clerkBindings.CLERK_FRONTEND_API_URL;
const used = new Set();
const deleted = new Set();
const linked = new Set();
const googlePhoto = "https://img.clerk.com/google-photo";
const githubPhoto = "https://avatars.githubusercontent.com/u/123?v=4";
const updatedPhoto = "https://img.clerk.com/new-google-photo";
let currentPhoto = googlePhoto;
const iosRedirect = "https://pizza.hertzbeat.com/api/account/ios/callback";
const proof = code => ({ code, verifier: "v".repeat(43),
	redirectUri: code.endsWith("-phone") ? iosRedirect : "http://127.0.0.1:43210/callback" });

export async function mockClerk(request) {
	if (request.url === issuer + "/oauth/token") {
		const params = new URLSearchParams(await request.text());
		const code = params.get("code");
		assert.equal(params.get("client_id"), code.endsWith("-phone") ? "pizza-ios" : "pizza-desktop");
		assert.equal(params.get("grant_type"), "authorization_code");
		assert.equal(params.get("redirect_uri"), proof(code).redirectUri);
		if (used.has(code) || params.get("code_verifier") !== proof(code).verifier) {
			return Response.json({ error: "invalid_grant" }, { status: 400 });
		}
		used.add(code);
		return Response.json({ access_token: "access-" + code, refresh_token: "not-for-devices" });
	}
	if (request.url === issuer + "/oauth/userinfo") {
		const header = request.headers.get("authorization");
		assert.match(header, /^Bearer access-/);
		// Clerk can link a verified Google sign-in to an existing GitHub user.
		if (header === "Bearer access-linkedGoogle") {
			linked.add("user_github");
			return Response.json({ sub: "user_github" });
		}
		const sub = "user_" + header.split("-")[1];
		if (header === "Bearer access-google-again") currentPhoto = updatedPhoto;
		if (sub === "user_picture") return Response.json({ sub, picture: "https://lh3.googleusercontent.com/photo" });
		return Response.json({ sub, user_id: sub });
	}
	assert.equal(request.headers.get("authorization"), "Bearer test-key");
	assert.ok(request.url.startsWith("https://api.clerk.com/v1/users/user_"));
	const id = request.url.split("/").pop();
	if (deleted.has(id)) return Response.json({}, { status: 404 });
	if (request.method === "DELETE") {
		deleted.add(id);
		return Response.json({ deleted: true, id });
	}
	const provider = id === "user_github" ? "oauth_github" : id.startsWith("user_apple") ? "oauth_apple"
		: id === "user_unknown" ? "oauth_unknown" : "oauth_google";
	const accounts = id === "user_email" ? [] : [{ provider, verification: { status: id.endsWith("pending") ? "unverified" : "verified" } }];
	if (id === "user_apple") accounts[0].email_address = "anonymous@privaterelay.appleid.com";
	if (id === "user_mixed") accounts.push({ provider: "oauth_unknown", verification: { status: "verified" } });
	if (id === "user_github") accounts[0].image_url = githubPhoto;
	if (linked.has(id)) accounts.push({ provider: "oauth_google", verification: { status: "verified" } });
	return Response.json({ id, ...(id !== "user_apple" && { first_name: "Test", last_name: "User" }), banned: id === "user_banned", password_enabled: id === "user_password",
		image_url: id === "user_google" ? currentPhoto : id === "user_untrusted" ? "https://img.clerk.com.example.com/other" : undefined,
		external_accounts: accounts,
	});
}

export async function testAccounts(runtime) {
	const api = async (op, body, token, status = 200) => {
		const response = await runtime.dispatchFetch(`https://pizza.hertzbeat.com/api/account/${op}`, {
			method: "POST", body: JSON.stringify(body),
			headers: { "Content-Type": "application/json", ...(token && { Authorization: `Bearer ${token}` }) },
		});
		const text = await response.text();
		assert.equal(response.status, status, `${op}: ${text}`);
		assert.equal(response.headers.get("cache-control"), "no-store");
		return JSON.parse(text);
	};
	const health = await runtime.dispatchFetch("https://pizza.hertzbeat.com/api/account/health");
	assert.deepEqual(await health.json(), { configured: true });
	assert.deepEqual(await api("config", {}), { issuer, clientId: "pizza-desktop" });
	assert.deepEqual(await api("config", { platform: "ios" }), { issuer, clientId: "pizza-ios", redirectUri: iosRedirect });
	const state = "a_-" + "x".repeat(40);
	const redirect = (query, method = "GET") => runtime.dispatchFetch(iosRedirect + "?" + query, { redirect: "manual", method });
	const valid = "state=" + state + "&code=sample%2Bcode&iss=" + encodeURIComponent(issuer);
	const callback = await redirect(valid + "&redirect_uri=https://example.org&access_token=ignore");
	assert.equal(callback.status, 302);
	assert.equal(callback.headers.get("location"), "ai.pizza.ios://oauth/callback?state=" + state + "&code=sample%2Bcode");
	assert.equal(callback.headers.get("cache-control"), "no-store");
	assert.equal(callback.headers.get("referrer-policy"), "no-referrer");
	assert.equal((await redirect("state=" + state + "&error=access_denied&error_description=ignore")).headers.get("location"),
		"ai.pizza.ios://oauth/callback?state=" + state + "&error=access_denied");
	assert.equal((await redirect(valid, "POST")).status, 405);
	for (const query of ["code=no-state", "state=" + state, "state=short&code=x", valid + "&code=x", valid + "&error=access_denied",
		valid + "&state=" + state, valid + "&iss=" + issuer, "state=" + state + "&code=x&iss=https://example.org"]) {
		const bad = await redirect(query);
		assert.equal(bad.status, 400);
		assert.equal(bad.headers.has("location"), false);
	}
	assert.deepEqual(await api("config", { platform: "ios", handoff: true }),
		{ issuer, clientId: "pizza-ios", redirectUri: iosRedirect, handoff: true });
	const attempt = () => {
		const key = randomBytes(32).toString("base64url");
		const state = "i1-" + createHash("sha256").update(key).digest("base64url");
		return { key, state, receive: () => api("ios/result", { key }) };
	};
	const first = attempt(), second = attempt();
	await api("ios/result", { key: first.state }, null, 400);
	await api("ios/result", { state: first.state }, null, 400);
	const waiting = first.receive();
	const denied = await redirect("state=" + second.state + "&error=access_denied&error_description=secret");
	assert.equal(denied.status, 200);
	assert.doesNotMatch(await denied.text(), /secret/);
	const returning = await redirect(valid.replace(state, first.state) + "&redirect_uri=ignore&access_token=secret");
	assert.equal(returning.status, 200);
	assert.equal(returning.headers.get("cache-control"), "no-store");
	assert.equal(returning.headers.get("referrer-policy"), "no-referrer");
	assert.match(returning.headers.get("content-security-policy"), /default-src 'none'/);
	const page = await returning.text();
	assert.match(page, /Return to Pizza/);
	assert.doesNotMatch(page, /ignore|secret/);
	assert.deepEqual(await waiting, { callback: "ai.pizza.ios://oauth/callback?state=" + first.state + "&code=sample%2Bcode" });
	assert.deepEqual(await second.receive(), { callback: "ai.pizza.ios://oauth/callback?state=" + second.state + "&error=access_denied" });
	assert.deepEqual(await first.receive(), {});
	assert.equal((await redirect(valid.replace(state, second.state) + "&state=" + first.state)).status, 400);
	for (const redirectUri of [iosRedirect + "?next=https://example.org", iosRedirect + "/", "ai.pizza.ios://oauth/callback",
		iosRedirect.replace("https:", "http:"), iosRedirect.replace(".com/", ".com.example.org/")]) {
		await api("exchange", { ...proof("github-phone"), redirectUri }, null, 401);
	}
	for (const op of ["register", "login", "password"]) await api(op, {}, null, 404);
	await api("exchange", { subject: "user_google" }, null, 401);
	await api("exchange", { ...proof("google"), redirectUri: "https://example.org/callback" }, null, 401);
	await api("exchange", { ...proof("google"), verifier: "x".repeat(43) }, null, 401);
	for (const provider of ["unknown", "mixed", "applepending", "email", "password", "banned", "pending"]) {
		await api("exchange", proof(provider), null, 401);
	}
	const a = await api("exchange", proof("google"));
	assert.equal(a.user.displayName, "Test User");
	assert.equal(a.user.avatarUrl, googlePhoto);
	assert.equal((await api("exchange", proof("picture"))).user.avatarUrl, "https://lh3.googleusercontent.com/photo");
	assert.equal((await api("exchange", { ...proof("untrusted"), avatarUrl: googlePhoto })).user.avatarUrl, undefined);
	assert.doesNotMatch(JSON.stringify(a), /access-|not-for-devices|user_google|test-key/);
	await api("exchange", proof("google"), null, 401);
	const b = await api("exchange", proof("google-second"));
	assert.notEqual(b.token, a.token);
	assert.deepEqual(b.user, a.user);
	const apple = await api("exchange", proof("apple-desktop"));
	const applePhone = await api("exchange", proof("apple-phone"));
	assert.equal(apple.user.displayName, "Pizza");
	assert.doesNotMatch(JSON.stringify(apple), /privaterelay|user_apple/);
	assert.deepEqual(apple.user, applePhone.user);
	assert.notEqual(apple.token, applePhone.token);
	assert.notEqual(apple.user.id, a.user.id);
	await api("delete", proof("google-incorrect"), applePhone.token, 403);
	const other = await api("exchange", proof("github"));
	const githubPhone = await api("exchange", proof("github-phone"));
	assert.deepEqual(githubPhone.user, other.user);
	assert.notEqual(githubPhone.token, other.token);
	await api("exchange", proof("github-phone"), null, 401);
	await api("logout", {}, githubPhone.token);
	assert.equal(other.user.avatarUrl, githubPhoto);
	assert.notEqual(other.user.id, a.user.id);
	const summary = { events: [], summary: true };
	const googleOnGitHub = await api("exchange", proof("linkedGoogle"));
	assert.deepEqual(googleOnGitHub.user, other.user);
	assert.notEqual(googleOnGitHub.token, other.token);
	await api("logout", {}, googleOnGitHub.token);
	await api("sync", summary, googleOnGitHub.token, 401);
	await api("sync", summary, other.token);
	await api("sync", summary, null, 401);
	await api("sync", summary, other.token.split(".")[0] + "." + a.token.split(".")[1], 401);
	const event = { id: "a".repeat(64), at: Date.now(), provider: "test", model: "test", input: 20, output: 4, cacheRead: 2, cacheWrite: 1, cost: 0.05 };
	await api("sync", { events: [event, { ...event, input: -1 }] }, a.token, 400);
	assert.deepEqual((await api("sync", summary, b.token)).usage.rows, []);
	await Promise.all([a,b].map(device => api("sync", { events: [event] }, device.token)));
	await api("sync", { events: [{ ...event, id: "b".repeat(64) }], userId: other.user.id }, b.token);
	const edit = await api("rename", { displayName: "测试", avatarUrl: githubPhoto }, b.token);
	assert.equal(edit.user.avatarUrl, googlePhoto);
	assert.ok(edit.revision > b.revision);
	const synced = await api("sync", summary, a.token);
	assert.ok(synced.revision > edit.revision);
	assert.equal(synced.user.displayName, "测试");
	assert.equal(synced.user.avatarUrl, googlePhoto);
	assert.deepEqual(synced.usage.rows, [{ day: new Date(event.at).toISOString().slice(0, 10), provider: "test", model: "test",
		input: 40, output: 8, cacheRead: 4, cacheWrite: 2, cost: 0.1, calls: 2 }]);
	assert.deepEqual((await api("sync", summary, other.token)).usage.rows, []);
	await api("logout", {}, a.token);
	await api("sync", summary, a.token, 401);
	const c = await api("exchange", proof("google-again"));
	assert.equal(c.user.displayName, "测试");
	assert.equal(c.user.avatarUrl, updatedPhoto);
	assert.equal((await api("sync", summary, b.token)).user.avatarUrl, updatedPhoto);
	await api("delete", proof("github-different"), b.token, 403);
	await api("delete", proof("google-expired"), a.token, 401);
	assert.equal(deleted.size, 0);
	await api("sync", summary, b.token);
	await api("delete", proof("google-delete"), b.token);
	assert.deepEqual([...deleted], ["user_google"]);
	await api("sync", summary, b.token, 401);
	await api("sync", summary, c.token, 401);
	await api("sync", summary, other.token);
	const at = Math.floor(Date.now() / 86400000) * 86400000;
	const slots = [0, 31, 31, 95].map((slot, i) => ({ ...event, at, id: String(i).repeat(64), slot }));
	await api("sync", { events: [{ ...slots[0], slot: 96 }] }, other.token, 400);
	const precise = await api("sync", { events: slots, summary: true, slots: true }, other.token);
	assert.deepEqual(precise.usage.rows.map(r => [r.slot, r.calls]).sort((a, b) => a[0] - b[0]), [[0, 1], [31, 2], [95, 1]]);
	const daily = await api("sync", summary, other.token);
	assert.equal(daily.usage.rows[0].calls, 4);
	assert.equal(daily.usage.rows[0].slot, undefined);

	// Clerk retries deliveries. Only a timely, authenticated deletion for this
	// subject may remove sessions. The webhook never deletes a Clerk user itself.
	const removed = { type: "user.deleted", data: { id: "user_github", deleted: true } };
	const deliver = async (event, time = new Date(), tamper = false) => {
		const raw = JSON.stringify(event, null, 2);
		const id = "msg_test";
		const signature = new Webhook(clerkBindings.CLERK_WEBHOOK_SIGNING_SECRET).sign(id, time, raw);
		const response = await runtime.dispatchFetch("https://pizza.hertzbeat.com/api/account/webhook", {
			method: "POST", body: tamper ? raw + " " : raw,
			headers: { "content-type": "application/json", "svix-id": id, "svix-timestamp": String(Math.floor(+time / 1000)), "svix-signature": signature },
		});
		await response.text();
		return response.status;
	};
	await api("webhook", removed, null, 401);
	assert.equal(await deliver(removed, new Date(), true), 401);
	assert.equal(await deliver(removed, new Date(Date.now() - 600000)), 401);
	assert.equal(await deliver({ ...removed, type: "user.updated" }), 200);
	await api("sync", summary, other.token);
	assert.equal(await deliver(removed), 200);
	assert.equal(await deliver(removed), 200);
	assert.equal((await api("sync", summary, other.token, 401)).deleted, true);
	await api("exchange", proof("github-racing"), null, 401);
	assert.deepEqual([...deleted], ["user_google"]);
	await api("delete", proof("apple-delete-phone"), applePhone.token);
	await api("sync", summary, apple.token, 401);
	await api("sync", summary, applePhone.token, 401);
	assert.ok(deleted.has("user_apple"));
	await testRelay(runtime, api, proof);
	console.log("Pizza accounts passed with simulated Clerk: provider restrictions, PKCE, replay, independent sessions, deduplication, isolation, profile, logout and deletion.");
}

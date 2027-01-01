import assert from "node:assert/strict";
import { once } from "node:events";

import { generateKeyPairSync, verify } from "node:crypto";

const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
export const pushBindings = {
	APNS_KEY_ID: "TESTKEY123", APNS_TEAM_ID: "TESTTEAM12",
	APNS_PRIVATE_KEY: privateKey.export({ type: "pkcs8", format: "pem" }),
};
const pushed = [];
export async function mockPush(request) {
	const payload = await request.json();
	const [header, claims, signature] = request.headers.get("authorization").slice(7).split(".");
	assert.equal(verify("sha256", Buffer.from(header + "." + claims), { key: publicKey, dsaEncoding: "ieee-p1363" },
		Buffer.from(signature, "base64url")), true);
	assert.equal(JSON.parse(Buffer.from(claims, "base64url")).iss, pushBindings.APNS_TEAM_ID);
	assert.equal(request.headers.get("apns-topic"), "ai.pizza.ios");
	assert.equal(request.headers.get("apns-push-type"), "alert");
	assert.equal(request.headers.get("apns-collapse-id").length, 64);
	pushed.push({ url: request.url, payload });
	return request.url.endsWith("aa".repeat(32)) ? Response.json({ reason: "Unregistered" }, { status: 410 }) : new Response();
}

function waitFor(socket, event, description) {
	return once(socket, event, { signal: AbortSignal.timeout(5000) }).catch(error => {
		throw new Error("Timeout waiting for " + description, { cause: error });
	});
}

export async function testRelay(runtime, api, proof) {
	const login = async name => (await api("exchange", proof(name))).token;
	const a = await login("device-a"), b = await login("device-b"), mobile = await login("device-mobile");
	const unrelated = await login("unrelated");
	const open = async (role, token, status = 101) => {
		const response = await runtime.dispatchFetch("https://pizza.hertzbeat.com/api/account/relay/" + role, {
			headers: { Upgrade: "websocket", Authorization: "Bearer " + token },
		});
		assert.equal(response.status, status);
		const socket = response.webSocket;
		if (!socket) return;
		const inbox = [];
		socket.addEventListener("message", e => inbox.push(JSON.parse(e.data)));
		socket.accept();
		return {
			socket, inbox,
			send: frame => socket.send(JSON.stringify(frame)),
			async next(type) {
				if (!inbox.length) await waitFor(socket, "message", role + " " + type);
				const frame = inbox.shift();
				assert.equal(frame.type, type);
				return frame;
			},
		};
	};
	await open("phone", "invalid", 401);
	await open("phone?token=invalid", mobile, 404);
	await open("desktop", a.split(".")[0] + "." + unrelated.split(".")[1], 401);
	const phone = await open("phone", mobile), other = await open("phone", unrelated);
	assert.deepEqual((await phone.next("devices")).devices, []);
	assert.deepEqual((await other.next("devices")).devices, []);
	// An unselected desktop can notify a phone without a live socket. Verify
	// account scoping, invalid tokens, payload projection, dedup and logout.
	const sleepy = await login("device-sleepy"), lost = await login("device-lost");
	await api("push", {}, null, 401);
	await api("push", { enabled: true, token: "bad", environment: "production" }, sleepy, 400);
	const register = (session, byte, environment = "sandbox", alertLanguage) =>
		api("push", { enabled: true, token: byte.repeat(32), environment, alertLanguage }, session);
	await register(sleepy, "bb", "sandbox", "zh-Hans");
	await register(sleepy, "bb", "sandbox", "en");
	// A token re-registered from an older build must drop the prior language.
	await register(lost, "aa", "production", "en");
	await register(lost, "aa", "production");
	await register(unrelated, "cc");
	const source = await open("desktop", a);
	source.send({ type: "hello", alerts: true, name: "A", system: "macOS" });
	await source.next("alerts");
	const [sender] = (await phone.next("devices")).devices;
	const alert = { sessionId: "s", intentId: "intent", workspaceId: "ws_123456abcdef" };
	const frame = { type: "approval", ...alert, source: "fake", detail: "private", messages: ["private"] };
	source.send(frame);
	source.send(frame);
	assert.deepEqual(await phone.next("approval"), { type: "approval", approval: { ...alert, source: sender.source } });
	await new Promise(resolve => setTimeout(resolve, 150));
	assert.equal(pushed.length, 2);
	const sandbox = pushed.find(p => p.url === "https://api.sandbox.push.apple.com/3/device/" + "bb".repeat(32));
	assert.deepEqual(sandbox.payload.approval, { ...alert, source: sender.source });
	assert.deepEqual(sandbox.payload.aps.alert, {
		title: "Approval requested", body: "Open Pizza to review the request and allow or deny it.",
	});
	assert.doesNotMatch(JSON.stringify(sandbox.payload), /private|fake/);
	const legacy = pushed.find(p => p.url === "https://api.push.apple.com/3/device/" + "aa".repeat(32));
	assert.deepEqual(legacy.payload.aps.alert, { title: "有操作等待审批", body: "打开 Pizza 查看详情并决定是否允许。" });
	await api("logout", {}, sleepy);
	await phone.next("devices");
	source.send({ ...frame, intentId: "next" });
	assert.equal((await phone.next("approval")).approval.intentId, "next");
	await new Promise(resolve => setTimeout(resolve, 80));
	assert.equal(pushed.length, 2);
	assert.deepEqual(other.inbox, []);
	source.socket.close();
	await phone.next("devices");
	const hostA = await open("desktop", a), hostB = await open("desktop", b);
	hostA.send({ type: "hello", name: "A", system: "macOS" });
	const [first] = (await phone.next("devices")).devices;
	hostB.send({ type: "hello", name: "B", system: "Windows" });
	const devices = (await phone.next("devices")).devices;
	assert.equal(devices.length, 2);
	const second = devices.find(d => d.name === "B");
	assert.deepEqual(Object.keys(first).sort(), ["id", "name", "system"]);
	const select = (client, d) => client.send({ type: "select", deviceId: d.id, subscription: d.name });
	select(other, first);
	assert.deepEqual((await other.next("devices")).devices, []);
	select(phone, first);
	assert.equal((await hostA.next("watch")).enabled, true);
	phone.send({ type: "ping" });
	await phone.next("pong");
	hostA.send({ type: "snapshot", deviceId: second.id, sessionId: "session", running: false, private: "hidden",
		messages: [{ role: "assistant", text: "hello", file: "hidden" }] });
	assert.deepEqual(await phone.next("snapshot"), {
		type: "snapshot", sessionId: "session", deviceId: first.id, subscription: "A", running: false,
		messages: [{ role: "assistant", text: "hello" }],
	});
	phone.send({ type: "prompt", id: "r1", sessionId: "session", text: "hi", deviceId: first.id, subscription: "A" });
	const message = await hostA.next("prompt");
	assert.equal(message.text, "hi");
	assert.deepEqual(hostB.inbox, []);
	hostA.send({ ...message, type: "result", ok: true });
	assert.deepEqual(await phone.next("result"), { type: "result", id: "r1", deviceId: first.id, subscription: "A" });
	select(phone, second);
	assert.equal((await hostA.next("watch")).enabled, false);
	assert.equal((await hostB.next("watch")).enabled, true);
	hostA.send({ type: "snapshot", sessionId: "stale", running: false, messages: [] });
	hostB.send({ type: "snapshot", sessionId: "current", running: true, turnId: "current-turn", messages: [] });
	assert.equal((await phone.next("snapshot")).sessionId, "current");
	phone.send({ type: "stop", id: "stop", deviceId: second.id, subscription: "B", sessionId: "current", turnId: "current-turn" });
	assert.equal((await hostB.next("stop")).turnId, "current-turn");
	// One desktop, two phones on different workspaces. A decision is bound
	// to the current subscription and carries no caller-supplied scope.
	const secondPhone = await open("phone", await login("device-tablet"));
	await secondPhone.next("devices");
	const workspaceId = "ws_123456abcdef";
	const project = { deviceId: second.id, workspaceId, subscription: "project" };
	secondPhone.send({ type: "select", ...project });
	assert.deepEqual(new Set((await hostB.next("watch")).workspaces), new Set(["main", workspaceId]));
	hostB.send({ type: "workspaces", control: true, items: [{ id: workspaceId, name: "Project", pending: 1, cwd: "/private" }] });
	for (const p of [phone, secondPhone]) assert.deepEqual((await p.next("workspaces")).items, [{ id: workspaceId, name: "Project", pending: 1 }]);
	const status = { id: "status", sessionId: "projectSession", kind: "finished", at: 101, workspaceId, title: "Tests" };
	hostB.send({ type: "workspaces", control: true, items: [{ id: workspaceId, name: "Project", running: 1 }],
		live: [{ id: "projectSession", title: "Tests", workspaceId, details: "private" },
			{ id: "other", title: "Other", workspaceId: "ws_000000000000" }],
		overview: [{ ...status, cwd: "/private" }, { ...status, workspaceId: "ws_000000000000" }] });
	for (const peer of [phone, secondPhone]) {
		const summary = await peer.next("workspaces");
		assert.deepEqual(summary.overview, [status]);
		assert.deepEqual(summary.live, [{ id: "projectSession", title: "Tests", workspaceId, pending: 0, running: true }]);
		assert.equal(summary.items[0].running, 1);
	}
	const step = { id: "changed", sessionId: "projectSession", kind: "file", at: 100, file: "file.ts", added: 2, removed: 1 };
	hostB.send({ type: "snapshot", workspaceId, sessionId: "projectSession", running: false,
		messages: [{ role: "user", text: "Question", id: "u", at: 90 }], activity: [
			{ ...step, diff: "private", arguments: "private" }, { ...step, kind: "unknown" },
			{ ...step, id: "path", file: "/private/secret" },
		] });
	const recent = await secondPhone.next("snapshot");
	assert.deepEqual(recent.activity[0], step);
	assert.equal(recent.activity.length, 2);
	assert.equal(recent.activity[1].file, undefined);
	assert.equal(recent.messages[0].id, "u");
	secondPhone.send({ type: "fork", id: "branch", ...project, sessionId: "projectSession", eventId: "u", details: "private" });
	const branch = await hostB.next("fork");
	assert.equal(branch.eventId, "u");
	assert.equal(branch.details, undefined);
	const intent = { id: "intent", tool: "cli", detail: "npm test", risk: "moderate", category: "shell_moderate", desktopOnly: false };
	hostB.send({ type: "snapshot", workspaceId, sessionId: "projectSession", running: true, turnId: "turn",
		messages: [], approvals: [{ ...intent, arguments: "private" }], sessions: [{ id: "projectSession", title: "Work", pending: 1, running: true }] });
	assert.deepEqual((await secondPhone.next("snapshot")).approvals, [intent]);
	const decision = { type: "decision", id: "d1", ...project, sessionId: "projectSession", turnId: "turn",
		intentId: "intent", decision: "allow", scope: "session", arguments: "unexpected" };
	secondPhone.send(decision);
	const command = await hostB.next("decision");
	assert.equal(command.decision, "allow");
	assert.equal(command.workspaceId, workspaceId);
	assert.equal(command.scope, undefined);
	assert.equal(command.arguments, undefined);
	hostB.send({ ...command, type: "result" });
	await secondPhone.next("result");
	assert.deepEqual(phone.inbox, []);
	const badScope = waitFor(secondPhone.socket, "close", "mismatched workspace");
	secondPhone.send({ ...decision, workspaceId: undefined, id: "d2" });
	await badScope;
	assert.deepEqual((await hostB.next("watch")).workspaces, ["main"]);
	assert.deepEqual(other.inbox, []);
	const closed = waitFor(hostB.socket, "close", "desktop logout");
	await api("logout", {}, b);
	await hostB.next("expired");
	assert.equal((await closed)[0].code, 4001);
	assert.deepEqual((await phone.next("devices")).devices, [first]);
	await open("desktop", b, 401);
	select(phone, first);
	await hostA.next("watch");
	const rejected = waitFor(phone.socket, "close", "command rejection");
	phone.send({ type: "rpc", deviceId: first.id, subscription: "A", id: "r2", sessionId: "session" });
	await rejected;
	assert.ok(!hostA.inbox.some(m => m.type === "rpc"));
	const newPhone = await open("phone", mobile);
	await newPhone.next("devices");
	select(newPhone, first);
	newPhone.send({ type: "ping" });
	await newPhone.next("pong");
	const idlePhone = await open("phone", await login("device-idle"));
	await idlePhone.next("devices");
	const revoked = [newPhone, hostA].map(peer => waitFor(peer.socket, "close", peer === hostA ? "deleted desktop" : "deleted phone"));
	await api("delete", proof("device-delete"), mobile);
	await newPhone.next("expired");
	await idlePhone.next("expired");
	idlePhone.socket.close();
	for (const [event] of await Promise.all(revoked)) assert.equal(event.code, 4001);
	await open("desktop", a, 401);
	await open("phone", mobile, 401);
	other.socket.close();
	console.log("Pizza relay passed: authenticated discovery, account isolation, switch, stale frames, logout and command allowlist.");
}

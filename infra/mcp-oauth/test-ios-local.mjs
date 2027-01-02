// Simulator fixture only. No routes are added to the deployed Worker.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { handleMobile } from "../../dist/src/core/account/mobile-session.js";
import { MobileHost } from "../../dist/src/core/account/mobile-host.js";
import { clerkBindings, mockClerk } from "./test-account-runtime.mjs";
import { approvalAlert } from "./push.mjs";

const temp = await mkdtemp(join(tmpdir(), "pizza-ios-"));
let worker;
try {
	// The simulator only needs the Worker. Building the website also fetches
	// GitHub release metadata and rewrites a tracked file on every test run.
	const config = join(temp, "wrangler.json");
	await writeFile(config, JSON.stringify({
		name: "pizza-ios-simulator", main: join(import.meta.dirname, "cloudflare.mjs"),
		compatibility_date: "2026-11-14", compatibility_flags: ["nodejs_compat"],
	}));
	execFileSync(process.execPath, ["node_modules/wrangler/bin/wrangler.js", "deploy", "--dry-run", "--config", config, "--outdir", temp],
		{ cwd: import.meta.dirname });
	worker = await readFile(join(temp, "cloudflare.js"), "utf8");
} finally {
	await rm(temp, { recursive: true, force: true });
}
const grants = new Map();
const subject = process.env.PIZZA_TEST_APPLE === "1" ? "apple" : "github";
const consent = process.env.PIZZA_TEST_CONSENT;
const runtime = new Miniflare(convertV4MiniflareOptions({
	host: "127.0.0.1", port: 18764,
	modules: [
		{ type: "ESModule", path: "fixture.mjs", contents: `
			import worker from "./cloudflare.js";
			export * from "./cloudflare.js";
			export default { fetch(request, env) {
				const url = new URL(request.url);
				if (url.pathname === "/fixture-avatar") {
					return fetch("https://avatars.githubusercontent.com/fixture-avatar", { headers: request.headers });
				}
				if (url.pathname === "/oauth/authorize") {
					return fetch("https://pizza.clerk.accounts.dev/oauth/authorize" + url.search, { redirect: "manual" });
				}
				${consent === "manual" ? 'if (url.pathname === "/api/account/ios/result") return new Response(null, { status: 503 });' : ''}
				return worker.fetch(request, env);
			} };
		` },
		{ type: "ESModule", path: "cloudflare.js", contents: worker },
	],
	compatibilityDate: "2026-11-14", compatibilityFlags: ["nodejs_compat"],
	durableObjects: { PIZZA_ACCOUNTS: { className: "PizzaAccount", useSQLite: true } },
	ratelimits: { ACCOUNT_RATE_LIMITER: { namespace_id: "497012346", simple: { limit: 60, period: 60 } } },
	bindings: clerkBindings,
	outboundService: async request => {
		const url = new URL(request.url);
		if (url.pathname === "/fixture-avatar") {
			assert.equal(request.headers.has("authorization"), false);
			assert.equal(request.headers.has("cookie"), false);
			const icon = await readFile(join(import.meta.dirname, "../../apps/desktop/icons/64x64.png"));
			return new Response(icon, { headers: { "content-type": "image/png" } });
		}
		if (url.pathname === "/oauth/authorize") {
			const p = url.searchParams;
			assert.equal(p.get("code_challenge_method"), "S256");
			assert.equal(p.get("client_id"), clerkBindings.CLERK_IOS_OAUTH_CLIENT_ID);
			const redirect = p.get("redirect_uri");
			assert.equal(redirect, "https://pizza.hertzbeat.com/api/account/ios/callback");
			const code = subject + "-" + randomUUID();
			assert.match(p.get("state"), /^i1-[\w-]{43}$/);
			grants.set(code, { redirect, challenge: p.get("code_challenge") });
			// Keep Safari on the simulator fixture while exercising the real Worker handoff.
			const callback = new URL(new URL(redirect).pathname, origin);
			callback.search = new URLSearchParams({ code, state: p.get("state"), iss: clerkBindings.CLERK_FRONTEND_API_URL });
			if (consent) {
				return new Response(`<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1">
					<h1>Pizza simulator consent</h1><form method="get" action="${callback.pathname}">
					<input type="hidden" name="code" value="${code}"><input type="hidden" name="state" value="${p.get("state")}">
					<input type="hidden" name="iss" value="${clerkBindings.CLERK_FRONTEND_API_URL}"><button>Allow</button></form>`,
				{ headers: { "Content-Type": "text/html", "Content-Security-Policy": "form-action 'self'" } });
			}
			return Response.redirect(callback);
		}
		if (url.pathname === "/oauth/token") {
			const p = new URLSearchParams(await request.clone().text());
			const grant = grants.get(p.get("code"));
			if (grant) {
				grants.delete(p.get("code"));
				assert.equal(p.get("redirect_uri"), grant.redirect);
				assert.equal(p.get("client_id"), clerkBindings.CLERK_IOS_OAUTH_CLIENT_ID);
				assert.equal(createHash("sha256").update(p.get("code_verifier")).digest("base64url"), grant.challenge);
				// Simulate a real token exchange that outlasts the browser dismissal animation.
				await new Promise(resolve => setTimeout(resolve, 1500));
				return Response.json({ access_token: "access-" + subject + "-phone" });
			}
		}
		return mockClerk(request);
	},
}));
const { origin } = await runtime.ready;
const hosts = [];
const simulator = process.env.PIZZA_TEST_PUSH_SIM;
if (simulator) assert.match(simulator, /^[0-9a-f-]{36}$/i);
async function start(name, greeting) {
	const response = await fetch(origin + "/api/account/exchange", {
		method: "POST", headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ code: subject + "-" + randomUUID(), verifier: "v".repeat(43), redirectUri: "http://127.0.0.1:43210/callback" }),
	});
	assert.equal(response.status, 200);
	const { token } = await response.json();
	const digest = s => createHash("sha256").update(s).digest("hex");
	const source = digest("pizza-approval-source:" + digest(token.split(".")[1]));
	const account = async (operation, body) => {
		const reply = await fetch(origin + "/api/account/" + operation, {
			method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
			body: JSON.stringify(body),
		});
		assert.equal(reply.status, 200);
	};
	if (!hosts.length) await account("rename", { displayName: "Tom" });
	const now = Date.now();
	const days = [4, 85, 18, 56, 124, 42, 75, 95];
	if (!process.argv.includes("--empty")) await account("sync", { events: days.map((value, index) => {
		const time = now - (days.length - 1 - index) * 86400000;
		const input = value * (name === "Mac mini" ? 65 : 135);
		return {
			id: createHash("sha256").update(name + index).digest("hex"),
			at: Math.floor(time / 86400000) * 86400000, slot: Math.floor((time % 86400000) / 900000),
			provider: name === "Mac mini" ? "Anthropic" : "OpenAI",
			model: name === "Mac mini" ? "claude-sonnet-4-5" : "gpt-5.2",
			input, output: value * 20, cacheRead: value * 10, cacheWrite: 0, cost: value * 0.001,
		};
	}) });
	const messages = [{ role: "assistant", text: greeting }];
	let turnId;
	const projectId = "ws_123456abcdef";
	let thread = "release";
	let pending = true;
	const activity = [
		{ id: "file", sessionId: "release", at: now - 2000, kind: "file", file: "runtime.ts", added: 7, removed: 2 },
		{ id: "start", sessionId: "release", at: now - 4000, kind: "started" },
	];
	const docs = { id: "done", sessionId: "docs", title: "工作区文档", workspaceId: projectId, at: now - 600000, kind: "finished" };
	const titles = { release: "发布检查", docs: "工作区文档" };
	const responses = { release: "请确认本次测试命令。", docs: "项目文档已整理。", fresh: "新会话已就绪。" };
	const project = {
		session: () => ({ sessionId: thread, running: pending, turnId: pending ? "turn" : undefined }),
		messages: () => [
			...(thread === "release" ? [{ id: "request", role: "user", at: now - 4000, text: "运行项目测试。" }] : []),
			{ role: "assistant", text: responses[thread] },
		],
		details: () => ({
			activity,
			sessions: Object.keys(titles).map(id => ({ id, title: titles[id],
				running: id === thread && pending, pending: id === thread && pending ? 1 : 0 })),
			approvals: pending ? [{ id: "check", category: "shell_moderate", risk: "moderate", tool: "cli", detail: "npm test", desktopOnly: false }] : [],
		}),
		activate(id) { thread = id ?? "fresh"; pending = false; return true; },
		fork(id) {
			assert.equal(id, "request");
			thread = "fork";
			titles.fork = "测试分支";
			responses.fork = "新分支已就绪。";
			activity.unshift({ id: "branched", sessionId: thread, at: Date.now(), kind: "branch" });
		},
		async prompt(_, text) { pending = true; responses[thread] = "请求运行测试：" + text; },
		stop() { pending = false; },
		decide(session, id, yes) {
			if (!pending || id !== "check" || session !== thread) return false;
			pending = false;
			activity.unshift({ id: randomUUID(), sessionId: thread, at: Date.now(), kind: yes ? "approved" : "denied" });
			responses[thread] = yes ? "已允许本次测试。" : "已拒绝本次测试。";
			if (process.env.PIZZA_TEST_RECONNECT === "1") {
				// Keep a different login with the same computer name online throughout the outage.
				setTimeout(async () => {
					await start(name, "另一台同名电脑。");
					host.close();
					setTimeout(() => host.connect(), 8000);
				}, 2500);
			}
			return true;
		},
	};
	const directory = {
		contains: id => id === projectId,
		async list() {
			return {
				items: [{ id: projectId, name: "Pizza Runtime", pending: pending ? 1 : 0, running: pending ? 1 : 0 }],
				live: pending ? [{ id: thread, title: titles[thread] ?? "", pending: 1, workspaceId: projectId }] : [],
				overview: [docs],
			};
		},
		async request(id, request) {
			assert.equal(id, projectId);
			return handleMobile(project, request, () => assert.fail("Unexpected prompt failure"));
		},
	};
	const grant = randomUUID();
	const host = new MobileHost(origin, () => ({ token, grant }), {
		session: () => ({ sessionId: "main", running: !!turnId, turnId }),
		messages: () => messages.slice(),
		async prompt(_, text) {
			if (simulator && text === "notify") {
				host.pending(projectId, [{ sessionId: "release", intentId: "check" }]);
			}
			if (simulator && text === "push") {
				setTimeout(() => execFileSync("xcrun", ["simctl", "push", simulator, "ai.pizza.ios", "-"], {
					input: JSON.stringify({
						aps: { alert: approvalAlert(process.env.PIZZA_TEST_ALERT_LANGUAGE), sound: "default" },
						approval: { source, workspaceId: projectId, sessionId: "release", intentId: "check" },
					}),
				}), 3800);
			}
			messages.push({ role: "user", text }, { role: "assistant", text: name + " 已收到任务。" });
			turnId = randomUUID();
		},
		stop() {
			messages.push({ role: "assistant", text: name + " 已停止任务。" });
			turnId = undefined;
		},
	}, name, directory);
	host.connect();
	hosts.push(host);
}
await start("MacBook Pro", "这里是 MacBook Pro。需要我帮你检查最近的代码改动吗？");
await start("Mac mini", "这里是 Mac mini。构建环境已就绪。");
console.log("Pizza simulator fixture ready at", origin);
for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, async () => {
	for (const host of hosts) host.close();
	await runtime.dispose();
});

import { once } from "node:events";
import { expect, it, vi } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import { MobileHost } from "../src/core/account/mobile-host.js";

it("shares text only while watched and rejects stale, duplicate and unsafe requests", async () => {
	const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
	await once(server, "listening");
	const address = server.address();
	if (typeof address === "string" || !address) throw new Error("No local listener");
	let running = false, grant = "first";
	const prompt = vi.fn(async () => { running = true; });
	const stop = vi.fn(() => { running = false; });
	const messages = vi.fn(() => [{ role: "user" as const, text: "hello" }]);
	const name = "x".repeat(79);
	const host = new MobileHost("http://127.0.0.1:" + address.port, () => ({ token: "test", grant }), {
		session: () => ({ sessionId: "main", running, turnId: running ? "current" : undefined }), messages, prompt, stop,
	}, name + "🍕");
	try {
		const accepted = once(server, "connection");
		host.connect();
		const [peer, request] = await accepted as [WebSocket, { url: string; headers: Record<string, string> }];
		expect(request.url).toBe("/api/account/relay/desktop");
		expect(request.headers.authorization).toBe("Bearer test");
		const read = async () => JSON.parse((await once(peer, "message", { signal: AbortSignal.timeout(2000) }))[0].toString());
		// An incomplete emoji breaks decoding of the entire iPhone directory.
		expect(await read()).toMatchObject({ type: "hello", name });
		host.changed();
		expect(messages).not.toHaveBeenCalled();
		peer.send(JSON.stringify({ type: "watch", enabled: true }));
		expect(await read()).toEqual({ type: "snapshot", sessionId: "main", running: false, messages: [{ role: "user", text: "hello" }] });
		async function send(id: string, options = {}) {
			peer.send(JSON.stringify({ type: "prompt", id, subscription: "sub", phone: "phone", sessionId: "main", text: "go", ...options }));
			const response = await read();
			expect(response).toMatchObject({ id, type: "result", subscription: "sub", phone: "phone" });
			return response.error;
		}
		expect(await send("1", { text: " /shell" })).toBe("invalid");
		expect(await send("2", { sessionId: "other" })).toBe("stale");
		expect(await send("3")).toBeUndefined();
		expect(await send("3")).toBe("stale");
		expect(await send("4")).toBe("busy");
		expect(prompt).toHaveBeenCalledExactlyOnceWith("main", "go");
		expect(await send("5", { type: "stop", sessionId: "stale" })).toBe("stale");
		expect(await send("6", { type: "stop", turnId: "previous" })).toBe("stale");
		expect(await send("7", { type: "stop", turnId: "current" })).toBeUndefined();
		expect(stop).toHaveBeenCalledExactlyOnceWith("main");
		const closed = once(peer, "close", { signal: AbortSignal.timeout(2000) });
		// Another process disabled and re-enabled access under the same account.
		grant = "second";
		peer.send(JSON.stringify({ type: "prompt", id: "8", sessionId: "main", text: "no" }));
		await closed;
		expect(prompt).toHaveBeenCalledTimes(1);
	} finally {
		host.close();
		server.close();
	}
});

it("notifies only for new live approval IDs, even without a phone subscription", async () => {
	const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
	await once(server, "listening");
	const address = server.address();
	if (typeof address === "string" || !address) throw new Error("No local listener");
	let enabled = true;
	const messages = vi.fn(() => []);
	const workspace = "ws_123456abcdef";
	const host = new MobileHost("http://127.0.0.1:" + address.port, () => enabled ? { token: "test", grant: "first" } : undefined, {
		session: () => ({ sessionId: "s", running: true }), messages, prompt: vi.fn(), stop: vi.fn(),
	}, "fixture", {
		contains: id => id === workspace, list: vi.fn(), request: vi.fn(),
	});
	try {
		const accepted = once(server, "connection");
		host.connect();
		const [peer] = await accepted as [WebSocket];
		const read = async () => JSON.parse((await once(peer, "message", { signal: AbortSignal.timeout(2000) }))[0].toString());
		expect(await read()).toMatchObject({ type: "hello", alerts: true });
		const ref = { sessionId: "s", intentId: "request", command: "private" };
		host.pending(workspace, [ref]);
		host.pending("ws_aaaaaaaaaaaa", [ref]);
		peer.send(JSON.stringify({ type: "alerts" }));
		expect(await read()).toEqual({ type: "approval", workspaceId: workspace, sessionId: "s", intentId: "request" });
		host.pending(workspace, [ref]);
		host.pending(workspace, [{ ...ref, intentId: "replacement" }]);
		expect(await read()).toEqual({ type: "approval", workspaceId: workspace, sessionId: "s", intentId: "replacement" });
		host.pending("main", [ref]);
		expect(await read()).toEqual({ type: "approval", sessionId: "s", intentId: "request" });
		const closed = once(peer, "close", { signal: AbortSignal.timeout(2000) });
		enabled = false;
		host.pending("main", [{ ...ref, intentId: "revoked" }]);
		await closed;
		expect(messages).not.toHaveBeenCalled();
	} finally {
		host.close();
		server.close();
	}
});

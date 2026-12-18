/**
 * Inline channel hosting — adapters run inside the gateway process via a
 * ChannelBridge instead of a spawned `pizza channel run` subprocess.
 * Uses a fake adapter + bridge; no sockets, no child processes.
 */

import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChannelSupervisor } from "../packages/gateway/channel-supervisor.js";
import type { ChannelAdapter } from "../packages/channels/types.js";
import type { ChannelBridge, ChannelRuntime } from "../packages/channels/index.js";

const dirs: string[] = [];
const supervisors: ChannelSupervisor[] = [];

function agentDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "pizza-inline-"));
	dirs.push(dir);
	return dir;
}

afterEach(async () => {
	for (const sup of supervisors.splice(0)) await sup.shutdown();
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fakeBridge(): ChannelBridge & { tells: string[]; attached: string[] } {
	const tells: string[] = [];
	const attached: string[] = [];
	let listener: ((event: Record<string, unknown>, ws: string) => void) | undefined;
	return {
		tells,
		attached,
		tell: async (to, message) => {
			tells.push(`${to}:${message}`);
			const messageId = "m_test";
			// Simulate the agent: our prompt lands as USER_MESSAGE, then the
			// turn completes — the same pair ChannelRuntime watches for.
			setTimeout(() => {
				listener?.({ type: "USER_MESSAGE", payload: { content: `<message id="${messageId}">` } }, to);
				// The turn's reply is captured from AGENT_MESSAGE_END text parts —
				// not from a post-hoc get_last_assistant_text rpc.
				listener?.({ type: "AGENT_MESSAGE_END", payload: { content: [{ type: "text", text: "pong" }] } }, to);
				listener?.({ type: "AGENT_TURN_COMPLETED" }, to);
			}, 0);
			return { messageId };
		},
		attach: async (ws) => {
			attached.push(ws);
			return ws;
		},
		detach: async () => {},
		onEvent: (l) => {
			listener = l as never;
			return () => {};
		},
		sendToWorkspace: async () => ({ success: true, data: { text: "pong" } }),
	};
}

function fakeAdapter(starts: number[], stops: number[]): ChannelAdapter {
	return {
		validate: () => null,
		probe: async () => ({ ok: true, message: "ok" }),
		start: async (config, runtime: ChannelRuntime) => {
			starts.push(1);
			// Exercise the bridge end-to-end like a real adapter would.
			const reply = await runtime.deliver(config.workspace, "hello", { kind: "webhook", id: "t" });
			expect(reply).toBe("pong");
			return async () => {
				stops.push(1);
			};
		},
	};
}

function makeSupervisor(dir: string, adapter: ChannelAdapter, bridge?: ChannelBridge): ChannelSupervisor {
	const sup = new ChannelSupervisor(dir, {
		host: () => bridge,
		adapterFor: () => adapter,
	});
	supervisors.push(sup);
	return sup;
}

const config = {
	id: "ch_1",
	type: "webhook" as const,
	name: "wh",
	enabled: true,
	workspace: "/ws",
	webhookUrl: "http://127.0.0.1:3999",
};

async function waitFor(cond: () => boolean, ms = 3000): Promise<void> {
	const deadline = Date.now() + ms;
	while (!cond() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
	if (!cond()) throw new Error("condition not met in time");
}

describe("inline channel hosting", () => {
	it("runs the adapter in-process through the bridge", async () => {
		const dir = agentDir();
		const bridge = fakeBridge();
		const starts: number[] = [];
		const stops: number[] = [];
		const sup = makeSupervisor(dir, fakeAdapter(starts, stops), bridge);
		const saved = sup.save({ ...config, token: "t" });

		await waitFor(() => sup.list()[0]?.status === "connected");
		expect(starts).toEqual([1]);
		expect(bridge.attached).toEqual(["/ws"]);
		expect(bridge.tells).toEqual(["/ws:hello"]);

		sup.setEnabled(saved.id, false);
		await waitFor(() => stops.length === 1);
		expect(sup.list()[0].status).toBe("disconnected");
	});

	it("never posts a stale earlier reply when the turn errors without output", async () => {
		const dir = agentDir();
		// Bridge simulates: a PREVIOUS turn ended with text "old summary" (what
		// get_last_assistant_text would return), and OUR turn 402s before
		// producing any output. The deliver must surface the failure, never
		// the stale text.
		let listener: ((event: Record<string, unknown>, ws: string) => void) | undefined;
		const bridge: ChannelBridge & { tells: string[]; attached: string[] } = {
			tells: [],
			attached: [],
			tell: async (to, message) => {
				bridge.tells.push(`${to}:${message}`);
				const messageId = "m_err";
				setTimeout(() => {
					listener?.({ type: "USER_MESSAGE", payload: { content: `<message id="${messageId}">` } }, to);
					listener?.({
						type: "AGENT_MESSAGE_END",
						payload: { content: [] },
					}, to);
					listener?.({
						type: "AGENT_TURN_COMPLETED",
						payload: { reason: "error", error_message: "402: Insufficient Balance" },
					}, to);
				}, 0);
				return { messageId };
			},
			attach: async (ws) => {
				bridge.attached.push(ws);
				return ws;
			},
			detach: async () => {},
			onEvent: (l) => {
				listener = l as never;
				return () => {};
			},
			// The stale text a post-hoc lookup WOULD have returned — must be ignored.
			sendToWorkspace: async () => ({ success: true, data: { text: "old summary" } }),
		};
		const { ChannelRuntime } = await import("../packages/channels/runtime.js");
		const runtime = new ChannelRuntime({
			agentDir: dir,
			bridge,
			onFatal: () => {},
		});
		await runtime.start();
		const reply = await runtime.deliver("/ws", "hi", { kind: "lark", id: "oc_x" });
		expect(reply).not.toContain("old summary");
		expect(reply).toContain("402");
		expect(reply).toContain("could not answer");
	});

	it("marks a start failure as error and schedules respawn within budget", async () => {
		const dir = agentDir();
		const bridge = fakeBridge();
		let attempts = 0;
		const failing: ChannelAdapter = {
			validate: () => null,
			probe: async () => ({ ok: true, message: "ok" }),
			start: async () => {
				attempts++;
				throw new Error("boom");
			},
		};
		const sup = makeSupervisor(dir, failing, bridge);
		sup.save({ ...config, token: "t" });
		await waitFor(() => attempts >= 1);
		expect(sup.list()[0].status).toBe("error");
		expect(sup.list()[0].lastError).toContain("boom");
	});
});

describe("channel transport health", () => {
	it("shows degraded when the adapter reports its transport down despite the process being alive", async () => {
		const dir = agentDir();
		const bridge = fakeBridge();
		let captured: ChannelRuntime | undefined;
		const adapter: ChannelAdapter = {
			validate: () => null,
			probe: async () => ({ ok: true, message: "ok" }),
			start: async (_config, runtime: ChannelRuntime) => {
				captured = runtime;
				return async () => {};
			},
		};
		const sup = makeSupervisor(dir, adapter, bridge);
		sup.save({ ...config, token: "t" });

		await waitFor(() => sup.list()[0]?.status === "connected");
		// Process alive + transport up → connected.
		captured?.reportTransport(true);
		expect(sup.list()[0].status).toBe("connected");
		expect(sup.list()[0].transportConnected).toBe(true);

		// Process alive + transport flapping → degraded, never "connected".
		captured?.reportTransport(false, "reconnecting");
		const info = sup.list()[0];
		expect(info.status).toBe("degraded");
		expect(info.transportConnected).toBe(false);
		expect(info.transportDetail).toBe("reconnecting");
		expect(info.transportSince).toBeGreaterThan(0);

		// Recovery is reflected too.
		captured?.reportTransport(true);
		expect(sup.list()[0].status).toBe("connected");
	});

	it("resets transport state when the adapter is disabled", async () => {
		const dir = agentDir();
		const bridge = fakeBridge();
		let captured: ChannelRuntime | undefined;
		const adapter: ChannelAdapter = {
			validate: () => null,
			probe: async () => ({ ok: true, message: "ok" }),
			start: async (_config, runtime: ChannelRuntime) => {
				captured = runtime;
				return async () => {};
			},
		};
		const sup = makeSupervisor(dir, adapter, bridge);
		const saved = sup.save({ ...config, token: "t" });
		await waitFor(() => sup.list()[0]?.status === "connected");
		captured?.reportTransport(false, "reconnecting");
		expect(sup.list()[0].status).toBe("degraded");

		sup.setEnabled(saved.id, false);
		const info = sup.list()[0];
		expect(info.status).toBe("disconnected");
		expect(info.transportConnected).toBeUndefined();
	});
});

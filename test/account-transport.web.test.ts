import { afterEach, expect, it, vi } from "vitest";
import { requestAccount, resolveToolCall, setRpcWorkspace } from "../apps/web/src/lib/transport.js";

const bridge = vi.hoisted(() => ({ invoke: vi.fn(), listen: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: bridge.invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: bridge.listen }));

let receive: (event: { payload: unknown }) => void;
bridge.listen.mockImplementation(async (_event, listener) => {
	receive = listener;
	return () => {};
});

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
	setRpcWorkspace(null);
});

it("routes account requests to the local main process even inside an SSH workspace", async () => {
	vi.stubGlobal("window", { __TAURI_INTERNALS__: {} });
	setRpcWorkspace("remote://another-host");
	bridge.invoke.mockImplementation(async (_command, args) => {
		expect(args.targetMain).toBe(true);
		expect(args.command.type).toBe("account");
		receive({ payload: { id: args.command.id, success: true, _cwd: "/local/.pizza/main", data: { user: null } } });
		return args.command.id;
	});
	await expect(requestAccount({ op: "login" })).resolves.toEqual({ user: null });
});

it("distinguishes an already handled approval from a failed or timed out delivery", async () => {
	vi.stubGlobal("window", { __TAURI_INTERNALS__: {} });
	vi.useFakeTimers();
	bridge.invoke.mockImplementation(async (_command, { command }) => {
		const error = command.intentEventId === "old" ? "Approval is no longer pending" : "disconnected";
		if (command.intentEventId !== "timeout") receive({ payload: { id: command.id, success: false, error } });
		return command.id;
	});
	await expect(resolveToolCall("old", true)).resolves.toBe("stale");
	await expect(resolveToolCall("failed", false)).rejects.toThrow("disconnected");
	const timeout = expect(resolveToolCall("timeout", true)).rejects.toThrow("timed out");
	await vi.advanceTimersByTimeAsync(5001);
	await timeout;
});

it("does not let a late browser reply confirm a newer approval with a different ID", async () => {
	let stream: { onmessage: (event: { data: string }) => void };
	vi.stubGlobal("EventSource", class {
		onmessage!: (event: { data: string }) => void;
		constructor() { stream = this; }
	});
	vi.stubGlobal("fetch", vi.fn(async (_url, init) => {
		const { id, type: command, intentEventId } = JSON.parse(init.body);
		if (intentEventId === "failed") throw new Error("disconnected");
		stream.onmessage({ data: JSON.stringify({ type: "response", id: "old", command, success: true }) });
		stream.onmessage({ data: JSON.stringify({ type: "response", command, success: true }) });
		const success = intentEventId === "accepted";
		stream.onmessage({ data: JSON.stringify({ type: "response", id, command, success, error: success ? undefined : "offline" }) });
		return Response.json({ ok: true });
	}));
	await expect(resolveToolCall("failed", false)).rejects.toThrow("disconnected");
	await expect(resolveToolCall("new", true)).rejects.toThrow("offline");
	await expect(resolveToolCall("accepted", false)).resolves.toBe("rejected");
	await expect(resolveToolCall("accepted", true)).resolves.toBe("approved");
});

it("receives the private HTTP reply directly without a browser event subscription", async () => {
	const fetch = vi.fn().mockResolvedValue(Response.json({ success: false, error: "authorization" }));
	vi.stubGlobal("fetch", fetch);
	await expect(requestAccount({ op: "login" })).rejects.toThrow("authorization");
	expect(fetch).toHaveBeenCalledWith("/rpc/command", expect.objectContaining({ method: "POST" }));
});

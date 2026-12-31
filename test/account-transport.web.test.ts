import { afterEach, expect, it, vi } from "vitest";
import { requestAccount, setRpcWorkspace } from "../apps/web/src/lib/transport.js";

const bridge = vi.hoisted(() => ({ invoke: vi.fn(), listen: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: bridge.invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: bridge.listen }));

afterEach(() => {
	vi.unstubAllGlobals();
	setRpcWorkspace(null);
});

it("routes account requests to the local main process even inside an SSH workspace", async () => {
	vi.stubGlobal("window", { __TAURI_INTERNALS__: {} });
	setRpcWorkspace("remote://another-host");
	let receive: (event: { payload: unknown }) => void;
	bridge.listen.mockImplementation(async (_event, listener) => {
		receive = listener;
		return () => {};
	});
	bridge.invoke.mockImplementation(async (_command, args) => {
		expect(args.targetMain).toBe(true);
		expect(args.command.type).toBe("account");
		receive({ payload: { id: args.command.id, success: true, _cwd: "/local/.pizza/main", data: { user: null } } });
		return args.command.id;
	});
	await expect(requestAccount({ op: "login" })).resolves.toEqual({ user: null });
});

it("receives the private HTTP reply directly without a browser event subscription", async () => {
	const fetch = vi.fn().mockResolvedValue(Response.json({ success: false, error: "authorization" }));
	vi.stubGlobal("fetch", fetch);
	await expect(requestAccount({ op: "login" })).rejects.toThrow("authorization");
	expect(fetch).toHaveBeenCalledWith("/rpc/command", expect.objectContaining({ method: "POST" }));
});

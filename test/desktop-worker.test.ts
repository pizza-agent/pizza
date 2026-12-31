import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startDesktopWorker, stopDesktopWorker, type DesktopWorkerHandle } from "../src/modes/desktop-worker-mode.js";
import { runDesktopViaWorker } from "../src/builtin-extensions/agent-desktop/worker.js";
import { isPipePath, workerSocketPath, workerTokenPath } from "../src/builtin-extensions/agent-desktop/worker-paths.js";
import * as exec from "../src/core/exec/exec.js";

function rawRequest(path: string, payload: Record<string, unknown>): Promise<{ code: number; stdout: string; stderr: string }> {
	return new Promise((resolvePromise, rejectPromise) => {
		const socket = connect(path);
		let buffer = Buffer.alloc(0);
		socket.on("error", rejectPromise);
		socket.on("data", (chunk) => {
			buffer = Buffer.concat([buffer, chunk]);
			const newline = buffer.indexOf(10);
			if (newline < 0) return;
			socket.destroy();
			resolvePromise(JSON.parse(buffer.subarray(0, newline).toString("utf8")));
		});
		socket.on("connect", () => socket.write(`${JSON.stringify(payload)}\n`));
	});
}

describe.sequential("desktop worker", () => {
	let dir: string;
	let socketPath: string;
	let handle: DesktopWorkerHandle | null;
	let previousSocketEnv: string | undefined;

	beforeAll(async () => {
		dir = mkdtempSync(join(tmpdir(), "pizza-desktop-worker-"));
		// Windows cannot bind AF_UNIX sockets to file paths (listen EACCES);
		// the production fallback is a named pipe, which is what CI exercises.
		socketPath =
			process.platform === "win32"
				? `\\\\.\\pipe\\pizza-test-worker-${process.pid}-${Math.random().toString(36).slice(2)}`
				: join(dir, "worker.sock");
		previousSocketEnv = process.env.PIZZA_DESKTOP_WORKER_SOCKET;
		process.env.PIZZA_DESKTOP_WORKER_SOCKET = socketPath;
		handle = await startDesktopWorker(socketPath);
	}, 30_000);

	afterAll(async () => {
		await handle?.close();
		if (previousSocketEnv === undefined) delete process.env.PIZZA_DESKTOP_WORKER_SOCKET;
		else process.env.PIZZA_DESKTOP_WORKER_SOCKET = previousSocketEnv;
		rmSync(dir, { recursive: true, force: true });
	});

	it("starts on the socket and locks it down", () => {
		expect(handle).not.toBeNull();
		if (!isPipePath(socketPath)) {
			const socketMode = statSync(socketPath).mode & 0o777;
			expect(socketMode).toBe(0o600);
		}
		const tokenPath = workerTokenPath(socketPath);
		// Token file modes are a unix hardening property; Windows ACLs differ.
		if (process.platform !== "win32") {
			const tokenMode = statSync(tokenPath).mode & 0o777;
			expect(tokenMode).toBe(0o600);
		}
		expect(readFileSync(tokenPath, "utf8").trim()).toBe(handle!.token);
	});

	it("rejects requests without a token", async () => {
		const response = await rawRequest(socketPath, { id: 1, args: ["version"] });
		expect(response.stderr).toContain("unauthorized");
	});

	it("rejects requests with a wrong token", async () => {
		const response = await rawRequest(socketPath, { id: 1, args: ["version"], token: "wrong" });
		expect(response.stderr).toContain("unauthorized");
	});

	it("handles authenticated session invalidation inside the worker", async () => {
		const result = await runDesktopViaWorker(["invalidate", "--session", "fixture"], { cwd: dir });
		expect(result?.code).toBe(0);
		expect(JSON.parse(result!.stdout)).toMatchObject({ command: "invalidate", ok: true });
	});

	it("does not offer a CLI retry when the worker disconnects after receiving a click", async () => {
		const path = socketPath + ".lost";
		const calls: string[] = [];
		const server = createServer((socket) => {
			socket.once("data", (data) => {
				calls.push(JSON.parse(data.toString("utf8")).args[0]);
				socket.end();
			});
		});
		await new Promise<void>((resolve, reject) => server.once("error", reject).listen(path, resolve));
		process.env.PIZZA_DESKTOP_WORKER_SOCKET = path;
		try {
			const result = await runDesktopViaWorker(["click", "@s1:e1"], { cwd: dir, timeout: 1000 });
			expect(result?.code).toBe(1);
			expect(result?.stderr).toContain("unknown");
			expect(await runDesktopViaWorker(["snapshot"], { cwd: dir, timeout: 1000 })).toBeNull();
			const aborted = await runDesktopViaWorker(["click", "@s1:e2"], { cwd: dir, signal: AbortSignal.abort(), timeout: 1000 });
			expect(aborted?.code).toBe(1);
			expect(calls).toEqual(["click", "snapshot"]);
		} finally {
			process.env.PIZZA_DESKTOP_WORKER_SOCKET = socketPath;
			await new Promise<void>((resolve) => server.close(() => resolve()));
		}
	});

	it("serves authorized requests through the CLI fallback", async () => {
		const response = await rawRequest(socketPath, { id: 1, args: ["version"], token: handle!.token, cwd: dir });
		expect(response.code).toBe(0);
		const envelope = JSON.parse(response.stdout);
		expect(envelope.command).toBe("version");
	}, 30_000);

	it("client roundtrip reads the token file and returns results", async () => {
		const result = await runDesktopViaWorker(["version"], { cwd: dir, timeout: 20_000 });
		expect(result).not.toBeNull();
		expect(result!.code).toBe(0);
		expect(JSON.parse(result!.stdout).command).toBe("version");
	}, 30_000);

	it("a second worker on the same path exits as duplicate", async () => {
		const duplicate = await startDesktopWorker(socketPath);
		expect(duplicate).toBeNull();
	}, 30_000);
});

describe.sequential("desktop worker upgrades", () => {
	let worker: DesktopWorkerHandle | null;
	const dir = mkdtempSync(join(tmpdir(), "px-up-"));
	const path = process.platform === "win32"
		? `\\\\.\\pipe\\pizza-upgrade-${process.pid}-${Date.now()}`
		: join(dir, "w.sock");

	afterAll(async () => {
		await worker?.close();
		rmSync(dir, { recursive: true, force: true });
	});

	it("isolates releases, app directories and Windows token files", () => {
		vi.stubEnv("PIZZA_DESKTOP_WORKER_SOCKET", "");
		vi.stubEnv("PIZZA_DESKTOP_WORKER_TOKEN", "");
		try {
			const current = workerSocketPath(dir, "1.0.0", "a");
			expect(workerSocketPath(dir, "1.0.1", "a")).not.toBe(current);
			expect(workerSocketPath(dir, "1.0.0", "b")).not.toBe(current);
			expect(workerTokenPath("\\\\.\\pipe\\one")).not.toBe(workerTokenPath("\\\\.\\pipe\\two"));
		} finally { vi.unstubAllEnvs(); }
	});

	it("rejects an unauthenticated stop and refuses to interrupt a command", async () => {
		worker = await startDesktopWorker(path);
		const file = workerTokenPath(path);
		writeFileSync(file, "wrong");
		await expect(stopDesktopWorker(path)).rejects.toThrow("busy or could not be stopped");
		writeFileSync(file, worker!.token);
		const pending = Promise.withResolvers<Awaited<ReturnType<typeof exec.execCommand>>>();
		const mock = vi.spyOn(exec, "execCommand").mockReturnValueOnce(pending.promise);
		const request = rawRequest(path, { id: 1, args: ["version"], token: worker!.token, cwd: dir });
		try {
			await vi.waitFor(() => expect(mock).toHaveBeenCalledOnce());
			await expect(stopDesktopWorker(path)).rejects.toThrow("busy or could not be stopped");
		} finally {
			mock.mockRestore();
			pending.resolve({ code: 0, stdout: "done", stderr: "", killed: false });
		}
		expect(await request).toMatchObject({ code: 0, stdout: "done" });
	});

	it("stops the old worker, tolerates a missing worker, and starts a new owner", async () => {
		await worker?.close();
		worker = await startDesktopWorker(path);
		const old = worker!.token;
		await stopDesktopWorker(path);
		await worker?.close();
		expect(existsSync(workerTokenPath(path))).toBe(false);
		if (!isPipePath(path)) expect(existsSync(path)).toBe(false);
		await stopDesktopWorker(path);
		worker = await startDesktopWorker(path, 100);
		expect(worker).not.toBeNull();
		expect(worker!.token).not.toBe(old);
		await vi.waitFor(() => expect(existsSync(workerTokenPath(path))).toBe(false), { timeout: 3000 });
	});
});

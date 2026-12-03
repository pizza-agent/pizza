import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startDesktopWorker, type DesktopWorkerHandle } from "../src/modes/desktop-worker-mode.js";
import { runDesktopViaWorker } from "../src/builtin-extensions/agent-desktop/worker.js";
import { isPipePath, workerTokenPath } from "../src/builtin-extensions/agent-desktop/worker-paths.js";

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

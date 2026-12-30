/**
 * `pizza --mode desktop-worker` — the Pizza-owned desktop automation process.
 *
 * Hosts the agent-desktop C ABI in-process (libagent_desktop_ffi) and serves
 * run requests over a unix socket. Commands the FFI does not cover are spawned
 * through the bundled agent-desktop CLI, so the worker is a drop-in execution
 * backend for runner.ts: {args, stdin} in, {code, stdout, stderr} out.
 *
 * Isolation is the point of the process boundary: a crash inside vendor Rust
 * code takes down the worker, never an agent. The runner respawns it lazily.
 */

import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { connect, createServer, type Server, type Socket } from "node:net";
import { execCommand } from "../core/exec/exec.js";
import { loadDesktopFfi, type FfiAdapter } from "../builtin-extensions/agent-desktop/ffi.js";
import { dispatchViaFfi } from "../builtin-extensions/agent-desktop/ffi-dispatch.js";
import { DesktopObservationCache } from "../builtin-extensions/agent-desktop/observation-cache.js";
import { resolveAgentDesktop } from "../builtin-extensions/agent-desktop/resolve-binary.js";
import { isPipePath, workerSocketPath, workerTokenPath } from "../builtin-extensions/agent-desktop/worker-paths.js";

interface WorkerRequest {
	id: number;
	args: string[];
	stdin?: string;
	timeout?: number;
	/** Workspace cwd for the CLI fallback; the worker's own cwd is meaningless. */
	cwd?: string;
	/** Shared secret read from the 0600 token file next to the socket. */
	token?: string;
	/** Optional maximum observation cache age in ms (0 forces a live capture). */
	cacheMaxAgeMs?: number;
}

interface WorkerResponse {
	id: number;
	code: number;
	stdout: string;
	stderr: string;
	cached?: boolean;
	captureMs?: number;
}

export function desktopWorkerSocketPath(agentDir = join(homedir(), ".pizza")): string {
	return workerSocketPath(agentDir);
}

export interface DesktopWorkerHandle {
	socketPath: string;
	token: string;
	ffiLoaded: boolean;
	close(): Promise<void>;
}

/**
 * Start the worker server on a socket path. Returns null when a live worker
 * already owns the path. Exported separately from the --mode entry so tests
 * can run the server in-process.
 */
export async function startDesktopWorker(socketPath: string): Promise<DesktopWorkerHandle | null> {
	const workerToken = randomUUID();
	// The macOS clipboard/keyboard helper path travels in the resolved spawn
	// env for CLI calls; FFI needs it in this process's environment instead.
	// Resolved once — the binary location does not change over a worker's life.
	const resolved = await resolveAgentDesktop();
	if (resolved?.env) Object.assign(process.env, resolved.env);
	const ffi: FfiAdapter | undefined = await loadDesktopFfi();
	const cacheEnabled = process.env.PIZZA_DESKTOP_OBSERVE_CACHE !== "off";
	const observationCache = cacheEnabled
		? new DesktopObservationCache({
				// Background warm polling (4 FPS, auto-idle) runs only when FFI is
				// loaded in-process (zero subprocess spawns) or explicitly opted in.
				enableWarmPolling: ffi !== undefined || process.env.PIZZA_DESKTOP_WARM_POLL === "1",
			})
		: undefined;

	async function executeRaw(request: WorkerRequest): Promise<{ code: number; stdout: string; stderr: string }> {
		const { args, stdin, timeout } = request;
		if (ffi) {
			const ffiResult = dispatchViaFfi(ffi, args, stdin);
			if (ffiResult) return ffiResult;
		}
		if (!resolved) {
			return {
				code: 127,
				stdout: "",
				stderr: "agent-desktop is not in this Pizza install and was not found on PATH.",
			};
		}
		try {
			const result = await execCommand(resolved.command, [...resolved.argsPrefix, ...args], request.cwd ?? process.cwd(), {
				timeout,
				input: stdin,
				env: resolved.env,
			});
			return { code: result.code, stdout: result.stdout, stderr: result.stderr };
		} catch (error) {
			return { code: 127, stdout: "", stderr: error instanceof Error ? error.message : String(error) };
		}
	}

	async function handle(request: WorkerRequest): Promise<WorkerResponse> {
		const { id, args } = request;
		if (request.token !== workerToken) {
			return { id, code: 1, stdout: "", stderr: "desktop-worker: unauthorized" };
		}
		if (args[0] === "invalidate") {
			if (args[1] !== "--session" || !args[2]) return { id, code: 1, stdout: "", stderr: "Missing session" };
			observationCache?.invalidate(args[2]);
			return { id, code: 0, stdout: JSON.stringify({ ok: true, command: "invalidate" }), stderr: "" };
		}
		if (observationCache) {
			const result = await observationCache.execute(args, () => executeRaw(request), {
				cacheMaxAgeMs: request.cacheMaxAgeMs,
			});
			return {
				id,
				code: result.code,
				stdout: result.stdout,
				stderr: result.stderr,
				cached: result.cached,
				captureMs: result.captureMs,
			};
		}
		const result = await executeRaw(request);
		return { id, ...result };
	}

	const pending = new Map<Socket, Buffer>();
	const server: Server = createServer((socket) => {
		pending.set(socket, Buffer.alloc(0));
		socket.on("data", (chunk) => {
			const buffer = Buffer.concat([pending.get(socket)!, chunk]);
			let offset = 0;
			while (true) {
				const newline = buffer.indexOf(10, offset);
				if (newline < 0) break;
				const line = buffer.subarray(offset, newline).toString("utf8").trim();
				offset = newline + 1;
				if (!line) continue;
				void (async () => {
					let response: WorkerResponse;
					try {
						const request = JSON.parse(line) as WorkerRequest;
						response = await handle(request);
					} catch (error) {
						response = {
							id: -1,
							code: 1,
							stdout: "",
							stderr: `desktop-worker: bad request: ${error instanceof Error ? error.message : String(error)}`,
						};
					}
					socket.write(`${JSON.stringify(response)}\n`);
				})();
			}
			pending.set(socket, buffer.subarray(offset));
		});
		socket.on("close", () => pending.delete(socket));
		socket.on("error", () => pending.delete(socket));
	});

	// A live worker may already own this path — a second instance must not
	// unlink it and strand the incumbent. Probe unconditionally: on Windows the
	// path is a named pipe, for which existsSync is never true.
	const alive = await new Promise<boolean>((resolvePromise) => {
		const probe = connect(socketPath);
		probe.once("connect", () => {
			probe.destroy();
			resolvePromise(true);
		});
		probe.once("error", () => resolvePromise(false));
	});
	if (alive) {
		return null;
	}
	if (!isPipePath(socketPath) && existsSync(socketPath)) {
		unlinkSync(socketPath);
	}
	await new Promise<void>((resolvePromise, rejectPromise) => {
		server.once("error", rejectPromise);
		server.listen(socketPath, () => resolvePromise());
	});
	// Lock the socket down: it is a capability for driving the desktop through
	// this machine's accessibility grant. 0600 keeps other local users out;
	// the token file (also 0600) makes connecting alone insufficient.
	if (!isPipePath(socketPath)) {
		try {
			chmodSync(socketPath, 0o600);
		} catch {
			// best effort on platforms that ignore socket modes
		}
	}
	const tokenPath = workerTokenPath(socketPath);
	// The parent dir may not exist yet (a pipe token lives in the agent dir,
	// which first-run Windows machines have never created).
	mkdirSync(dirname(tokenPath), { recursive: true });
	writeFileSync(tokenPath, `${workerToken}\n`, { mode: 0o600 });

	return {
		socketPath,
		token: workerToken,
		ffiLoaded: ffi !== undefined,
		close: () =>
			new Promise<void>((resolveClose) => {
				observationCache?.dispose();
				server.close(() => resolveClose());
				(server as Server & { closeAllConnections?: () => void }).closeAllConnections?.();
				for (const path of [socketPath, workerTokenPath(socketPath)]) {
					if (isPipePath(path)) continue;
					try {
						unlinkSync(path);
					} catch {
						// already gone
					}
				}
			}),
	};
}

export async function runDesktopWorkerMode(agentDir: string): Promise<void> {
	const socketPath = desktopWorkerSocketPath(agentDir);
	const handle = await startDesktopWorker(socketPath);
	if (!handle) {
		process.stderr.write(`desktop-worker: another worker owns ${socketPath}; exiting duplicate.\n`);
		return;
	}
	process.stderr.write(
		`desktop-worker: listening on ${socketPath} (ffi: ${handle.ffiLoaded ? "loaded" : "unavailable — CLI fallback"})\n`,
	);
	const shutdown = () => {
		void handle.close().finally(() => process.exit(0));
	};
	process.on("SIGINT", shutdown);
	process.on("SIGTERM", shutdown);
}

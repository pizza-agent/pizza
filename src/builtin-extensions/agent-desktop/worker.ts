/**
 * Client side of the desktop worker. The runner calls {@link runDesktopViaWorker}
 * first; a null result means the worker could not be reached or started, and
 * the caller falls back to spawning the agent-desktop CLI directly.
 */

import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { connect } from "node:net";
import { fileURLToPath } from "node:url";
import { resolveCliSpawn } from "../../../packages/rpc/cli-spawn.js";
import { getAgentDir } from "../../config.js";
import { isMutating } from "./policy.js";
import type { DesktopRunOptions, DesktopRunResult } from "./runner.js";
import { workerSocketPath, workerTokenPath } from "./worker-paths.js";

const REQUEST_TIMEOUT_MS = 120_000;
const SPAWN_WAIT_MS = 2_500;
const RESPAWN_COOLDOWN_MS = 10_000;

let lastSpawnAt = 0;

function socketPath(): string {
	return workerSocketPath(getAgentDir());
}

function probe(path: string): Promise<boolean> {
	return new Promise((resolvePromise) => {
		const socket = connect(path);
		socket.once("connect", () => {
			socket.destroy();
			resolvePromise(true);
		});
		socket.once("error", () => resolvePromise(false));
	});
}

function resolveWorkerEntry(): { cliPath: string; binary: boolean } | undefined {
	const resolved = resolveCliSpawn();
	if (resolved.binary) return resolved;
	// Only re-use argv1 when it is actually Pizza's CLI entry point; under test
	// runners (vitest) or ad-hoc scripts, fall back to dist/src/cli.js next to
	// this package so we never respawn the test runner as a desktop worker.
	if (/(?:^|[\\/])(cli|pizza)(\.[cm]?[jt]s)?$/i.test(resolved.cliPath) && existsSync(resolved.cliPath)) {
		return resolved;
	}
	const here = dirname(fileURLToPath(import.meta.url));
	for (const rel of ["../../cli.js", "../../../../dist/src/cli.js"]) {
		const candidate = join(here, rel);
		if (existsSync(candidate)) return { cliPath: candidate, binary: false };
	}
	return undefined;
}

/** Spawn `pizza --mode desktop-worker` detached, reusing the CLI spawn rules
 * the gateway daemon uses. Prefers Bun for the script form so the FFI path is
 * available in dev too; falls back to node (worker then CLI-fallbacks). */
function spawnWorker(path: string): { exited: () => boolean } | undefined {
	const entry = resolveWorkerEntry();
	if (!entry) return undefined;
	const { cliPath, binary } = entry;
	const logDir = getAgentDir();
	const logPath = join(logDir, "desktop-worker.log");
	let stdio: "ignore" | ["ignore", number, number] = "ignore";
	try {
		mkdirSync(logDir, { recursive: true });
		const fd = openSync(logPath, "a");
		stdio = ["ignore", fd, fd];
	} catch {
		// keep silent stdio
	}
	const env = { ...process.env, PIZZA_DESKTOP_WORKER_SOCKET: path };
	// Under Bun (dev via `bun dist/src/cli.js` or the compiled binary) the
	// worker inherits an FFI-capable runtime. Under node it still works — the
	// worker just CLI-fallbacks for every command.
	const isBun = "bun" in (process.versions as Record<string, string>);
	// Under node the worker cannot load bun:ffi, so prefer a bun binary when
	// one is installed; otherwise the worker still works but CLI-fallbacks
	// every command. PIZZA_DESKTOP_WORKER_BUN overrides the lookup.
	const command = binary ? cliPath : isBun ? process.execPath : findBun() ?? "node";
	const args = binary ? ["--mode", "desktop-worker"] : [cliPath, "--mode", "desktop-worker"];
	let didExit = false;
	let child;
	try {
		child = spawn(command, args, { detached: true, stdio, env });
	} finally {
		if (stdio !== "ignore") closeSync(stdio[1]);
	}
	// An unhandled 'error' event on a ChildProcess throws — a spawn failure
	// (missing binary, EACCES) must never take down the agent.
	child.on("error", () => {
		didExit = true;
	});
	child.on("exit", () => {
		didExit = true;
	});
	child.unref();
	return { exited: () => didExit };
}

function findBun(): string | undefined {
	if (process.env.PIZZA_DESKTOP_WORKER_BUN) return process.env.PIZZA_DESKTOP_WORKER_BUN;
	const exe = process.platform === "win32" ? "bun.exe" : "bun";
	for (const dir of (process.env.PATH ?? "").split(delimiter)) {
		if (!dir) continue;
		const candidate = join(dir, exe);
		if (existsSync(candidate)) return candidate;
	}
	return undefined;
}

async function ensureWorker(path: string): Promise<boolean> {
	if (await probe(path)) return true;
	// If a recent spawn already failed within the cooldown window, fail fast
	// (0ms) to the CLI fallback instead of burning SPAWN_WAIT_MS on every call.
	const now = Date.now();
	if (lastSpawnAt !== 0 && now - lastSpawnAt <= RESPAWN_COOLDOWN_MS) {
		return false;
	}
	lastSpawnAt = now;
	let spawned: { exited: () => boolean } | undefined;
	try {
		spawned = spawnWorker(path);
	} catch {
		return false;
	}
	if (!spawned) return false;
	const deadline = Date.now() + SPAWN_WAIT_MS;
	let interval = 50;
	while (Date.now() < deadline) {
		if (await probe(path)) return true;
		if (spawned.exited()) return false;
		await new Promise((resolvePromise) => setTimeout(resolvePromise, interval));
		interval = Math.min(interval + 25, 150);
	}
	return false;
}

function readWorkerToken(path: string): string | undefined {
	try {
		return readFileSync(workerTokenPath(path), "utf8").trim() || undefined;
	} catch {
		// Worker started before token auth or still writing; the request goes
		// without one and an unauthorized reply falls back to the CLI.
		return undefined;
	}
}

/** Null permits a direct CLI fallback. Never replay an unacknowledged mutation. */
export async function runDesktopViaWorker(
	args: string[],
	options: DesktopRunOptions,
): Promise<DesktopRunResult | null> {
	const cancelled = { code: 1, stdout: "", stderr: "Desktop command cancelled." };
	if (options.signal?.aborted) return cancelled;
	if (process.env.PIZZA_DESKTOP_WORKER === "off") return null;
	const path = socketPath();
	const ready = await ensureWorker(path);
	if (options.signal?.aborted) return cancelled;
	if (!ready) return null;
	const token = readWorkerToken(path);

	return new Promise((resolvePromise) => {
		const socket = connect(path);
		let buffer = Buffer.alloc(0);
		let sent = false;
		let settled = false;
		const mutates = isMutating(args[0] ?? "") || args[0] === "session";

		const finish = (result: DesktopRunResult | null) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			options.signal?.removeEventListener("abort", onLost);
			socket.destroy();
			resolvePromise(result);
		};
		const onLost = () => {
			if (sent && mutates) {
				finish({ code: 1, stdout: "", stderr: "Desktop action outcome unknown. Inspect a fresh snapshot before retrying." });
			} else {
				finish(options.signal?.aborted ? cancelled : null);
			}
		};
		const timer = setTimeout(onLost, options.timeout ?? REQUEST_TIMEOUT_MS);
		options.signal?.addEventListener("abort", onLost, { once: true });

		socket.once("error", onLost);
		socket.once("close", onLost);
		socket.on("data", (chunk) => {
			buffer = Buffer.concat([buffer, chunk]);
			const newline = buffer.indexOf(10);
			if (newline < 0) return;
			try {
				const response = JSON.parse(buffer.subarray(0, newline).toString("utf8"));
				// An unauthorized worker is a broken worker: fall back to the CLI
				// rather than surfacing a confusing error to the model.
				if (response.stderr === "desktop-worker: unauthorized") {
					finish(null);
					return;
				}
				finish({ code: response.code ?? 1, stdout: response.stdout ?? "", stderr: response.stderr ?? "" });
			} catch {
				onLost();
			}
		});
		socket.on("connect", () => {
			if (settled || options.signal?.aborted) return onLost();
			sent = true;
			socket.write(
				`${JSON.stringify({
					id: Date.now(),
					args,
					stdin: options.input,
					timeout: options.timeout,
					cwd: options.cwd,
					token,
					...(options.cacheMaxAgeMs !== undefined ? { cacheMaxAgeMs: options.cacheMaxAgeMs } : {}),
				})}
`,
			);
		});
	});
}

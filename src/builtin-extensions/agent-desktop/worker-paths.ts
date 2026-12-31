/**
 * Platform IPC paths for the desktop worker, shared by the client
 * (worker.ts) and the server (desktop-worker-mode.ts) so both sides always
 * agree. Windows cannot bind AF_UNIX sockets to file paths (listen EACCES),
 * so it uses a per-user named pipe; the token file then lives in the agent
 * dir because a pipe path is not a filesystem location.
 */

import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { getPackageDir, VERSION } from "../../config.js";

export function isPipePath(path: string): boolean {
	return path.startsWith("\\\\.\\pipe\\");
}

function key(value: string): string {
	return createHash("sha256").update(value).digest("hex").slice(0, 12);
}

// Separate releases, development checkouts and independently installed CLIs.
// A new app must never reuse a pre-upgrade worker or its cached native library.
export function workerSocketPath(agentDir = join(homedir(), ".pizza"), version = VERSION, root = getPackageDir()): string {
	if (process.env.PIZZA_DESKTOP_WORKER_SOCKET) return process.env.PIZZA_DESKTOP_WORKER_SOCKET;
	const scope = key(JSON.stringify([agentDir, root, version]));
	if (process.platform === "win32") {
		return `\\\\.\\pipe\\pizza-desktop-worker-${scope}`;
	}
	return join(agentDir, `desktop-${scope}.sock`);
}

export function workerTokenPath(socketPath: string): string {
	if (process.env.PIZZA_DESKTOP_WORKER_TOKEN) return process.env.PIZZA_DESKTOP_WORKER_TOKEN;
	if (isPipePath(socketPath)) return join(homedir(), ".pizza", `desktop-${key(socketPath)}.token`);
	return `${socketPath}.token`;
}

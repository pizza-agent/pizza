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

export function isPipePath(path: string): boolean {
	return path.startsWith("\\\\.\\pipe\\");
}

function userKey(): string {
	return createHash("sha256").update(homedir()).digest("hex").slice(0, 8);
}

export function workerSocketPath(agentDir?: string): string {
	if (process.env.PIZZA_DESKTOP_WORKER_SOCKET) return process.env.PIZZA_DESKTOP_WORKER_SOCKET;
	if (process.platform === "win32") {
		return `\\\\.\\pipe\\pizza-desktop-worker-${userKey()}`;
	}
	return join(agentDir ?? join(homedir(), ".pizza"), "desktop-worker.sock");
}

export function workerTokenPath(socketPath: string): string {
	if (process.env.PIZZA_DESKTOP_WORKER_TOKEN) return process.env.PIZZA_DESKTOP_WORKER_TOKEN;
	if (isPipePath(socketPath)) return join(homedir(), ".pizza", "desktop-worker.token");
	return `${socketPath}.token`;
}

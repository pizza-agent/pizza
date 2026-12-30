/**
 * Process boundary for the agent-desktop CLI.
 *
 * Tests replace the runner. Production spawns `agent-desktop` once per
 * command and reads the single JSON envelope on stdout.
 */

import { execCommand, type ExecResult } from "../../core/exec/exec.js";
import { resolveAgentDesktop } from "./resolve-binary.js";
import { runDesktopViaWorker } from "./worker.js";

export interface DesktopRunOptions {
	cwd: string;
	input?: string;
	signal?: AbortSignal;
	timeout?: number;
	/**
	 * Optional maximum age (in ms) for serving a cached observation snapshot
	 * from the desktop worker. `0` forces a live read; omitted lets the worker
	 * decide. Ignored by direct CLI fallback and test runners.
	 */
	cacheMaxAgeMs?: number;
}

export interface DesktopRunResult {
	code: number;
	stdout: string;
	stderr: string;
}

export type DesktopRunner = (args: string[], options: DesktopRunOptions) => Promise<DesktopRunResult>;

async function defaultRunner(args: string[], options: DesktopRunOptions): Promise<DesktopRunResult> {
	// Preferred path: the pizza-owned desktop worker (FFI in-process, CLI
	// passthrough for the rest). Null means the worker is unreachable and we
	// run the command through a direct CLI spawn instead.
	const viaWorker = await runDesktopViaWorker(args, options);
	if (viaWorker) return viaWorker;
	// Pizza owns cache invalidation. The vendor CLI has no worker cache.
	if (args[0] === "invalidate") return { code: 0, stdout: "", stderr: "" };
	const resolved = await resolveAgentDesktop();
	if (options.signal?.aborted) return { code: 1, stdout: "", stderr: "Desktop command cancelled." };
	if (!resolved) {
		return {
			code: 127,
			stdout: "",
			stderr: "agent-desktop is not in this Pizza install and was not found on PATH.",
		};
	}
	let result: ExecResult;
	try {
		result = await execCommand(resolved.command, [...resolved.argsPrefix, ...args], options.cwd, {
			timeout: options.timeout,
			signal: options.signal,
			input: options.input,
			env: resolved.env,
		});
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return { code: 127, stdout: "", stderr: message };
	}
	return { code: result.code, stdout: result.stdout, stderr: result.stderr };
}

let runner: DesktopRunner = defaultRunner;

export function setDesktopRunnerForTests(next?: DesktopRunner): void {
	runner = next ?? defaultRunner;
}

export function runAgentDesktop(args: string[], options: DesktopRunOptions): Promise<DesktopRunResult> {
	return runner(args, options);
}

export interface DesktopEnvelope {
	ok?: boolean;
	command?: string;
	data?: Record<string, unknown> & { snapshot_id?: string; app?: string; tree?: unknown; matches?: unknown };
	error?: { code?: string; message?: string; suggestion?: string; details?: { kind?: string } };
}

export function parseEnvelope(stdout: string): DesktopEnvelope | undefined {
	const line = stdout
		.split("\n")
		.map((item) => item.trim())
		.filter((item) => item.startsWith("{"))
		.at(-1);
	if (!line) return undefined;
	try {
		return JSON.parse(line) as DesktopEnvelope;
	} catch {
		return undefined;
	}
}

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import stripAnsi from "strip-ansi";
import {
	watchActionError,
	watchFieldError,
	type WatchAction,
	type WatchProbeResult,
	type WatchSource,
	type WatchSpec,
} from "../../../packages/protocol/radar.js";
import { waitForChildProcess } from "../../utils/child-process.js";
import {
	getShellConfig,
	getShellEnv,
	killProcessTree,
	trackDetachedChildPid,
	untrackDetachedChildPid,
} from "../../utils/shell.js";

const MAX_OUTPUT_BYTES = 512 * 1024;
const MAX_SNIPPET_CHARS = 400;
const MAX_SUMMARY_CHARS = 160;
const MAX_HTTP_BODY_BYTES = 64 * 1024;

export function sanitizeText(raw: string, maxChars = MAX_SNIPPET_CHARS): string {
	const cleaned = stripAnsi(raw)
		.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, "")
		.trim();
	if (cleaned.length <= maxChars) return cleaned;
	return cleaned.slice(0, maxChars - 1) + "…";
}

function firstLine(raw: string): string {
	const line = sanitizeText(raw, MAX_SUMMARY_CHARS).split(/\r?\n/).find(l => l.trim().length > 0) ?? "";
	return line.trim();
}

function sha256(value: string): string {
	return createHash("sha256").update(value).digest("hex").slice(0, 24);
}

export function normalizeAction(action?: WatchAction): WatchAction {
	if (!action || action.kind === "notify") return { kind: "notify" };
	if (watchActionError(action)) throw new Error("Invalid watch action");
	return {
		kind: "agent",
		prompt: action.prompt.trim(),
		sessionTarget: action.sessionTarget.kind === "pinned"
			? {
				kind: "pinned",
				sessionId: action.sessionTarget.sessionId.trim(),
				...(action.sessionTarget.label ? { label: action.sessionTarget.label.trim().slice(0, 80) } : {}),
			}
			: { kind: "new", purpose: action.sessionTarget.purpose.trim().slice(0, 80) },
	};
}

export function validateWatchSpec(spec: WatchSpec): WatchSpec {
	const err = watchFieldError(spec);
	if (err) throw new Error("Invalid watch field: " + err);
	const name = spec.name.trim();
	const action = normalizeAction(spec.action);
	if (spec.source.kind === "command") {
		const { command, condition, pattern, timeoutSeconds } = spec.source;
		return {
			name,
			intervalSeconds: spec.intervalSeconds,
			waitMinutes: spec.waitMinutes,
			action,
			source: {
				kind: "command",
				command: command.trim(),
				condition,
				...(pattern?.trim() ? { pattern: pattern.trim() } : {}),
				...(timeoutSeconds !== undefined ? { timeoutSeconds } : {}),
			},
		};
	}
	const { url, method, condition, expectStatus, pattern, timeoutSeconds } = spec.source;
	return {
		name,
		intervalSeconds: spec.intervalSeconds,
		waitMinutes: spec.waitMinutes,
		action,
		source: {
			kind: "http",
			url: url.trim(),
			method: method ?? "GET",
			condition,
			...(expectStatus !== undefined ? { expectStatus } : {}),
			...(pattern?.trim() ? { pattern: pattern.trim() } : {}),
			...(timeoutSeconds !== undefined ? { timeoutSeconds } : {}),
		},
	};
}

function matchesPattern(text: string, pattern: string): boolean {
	const bounded = text.length > MAX_HTTP_BODY_BYTES ? text.slice(0, MAX_HTTP_BODY_BYTES) : text;
	const regexLiteral = /^\/(.+)\/([gimsu]*)$/.exec(pattern);
	if (regexLiteral) {
		try {
			const flags = regexLiteral[2].replace(/g/g, "");
			return new RegExp(regexLiteral[1], flags).test(bounded);
		} catch {
			// Fall back to literal match on invalid regex syntax.
		}
	}
	return bounded.toLowerCase().includes(pattern.toLowerCase());
}

export interface ProbeContext {
	cwd?: string;
	signal: AbortSignal;
	baseline?: string;
	offline: boolean;
	now: () => number;
}

export type WatchProbeRunner = (source: WatchSource, ctx: ProbeContext) => Promise<WatchProbeResult>;

function runShellCommand(command: string, cwd: string | undefined, timeoutMs: number, signal: AbortSignal): Promise<{
	exitCode: number;
	stdout: string;
	stderr: string;
	timedOut: boolean;
	spawnError?: string;
}> {
	return new Promise(resolve => {
		if (cwd && !existsSync(cwd)) {
			resolve({ exitCode: 1, stdout: "", stderr: "", timedOut: false, spawnError: `Working directory does not exist: ${cwd}` });
			return;
		}
		let shell: string;
		let args: string[];
		try {
			({ shell, args } = getShellConfig());
		} catch (e) {
			resolve({ exitCode: 1, stdout: "", stderr: "", timedOut: false, spawnError: e instanceof Error ? e.message : "No shell available" });
			return;
		}
		const baseEnv = getShellEnv();
		const child = spawn(shell, [...args, command], {
			cwd: cwd || undefined,
			detached: true,
			env: { ...baseEnv, CI: baseEnv.CI ?? "1" },
			stdio: ["ignore", "pipe", "pipe"],
			windowsHide: true,
		});
		if (child.pid) trackDetachedChildPid(child.pid);

		const outChunks: Buffer[] = [];
		const errChunks: Buffer[] = [];
		let outBytes = 0;
		let errBytes = 0;
		const collect = (chunks: Buffer[], getBytes: () => number, setBytes: (n: number) => void) => (chunk: Buffer) => {
			const used = getBytes();
			if (used >= MAX_OUTPUT_BYTES) return;
			const remain = MAX_OUTPUT_BYTES - used;
			const slice = chunk.byteLength <= remain ? chunk : chunk.subarray(0, remain);
			chunks.push(slice);
			setBytes(used + slice.byteLength);
		};
		child.stdout?.on("data", collect(outChunks, () => outBytes, n => { outBytes = n; }));
		child.stderr?.on("data", collect(errChunks, () => errBytes, n => { errBytes = n; }));

		let timedOut = false;
		const timer = setTimeout(() => {
			timedOut = true;
			if (child.pid) killProcessTree(child.pid);
		}, timeoutMs);
		const onAbort = () => {
			if (child.pid) killProcessTree(child.pid);
		};
		if (signal.aborted) onAbort();
		else signal.addEventListener("abort", onAbort, { once: true });

		const finish = (exitCode: number, spawnError?: string) => {
			clearTimeout(timer);
			signal.removeEventListener("abort", onAbort);
			if (child.pid) untrackDetachedChildPid(child.pid);
			const stdout = Buffer.concat(outChunks).toString("utf8");
			const stderr = Buffer.concat(errChunks).toString("utf8");
			resolve({
				exitCode,
				stdout,
				stderr,
				timedOut,
				spawnError: timedOut ? `Timed out after ${Math.round(timeoutMs / 1000)}s` : spawnError,
			});
		};

		waitForChildProcess(child)
			.then(code => finish(code ?? (timedOut ? 1 : 0)))
			.catch(err => finish(1, err instanceof Error ? err.message : "Command failed"));
	});
}

async function probeCommand(source: Extract<WatchSource, { kind: "command" }>, ctx: ProbeContext): Promise<WatchProbeResult> {
	const started = ctx.now();
	const timeoutMs = (source.timeoutSeconds ?? 15) * 1000;
	const res = await runShellCommand(source.command, ctx.cwd, timeoutMs, ctx.signal);
	if (ctx.signal.aborted) throw ctx.signal.reason ?? new Error("Aborted");
	const durationMs = Math.max(0, ctx.now() - started);
	const combined = [res.stdout, res.stderr].filter(Boolean).join("\n");
	const snippet = sanitizeText(combined) || undefined;
	const detail = firstLine(res.stderr || res.stdout);
	const fingerprint = sha256(JSON.stringify([res.exitCode, sanitizeText(combined, 4096)]));

	if (res.timedOut || res.spawnError) {
		return {
			at: ctx.now(),
			triggered: true,
			durationMs,
			exitCode: res.exitCode,
			summary: sanitizeText(res.spawnError ?? "Command failed", MAX_SUMMARY_CHARS),
			snippet,
			fingerprint: sha256("err:" + (res.spawnError ?? res.exitCode)),
		};
	}

	if (source.condition === "exit_nonzero") {
		const triggered = res.exitCode !== 0;
		const summary = triggered
			? `Exit ${res.exitCode}${detail ? ` · ${detail}` : ""}`
			: `Exit 0${detail ? ` · ${detail}` : ""}`;
		return {
			at: ctx.now(),
			triggered,
			durationMs,
			exitCode: res.exitCode,
			summary: sanitizeText(summary, MAX_SUMMARY_CHARS),
			snippet,
			fingerprint,
		};
	}

	if (source.condition === "output_match") {
		const matched = Boolean(source.pattern && matchesPattern(combined, source.pattern));
		const summary = matched
			? `Matched "${source.pattern}"${detail ? ` · ${detail}` : ""}`
			: `No match (exit ${res.exitCode})`;
		return {
			at: ctx.now(),
			triggered: matched,
			durationMs,
			exitCode: res.exitCode,
			summary: sanitizeText(summary, MAX_SUMMARY_CHARS),
			snippet,
			fingerprint,
		};
	}

	// output_change: first run establishes baseline (not triggered).
	const changed = ctx.baseline !== undefined && fingerprint !== ctx.baseline;
	const summary = changed
		? `Output changed${detail ? ` · ${detail}` : ""}`
		: ctx.baseline === undefined
			? `Baseline recorded${detail ? ` · ${detail}` : ""}`
			: `No change (exit ${res.exitCode})`;
	return {
		at: ctx.now(),
		triggered: changed,
		durationMs,
		exitCode: res.exitCode,
		summary: sanitizeText(summary, MAX_SUMMARY_CHARS),
		snippet,
		fingerprint,
	};
}

async function readLimitedText(response: Response, maxBytes: number): Promise<string> {
	if (!response.body) return "";
	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		while (total < maxBytes) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!value) continue;
			const remaining = maxBytes - total;
			if (value.byteLength <= remaining) {
				chunks.push(value);
				total += value.byteLength;
			} else {
				chunks.push(value.subarray(0, remaining));
				total += remaining;
				break;
			}
		}
	} finally {
		void reader.cancel().catch(() => {});
	}
	return Buffer.concat(chunks).toString("utf8");
}

async function probeHttp(source: Extract<WatchSource, { kind: "http" }>, ctx: ProbeContext): Promise<WatchProbeResult> {
	if (ctx.offline) throw new Error("Offline");
	const started = ctx.now();
	const timeoutMs = (source.timeoutSeconds ?? 10) * 1000;
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(new Error("timeout")), timeoutMs);
	const onParentAbort = () => controller.abort(ctx.signal.reason);
	ctx.signal.addEventListener("abort", onParentAbort, { once: true });
	try {
		const res = await fetch(source.url, {
			method: source.method ?? "GET",
			signal: controller.signal,
			redirect: "follow",
			headers: { "user-agent": "pizza-watch/1.0" },
		});
		const body = source.method === "HEAD" ? "" : await readLimitedText(res, MAX_HTTP_BODY_BYTES);
		const durationMs = Math.max(0, ctx.now() - started);
		const snippet = sanitizeText(body) || undefined;
		const statusOk = source.expectStatus !== undefined
			? res.status === source.expectStatus
			: res.status >= 200 && res.status < 300;
		const fingerprint = sha256(JSON.stringify([res.status, sanitizeText(body, 4096)]));

		if (!statusOk) {
			const expected = source.expectStatus !== undefined ? `expected ${source.expectStatus}` : "expected 2xx";
			return {
				at: ctx.now(),
				triggered: true,
				durationMs,
				statusCode: res.status,
				summary: sanitizeText(`HTTP ${res.status} (${expected})`, MAX_SUMMARY_CHARS),
				snippet,
				fingerprint,
			};
		}

		if (source.condition === "body_missing") {
			const hasPattern = Boolean(source.pattern && matchesPattern(body, source.pattern));
			return {
				at: ctx.now(),
				triggered: !hasPattern,
				durationMs,
				statusCode: res.status,
				summary: sanitizeText(
					hasPattern ? `HTTP ${res.status} · ${durationMs}ms` : `HTTP ${res.status} · missing "${source.pattern}"`,
					MAX_SUMMARY_CHARS,
				),
				snippet,
				fingerprint,
			};
		}

		if (source.condition === "body_change") {
			const changed = ctx.baseline !== undefined && fingerprint !== ctx.baseline;
			return {
				at: ctx.now(),
				triggered: changed,
				durationMs,
				statusCode: res.status,
				summary: sanitizeText(
					changed
						? `HTTP ${res.status} · response changed`
						: ctx.baseline === undefined
							? `HTTP ${res.status} · baseline recorded`
							: `HTTP ${res.status} · unchanged (${durationMs}ms)`,
					MAX_SUMMARY_CHARS,
				),
				snippet,
				fingerprint,
			};
		}

		return {
			at: ctx.now(),
			triggered: false,
			durationMs,
			statusCode: res.status,
			summary: `HTTP ${res.status} · ${durationMs}ms`,
			snippet,
			fingerprint,
		};
	} catch (err) {
		if (ctx.signal.aborted) throw err;
		const durationMs = Math.max(0, ctx.now() - started);
		const timedOut = controller.signal.aborted;
		const message = timedOut
			? `Timed out after ${Math.round(timeoutMs / 1000)}s`
			: err instanceof Error ? err.message : "HTTP request failed";
		return {
			at: ctx.now(),
			triggered: true,
			durationMs,
			summary: sanitizeText(message, MAX_SUMMARY_CHARS),
			fingerprint: sha256("http-err:" + message),
		};
	} finally {
		clearTimeout(timer);
		ctx.signal.removeEventListener("abort", onParentAbort);
	}
}

export const runWatchProbe: WatchProbeRunner = async (source, ctx) => {
	if (source.kind === "command") return probeCommand(source, ctx);
	return probeHttp(source, ctx);
};

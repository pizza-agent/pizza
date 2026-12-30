/**
 * Persistent observation cache & single-flight coalescer for the desktop worker.
 *
 * Keeps recent accessibility tree snapshots warm inside the long-lived
 * `pizza --mode desktop-worker` process:
 *  - Coalesces concurrent identical snapshot requests (single-flight).
 *  - Serves recent snapshots within a bounded freshness window (default 350ms).
 *  - Immediately invalidates a session's cached snapshots on any mutating action
 *    and tags in-flight captures with a generation counter so a pre-mutation
 *    read can never overwrite post-mutation state.
 *  - Optionally runs bounded background warm polling (default 4 FPS, auto-idle
 *    after 8s of inactivity) when running in-process FFI so the next observation
 *    is already ready.
 */

import { isMutating } from "./policy.js";
import type { DesktopRunResult } from "./runner.js";

export interface ObservationCacheOptions {
	/** Default maximum age (ms) for a cached snapshot hit. Default: 350ms. */
	defaultMaxAgeMs?: number;
	/** Enable background warm polling for recently active snapshot keys. Default: false. */
	enableWarmPolling?: boolean;
	/** Interval (ms) between background warm polls (250ms ≈ 4 FPS). Default: 250ms. */
	warmIntervalMs?: number;
	/** Stop background polling for a key after this many ms of inactivity. Default: 8000ms. */
	idleTtlMs?: number;
	/** Maximum distinct snapshot keys retained in memory. Default: 16. */
	maxEntries?: number;
	/** Monotonic clock override for deterministic unit tests. */
	now?: () => number;
}

export interface ObservationRunResult extends DesktopRunResult {
	cached: boolean;
	captureMs: number;
}

interface CacheEntry {
	key: string;
	sessionKey: string;
	args: string[];
	generation: number;
	capturedAt: number;
	lastAccessedAt: number;
	result: DesktopRunResult;
}

interface InFlightCapture {
	generation: number;
	promise: Promise<ObservationRunResult>;
}

const DEFAULT_MAX_AGE_MS = 350;
const DEFAULT_WARM_INTERVAL_MS = 250;
const DEFAULT_IDLE_TTL_MS = 8_000;
const DEFAULT_MAX_ENTRIES = 16;

function extractFlagValue(args: readonly string[], name: string): string | undefined {
	const exact = `--${name}`;
	for (let i = 0; i < args.length; i++) {
		const token = args[i]!;
		if (token === exact) return args[i + 1];
		if (token.startsWith(`${exact}=`)) return token.slice(exact.length + 1);
	}
	return undefined;
}

function hasWaitFlag(args: readonly string[]): boolean {
	for (const token of args) {
		if (
			token === "-w" ||
			token === "--wait-for" ||
			token.startsWith("--wait-for=") ||
			token === "--wait-for-gone" ||
			token.startsWith("--wait-for-gone=")
		) {
			return true;
		}
	}
	return false;
}

function sessionKeyOf(args: readonly string[]): string {
	return extractFlagValue(args, "session") ?? "__default__";
}

function cacheKeyOf(args: readonly string[]): string {
	// Normalize flag pairs into a stable key while preserving exact meaning.
	const parts: string[] = [];
	for (let i = 0; i < args.length; i++) {
		const token = args[i]!;
		if (token === "-i") {
			parts.push("--interactive-only");
			continue;
		}
		if (token === "--timeout-ms") {
			i++;
			continue;
		}
		if (token.startsWith("--timeout-ms=")) {
			continue;
		}
		parts.push(token);
	}
	return parts.join("\0");
}

function isSuccessfulSnapshotResult(result: DesktopRunResult): boolean {
	if (result.code !== 0 || !result.stdout) return false;
	try {
		const line = result.stdout
			.split("\n")
			.map((item) => item.trim())
			.filter((item) => item.startsWith("{"))
			.at(-1);
		if (!line) return false;
		const parsed = JSON.parse(line) as { ok?: boolean; data?: { snapshot_id?: string } };
		return parsed.ok === true && typeof parsed.data?.snapshot_id === "string";
	} catch {
		return false;
	}
}

export class DesktopObservationCache {
	private readonly defaultMaxAgeMs: number;
	private readonly enableWarmPolling: boolean;
	private readonly warmIntervalMs: number;
	private readonly idleTtlMs: number;
	private readonly maxEntries: number;
	private readonly now: () => number;

	private readonly entries = new Map<string, CacheEntry>();
	private readonly inFlight = new Map<string, InFlightCapture>();
	private readonly sessionGenerations = new Map<string, number>();
	private readonly activePollKeys = new Map<string, { args: string[]; sessionKey: string; lastUsedAt: number; executor: () => Promise<DesktopRunResult> }>();
	private pollTimer: ReturnType<typeof setInterval> | undefined;
	private disposed = false;

	constructor(options: ObservationCacheOptions = {}) {
		this.defaultMaxAgeMs = options.defaultMaxAgeMs ?? DEFAULT_MAX_AGE_MS;
		this.enableWarmPolling = options.enableWarmPolling ?? false;
		this.warmIntervalMs = options.warmIntervalMs ?? DEFAULT_WARM_INTERVAL_MS;
		this.idleTtlMs = options.idleTtlMs ?? DEFAULT_IDLE_TTL_MS;
		this.maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
		this.now = options.now ?? (() => performance.now());
	}

	/** Current mutation generation for a session. */
	generationFor(sessionKey: string): number {
		return this.sessionGenerations.get(sessionKey) ?? 0;
	}

	/** Invalidate all cached snapshots for a session (or all sessions if omitted). */
	invalidate(sessionKey?: string): void {
		if (!sessionKey) {
			for (const key of this.sessionGenerations.keys()) this.sessionGenerations.set(key, this.generationFor(key) + 1);
			this.entries.clear();
			this.activePollKeys.clear();
			this.inFlight.clear();
			return;
		}
		this.sessionGenerations.set(sessionKey, this.generationFor(sessionKey) + 1);
		for (const [key, poll] of this.activePollKeys) {
			if (poll.sessionKey === sessionKey) this.activePollKeys.delete(key);
		}
		for (const [key, entry] of this.entries) {
			if (entry.sessionKey === sessionKey) {
				this.entries.delete(key);
			}
		}
	}

	/**
	 * Execute a desktop command through the cache boundary:
	 *  - `snapshot` without wait flags participates in caching + single-flight coalescing.
	 *  - Mutating commands invalidate the session's cache before AND after execution so
	 *    concurrent reads can never populate stale pre-mutation state.
	 *  - Other commands pass straight through.
	 */
	async execute(
		args: string[],
		executor: () => Promise<DesktopRunResult>,
		options?: { cacheMaxAgeMs?: number },
	): Promise<ObservationRunResult> {
		const subcommand = (args[0] ?? "").toLowerCase();
		const sessionKey = sessionKeyOf(args);

		if (subcommand !== "snapshot" || hasWaitFlag(args)) {
			const mutates = isMutating(subcommand) || subcommand === "invalidate" || subcommand === "session";
			if (mutates) this.invalidate(sessionKey);
			const start = this.now();
			try {
				const result = await executor();
				const captureMs = Math.max(0, Math.round(this.now() - start));
				return { ...result, cached: false, captureMs };
			} finally {
				if (mutates) this.invalidate(sessionKey);
			}
		}

		const key = cacheKeyOf(args);
		const maxAgeMs = options?.cacheMaxAgeMs ?? this.defaultMaxAgeMs;
		const currentGen = this.generationFor(sessionKey);
		const nowMs = this.now();

		// 1. Fresh cache hit.
		if (maxAgeMs > 0) {
			const cached = this.entries.get(key);
			if (cached && cached.generation === currentGen && nowMs - cached.capturedAt <= maxAgeMs) {
				cached.lastAccessedAt = nowMs;
				this._touchWarmKey(key, args, sessionKey, executor, nowMs);
				return { ...cached.result, cached: true, captureMs: 0 };
			}
		}

		// 2. Single-flight coalescing for an in-flight capture of the same generation.
		const existing = this.inFlight.get(key);
		if (maxAgeMs > 0 && existing && existing.generation === currentGen) {
			this._touchWarmKey(key, args, sessionKey, executor, nowMs);
			return existing.promise;
		}

		// 3. Live capture. A forced read supersedes any earlier capture.
		this._touchWarmKey(key, args, sessionKey, executor, nowMs);
		return this._capture(key, args, sessionKey, executor);
	}

	private async _capture(
		key: string,
		args: string[],
		sessionKey: string,
		executor: () => Promise<DesktopRunResult>,
		warm?: { lastUsedAt: number },
	): Promise<ObservationRunResult> {
		const generation = this.generationFor(sessionKey);
		const start = this.now();
		const promise = executor().then((result) => {
			const finishedAt = this.now();
			const captureMs = Math.max(0, Math.round(finishedAt - start));
			// Never let an older poll replace a newer forced read or refill an
			// invalidated session, even if both were running in one generation.
			if (!this.disposed && this.inFlight.get(key) === flight && this.generationFor(sessionKey) === generation) {
				if (isSuccessfulSnapshotResult(result)) {
					this._putEntry({
						key, sessionKey, args: [...args], generation,
						capturedAt: finishedAt, lastAccessedAt: warm?.lastUsedAt ?? finishedAt, result,
					});
				} else if (warm) {
					this.activePollKeys.delete(key);
				}
			}
			return { ...result, cached: false, captureMs };
		});
		const flight: InFlightCapture = { generation, promise };
		this.inFlight.set(key, flight);
		try {
			return await promise;
		} finally {
			if (this.inFlight.get(key) === flight) this.inFlight.delete(key);
		}
	}

	/** Number of entries currently cached (for observability & tests). */
	get size(): number {
		return this.entries.size;
	}

	/** Stop any background warm polling and drop cached snapshots. */
	dispose(): void {
		this.disposed = true;
		if (this.pollTimer) {
			clearInterval(this.pollTimer);
			this.pollTimer = undefined;
		}
		this.activePollKeys.clear();
		this.entries.clear();
		this.inFlight.clear();
	}

	private _putEntry(entry: CacheEntry): void {
		this.entries.delete(entry.key);
		this.entries.set(entry.key, entry);
		while (this.entries.size > this.maxEntries) {
			const oldest = this.entries.keys().next().value;
			if (oldest === undefined) break;
			this.entries.delete(oldest);
		}
	}

	private _touchWarmKey(
		key: string,
		args: string[],
		sessionKey: string,
		executor: () => Promise<DesktopRunResult>,
		nowMs: number,
	): void {
		if (!this.enableWarmPolling || this.disposed) return;
		this.activePollKeys.set(key, { args: [...args], sessionKey, lastUsedAt: nowMs, executor });
		if (!this.pollTimer) {
			this.pollTimer = setInterval(() => {
				void this._runWarmTick();
			}, this.warmIntervalMs);
			this.pollTimer.unref?.();
		}
	}

	private async _runWarmTick(): Promise<void> {
		if (this.disposed) return;
		const nowMs = this.now();
		for (const [key, item] of this.activePollKeys) {
			if (nowMs - item.lastUsedAt > this.idleTtlMs) {
				this.activePollKeys.delete(key);
				continue;
			}
			if (this.inFlight.has(key)) continue;
			const existing = this.entries.get(key);
			const gen = this.generationFor(item.sessionKey);
			if (existing && existing.generation === gen && nowMs - existing.capturedAt < this.warmIntervalMs * 0.8) {
				continue;
			}
			// Polls must not renew the idle deadline. A failed poll is best effort.
			void this._capture(key, item.args, item.sessionKey, item.executor, item).catch(() => {
				if (this.activePollKeys.get(key) === item) this.activePollKeys.delete(key);
			});
		}

		if (this.activePollKeys.size === 0 && this.pollTimer) {
			clearInterval(this.pollTimer);
			this.pollTimer = undefined;
		}
	}
}

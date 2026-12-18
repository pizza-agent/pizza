/**
 * Bounded file log sink for long-lived daemons (the gateway).
 *
 * Protections against the unbounded-append failure mode (a chatty adapter —
 * e.g. a websocket client stuck in a reconnect loop — can otherwise fill the
 * disk and bury real errors):
 *
 *  - **timestamps** — every line is prefixed with an ISO timestamp, so rates
 *    and recency are answerable questions.
 *  - **rotation** — once the file exceeds `maxBytes` it is moved aside to
 *    `<name>.old` (single backup, same policy as the desktop bridge log).
 *  - **per-line rate compression** — each distinct line may appear
 *    `maxRepeatsPerWindow` times per `windowMs`; beyond that, occurrences are
 *    counted and summarized as one `(suppressed Nx: ...)` line per window.
 *    This catches cyclic spam (A/B/C reconnect loops) that naive
 *    consecutive-duplicate compression cannot.
 *
 * All errors are swallowed: the log sink must never break its daemon.
 */

import { appendFileSync, renameSync, statSync } from "node:fs";

export interface FileLogSinkOptions {
	/** Rotate when the file exceeds this many bytes. Default 10MB. */
	maxBytes?: number;
	/** Rate-compression window. Default 60s. */
	windowMs?: number;
	/** Allowed occurrences of one distinct line per window. Default 3. */
	maxRepeatsPerWindow?: number;
	/** Cap on distinct lines tracked per window (memory bound). */
	maxTrackedLines?: number;
	/** Injectable clock for tests. */
	now?: () => number;
}

export class FileLogSink {
	private readonly path: string;
	private readonly maxBytes: number;
	private readonly windowMs: number;
	private readonly maxRepeats: number;
	private readonly maxTracked: number;
	private readonly now: () => number;
	private windowStart = 0;
	private readonly counts = new Map<string, number>();
	private readonly suppressed = new Map<string, number>();

	constructor(path: string, options: FileLogSinkOptions = {}) {
		this.path = path;
		this.maxBytes = options.maxBytes ?? 10 * 1024 * 1024;
		this.windowMs = options.windowMs ?? 60_000;
		this.maxRepeats = options.maxRepeatsPerWindow ?? 3;
		this.maxTracked = options.maxTrackedLines ?? 1000;
		this.now = options.now ?? (() => Date.now());
	}

	/** Append one logical chunk. Multi-line chunks are split so every physical
	 *  line carries a timestamp and participates in rate compression. */
	append(chunk: string): void {
		for (const line of chunk.replace(/\n$/, "").split("\n")) {
			this.appendLine(line);
		}
	}

	private appendLine(line: string): void {
		try {
			const now = this.now();
			if (now - this.windowStart >= this.windowMs) {
				this.flushSuppressed(now);
				this.counts.clear();
				this.windowStart = now;
			}
			const seen = this.counts.get(line) ?? 0;
			if (seen < this.maxRepeats) {
				if (seen === 0 && this.counts.size >= this.maxTracked) {
					// Map full — write without tracking (never drop novel lines).
					this.write(line, now);
					return;
				}
				this.counts.set(line, seen + 1);
				this.write(line, now);
				return;
			}
			this.counts.set(line, seen + 1);
			this.suppressed.set(line, (this.suppressed.get(line) ?? 0) + 1);
		} catch {
			/* log sink must never throw */
		}
	}

	private flushSuppressed(now: number): void {
		for (const [line, count] of this.suppressed) {
			const preview = line.length > 120 ? `${line.slice(0, 120)}…` : line;
			this.write(`(suppressed ${count}x in last ${Math.round(this.windowMs / 1000)}s: ${preview})`, now);
		}
		this.suppressed.clear();
	}

	private write(line: string, now: number): void {
		try {
			this.rotateIfNeeded();
			appendFileSync(this.path, `${new Date(now).toISOString()} ${line}\n`);
		} catch {
			/* ignore */
		}
	}

	private rotateIfNeeded(): void {
		try {
			if (statSync(this.path).size > this.maxBytes) {
				renameSync(this.path, `${this.path}.old`);
			}
		} catch {
			/* missing file or failed rotation — keep appending */
		}
	}
}

import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FileLogSink } from "../src/utils/file-log.js";

describe("FileLogSink", () => {
	let dir: string;
	let logPath: string;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "file-log-test-"));
		logPath = join(dir, "gateway.log");
	});

	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	function read(): string {
		return readFileSync(logPath, "utf-8");
	}

	it("prefixes every line with an ISO timestamp", () => {
		const sink = new FileLogSink(logPath, { now: () => 1700000000000 });
		sink.append("hello world");
		expect(read()).toBe("2023-11-14T22:13:20.000Z hello world\n");
	});

	it("splits multi-line chunks so each line is timestamped", () => {
		const sink = new FileLogSink(logPath, { now: () => 1700000000000 });
		sink.append("one\ntwo\n");
		expect(read()).toBe(
			"2023-11-14T22:13:20.000Z one\n2023-11-14T22:13:20.000Z two\n",
		);
	});

	it("rate-compresses cyclic spam and summarizes it once per window", () => {
		let now = 1700000000000;
		const sink = new FileLogSink(logPath, { now: () => now, maxRepeatsPerWindow: 2, windowMs: 1000 });
		// A/B/C reconnect-style loop — no two consecutive lines identical.
		for (let i = 0; i < 20; i++) {
			sink.append("Reconnecting");
			sink.append("Going to establish");
			sink.append("Now connected");
		}
		// First window: 2 copies of each distinct line, rest suppressed.
		const windowOne = read().split("\n").filter(Boolean);
		expect(windowOne.filter((l) => l.includes("Now connected"))).toHaveLength(2);
		// Advance into the next window — the first new line flushes the summary.
		now += 1001;
		sink.append("Reconnecting");
		const all = read();
		expect(all).toContain("(suppressed 18x in last 1s: Now connected)");
		expect(all).toContain("(suppressed 18x in last 1s: Reconnecting)");
	});

	it("rotates the log when it exceeds maxBytes", () => {
		writeFileSync(logPath, "x".repeat(2048));
		const sink = new FileLogSink(logPath, { maxBytes: 1024 });
		sink.append("after rotation");
		expect(read()).toContain("after rotation");
		expect(statSync(logPath).size).toBeLessThan(1024);
		expect(readdirSync(dir)).toContain("gateway.log.old");
		expect(statSync(join(dir, "gateway.log.old")).size).toBe(2048);
	});

	it("never throws on unwritable paths", () => {
		const sink = new FileLogSink(join(dir, "missing", "deep", "log.txt"));
		expect(() => sink.append("boom")).not.toThrow();
	});
});

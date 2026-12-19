import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanFindings, formatBytes, formatReport, hasNoFiles, scanPizzaHome } from "../src/core/doctor.js";

let home: string;

beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), "pizza-doctor-test-"));
});

afterEach(() => {
	rmSync(home, { recursive: true, force: true });
});

function touch(path: string, bytes = 10): void {
	writeFileSync(path, "x".repeat(bytes));
}

describe("scanPizzaHome", () => {
	it("reports nothing for a clean home", () => {
		const report = scanPizzaHome(home);
		expect(report.findings).toEqual([]);
		expect(formatReport(report)).toContain("clean");
	});

	it("flags rotated logs as cleanable", () => {
		touch(join(home, "gateway.log.old"), 100);
		const report = scanPizzaHome(home);
		const f = report.findings.find((x) => x.category === "rotated-logs");
		expect(f).toBeDefined();
		expect(f!.cleanable).toBe(true);
		expect(f!.bytes).toBe(100);
	});

	it("reports backups but never marks them cleanable", () => {
		mkdirSync(join(home, "backups", "migration-x"), { recursive: true });
		touch(join(home, "backups", "migration-x", "data.bin"), 500);
		const report = scanPizzaHome(home);
		const f = report.findings.find((x) => x.category === "backups");
		expect(f).toBeDefined();
		expect(f!.cleanable).toBe(false);
		expect(f!.bytes).toBe(500);
	});

	it("flags test-pollution dir names as cleanable", () => {
		mkdirSync(join(home, "workspaces", "rpc-facade-123"), { recursive: true });
		const report = scanPizzaHome(home);
		const f = report.findings.find((x) => x.category === "test-pollution");
		expect(f).toBeDefined();
		expect(f!.cleanable).toBe(true);
	});

	it("flags zero-file workspace dirs but not dirs with files", () => {
		mkdirSync(join(home, "agent", "workspaces", "ws_empty"), { recursive: true });
		mkdirSync(join(home, "agent", "workspaces", "ws_full"), { recursive: true });
		touch(join(home, "agent", "workspaces", "ws_full", "events.sqlite"));
		const report = scanPizzaHome(home);
		const debris = report.findings.filter((x) => x.category === "workspace-debris");
		expect(debris).toHaveLength(1);
		expect(debris[0].path).toContain("ws_empty");
	});

	it("ignores small event stores, reports large ones", () => {
		mkdirSync(join(home, "agent", "workspaces", "ws_big"), { recursive: true });
		touch(join(home, "agent", "workspaces", "ws_big", "events.sqlite"), 60 * 1024 * 1024);
		mkdirSync(join(home, "agent", "workspaces", "ws_small"), { recursive: true });
		touch(join(home, "agent", "workspaces", "ws_small", "events.sqlite"), 1024);
		const report = scanPizzaHome(home);
		const stores = report.findings.filter((x) => x.category === "event-store");
		expect(stores).toHaveLength(1);
		expect(stores[0].cleanable).toBe(false);
	});
});

describe("cleanFindings", () => {
	it("removes cleanable findings and keeps report-only ones", () => {
		touch(join(home, "gateway.log.old"));
		mkdirSync(join(home, "backups", "keepme"), { recursive: true });
		touch(join(home, "backups", "keepme", "data.bin"));
		const report = scanPizzaHome(home);
		const { removed, skipped } = cleanFindings(report);
		expect(removed.some((p) => p.includes("gateway.log.old"))).toBe(true);
		expect(skipped.some((p) => p.includes("keepme"))).toBe(true);
	});

	it("re-validates zero-file invariant before deleting debris", () => {
		mkdirSync(join(home, "agent", "workspaces", "ws_x"), { recursive: true });
		const report = scanPizzaHome(home);
		// simulate a file appearing between scan and clean (an agent starting up)
		touch(join(home, "agent", "workspaces", "ws_x", "events.sqlite"));
		const { removed } = cleanFindings(report);
		expect(removed).toHaveLength(0);
	});
});

describe("hasNoFiles", () => {
	it("sees through nested empty dirs", () => {
		mkdirSync(join(home, "a", "b", "c"), { recursive: true });
		expect(hasNoFiles(join(home, "a"))).toBe(true);
		touch(join(home, "a", "b", "deep.txt"));
		expect(hasNoFiles(join(home, "a"))).toBe(false);
	});
});

describe("formatBytes", () => {
	it("formats across magnitudes", () => {
		expect(formatBytes(512)).toBe("512B");
		expect(formatBytes(2048)).toBe("2.0KB");
		expect(formatBytes(5 * 1024 * 1024)).toBe("5.0MB");
		expect(formatBytes(2 * 1024 * 1024 * 1024)).toBe("2.00GB");
	});
});

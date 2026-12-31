/**
 * pizza doctor — storage health scan for the local data dir.
 *
 * Pure read-only scanner: categorizes what is taking space under ~/.pizza
 * so users can see rot accumulating (legacy rotated logs, one-shot migration
 * backups with no retention, test pollution, oversized event stores) and so
 * `--clean` can remove the categories that are safe by construction.
 *
 * Safety invariant: cleanable categories must never include user data.
 *   - rotated logs (.log.old)        — diagnostics, already superseded
 *   - zero-file workspace debris     — no meta, and provably no files at all
 *   - test pollution                 — dirs named after test fixtures
 * Backups are reported but NEVER auto-cleaned — deleting a backup is a
 * user decision.
 */
import { existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { CONFIG_DIR_NAME } from "../config.js";

export interface DoctorFinding {
	/** Stable category id, e.g. "rotated-logs". */
	category: string;
	/** Absolute path of the offender. */
	path: string;
	/** Size in bytes (recursive for directories). */
	bytes: number;
	/** Age in days, from mtime. */
	ageDays: number;
	/** One-line human explanation. */
	note: string;
	/** Whether `pizza --mode doctor --clean` may remove this. */
	cleanable: boolean;
}

export interface DoctorReport {
	pizzaHome: string;
	findings: DoctorFinding[];
	/** Total bytes across all findings. */
	totalBytes: number;
	/** Total bytes in cleanable findings. */
	cleanableBytes: number;
}

/** Test-only dir names we have shipped at some point. */
const TEST_DIR_PATTERNS = [/^rpc-facade-/, /^pizza-test-/, /^test-workspace-/];

function dirSizeBytes(path: string): number {
	let total = 0;
	const walk = (p: string, depth: number): void => {
		if (depth > 6) return; // bound pathological nesting; approximate is fine
		let entries;
		try {
			entries = readdirSync(p, { withFileTypes: true });
		} catch {
			return;
		}
		for (const e of entries) {
			const full = join(p, e.name);
			try {
				if (e.isDirectory()) walk(full, depth + 1);
				else if (e.isFile()) total += statSync(full).size;
			} catch {
				/* unreadable entries are skipped */
			}
		}
	};
	try {
		const st = statSync(path);
		if (st.isFile()) return st.size;
	} catch {
		return 0;
	}
	walk(path, 0);
	return total;
}

/** True when the directory contains zero files at any depth. */
export function hasNoFiles(path: string): boolean {
	let entries;
	try {
		entries = readdirSync(path, { withFileTypes: true });
	} catch {
		return false; // unreadable → do not treat as empty
	}
	for (const e of entries) {
		const full = join(path, e.name);
		if (e.isFile()) return false;
		if (e.isDirectory() && !hasNoFiles(full)) return false;
	}
	return true;
}

function ageDaysOf(path: string): number {
	try {
		return Math.max(0, (Date.now() - statSync(path).mtimeMs) / 86_400_000);
	} catch {
		return 0;
	}
}

function scanDir(parent: string, visit: (name: string, full: string) => void): void {
	let entries: string[] = [];
	try {
		entries = readdirSync(parent);
	} catch {
		return;
	}
	for (const name of entries) visit(name, join(parent, name));
}

export function scanPizzaHome(pizzaHome: string = defaultPizzaHome()): DoctorReport {
	const findings: DoctorFinding[] = [];
	const add = (f: Omit<DoctorFinding, "bytes" | "ageDays"> & { bytes?: number }) => {
		findings.push({
			ageDays: ageDaysOf(f.path),
			bytes: f.bytes ?? dirSizeBytes(f.path),
			category: f.category,
			path: f.path,
			note: f.note,
			cleanable: f.cleanable,
		});
	};

	// 1. Rotated logs (*.log.old) — anywhere directly under the home or agent/.
	const scanRotated = (dir: string) => {
		scanDir(dir, (name, full) => {
			if (name.endsWith(".log.old")) {
				add({
					category: "rotated-logs",
					path: full,
					note: "superseded rotated log — the live log rotated past it",
					cleanable: true,
				});
			}
		});
	};
	scanRotated(pizzaHome);
	scanRotated(join(pizzaHome, "agent"));

	// 2. One-shot migration/repair backups — reported, never auto-cleaned.
	scanDir(join(pizzaHome, "backups"), (name, full) => {
		add({
			category: "backups",
			path: full,
			note: "migration/repair backup — no automatic retention; delete manually when sure",
			cleanable: false,
		});
	});

	// 3. Workspace debris + test pollution, in both workspace roots.
	for (const root of [join(pizzaHome, "workspaces"), join(pizzaHome, "agent", "workspaces")]) {
		scanDir(root, (name, full) => {
			if (TEST_DIR_PATTERNS.some((re) => re.test(name))) {
				add({
					category: "test-pollution",
					path: full,
					note: "directory named after a test fixture — leaked into the real home",
					cleanable: true,
				});
				return;
			}
			try {
				if (!statSync(full).isDirectory()) return;
			} catch {
				return;
			}
			const hasMeta = existsSync(join(full, "meta.json"));
			if (!hasMeta && hasNoFiles(full)) {
				add({
					category: "workspace-debris",
					path: full,
					bytes: 0,
					note: "workspace dir with no meta.json and no files — leftover shell",
					cleanable: true,
				});
			}
		});
	}

	// 4. Oversized event stores — report the top offenders, never cleanable.
	const stores: DoctorFinding[] = [];
	for (const root of [join(pizzaHome, "workspaces"), join(pizzaHome, "agent", "workspaces"), join(pizzaHome, "main")]) {
		scanDir(root, (_name, full) => {
			const db = full.endsWith("events.sqlite") ? full : join(full, "events.sqlite");
			if (!existsSync(db)) return;
			try {
				const size = statSync(db).size;
				if (size < 50 * 1024 * 1024) return; // only report >= 50MB
				stores.push({
					category: "event-store",
					path: db,
					bytes: size,
					ageDays: ageDaysOf(db),
					note: "large event store — consider archiving old sessions (not yet automated)",
					cleanable: false,
				});
			} catch {
				/* skip */
			}
		});
	}
	// main itself is a direct db location.
	const mainDb = join(pizzaHome, "main", "events.sqlite");
	if (existsSync(mainDb)) {
		try {
			const size = statSync(mainDb).size;
			if (size >= 50 * 1024 * 1024 && !stores.some((s) => s.path === mainDb)) {
				stores.push({
					category: "event-store",
					path: mainDb,
					bytes: size,
					ageDays: ageDaysOf(mainDb),
					note: "large event store — consider archiving old sessions (not yet automated)",
					cleanable: false,
				});
			}
		} catch {
			/* skip */
		}
	}
	findings.push(...stores.sort((a, b) => b.bytes - a.bytes).slice(0, 10));

	// 5. Legacy pi-computer-use dependencies. Older installations may still use them.
	const cuPkg = join(pizzaHome, "agent", "computer-use", "pkg");
	if (existsSync(cuPkg)) {
		add({
			category: "computer-use-pkg",
			path: cuPkg,
			note: "Legacy pi-computer-use dependencies. Current Pizza releases include desktop control.",
			cleanable: false,
		});
	}

	const totalBytes = findings.reduce((s, f) => s + f.bytes, 0);
	const cleanableBytes = findings.filter((f) => f.cleanable).reduce((s, f) => s + f.bytes, 0);
	return { pizzaHome, findings, totalBytes, cleanableBytes };
}

export function defaultPizzaHome(): string {
	return process.env.PIZZA_HOME ?? join(homedir(), CONFIG_DIR_NAME);
}

/**
 * Remove all cleanable findings. Returns what was actually removed.
 * Re-validates the safety invariant per entry right before deletion:
 * zero-file dirs are re-checked, test pollution must still match the name
 * patterns — a finding object alone is never enough authority to delete.
 */
export function cleanFindings(report: DoctorReport): { removed: string[]; skipped: string[] } {
	const removed: string[] = [];
	const skipped: string[] = [];
	for (const f of report.findings) {
		if (!f.cleanable) {
			skipped.push(f.path);
			continue;
		}
		const name = f.path.split("/").pop() ?? "";
		const safe =
			f.category === "rotated-logs" ||
			(f.category === "test-pollution" && TEST_DIR_PATTERNS.some((re) => re.test(name))) ||
			(f.category === "workspace-debris" && hasNoFiles(f.path));
		if (!safe) {
			skipped.push(f.path);
			continue;
		}
		try {
			rmSync(f.path, { recursive: f.category !== "workspace-debris", force: true });
			removed.push(f.path);
		} catch {
			skipped.push(f.path);
		}
	}
	return { removed, skipped };
}

export function formatBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes}B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
	if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)}MB`;
	return `${(bytes / 1024 / 1024 / 1024).toFixed(2)}GB`;
}

export function formatReport(report: DoctorReport): string {
	const lines: string[] = [];
	lines.push(`pizza doctor — storage scan of ${report.pizzaHome}`);
	lines.push("");
	if (report.findings.length === 0) {
		lines.push("No findings. Storage is clean.");
		return lines.join("\n");
	}
	const byCategory = new Map<string, DoctorFinding[]>();
	for (const f of report.findings) {
		const list = byCategory.get(f.category) ?? [];
		list.push(f);
		byCategory.set(f.category, list);
	}
	for (const [category, items] of byCategory) {
		const catBytes = items.reduce((s, f) => s + f.bytes, 0);
		lines.push(`${category} — ${items.length} item(s), ${formatBytes(catBytes)}`);
		for (const f of items.slice(0, 5)) {
			const clean = f.cleanable ? "cleanable" : "report-only";
			lines.push(`  ${formatBytes(f.bytes).padStart(9)}  ${f.ageDays.toFixed(0)}d  [${clean}] ${f.path}`);
		}
		if (items.length > 5) lines.push(`  … and ${items.length - 5} more`);
		lines.push("");
	}
	lines.push(`total: ${formatBytes(report.totalBytes)} across ${report.findings.length} findings`);
	lines.push(`cleanable with --clean: ${formatBytes(report.cleanableBytes)}`);
	return lines.join("\n");
}

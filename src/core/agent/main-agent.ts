/**
 * Persistent ("main") agent support.
 *
 * The main agent is a long-lived personal assistant that lives in its own
 * working directory (default `~/.pizza/main`). Unlike per-project workspaces it
 * has an identity ("soul") file and a long-term memory library that are refreshed
 * at the start of each normal prompt and at session boundaries.
 *
 * This module owns:
 *  - first-run initialization of the main dir (SOUL.md + memory scaffold)
 *  - loading the soul file and the long-term memory index
 *  - `_index.md` consistency checks against the memory directory
 *  - main-agent-specific prompt guidelines
 *  - a best-effort single-instance lockfile
 */

import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { reconcileIndex } from "./memory-index.js";
import { getMainMemoryDir, getMainSoulPath } from "../../config.js";

export interface SoulFile {
	path: string;
	content: string;
}

export interface MemoryEntry {
	path: string;
	content: string;
}

/**
 * The marker placed in the default SOUL.md placeholder to signal that the user
 * has not yet defined the agent's identity. The agent sees this in its own
 * Identity section and uses it as a cue to invite the user to define who it is.
 */
export const SOUL_PLACEHOLDER_MARKER = "[NOT YET DEFINED]";

/**
 * Build the default SOUL.md placeholder. Unlike a pre-filled identity, this is
 * an empty template with `[NOT YET DEFINED]` markers — the user (or the agent,
 * on the user's behalf during conversation) fills it in to define the agent's
 * identity, values, and voice.
 */
export function buildDefaultSoulTemplate(): string {
	return `# Identity

${SOUL_PLACEHOLDER_MARKER}

# Language

${SOUL_PLACEHOLDER_MARKER}

# Values

${SOUL_PLACEHOLDER_MARKER}

# Voice

${SOUL_PLACEHOLDER_MARKER}
`;
}

/**
 * Detect whether a soul file's content is still the untouched placeholder.
 * Used to decide whether the agent should proactively invite the user to define
 * its identity during conversation.
 *
 * Checks for the presence of the {@link SOUL_PLACEHOLDER_MARKER} rather than
 * exact string matching, so minor whitespace edits by the user don't cause a
 * false "initialized" reading — as long as any section is still marked
 * `[NOT YET DEFINED]`, the soul is considered uninitialized.
 */
export function isSoulUninitialized(content: string, _appName: string): boolean {
	return content.includes(SOUL_PLACEHOLDER_MARKER);
}

const DEFAULT_INDEX_TEMPLATE = `# Memory Index

List topic files as "- filename.md — short summary". Keep user-profile.md and journal/ separate.
`;

const DEFAULT_USER_PROFILE_TEMPLATE = `# User Profile

Long-term, stable facts about the user. Update this as you learn more.

(empty)
`;

/**
 * Ensure the main agent working directory exists and is scaffolded.
 * Returns true when a fresh initialization was performed.
 */
export function initializeMainAgent(mainDir: string, memoryDir?: string): boolean {
	const soulPath = getMainSoulPath(mainDir);
	const resolvedMemoryDir = memoryDir ?? getMainMemoryDir(mainDir);
	const alreadyInitialized = existsSync(soulPath);

	mkdirSync(mainDir, { recursive: true });
	mkdirSync(resolvedMemoryDir, { recursive: true });
	mkdirSync(join(resolvedMemoryDir, "journal"), { recursive: true });

	if (!existsSync(soulPath)) {
		writeFileSync(soulPath, buildDefaultSoulTemplate(), "utf-8");
		setMainGreetingPending(mainDir, true);
	}

	const indexPath = join(resolvedMemoryDir, "_index.md");
	if (!existsSync(indexPath)) {
		writeFileSync(indexPath, DEFAULT_INDEX_TEMPLATE, "utf-8");
	}

	const userProfilePath = join(resolvedMemoryDir, "user-profile.md");
	if (!existsSync(userProfilePath)) {
		writeFileSync(userProfilePath, DEFAULT_USER_PROFILE_TEMPLATE, "utf-8");
	}

	return !alreadyInitialized;
}

/** Load the soul file if it exists. */
export function loadSoulFile(mainDir: string): SoulFile | undefined {
	const soulPath = getMainSoulPath(mainDir);
	if (!existsSync(soulPath)) {
		return undefined;
	}
	try {
		return { path: soulPath, content: readFileSync(soulPath, "utf-8") };
	} catch {
		return undefined;
	}
}

/**
 * Load the user profile file (`<memoryDir>/user-profile.md`) if it exists.
 * Injected into the prompt as the "About the User" section — stable facts
 * about the user, kept separate from the agent's own identity in the soul.
 */
export function loadUserProfileFile(memoryDir: string): SoulFile | undefined {
	const profilePath = join(memoryDir, "user-profile.md");
	if (!existsSync(profilePath)) {
		return undefined;
	}
	try {
		return { path: profilePath, content: readFileSync(profilePath, "utf-8") };
	} catch {
		return undefined;
	}
}

/**
 * Load the long-term memory *index* only (`_index.md`).
 *
 * The full memory files are NOT loaded into the prompt — the agent reads them on
 * demand via the file tools. Before returning, the index is reconciled with the
 * actual contents of the memory directory:
 *  - files present on disk but missing from the index get an "(unindexed)" note
 *  - index entries pointing at missing files get a "(stale)" note
 */
export function loadLongTermMemory(memoryDir: string): MemoryEntry[] {
	if (!existsSync(memoryDir)) {
		return [];
	}

	const indexPath = join(memoryDir, "_index.md");
	let indexContent = "";
	let indexExists = false;
	if (existsSync(indexPath)) {
		try {
			indexContent = readFileSync(indexPath, "utf-8");
			indexExists = true;
		} catch {
			indexContent = "";
		}
	}

	const memoryFiles = listMemoryFiles(memoryDir);
	const reconciled = reconcileIndex(indexContent, memoryFiles);

	// If the index file is absent AND there are no unindexed files to report,
	// there is nothing meaningful to inject — avoid advertising a path that
	// does not exist on disk.
	if (!indexExists && reconciled.length === 0) {
		return [];
	}

	// Use a synthetic label when the index file is missing so the model does
	// not believe a real file exists at that path.
	const path = indexExists ? indexPath : `<memory index (not yet created at ${indexPath})>`;
	return [{ path, content: reconciled }];
}

function listMemoryFiles(memoryDir: string): string[] {
	try {
		return readdirSync(memoryDir)
			.filter((name) => {
				if (name === "_index.md") return false;
				if (!name.endsWith(".md")) return false;
				try {
					return statSync(join(memoryDir, name)).isFile();
				} catch {
					return false;
				}
			})
			.sort();
	} catch {
		return [];
	}
}

/** Options for {@link getMainAgentGuidelines}. */
export interface MainAgentGuidelinesOptions {
	/** Path to the soul file, so the agent can edit it. */
	soulPath?: string;
	/** True when the soul file is still the untouched default template. */
	soulUninitialized?: boolean;
}

/** Main-specific instructions only. CLI commands document their own mechanics. */
export function getMainAgentGuidelines(memoryDir: string, options?: MainAgentGuidelinesOptions): string[] {
	const guidelines: string[] = [];
	if (options?.soulPath) {
		if (options.soulUninitialized) {
			guidelines.push(
				`${options.soulPath} has [NOT YET DEFINED] fields. The app may ask one optional _interact question. Respect skips, do not interrupt work or repeat onboarding.`,
			);
		}
		guidelines.push(`When asked to update your personality, name or voice, save confirmed choices immediately in ${options.soulPath}. Leave unknowns unspecified.`);
	}
	guidelines.push(
		`As a persistent agent, keep lasting preferences confirmed by the user in ${join(memoryDir, "user-profile.md")} (About the User). Never store secrets, guesses or temporary choices. Delegation results are not user preferences.`,
		"Reserve _context remember for explicitly requested scoped or expiring pins. Keep project details in the project workspace. Avoid duplicate records.",
		`Read relevant topic files from ${memoryDir} on demand with _read. Merge related facts by topic under descriptive filenames. Maintain _index.md (- filename.md — summary). Keep important topics first and summaries short. Resolve conflicting facts with the user.`,
		"Optionally log milestones once in memory/journal/YYYY-MM-DD.md (local date). Identity, profile and index refresh on the next regular prompt.",
	);
	return guidelines;
}

// ── First-run greeting ─────────────────────────────────────────────────────

/**
 * Prefix of the app-sent message that kicks off the first-run greeting. The
 * message is a regular USER_MESSAGE (LLM turns need one) that UIs hide and
 * session titles skip.
 */
export const MAIN_GREETING_PREFIX = "[main_greeting]\n";

export function isMainGreetingMessage(text: unknown): boolean {
	return typeof text === "string" && text.startsWith(MAIN_GREETING_PREFIX);
}

function greetingMarkerPath(mainDir: string): string {
	return join(mainDir, ".greet-pending");
}

/**
 * A greeting is pending after SOUL.md was (re)created from the template —
 * first run, or the user deleted it to start over. Installs whose soul file
 * predates this marker are never greeted unprompted.
 */
export function isMainGreetingPending(mainDir: string): boolean {
	return existsSync(greetingMarkerPath(mainDir));
}

export function setMainGreetingPending(mainDir: string, pending: boolean): void {
	if (pending) writeFileSync(greetingMarkerPath(mainDir), `${new Date().toISOString()}\n`, "utf-8");
	else rmSync(greetingMarkerPath(mainDir), { force: true });
}

/** One optional question. Later preferences come from ordinary conversation. */
export function buildMainGreetingPrompt(locale?: string): string {
	const language = locale?.trim() || "the user's language";
	return `${MAIN_GREETING_PREFIX}${JSON.stringify({ locale: locale?.trim() || undefined })}
This private app message starts a fresh introduction. Ignore previous identity answers. Greet the user briefly in ${language} as their new personal Pizza agent.
Ask only what they would like to call you. Offer 4 short names in one skippable card. Use just the names as option labels. The app adds free text. Use no other tools or follow-up questions. End the turn immediately after showing the card.
_interact show <<'JSON'
{"title":"<question>","fields":[{"id":"name","type":"select","label":"<question>","options":[{"id":"a","label":"<name>"}]}],"allowSkip":true}
JSON
If the user chooses a name, check Identity first. If missing, save the name immediately in SOUL.md under # Identity as "Name: <name>", preserving any defined preferences. Omit empty template sections. Briefly acknowledge and help with their task. If skipped or the user moves on, just continue without saving a name.`;
}

// ── Single-instance lockfile ───────────────────────────────────────────────

export interface MainAgentLock {
	release(): void;
}

/**
 * Contents of a pid lockfile (JSON). Callers may attach extra metadata —
 * e.g. which gateway owns a main agent — so a conflicting process can tell
 * the user (and the desktop) WHO holds the lock and where to reach it.
 */
export interface PidLockInfo {
	pid: number;
	/** Epoch ms when the owning process started — detects PID reuse. */
	startedAt: number;
	[key: string]: unknown;
}

export function isProcessAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		// ESRCH = no such process; EPERM = exists but not ours (treat as alive)
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

function processStartedAt(): number {
	return Math.round(Date.now() - process.uptime() * 1000);
}

/** `ps etime` has 1s resolution and `startedAt` derives from process.uptime(). */
const START_TIME_TOLERANCE_MS = 15_000;

/** OS-reported start time of `pid` (epoch ms), or undefined if unknown. */
export function osProcessStartedAt(pid: number): number | undefined {
	if (process.platform === "win32") return undefined;
	try {
		const out = execFileSync("ps", ["-o", "etime=", "-p", String(pid)], {
			encoding: "utf-8",
			stdio: ["ignore", "pipe", "ignore"],
			timeout: 2000,
			windowsHide: true,
		}).trim();
		// [[dd-]hh:]mm:ss
		const m = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(out);
		if (!m) return undefined;
		const seconds = ((Number(m[1] ?? 0) * 24 + Number(m[2] ?? 0)) * 60 + Number(m[3])) * 60 + Number(m[4]);
		return Date.now() - seconds * 1000;
	} catch {
		return undefined;
	}
}

export function readPidLock(lockPath: string): PidLockInfo | null {
	try {
		const parsed = JSON.parse(readFileSync(lockPath, "utf-8")) as PidLockInfo;
		return Number.isInteger(parsed.pid) && typeof parsed.startedAt === "number" ? parsed : null;
	} catch {
		return null;
	}
}

/**
 * True if the lock's owner is still the process that wrote it. A bare
 * liveness check is not enough: after a crash or reboot the recorded pid can
 * be reused by an unrelated process, which would otherwise hold the lock
 * forever. The live pid must also have started at the recorded time.
 */
export function isPidLockOwnerAlive(info: PidLockInfo): boolean {
	if (!isProcessAlive(info.pid)) return false;
	const actual = osProcessStartedAt(info.pid);
	return actual === undefined || Math.abs(actual - info.startedAt) <= START_TIME_TOLERANCE_MS;
}

const LOCK_RELEASE_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

/**
 * Core single-writer lockfile: write our pid (plus `meta`) to `lockPath`
 * (exclusive create), reclaiming it if the recorded owner is no longer alive
 * — or, via `reclaimLive`, if the caller decides a live owner may be
 * superseded. The returned handle releases on call, on `exit`, and on
 * SIGINT/SIGTERM/SIGHUP — so a process killed by a signal (e.g. the Bun
 * --compile sidecar) still frees the lock.
 *
 * Returns null if another LIVE process holds it. Best-effort: a permission
 * error or a missing directory gives up (null) rather than throwing.
 *
 * Shared by {@link acquireMainLock} (one main agent),
 * {@link acquireWorkspaceLock} (one active driver per workspace) and the
 * gateway lock (one gateway per agent dir).
 */
export function acquirePidLock(
	lockPath: string,
	meta: Record<string, unknown> = {},
	options: { reclaimLive?: (owner: PidLockInfo) => boolean } = {},
): MainAgentLock | null {
	const content = JSON.stringify({ ...meta, pid: process.pid, startedAt: processStartedAt() });
	try {
		writeFileSync(lockPath, content, { encoding: "utf-8", flag: "wx" });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
			return null;
		}
		// A lock file is present. Reclaim it if its owner is dead, unreadable,
		// ourselves (re-entrant call), or explicitly superseded by the caller.
		const owner = readPidLock(lockPath);
		if (owner && owner.pid !== process.pid && isPidLockOwnerAlive(owner) && !options.reclaimLive?.(owner)) {
			return null;
		}
		try {
			writeFileSync(lockPath, content, "utf-8");
		} catch {
			return null;
		}
	}

	let released = false;
	const release = (): void => {
		if (released) return;
		released = true;
		process.off("exit", release);
		for (const signal of LOCK_RELEASE_SIGNALS) process.off(signal, release);
		if (readPidLock(lockPath)?.pid === process.pid) {
			rmSync(lockPath, { force: true });
		}
	};

	process.once("exit", release);
	// Belt-and-suspenders: in some runtimes (notably the Bun --compile binary
	// used as the desktop sidecar) `process.on("exit")` can be skipped or
	// fired late if the process is killed by a signal. Hook SIGINT/SIGTERM/
	// SIGHUP explicitly so the lock is released promptly and a fresh process
	// can take over without hitting a stale-lock path. The `release()`
	// guard makes the redundant exit-path call a no-op.
	for (const signal of LOCK_RELEASE_SIGNALS) process.once(signal, release);

	return { release };
}

/**
 * Acquire a best-effort single-instance lock for the main agent.
 * Returns a lock handle on success, or null if another live instance holds it.
 * A stale lock (owning process no longer alive) is reclaimed automatically.
 *
 * `meta` is recorded in the lockfile — the main agent stores the gateway
 * that spawned it, so a conflicting client can stop or reuse that gateway
 * instead of killing a process the gateway would immediately respawn.
 */
export function acquireMainLock(mainDir: string, meta: Record<string, unknown> = {}): MainAgentLock | null {
	mkdirSync(mainDir, { recursive: true });
	return acquirePidLock(getMainLockPath(mainDir), meta);
}

export function getMainLockPath(mainDir: string): string {
	return join(mainDir, ".lock");
}

/**
 * Acquire a single-writer lock for a workspace — ensures only one Pizza
 * process actively drives a given workspace's session at a time. Without this,
 * a direct-mode sidecar and a gateway-pooled agent (or two CLI runs) on the
 * same workspace would both write turns concurrently and interleave events.
 *
 * `workspaceDir` is the per-workspace directory (e.g.
 * `~/.pizza/agent/workspaces/<id>/`); the caller is responsible for creating
 * it. The lock lives at `<workspaceDir>/.lock`, auto-released on exit/signal,
 * and stale locks are reclaimed via pid liveness — same machinery as the main
 * agent lock. Returns null if another live process holds it.
 */
export function acquireWorkspaceLock(workspaceDir: string): MainAgentLock | null {
	return acquirePidLock(join(workspaceDir, ".lock"));
}


/**
 * Persistent ("main") agent support.
 *
 * The main agent is a single, long-lived coding companion that lives in its own
 * working directory (default `~/.pizza/main`). Unlike per-project workspaces it
 * has an identity ("soul") file and a long-term memory library that are injected
 * into the system prompt on every session boundary.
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
import { basename, join } from "node:path";
import { APP_NAME, getMainMemoryDir, getMainSoulPath } from "../../config.js";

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
function buildDefaultSoulTemplate(_appName: string): string {
	return `---
description: Soul not yet defined — talk to your agent to define its identity.
tags: [identity, soul, persistent-agent, memory]
---
# Identity

${SOUL_PLACEHOLDER_MARKER}

This soul file is a placeholder. The user has not yet defined who you are.
When the user describes what they want (a name, a role, a tone, values they
want you to hold, a language they want you to speak), write their choices into
this file using the _write or _edit command. The user can also edit this file
directly.

# Language

${SOUL_PLACEHOLDER_MARKER}

The language(s) you should use when talking to the user. Can be a single
language (e.g. "中文", "English") or a preference (e.g. "match the user's
language", "English for code, 中文 for chat").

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

This file indexes the long-term memory library. Each entry links a memory file
to a short summary so the agent knows what exists without loading everything.

user-profile.md is a first-class document (like SOUL.md): its content is always
in the prompt, so it needs no index entry. List topic memory files here.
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
		writeFileSync(soulPath, buildDefaultSoulTemplate(APP_NAME), "utf-8");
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

/**
 * Append consistency notes to the raw index content so the agent always sees an
 * accurate picture of the memory directory even if `_index.md` drifted.
 *
 * Only filenames that appear as the first token of a list item (`- foo.md ...`)
 * are treated as indexed entries, so prose mentions of `README.md` inside a
 * description do not produce false "stale" reports.
 */
function reconcileIndex(indexContent: string, memoryFiles: string[]): string {
	const listedFiles = new Set<string>();
	// Match the first filename-like token of each bullet list item. Anchoring
	// to the start of a line + bullet avoids matching `.md` mentions in prose.
	for (const match of indexContent.matchAll(/^\s*[-*]\s+([A-Za-z0-9._-]+\.md)\b/gm)) {
		listedFiles.add(basename(match[1]));
	}

	// user-profile.md is not a topic memory — its content is always injected,
	// so an index entry is optional and its absence must not be flagged.
	const unindexed = memoryFiles.filter(
		(file) => file !== "user-profile.md" && !listedFiles.has(file),
	);
	const stale = [...listedFiles].filter(
		(file) => file !== "_index.md" && !memoryFiles.includes(file),
	);

	let result = indexContent.trimEnd();
	if (unindexed.length > 0 || stale.length > 0) {
		result += "\n\n<!-- consistency check (auto-generated) -->";
		for (const file of unindexed) {
			result += `\n- ${file} (unindexed)`;
		}
		for (const file of stale) {
			result += `\n- ${file} (stale — listed but not found on disk)`;
		}
	}

	return result.length > 0 ? `${result}\n` : "";
}

/** Options for {@link getMainAgentGuidelines}. */
export interface MainAgentGuidelinesOptions {
	/** Path to the soul file, so the agent can edit it. */
	soulPath?: string;
	/** True when the soul file is still the untouched default template. */
	soulUninitialized?: boolean;
}

/**
 * Guidelines appended to the system prompt when running as the main agent.
 *
 * When `soulUninitialized` is true, an extra guideline is prepended instructing
 * the agent to proactively invite the user to define its identity — either by
 * editing the soul file directly or by describing what they want in
 * conversation, in which case the agent updates the file itself.
 */
export function getMainAgentGuidelines(
	memoryDir: string,
	options?: MainAgentGuidelinesOptions,
): string[] {
	const guidelines: string[] = [];

	if (options?.soulUninitialized && options?.soulPath) {
		guidelines.push(
			`Your soul file (${options.soulPath}) still contains [NOT YET DEFINED]. Offer a short, optional introduction when it fits the conversation; do not interrupt the user's task or require onboarding before helping. Your identity and the known user facts are already in this prompt (Identity and About the User sections) — ask only for information that is actually missing. If _interact is available, discover its help and use one small, skippable dynamic card with questions suited to this user. Do not use a fixed sequence, repeat answered questions, or insist on a name. Let the user answer in chat or decline. Discover _interact capabilities before suggesting account connections; offer them when relevant to the user's needs, never connect automatically. Exception: after an app-sent ${MAIN_GREETING_PREFIX.trim()} message, follow its guided introduction (one question card at a time) until it finishes or the user moves on.`,
		);
	}

	if (options?.soulPath) {
		guidelines.push(
			`When the user asks you to remember a preference, save stable user facts to ${join(memoryDir, "user-profile.md")} (the About the User section in this prompt). When they ask to update your personality or change your voice/values, edit your soul file at ${options.soulPath} with the _write or _edit command. Treat the soul as your self-definition: keep it concise and meaningful. Persist explicit identity changes to the soul and user preferences to the user profile file; do not mix the two or treat unanswered cards as facts.`,
		);
	}

	guidelines.push(
		"You are a persistent agent: your identity lives in the Identity section, stable user facts in the About the User section, and your long-term memory index is in the Long-Term Memory section of this prompt.",
		"Before starting a new topic, review the relevant long-term memory; the index is in the prompt, read the specific memory file with the _read command when you need details.",
		`When you learn a stable fact about the user, write it to ${join(memoryDir, "user-profile.md")} (no index entry needed — it is always in this prompt); for other topics, create a new file under ${memoryDir} and add it to _index.md.`,
		`When you notice outdated or inaccurate information in memory, update or delete the corresponding file under ${memoryDir} and keep _index.md in sync.`,
		`At a meaningful milestone or natural session boundary, you may append a short factual entry to ${join(memoryDir, "journal")}/YYYY-MM-DD.md using the user's local calendar date. Read existing entries first; avoid duplicates, raw logs, secrets, invented feelings, or filler just because a day passed. Keep journals separate from the topic index; promote only durable findings into topic memories.`,
		"Memory you write during a session — including the soul and user profile — is loaded into the system prompt at the next session boundary (after _session_split), not immediately.",
		"You can delegate a task to a sub-agent in another project directory (workspace) with the built-in `_tell` cli command. Run `_tell list` first to see which workspaces are available — each shows a name (the last path component, e.g. \"web\"), its cwd, and metadata. Then `_tell send --to <name> --message \"...\"` (or a project path) to hand off the task. The target agent runs in its own workspace (kept alive by the gateway) and only its reply enters this conversation — keep other projects' context out of this conversation by delegating instead of handling them inline. When running multiple tasks in parallel on the same Git repository, create isolated worktrees with `_worktree create <branch> --repo <repo>` first and delegate each task to its own worktree path.",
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

/**
 * Build the app-sent message that asks the main agent to greet the user and
 * walk them through a short, skippable guided introduction with choice cards.
 */
export function buildMainGreetingPrompt(locale?: string): string {
	const language = locale?.trim() || "the user's system language";
	const product = APP_NAME.charAt(0).toUpperCase() + APP_NAME.slice(1);
	return `${MAIN_GREETING_PREFIX}${JSON.stringify({ locale: locale?.trim() || undefined })}
The app sent this message because your identity was just created from scratch — the user is meeting you for the first time, or reset you to start over. This is a fresh start: earlier messages, cards and answers in this conversation do not define who you are now and must not be reused or inspected. The user did not type this message — never quote or mention it.
Run a short, warm guided introduction in ${language}. Ask these questions in this order, one card per turn — first who you are, then how you will work for them:
  Q1. What should the user call you? Offer 4–5 short, friendly name suggestions.
  Q2. What personality / tone should you have? (for example concise and efficient, warm and patient, playful, rigorous and professional)
  Q3. What do they most want help with? (for example coding, researching and organizing information, writing, planning and reminders, automating repetitive work)
  Q4. How do they prefer results delivered? Tailor the options to the Q3 answer.
1. Greet the user in one or two short sentences: say hi, say you are their new personal ${product} agent and do not have a name yet, and lead into Q1. No lists, no feature tour.
2. In the same turn, ask Q1 with \`_interact show\`: one single-select card whose title and field label are the same short question, with 4–5 concrete options and allowSkip true. Do not add an "Other" option; the app adds it (users type their own answer there).
3. As soon as the card tool returns, end your turn immediately: no further text, no "waiting for you" filler, and no other tool calls (never run \`_interact list\`). Each answer arrives as an [interaction_response] message. Reply with one short sentence that reflects the choice — once you have a name, speak as that name — then ask the next question with a new card. Never repeat a question.
4. If the user skips a card or types something unrelated, end the introduction and help with what they said.
5. After Q4, save your identity to your soul file (Identity: the name, Language: ${language}, Voice/Values: the chosen personality), replacing the [NOT YET DEFINED] sections, and save the user's needs and delivery preference to the user profile. Then summarize in one or two sentences what you will remember and invite their first task.
Do not read files, browse, or run other tools before the first card.
Card format:
_interact show <<'JSON'
{"title":"<question>","fields":[{"id":"choice","type":"select","label":"<question>","options":[{"id":"a","label":"<option>"}]}],"allowSkip":true}
JSON`;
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


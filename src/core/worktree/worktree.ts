/**
 * Git Worktree management for Pizza workspaces.
 *
 * Managed worktrees live under `~/.pizza/worktrees/<repo-name>/<slug>/` by
 * default (overridable via `PIZZA_WORKTREES_DIR` for tests). Each worktree is
 * a first-class Pizza workspace with its own canonical `cwd`, `workspace_id`,
 * `events.sqlite`, and Gateway agent process — enabling true parallel multi-task
 * execution without file or branch collisions.
 */

import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { constants as fsConstants, copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { CONFIG_DIR_NAME, getAgentDir as getDefaultAgentDir } from "../../config.js";
import {
	atomicWriteJson,
	deriveWorkspaceId,
	ensureWorkspaceMeta,
	getWorkspaceMetaPath,
	removeWorkspaceData,
	type WorkspaceWorktreeMeta,
} from "../event-store/workspace.js";

export interface GitWorktreeInspection {
	isGitRepo: boolean;
	isWorktree: boolean;
	repoRoot: string;
	commonGitDir: string;
	repoId: string;
	branch?: string;
	head?: string;
}

export interface GitWorktreeEntry {
	path: string;
	head: string;
	branch?: string;
	detached: boolean;
	bare: boolean;
	isMain: boolean;
	managed: boolean;
	dirtyCount: number;
	ahead: number;
	behind: number;
}

export interface GitWorktreeStatus {
	path: string;
	repoRoot: string;
	repoId: string;
	isMain: boolean;
	branch?: string;
	baseRef?: string;
	dirtyCount: number;
	staged: number;
	unstaged: number;
	untracked: number;
	aheadOfBase: number;
	unpushedCount: number;
	mergedIntoBase: boolean | null;
	safeToRemove: boolean;
	reasons: string[];
}

export interface WorktreeProjectConfig {
	copyFiles?: string[];
	setupCommand?: string;
}

export interface CreateWorktreeOptions {
	repoCwd: string;
	branch?: string;
	baseRef?: string;
	slug?: string;
	targetDir?: string;
	displayName?: string;
	createdBy?: "user" | "agent" | "delegation";
	runSetup?: boolean;
	agentDir?: string;
}

export interface CreateWorktreeResult {
	path: string;
	workspaceId: string;
	repoRoot: string;
	repoId: string;
	branch: string;
	baseRef: string;
	managed: boolean;
	copiedFiles: string[];
	setup?: { ran: boolean; ok: boolean; output: string };
}

export interface RemoveWorktreeOptions {
	worktreeCwd: string;
	baseRef?: string;
	deleteBranch?: boolean;
	force?: boolean;
	agentDir?: string;
	/** Optional hook called before git removal to stop any pooled agent holding open files. */
	stopAgent?: (cwd: string) => Promise<void>;
}

export interface RemoveWorktreeResult {
	path: string;
	repoRoot: string;
	branch?: string;
	branchDeleted: boolean;
	workspaceDataRemoved: boolean;
}

/** Root directory for Pizza-managed worktrees: `~/.pizza/worktrees`. */
export function getManagedWorktreesRoot(): string {
	const override = process.env.PIZZA_WORKTREES_DIR?.trim();
	if (override) {
		if (override === "~") return homedir();
		if (override.startsWith("~/")) return join(homedir(), override.slice(2));
		return resolve(override);
	}
	return join(homedir(), CONFIG_DIR_NAME, "worktrees");
}

/** Canonical path helper (native realpath-resolved when existing, forward slashes). */
export function canonicalPath(p: string): string {
	let resolved: string;
	try {
		resolved = typeof realpathSync.native === "function" ? realpathSync.native(p) : realpathSync(p);
	} catch {
		resolved = resolve(p);
	}
	const forward = resolved.replace(/\\/g, "/");
	return process.platform === "win32" ? forward.toLowerCase() : forward;
}

/** Stable identifier for a repository derived from its git common directory. */
export function deriveRepoId(commonGitDir: string): string {
	const canonical = canonicalPath(commonGitDir);
	return `repo_${createHash("sha256").update(canonical).digest("hex").slice(0, 12)}`;
}

/** Sanitize a branch name or label into a clean filesystem directory slug. */
export function slugifyWorktreeName(raw: string): string {
	const cleaned = raw
		.trim()
		.toLowerCase()
		.replace(/^refs\/heads\//, "")
		.replace(/[^a-z0-9._-]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.replace(/-{2,}/g, "-");
	return cleaned.slice(0, 64) || `wt-${Date.now().toString(36)}`;
}

function runGit(cwd: string, args: string[]): string {
	return execFileSync("git", args, {
		cwd,
		encoding: "utf8",
		env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
		stdio: ["ignore", "pipe", "pipe"],
		windowsHide: true,
	});
}

function tryRunGit(cwd: string, args: string[]): string | null {
	const res = spawnSync("git", args, {
		cwd,
		encoding: "utf8",
		env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
		stdio: ["ignore", "pipe", "pipe"],
		windowsHide: true,
	});
	if (res.status !== 0) return null;
	return res.stdout ?? "";
}

function isUnderManagedRoot(dirPath: string): boolean {
	const root = canonicalPath(getManagedWorktreesRoot()).replace(/\/+$/, "");
	const target = canonicalPath(dirPath);
	return target === root || target.startsWith(`${root}/`);
}

/** Inspect whether `cwd` belongs to a git repo and whether it is a linked worktree. */
export function inspectGitWorktree(cwd: string): GitWorktreeInspection | null {
	if (!cwd || !existsSync(cwd)) return null;
	const topRaw = tryRunGit(cwd, ["rev-parse", "--show-toplevel"]);
	if (!topRaw) return null;
	const topLevel = resolve(topRaw.trim());
	const commonRaw = tryRunGit(cwd, ["rev-parse", "--git-common-dir"]);
	if (!commonRaw) return null;
	const commonGitDir = resolve(cwd, commonRaw.trim());
	const gitDirRaw = tryRunGit(cwd, ["rev-parse", "--git-dir"]);
	const gitDir = gitDirRaw ? resolve(cwd, gitDirRaw.trim()) : commonGitDir;

	const isWorktree = canonicalPath(gitDir) !== canonicalPath(commonGitDir);
	// For non-bare repos, commonGitDir is `<mainWorktree>/.git`.
	const repoRoot = basename(commonGitDir) === ".git" ? dirname(commonGitDir) : topLevel;
	const branch = tryRunGit(cwd, ["symbolic-ref", "--quiet", "--short", "HEAD"])?.trim() || undefined;
	const head = tryRunGit(cwd, ["rev-parse", "--short", "HEAD"])?.trim() || undefined;

	return {
		isGitRepo: true,
		isWorktree,
		repoRoot,
		commonGitDir,
		repoId: deriveRepoId(commonGitDir),
		branch,
		head,
	};
}

function countStatusEntries(cwd: string): { staged: number; unstaged: number; untracked: number; total: number } {
	const raw = tryRunGit(cwd, ["status", "--porcelain=v1", "-z"]);
	if (!raw) return { staged: 0, unstaged: 0, untracked: 0, total: 0 };
	let staged = 0;
	let unstaged = 0;
	let untracked = 0;
	let total = 0;
	const parts = raw.split("\0");
	for (let i = 0; i < parts.length; i++) {
		const rec = parts[i];
		if (!rec || rec.length < 3) continue;
		const xy = rec.slice(0, 2);
		total += 1;
		if (xy === "??") {
			untracked += 1;
		} else {
			if (xy[0] !== " " && xy[0] !== "?") staged += 1;
			if (xy[1] !== " " && xy[1] !== "?") unstaged += 1;
		}
		// Rename/copy entries carry an extra NUL-terminated original path.
		if (xy[0] === "R" || xy[0] === "C") i += 1;
	}
	return { staged, unstaged, untracked, total };
}

function readAheadBehind(cwd: string): { ahead: number; behind: number } {
	const raw = tryRunGit(cwd, ["rev-list", "--left-right", "--count", "HEAD...@{upstream}"])?.trim();
	if (!raw) return { ahead: 0, behind: 0 };
	const [a, b] = raw.split("\t");
	const ahead = Number.parseInt(a ?? "0", 10);
	const behind = Number.parseInt(b ?? "0", 10);
	return {
		ahead: Number.isFinite(ahead) ? ahead : 0,
		behind: Number.isFinite(behind) ? behind : 0,
	};
}

/** List all git worktrees belonging to `repoCwd`'s repository. */
export function listGitWorktrees(repoCwd: string): GitWorktreeEntry[] {
	const inspection = inspectGitWorktree(repoCwd);
	if (!inspection) {
		throw new Error(`Not a git repository: ${repoCwd}`);
	}
	const raw = runGit(inspection.repoRoot, ["worktree", "list", "--porcelain"]);
	const entries: GitWorktreeEntry[] = [];
	const blocks = raw
		.trim()
		.split(/\r?\n\r?\n/)
		.filter((b) => b.trim().length > 0);

	const mainCanon = canonicalPath(inspection.repoRoot);
	for (let idx = 0; idx < blocks.length; idx++) {
		const lines = blocks[idx]!.split(/\r?\n/);
		let wtPath = "";
		let head = "";
		let branch: string | undefined;
		let detached = false;
		let bare = false;
		for (const line of lines) {
			if (line.startsWith("worktree ")) {
				wtPath = resolve(line.slice("worktree ".length).trim());
			} else if (line.startsWith("HEAD ")) {
				head = line.slice("HEAD ".length).trim().slice(0, 7);
			} else if (line.startsWith("branch ")) {
				branch = line.slice("branch ".length).trim().replace(/^refs\/heads\//, "");
			} else if (line === "detached") {
				detached = true;
			} else if (line === "bare") {
				bare = true;
			}
		}
		if (!wtPath) continue;
		const exists = existsSync(wtPath);
		const isMain = idx === 0 || canonicalPath(wtPath) === mainCanon;
		const counts = exists && !bare ? countStatusEntries(wtPath) : { total: 0 };
		const ab = exists && !bare ? readAheadBehind(wtPath) : { ahead: 0, behind: 0 };
		entries.push({
			path: wtPath,
			head,
			branch,
			detached,
			bare,
			isMain,
			managed: !isMain && isUnderManagedRoot(wtPath),
			dirtyCount: counts.total,
			ahead: ab.ahead,
			behind: ab.behind,
		});
	}
	return entries;
}

function detectDefaultBaseRef(repoRoot: string): string {
	const sym = tryRunGit(repoRoot, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"])?.trim();
	if (sym) return sym;
	for (const candidate of ["main", "master"]) {
		if (tryRunGit(repoRoot, ["rev-parse", "--verify", "--quiet", `refs/heads/${candidate}`]) !== null) {
			return candidate;
		}
	}
	return tryRunGit(repoRoot, ["symbolic-ref", "--quiet", "--short", "HEAD"])?.trim() || "HEAD";
}

/** Inspect safety status of a worktree before merging or removing it. */
export function getWorktreeStatus(worktreeCwd: string, explicitBaseRef?: string): GitWorktreeStatus {
	const inspection = inspectGitWorktree(worktreeCwd);
	if (!inspection) {
		throw new Error(`Not a git repository: ${worktreeCwd}`);
	}
	const baseRef = explicitBaseRef?.trim() || detectDefaultBaseRef(inspection.repoRoot);
	const counts = countStatusEntries(worktreeCwd);
	const { ahead: unpushedCount } = readAheadBehind(worktreeCwd);

	let aheadOfBase = 0;
	let mergedIntoBase: boolean | null = null;
	if (baseRef) {
		const countStr = tryRunGit(worktreeCwd, ["rev-list", "--count", `${baseRef}..HEAD`])?.trim();
		if (countStr !== undefined && countStr !== null) {
			const parsed = Number.parseInt(countStr, 10);
			if (Number.isFinite(parsed)) {
				aheadOfBase = parsed;
				mergedIntoBase = parsed === 0;
			}
		}
	}

	const reasons: string[] = [];
	if (!inspection.isWorktree) reasons.push("This is the repository's main working tree (cannot be removed as a worktree).");
	if (counts.total > 0) reasons.push(`${counts.total} uncommitted file change(s)`);
	if (unpushedCount > 0) reasons.push(`${unpushedCount} unpushed commit(s) ahead of upstream`);
	if (mergedIntoBase === false && aheadOfBase > 0) {
		reasons.push(`${aheadOfBase} commit(s) not merged into ${baseRef}`);
	}

	return {
		path: resolve(worktreeCwd),
		repoRoot: inspection.repoRoot,
		repoId: inspection.repoId,
		isMain: !inspection.isWorktree,
		branch: inspection.branch,
		baseRef,
		dirtyCount: counts.total,
		staged: counts.staged,
		unstaged: counts.unstaged,
		untracked: counts.untracked,
		aheadOfBase,
		unpushedCount,
		mergedIntoBase,
		safeToRemove: inspection.isWorktree && counts.total === 0 && unpushedCount === 0 && mergedIntoBase !== false,
		reasons,
	};
}

function readWorktreeProjectConfig(repoRoot: string): WorktreeProjectConfig | null {
	const cfgPath = join(repoRoot, ".pizza", "worktree.json");
	if (!existsSync(cfgPath)) return null;
	try {
		const raw = JSON.parse(readFileSync(cfgPath, "utf8")) as unknown;
		if (!raw || typeof raw !== "object") return null;
		const obj = raw as Record<string, unknown>;
		const copyFiles = Array.isArray(obj.copyFiles)
			? obj.copyFiles.filter((f): f is string => typeof f === "string" && f.trim().length > 0)
			: undefined;
		const setupCommand = typeof obj.setupCommand === "string" && obj.setupCommand.trim()
			? obj.setupCommand.trim()
			: undefined;
		return { copyFiles, setupCommand };
	} catch {
		return null;
	}
}

function copyProjectFiles(repoRoot: string, destRoot: string, copyFiles: string[]): string[] {
	const copied: string[] = [];
	const repoCanon = resolve(repoRoot);
	for (const rel of copyFiles) {
		if (isAbsolute(rel)) continue;
		const src = resolve(repoCanon, rel);
		const checkRel = relative(repoCanon, src);
		if (!checkRel || checkRel.startsWith("..") || isAbsolute(checkRel)) continue;
		if (!existsSync(src)) continue;
		try {
			if (!statSync(src).isFile()) continue;
			const dst = resolve(destRoot, checkRel);
			mkdirSync(dirname(dst), { recursive: true });
			try {
				copyFileSync(src, dst, fsConstants.COPYFILE_FICLONE);
			} catch {
				copyFileSync(src, dst);
			}
			copied.push(checkRel);
		} catch {
			// Best-effort copy; never fail worktree creation on optional file.
		}
	}
	return copied;
}

function pickUniqueTargetDir(baseDir: string): string {
	if (!existsSync(baseDir)) return baseDir;
	for (let i = 2; i <= 99; i++) {
		const candidate = `${baseDir}-${i}`;
		if (!existsSync(candidate)) return candidate;
	}
	return `${baseDir}-${Date.now().toString(36)}`;
}

/**
 * Create a new Git worktree, register its Pizza workspace metadata, copy any
 * configured `.pizza/worktree.json` files, and optionally run `setupCommand`.
 */
export function createGitWorktree(options: CreateWorktreeOptions): CreateWorktreeResult {
	const inspection = inspectGitWorktree(options.repoCwd);
	if (!inspection) {
		throw new Error(`Not a git repository: ${options.repoCwd}`);
	}
	const repoRoot = inspection.repoRoot;
	const repoName = slugifyWorktreeName(basename(repoRoot));
	const baseRef = options.baseRef?.trim() || inspection.branch || detectDefaultBaseRef(repoRoot);

	const rawBranch = options.branch?.trim();
	const slugSource = options.slug?.trim() || rawBranch || `task-${Date.now().toString(36).slice(-5)}`;
	const slug = slugifyWorktreeName(slugSource);
	const branch = rawBranch || `pizza/${slug}`;

	const managed = !options.targetDir?.trim();
	let targetPath: string;
	if (managed) {
		const managedParent = join(getManagedWorktreesRoot(), repoName);
		mkdirSync(managedParent, { recursive: true });
		targetPath = pickUniqueTargetDir(join(managedParent, slug));
	} else {
		targetPath = resolve(options.targetDir!.trim());
		if (existsSync(targetPath)) {
			throw new Error(`Target directory already exists: ${targetPath}`);
		}
		mkdirSync(dirname(targetPath), { recursive: true });
	}

	// Check whether `branch` already exists as a local branch.
	const branchExists = tryRunGit(repoRoot, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]) !== null;
	if (branchExists) {
		runGit(repoRoot, ["worktree", "add", targetPath, branch]);
	} else {
		runGit(repoRoot, ["worktree", "add", "-b", branch, targetPath, baseRef]);
	}

	const agentDir = options.agentDir ?? getDefaultAgentDir();
	const workspaceId = deriveWorkspaceId(targetPath);
	const existingMeta = ensureWorkspaceMeta(workspaceId, targetPath, agentDir);
	const worktreeMeta: WorkspaceWorktreeMeta = {
		repo_root: repoRoot,
		repo_id: inspection.repoId,
		branch,
		base_ref: baseRef,
		managed,
		created_by: options.createdBy ?? "user",
	};
	const displayName = options.displayName?.trim() || undefined;
	atomicWriteJson(getWorkspaceMetaPath(workspaceId, agentDir), {
		...existingMeta,
		cwd: targetPath,
		last_accessed_at: Date.now(),
		...(displayName ? { display_name: displayName } : {}),
		worktree: worktreeMeta,
	});

	const projectCfg = readWorktreeProjectConfig(repoRoot);
	const copiedFiles = projectCfg?.copyFiles ? copyProjectFiles(repoRoot, targetPath, projectCfg.copyFiles) : [];

	let setup: CreateWorktreeResult["setup"];
	if (options.runSetup !== false && projectCfg?.setupCommand) {
		const res = spawnSync(projectCfg.setupCommand, {
			cwd: targetPath,
			shell: true,
			encoding: "utf8",
			timeout: 5 * 60_000,
			windowsHide: true,
		});
		const combined = `${res.stdout ?? ""}${res.stderr ?? ""}`.trim();
		setup = {
			ran: true,
			ok: res.status === 0,
			output: combined.slice(-1500),
		};
	}

	return {
		path: targetPath,
		workspaceId,
		repoRoot,
		repoId: inspection.repoId,
		branch,
		baseRef,
		managed,
		copiedFiles,
		setup,
	};
}

/**
 * Safely remove a Git worktree, stop its Gateway agent, optionally delete its
 * local branch, and delete its stored Pizza workspace data (`events.sqlite` +
 * `meta.json`).
 */
export async function removeGitWorktree(options: RemoveWorktreeOptions): Promise<RemoveWorktreeResult> {
	const targetPath = resolve(options.worktreeCwd);
	const agentDir = options.agentDir ?? getDefaultAgentDir();
	let effectiveBaseRef = options.baseRef;
	if (!effectiveBaseRef) {
		try {
			const metaPath = getWorkspaceMetaPath(targetPath, agentDir);
			if (existsSync(metaPath)) {
				const parsed = JSON.parse(readFileSync(metaPath, "utf-8")) as { worktree?: { base_ref?: string } };
				if (typeof parsed.worktree?.base_ref === "string" && parsed.worktree.base_ref.trim()) {
					effectiveBaseRef = parsed.worktree.base_ref.trim();
				}
			}
		} catch {
			// Ignore unreadable meta.json and fall back to default base detection.
		}
	}
	const status = getWorktreeStatus(targetPath, effectiveBaseRef);
	if (status.isMain) {
		throw new Error(`Refusing to remove main repository working tree: ${targetPath}`);
	}

	if (!options.force) {
		const blockers: string[] = [];
		if (status.dirtyCount > 0) blockers.push(`${status.dirtyCount} uncommitted file change(s)`);
		if (status.unpushedCount > 0) blockers.push(`${status.unpushedCount} unpushed commit(s)`);
		if (options.deleteBranch && status.mergedIntoBase === false && status.aheadOfBase > 0) {
			blockers.push(`${status.aheadOfBase} commit(s) not merged into ${status.baseRef ?? "base"}`);
		}
		if (blockers.length > 0) {
			throw new Error(
				`Worktree "${targetPath}" has unsaved work (${blockers.join("; ")}). Commit/push/merge first, or pass --force to remove anyway.`,
			);
		}
	}

	if (options.stopAgent) {
		await options.stopAgent(targetPath).catch(() => {});
	}

	const removeArgs = options.force
		? ["worktree", "remove", "--force", targetPath]
		: ["worktree", "remove", targetPath];
	runGit(status.repoRoot, removeArgs);
	tryRunGit(status.repoRoot, ["worktree", "prune"]);

	let branchDeleted = false;
	if (options.deleteBranch && status.branch) {
		const flag = options.force || status.mergedIntoBase === true ? "-D" : "-d";
		const deleted = tryRunGit(status.repoRoot, ["branch", flag, status.branch]);
		branchDeleted = deleted !== null;
	}

	const workspaceDataRemoved = removeWorkspaceData(targetPath, agentDir);

	return {
		path: targetPath,
		repoRoot: status.repoRoot,
		branch: status.branch,
		branchDeleted,
		workspaceDataRemoved,
	};
}

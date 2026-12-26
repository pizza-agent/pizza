/**
 * Workspace Identification and Storage Layout
 *
 * Provides deterministic workspace_id derivation from cwd and the
 * standard storage path structure.
 *
 * Storage layout:
 *   <agentDir>/workspaces/<workspace_id>/
 *     events.sqlite             # Primary event log + session index
 *     meta.json
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, rmdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { getAgentDir as getDefaultAgentDir } from "../../config.js";

/**
 * workspace_id = deterministic hash of canonical cwd
 * Same directory always yields the same workspace_id.
 */
export function deriveWorkspaceId(cwd: string): string {
	const canonical = resolve(cwd).replace(/\\/g, "/");
	return `ws_${createHash("sha256").update(canonical).digest("hex").slice(0, 12)}`;
}

/**
 * Returns the workspace directory:
 *   <agentDir>/workspaces/<workspace_id>/
 */
export function getWorkspaceDir(workspaceId: string, agentDir: string = getDefaultAgentDir()): string {
	const dir = join(agentDir, "workspaces", workspaceId);
	if (!existsSync(dir)) {
		mkdirSync(dir, { recursive: true });
	}
	return dir;
}

/** Returns the primary SQLite event database path for a workspace.
 *  Pure path computation — deliberately does NOT go through getWorkspaceDir,
 *  whose mkdir side effect would fabricate empty workspace dirs for read-only
 *  existence checks (session listing/reading of deleted or never-created
 *  workspaces). Writers are safe: SqliteEventStore mkdirs the parent itself
 *  when opening the database. */
export function getEventDatabasePath(workspaceId: string, agentDir: string = getDefaultAgentDir()): string {
	return join(agentDir, "workspaces", workspaceId, "events.sqlite");
}

/** Returns the meta.json path for a workspace. */
export function getWorkspaceMetaPath(workspaceId: string, agentDir?: string): string {
	return join(getWorkspaceDir(workspaceId, agentDir), "meta.json");
}

/**
 * Write JSON to `path` atomically (temp file + rename).
 *
 * meta.json is updated by every Pizza process that touches the workspace, so a
 * plain writeFileSync leaves a window where a concurrent reader observes a
 * truncated file and treats the workspace as corrupt. rename(2) is atomic, so
 * readers only ever see the old or the new file — never a partial one.
 */
export function atomicWriteJson(path: string, data: unknown): void {
	const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
	try {
		writeFileSync(tmp, JSON.stringify(data, null, 2), "utf8");
		// POSIX rename replaces atomically. Older Node on Windows could throw
		// EEXIST, so drop a known-existing target first (mirrors scheduler/store).
		if (process.platform === "win32" && existsSync(path)) {
			try {
				unlinkSync(path);
			} catch {
				// Locked target — let the rename below surface the real error.
			}
		}
		renameSync(tmp, path);
	} catch (error) {
		// Never leave the temp file behind on failure.
		try {
			if (existsSync(tmp)) unlinkSync(tmp);
		} catch {
			// Nothing more we can do.
		}
		throw error;
	}
}

/** Metadata tying a workspace to its parent Git repository when it is a worktree. */
export interface WorkspaceWorktreeMeta {
	/** Canonical cwd of the parent repository's main working tree. */
	repo_root: string;
	/** Stable hash of the git common-dir, used to group worktrees of one repo. */
	repo_id: string;
	/** Current/created branch name (omitted for detached HEAD). */
	branch?: string;
	/** Base ref the worktree was branched from (e.g. "main" or "origin/main"). */
	base_ref?: string;
	/** True when created & managed by Pizza under ~/.pizza/worktrees/<repo>/<slug>. */
	managed: boolean;
	/** Origin of creation. */
	created_by?: "user" | "agent" | "delegation";
}

/** Workspace metadata. */
export interface WorkspaceMeta {
	workspace_id: string;
	cwd: string;
	created_at: number;
	last_accessed_at: number;
	/** Optional user-facing label shown in the sidebar instead of basename(cwd). */
	display_name?: string;
	/** Optional Git worktree linkage metadata. */
	worktree?: WorkspaceWorktreeMeta;
	/** True when backed by an auto-created built-in directory under ~/.pizza/spaces/. */
	managed_space?: boolean;
}

/**
 * A discoverable workspace agent known to the local agent directory.
 *
 * Returned by {@link listKnownWorkspaces} so the main agent can enumerate the
 * project directories it has previously worked in (e.g. for the built-in
 * `_tell list` cli command).
 */
export interface KnownWorkspace {
	workspace_id: string;
	cwd: string;
	created_at: number;
	last_accessed_at: number;
	/** Optional user-facing label shown in the sidebar and `_tell list`. */
	display_name?: string;
	/** Optional Git worktree metadata when this workspace is a linked worktree. */
	worktree?: WorkspaceWorktreeMeta;
	/** True when backed by an auto-created built-in directory under ~/.pizza/spaces/. */
	managed_space?: boolean;
	/** Whether the workspace's event database file exists on disk. */
	has_event_db: boolean;
	/** Whether the project directory (cwd) still exists on disk. Workspaces
	 *  whose checkout was deleted or whose /tmp dir was cleaned are stale —
	 *  telling them will fail at spawn time. */
	dir_exists: boolean;
}

/**
 * Enumerate all workspace agents known to `agentDir` by scanning each
 * `workspaces/<id>/meta.json` file under the agent directory.
 *
 * Workspaces whose `meta.json` is unreadable or malformed are skipped. The
 * result is sorted by `last_accessed_at` descending (most recent first) so the
 * most relevant projects appear first. The delegating agent's own working
 * directory (matched by cwd) is excluded — an agent delegates to other
 * projects, never itself.
 */
export function listKnownWorkspaces(agentDir: string = getDefaultAgentDir(), excludeCwd?: string): KnownWorkspace[] {
	const workspacesRoot = join(agentDir, "workspaces");
	if (!existsSync(workspacesRoot)) {
		return [];
	}

	let entries: string[];
	try {
		entries = readdirSync(workspacesRoot);
	} catch {
		return [];
	}

	const known: KnownWorkspace[] = [];
	for (const entry of entries) {
		const metaPath = join(workspacesRoot, entry, "meta.json");
		if (!existsSync(metaPath)) continue;
		try {
			const meta = JSON.parse(readFileSync(metaPath, "utf8")) as WorkspaceMeta;
			if (!meta.workspace_id || !meta.cwd) continue;
			known.push({
				workspace_id: meta.workspace_id,
				cwd: meta.cwd,
				created_at: meta.created_at ?? 0,
				last_accessed_at: meta.last_accessed_at ?? 0,
				...(typeof meta.display_name === "string" && meta.display_name.trim()
					? { display_name: meta.display_name.trim() }
					: {}),
				...(meta.worktree && typeof meta.worktree === "object"
					? { worktree: meta.worktree }
					: {}),
				...(meta.managed_space === true ? { managed_space: true } : {}),
				has_event_db: existsSync(join(workspacesRoot, entry, "events.sqlite")),
				dir_exists: (() => {
					try {
						return statSync(meta.cwd).isDirectory();
					} catch {
						return false;
					}
				})(),
			});
		} catch {
			// skip unreadable / malformed meta
		}
	}

	// Exclude the main agent's own working directory if provided.
	const exclude = excludeCwd ? resolve(excludeCwd).replace(/\\/g, "/") : undefined;
	const filtered = exclude ? known.filter((ws) => resolve(ws.cwd).replace(/\\/g, "/") !== exclude) : known;

	filtered.sort((a, b) => b.last_accessed_at - a.last_accessed_at);
	return filtered;
}

/** Read workspace metadata, creating it if absent. */
export function ensureWorkspaceMeta(workspaceId: string, cwd: string, agentDir?: string): WorkspaceMeta {
	const path = getWorkspaceMetaPath(workspaceId, agentDir);
	if (existsSync(path)) {
		try {
			const raw = readFileSync(path, "utf8");
			return JSON.parse(raw) as WorkspaceMeta;
		} catch {
			// fall through to create
		}
	}
	const meta: WorkspaceMeta = {
		workspace_id: workspaceId,
		cwd,
		created_at: Date.now(),
		last_accessed_at: Date.now(),
	};
	atomicWriteJson(path, meta);
	return meta;
}

/**
 * Remove the stored workspace directory (`<agentDir>/workspaces/<workspace_id>`)
 * including `events.sqlite` and `meta.json`. Used when removing a managed
 * worktree together with its conversation history.
 */
export function removeWorkspaceData(cwd: string, agentDir: string = getDefaultAgentDir()): boolean {
	const workspaceId = deriveWorkspaceId(cwd);
	const dir = join(agentDir, "workspaces", workspaceId);
	if (!existsSync(dir)) return false;
	rmSync(dir, { recursive: true, force: true });
	return true;
}

/**
 * Remove workspace directories that contain no files at all — debris left
 * behind by probes/tests that derived a workspace id (mkdir side effect)
 * without ever opening the event store or writing meta.json.
 *
 * Safety invariant: a directory is only removed when a recursive scan finds
 * ZERO files in it (empty subdirectories are fine) — and the deletion uses
 * non-recursive rmdirSync, which the kernel refuses on non-empty dirs, so
 * even a race between scan and delete cannot destroy data. Anything
 * containing a single file — an event database, meta.json, a lock, even a
 * stray byte — is left untouched. Returns the number of top-level workspace
 * directories removed.
 */
export function pruneEmptyWorkspaceDirs(agentDir: string = getDefaultAgentDir()): number {
	const workspacesRoot = join(agentDir, "workspaces");
	if (!existsSync(workspacesRoot)) return 0;
	let entries: string[];
	try {
		entries = readdirSync(workspacesRoot);
	} catch {
		return 0;
	}

	const hasAnyFile = (dir: string): boolean => {
		let children: string[];
		try {
			children = readdirSync(dir);
		} catch {
			return true; // unreadable — never delete what we can't inspect
		}
		for (const child of children) {
			const childPath = join(dir, child);
			try {
				const stat = statSync(childPath);
				if (!stat.isDirectory()) return true; // file, symlink, anything concrete
				if (hasAnyFile(childPath)) return true;
			} catch {
				return true;
			}
		}
		return false;
	};

	/** Remove empty subdirectories bottom-up, then the dir itself. Every
	 *  removal is non-recursive rmdir — it only succeeds on empty dirs. */
	const removeIfEmpty = (dir: string): boolean => {
		let children: string[];
		try {
			children = readdirSync(dir);
		} catch {
			return false;
		}
		for (const child of children) {
			const childPath = join(dir, child);
			try {
				if (statSync(childPath).isDirectory()) removeIfEmpty(childPath);
			} catch {
				/* ignore */
			}
		}
		try {
			rmdirSync(dir);
			return true;
		} catch {
			return false; // not empty or already gone — both fine
		}
	};

	let pruned = 0;
	for (const entry of entries) {
		const dir = join(workspacesRoot, entry);
		try {
			if (!statSync(dir).isDirectory()) continue;
			if (existsSync(join(dir, "meta.json"))) continue; // registered workspace — keep
			if (hasAnyFile(dir)) continue;
			if (removeIfEmpty(dir)) pruned += 1;
		} catch {
			/* skip */
		}
	}
	return pruned;
}

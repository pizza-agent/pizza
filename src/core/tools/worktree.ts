/**
 * `_worktree` built-in CLI command — manage Git worktrees as first-class Pizza workspaces.
 *
 * Allows agents (especially the main agent) to create isolated Git worktrees
 * under `~/.pizza/worktrees/<repo>/<slug>`, delegate parallel tasks to them via
 * `_tell send`, check their merge/dirty status, and clean them up safely.
 */

import { basename, resolve } from "node:path";
import { Text } from "@earendil-works/pi-tui";
import { type Static, Type } from "@sinclair/typebox";
import { GatewayClient, ensureGateway } from "../../../packages/gateway/index.js";
import { VERSION } from "../../config.js";
import { listKnownWorkspaces } from "../event-store/workspace.js";
import { defineTool, type ToolDefinition } from "../extensions/types.js";
import {
	createGitWorktree,
	getWorktreeStatus,
	inspectGitWorktree,
	listGitWorktrees,
	removeGitWorktree,
} from "../worktree/worktree.js";

export const WORKTREE_ACTIONS = ["list", "create", "status", "remove"] as const;
export type WorktreeAction = (typeof WORKTREE_ACTIONS)[number];

const worktreeSchema = Type.Object({
	action: Type.Union(
		[Type.Literal("list"), Type.Literal("create"), Type.Literal("status"), Type.Literal("remove")],
		{
			description:
				"list: show all worktrees of a git repo. " +
				"create: create a new isolated git worktree under ~/.pizza/worktrees/<repo>/<slug> and register it as a workspace. " +
				"status: inspect dirty files, unpushed commits, and merge status of a worktree. " +
				"remove: stop its agent, remove the git worktree, and delete its workspace history.",
		},
	),
	target: Type.Optional(
		Type.String({
			description: "For create: branch name. For status/remove: worktree path or branch name.",
		}),
	),
	repo: Type.Optional(
		Type.String({
			description: "Target repository (path, workspace name, display_name, or workspace_id). Defaults to current workspace.",
		}),
	),
	from: Type.Optional(
		Type.String({
			description: "Base git ref to branch from (e.g. main, origin/main). Defaults to current branch or main.",
		}),
	),
	name: Type.Optional(
		Type.String({
			description: "Optional directory slug / display name for the new worktree.",
		}),
	),
	deleteBranch: Type.Optional(
		Type.Boolean({
			description: "For remove: also delete the local git branch.",
		}),
	),
	force: Type.Optional(
		Type.Boolean({
			description: "For remove: force removal even if there are uncommitted or unmerged changes.",
		}),
	),
	noSetup: Type.Optional(
		Type.Boolean({
			description: "For create: skip running `.pizza/worktree.json` setupCommand.",
		}),
	),
});

export type WorktreeToolInput = Static<typeof worktreeSchema>;

export interface WorktreeToolOptions {
	cwd: string;
	agentDir?: string;
}

function textResult(text: string): { content: Array<{ type: "text"; text: string }>; details: undefined } {
	return { content: [{ type: "text", text }], details: undefined };
}

function resolveRepoCwd(repoArg: string | undefined, defaultCwd: string, agentDir?: string): string {
	const raw = repoArg?.trim();
	if (!raw) return defaultCwd;
	if (raw.startsWith("/") || raw.startsWith("~") || raw.startsWith(".") || /^[a-zA-Z]:[\\/]/.test(raw)) {
		return resolve(raw);
	}
	if (agentDir) {
		const known = listKnownWorkspaces(agentDir);
		const byId = known.find((w) => w.workspace_id === raw);
		if (byId) return byId.cwd;
		const lower = raw.toLowerCase();
		const byDisplay = known.filter((w) => w.display_name?.toLowerCase() === lower && w.dir_exists);
		if (byDisplay.length === 1) return byDisplay[0]!.cwd;
		const byBase = known.filter((w) => basename(w.cwd).toLowerCase() === lower && w.dir_exists);
		if (byBase.length === 1) return byBase[0]!.cwd;
		if (byBase.length > 1) {
			throw new Error(
				`Ambiguous repo "${raw}" matches multiple workspaces:\n${byBase.map((w) => `  - ${w.cwd}`).join("\n")}\nSpecify the full path.`,
			);
		}
	}
	return resolve(defaultCwd, raw);
}

function resolveWorktreePath(target: string | undefined, repoCwd: string): string {
	if (!target?.trim()) return repoCwd;
	const raw = target.trim();
	if (raw.startsWith("/") || raw.startsWith("~") || raw.startsWith(".") || /^[a-zA-Z]:[\\/]/.test(raw)) {
		return resolve(raw);
	}
	const list = listGitWorktrees(repoCwd);
	const byBranch = list.find((w) => w.branch === raw);
	if (byBranch) return byBranch.path;
	const byBase = list.find((w) => basename(w.path).toLowerCase() === raw.toLowerCase());
	if (byBase) return byBase.path;
	throw new Error(`No worktree matching "${raw}" found in ${repoCwd}. Run _worktree list to see worktrees.`);
}

async function stopWorktreeAgentInGateway(worktreePath: string, agentDir?: string): Promise<void> {
	if (!agentDir) return;
	try {
		const socketPath = await ensureGateway(agentDir, undefined, VERSION);
		const client = new GatewayClient({ socketPath });
		try {
			await client.connect();
			await client.stopWorkspace(worktreePath);
		} finally {
			await client.disconnect().catch(() => {});
		}
	} catch {
		// Best-effort: gateway may not be running or workspace may not be pooled.
	}
}

export function createWorktreeToolDefinition(
	options: WorktreeToolOptions,
): ToolDefinition<typeof worktreeSchema, undefined> {
	const { cwd, agentDir } = options;

	return defineTool({
		name: "worktree",
		label: "worktree",
		description:
			"Manage Git worktrees as isolated Pizza workspaces (stored under ~/.pizza/worktrees/<repo>/<slug>). " +
			"Use `create` to spin up a parallel branch checkout, then delegate tasks to it with `_tell send --to <path>` without colliding with the main checkout. " +
			"Use `list`, `status`, and `remove` to inspect and safely clean up finished worktrees.",
		promptSnippet: "_worktree: list, create, inspect, or remove isolated Git worktrees for parallel tasks",
		promptGuidelines: [
			"When working on multiple tasks in parallel inside the same Git repository, create isolated worktrees via `_worktree create <branch> [--repo <repo>] [--from <base>]` and delegate each task via `_tell send --to <worktree-path> ...` so edits and branches never collide.",
			"Before deleting a finished worktree with `_worktree remove`, check `_worktree status` so uncommitted or unmerged work is never lost.",
		],
		parameters: worktreeSchema,
		renderShell: "self",
		async execute(_toolCallId, params) {
			const repoCwd = resolveRepoCwd(params.repo, cwd, agentDir);

			if (params.action === "list") {
				const inspection = inspectGitWorktree(repoCwd);
				if (!inspection) {
					throw new Error(`Not a git repository: ${repoCwd}. Pass --repo <path|name> pointing to a git repository.`);
				}
				const list = listGitWorktrees(repoCwd);
				const lines = list.map((wt, idx) => {
					const role = wt.isMain ? "[main]" : wt.managed ? "[managed]" : "[linked]";
					const branch = wt.branch ? wt.branch : wt.detached ? `(detached ${wt.head})` : wt.head;
					const dirty = wt.dirtyCount > 0 ? `  dirty:${wt.dirtyCount}` : "  clean";
					const ab = wt.ahead > 0 || wt.behind > 0 ? `  ↑${wt.ahead}/↓${wt.behind}` : "";
					return `${idx + 1}. ${role} ${branch}  ${wt.path}${dirty}${ab}`;
				});
				return textResult(`Worktrees for ${inspection.repoRoot} (${list.length}):\n${lines.join("\n")}`);
			}

			if (params.action === "status") {
				const targetPath = resolveWorktreePath(params.target, repoCwd);
				const st = getWorktreeStatus(targetPath, params.from);
				const lines = [
					`Worktree: ${st.path}`,
					`Repo:     ${st.repoRoot}`,
					`Branch:   ${st.branch ?? "(detached)"}${st.baseRef ? ` (base: ${st.baseRef})` : ""}`,
					`Changes:  ${st.dirtyCount} (staged: ${st.staged}, unstaged: ${st.unstaged}, untracked: ${st.untracked})`,
					`Commits:  ${st.aheadOfBase} ahead of ${st.baseRef ?? "base"}, ${st.unpushedCount} unpushed`,
					`Merged:   ${st.mergedIntoBase === null ? "unknown" : st.mergedIntoBase ? "yes" : "no"}`,
					`Removable safely: ${st.safeToRemove ? "yes" : `no (${st.reasons.join("; ")})`}`,
				];
				return textResult(lines.join("\n"));
			}

			if (params.action === "create") {
				const created = createGitWorktree({
					repoCwd,
					branch: params.target,
					baseRef: params.from,
					slug: params.name,
					displayName: params.name,
					createdBy: "agent",
					runSetup: !params.noSetup,
					agentDir,
				});
				const notes: string[] = [
					`Created worktree at ${created.path}`,
					`Branch: ${created.branch} (from ${created.baseRef})`,
					`Workspace ID: ${created.workspaceId}`,
				];
				if (created.copiedFiles.length > 0) {
					notes.push(`Copied files: ${created.copiedFiles.join(", ")}`);
				}
				if (created.setup?.ran) {
					notes.push(`Setup command: ${created.setup.ok ? "succeeded" : "failed"}${created.setup.output ? `\n${created.setup.output}` : ""}`);
				}
				notes.push(`You can now delegate work to it via: _tell send --to "${created.path}" --message "..."`);
				return textResult(notes.join("\n"));
			}

			// action === "remove"
			if (!params.target?.trim()) {
				throw new Error("_worktree remove requires a target worktree path or branch name.");
			}
			const targetPath = resolveWorktreePath(params.target, repoCwd);
			const removed = await removeGitWorktree({
				worktreeCwd: targetPath,
				deleteBranch: params.deleteBranch,
				force: params.force,
				agentDir,
				stopAgent: (p) => stopWorktreeAgentInGateway(p, agentDir),
			});
			const details = [
				`Removed worktree: ${removed.path}`,
				removed.branch
					? `Branch ${removed.branch}: ${removed.branchDeleted ? "deleted" : "kept"}`
					: null,
				`Workspace history: ${removed.workspaceDataRemoved ? "removed" : "not found"}`,
			].filter(Boolean);
			return textResult(details.join("\n"));
		},
		renderCall(args) {
			if (args?.action === "list") return new Text("worktree (list)", 0, 0);
			if (args?.action === "status") return new Text(`worktree status ${args.target ?? ""}`.trim(), 0, 0);
			if (args?.action === "remove") return new Text(`worktree remove ${args.target ?? "?"}`, 0, 0);
			return new Text(`worktree create ${args?.target ?? args?.name ?? ""}`.trim(), 0, 0);
		},
		renderResult(result) {
			const text = result.content.map((c) => ("text" in c ? c.text : "")).join("\n");
			return new Text(`\n${text}`, 0, 0);
		},
	});
}

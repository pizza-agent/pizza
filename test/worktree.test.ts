import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { deriveWorkspaceId, listKnownWorkspaces } from "../src/core/event-store/workspace.js";
import { parseBuiltinToolInput } from "../src/core/tools/builtin-commands.js";
import { createWorktreeToolDefinition } from "../src/core/tools/worktree.js";
import {
	createGitWorktree,
	getWorktreeStatus,
	inspectGitWorktree,
	listGitWorktrees,
	removeGitWorktree,
	slugifyWorktreeName,
} from "../src/core/worktree/worktree.js";

function git(cwd: string, args: string[]): string {
	return execFileSync("git", args, {
		cwd,
		encoding: "utf8",
		env: {
			...process.env,
			GIT_TERMINAL_PROMPT: "0",
			GIT_AUTHOR_NAME: "Pizza Test",
			GIT_AUTHOR_EMAIL: "test@pizza.dev",
			GIT_COMMITTER_NAME: "Pizza Test",
			GIT_COMMITTER_EMAIL: "test@pizza.dev",
		},
	});
}

function initTempRepo(root: string, name = "demo-repo"): string {
	const repoDir = join(root, name);
	mkdirSync(repoDir, { recursive: true });
	git(repoDir, ["init", "-b", "main"]);
	writeFileSync(join(repoDir, "README.md"), "# demo\n");
	git(repoDir, ["add", "."]);
	git(repoDir, ["commit", "-m", "init"]);
	return repoDir;
}

describe("git worktree management", () => {
	const tempDirs: string[] = [];
	const prevWorktreesDir = process.env.PIZZA_WORKTREES_DIR;

	afterEach(() => {
		if (prevWorktreesDir === undefined) delete process.env.PIZZA_WORKTREES_DIR;
		else process.env.PIZZA_WORKTREES_DIR = prevWorktreesDir;
		for (const d of tempDirs.splice(0)) {
			rmSync(d, { recursive: true, force: true });
		}
	});

	it("slugifies branch names cleanly", () => {
		expect(slugifyWorktreeName("feat/Auth_Fix #12")).toBe("feat-auth_fix-12");
		expect(slugifyWorktreeName("refs/heads/fix/login")).toBe("fix-login");
	});

	it("creates managed worktrees under PIZZA_WORKTREES_DIR, copies config files, registers meta, and removes cleanly with history", async () => {
		const root = mkdtempSync(join(tmpdir(), "pizza-wt-test-"));
		tempDirs.push(root);
		const managedRoot = join(root, "managed-worktrees");
		const agentDir = join(root, "agent");
		mkdirSync(agentDir, { recursive: true });
		process.env.PIZZA_WORKTREES_DIR = managedRoot;

		const repoDir = initTempRepo(root, "pizza-demo");
		// Add untracked .env and .pizza/worktree.json setup config (plus traversal guard test)
		writeFileSync(join(repoDir, ".env"), "SECRET=demo\n");
		mkdirSync(join(repoDir, ".pizza"), { recursive: true });
		writeFileSync(
			join(repoDir, ".pizza", "worktree.json"),
			JSON.stringify({
				copyFiles: [".env", "../escape.txt"],
				setupCommand: "echo setup-ok > .setup-ran",
			}),
		);

		const created = createGitWorktree({
			repoCwd: repoDir,
			branch: "feat/parallel-a",
			baseRef: "main",
			displayName: "Parallel A",
			createdBy: "agent",
			agentDir,
		});

		expect(created.managed).toBe(true);
		expect(created.path).toBe(join(managedRoot, "pizza-demo", "feat-parallel-a"));
		expect(created.branch).toBe("feat/parallel-a");
		expect(created.copiedFiles).toEqual([".env"]);
		expect(readFileSync(join(created.path, ".env"), "utf8")).toBe("SECRET=demo\n");
		expect(created.setup?.ran).toBe(true);
		expect(created.setup?.ok).toBe(true);
		expect(readFileSync(join(created.path, ".setup-ran"), "utf8").trim()).toBe("setup-ok");

		// Remove the setup marker so status checks reflect clean state later
		rmSync(join(created.path, ".setup-ran"));
		rmSync(join(created.path, ".env"));

		// Inspection shares repoId with main working tree
		const mainInfo = inspectGitWorktree(repoDir)!;
		const wtInfo = inspectGitWorktree(created.path)!;
		expect(mainInfo.isWorktree).toBe(false);
		expect(wtInfo.isWorktree).toBe(true);
		expect(wtInfo.repoId).toBe(mainInfo.repoId);
		expect(wtInfo.branch).toBe("feat/parallel-a");

		// Known workspaces include worktree metadata + display_name
		const known = listKnownWorkspaces(agentDir);
		const wsEntry = known.find((w) => w.workspace_id === created.workspaceId);
		expect(wsEntry?.display_name).toBe("Parallel A");
		expect(wsEntry?.worktree?.branch).toBe("feat/parallel-a");
		expect(wsEntry?.worktree?.managed).toBe(true);

		// Simulate an events.sqlite file in workspace dir so we verify history deletion
		const wsDataDir = join(agentDir, "workspaces", deriveWorkspaceId(created.path));
		writeFileSync(join(wsDataDir, "events.sqlite"), "dummy-history");

		// Make worktree dirty → non-forced remove must be rejected
		writeFileSync(join(created.path, "dirty.txt"), "uncommitted\n");
		const dirtyStatus = getWorktreeStatus(created.path, "main");
		expect(dirtyStatus.dirtyCount).toBe(1);
		expect(dirtyStatus.safeToRemove).toBe(false);
		await expect(
			removeGitWorktree({ worktreeCwd: created.path, agentDir }),
		).rejects.toThrow(/unsaved work/i);

		// Clean dirty file → remove stops agent, deletes worktree + branch + workspace history
		rmSync(join(created.path, "dirty.txt"));
		const stopped: string[] = [];
		const removed = await removeGitWorktree({
			worktreeCwd: created.path,
			deleteBranch: true,
			agentDir,
			stopAgent: async (cwd) => {
				stopped.push(cwd);
			},
		});
		expect(stopped).toEqual([created.path]);
		expect(removed.branchDeleted).toBe(true);
		expect(removed.workspaceDataRemoved).toBe(true);
		expect(existsSync(created.path)).toBe(false);
		expect(existsSync(wsDataDir)).toBe(false);

		// Only main worktree remains
		const remaining = listGitWorktrees(repoDir);
		expect(remaining).toHaveLength(1);
		expect(remaining[0]?.isMain).toBe(true);
	});

	it("parses _worktree CLI commands and executes list/create/status/remove via tool definition", async () => {
		expect(parseBuiltinToolInput("_worktree", ["list", "--repo", "pizza"])).toEqual({
			command: "worktree",
			input: { action: "list", repo: "pizza" },
		});
		expect(
			parseBuiltinToolInput("_worktree", ["create", "feat/ui", "--from", "main", "--name", "ui-wt", "--no-setup"]),
		).toEqual({
			command: "worktree",
			input: { action: "create", target: "feat/ui", from: "main", name: "ui-wt", noSetup: true },
		});
		expect(parseBuiltinToolInput("_worktree", ["remove", "feat/ui", "--delete-branch", "--force"])).toEqual({
			command: "worktree",
			input: { action: "remove", target: "feat/ui", deleteBranch: true, force: true },
		});

		const root = mkdtempSync(join(tmpdir(), "pizza-wt-tool-"));
		tempDirs.push(root);
		process.env.PIZZA_WORKTREES_DIR = join(root, "wt");
		const agentDir = join(root, "agent");
		mkdirSync(agentDir, { recursive: true });
		const repoDir = initTempRepo(root, "tool-repo");

		const tool = createWorktreeToolDefinition({ cwd: repoDir, agentDir });
		const createRes = await tool.execute("tc1", { action: "create", target: "feat/cli-wt", from: "main" }, undefined, undefined, undefined as never);
		const createText = createRes.content.map((c) => ("text" in c ? c.text : "")).join("\n");
		expect(createText).toContain("Created worktree at");
		expect(createText).toContain("_tell send");

		const listRes = await tool.execute("tc2", { action: "list" }, undefined, undefined, undefined as never);
		const listText = listRes.content.map((c) => ("text" in c ? c.text : "")).join("\n");
		expect(listText).toContain("feat/cli-wt");

		const statusRes = await tool.execute("tc3", { action: "status", target: "feat/cli-wt" }, undefined, undefined, undefined as never);
		const statusText = statusRes.content.map((c) => ("text" in c ? c.text : "")).join("\n");
		expect(statusText).toContain("Removable safely: yes");

		const removeRes = await tool.execute(
			"tc4",
			{ action: "remove", target: "feat/cli-wt", deleteBranch: true },
			undefined,
			undefined,
			undefined as never,
		);
		const removeText = removeRes.content.map((c) => ("text" in c ? c.text : "")).join("\n");
		expect(removeText).toContain("Removed worktree");
		expect(removeText).toContain("deleted");
	});
});

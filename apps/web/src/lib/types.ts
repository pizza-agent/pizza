/**
 * Web app types — re-exports shared protocol types from @tomsun28/pizza-protocol
 * and adds web-specific types (WorkspaceMeta, AgentMessage subset).
 */

export {
	type RpcCommand,
	type RpcResponse,
	type RpcSessionState,
	type RpcContextUsage,
	type RpcTokenUsage,
	type RpcExtensionUIRequest,
	type RpcExtensionUIResponse,
	type RpcCommandType,
	type TypedEvent,
	type StdoutLine,
	type ModelInfo,
	type ModelTestResult,
	type ThinkingLevel,
	type RpcSlashCommand,
	type RpcHistoryTreeNode,
	type RpcHistorySessionView,
	type RpcHistoryTreeResult,
	type RpcForensicEvent,
	type RpcContextMemory,
	type ScheduleSpec,
	type ScheduleMode,
	type TimeOfDay,
	type Weekday,
	type DayOfMonth,
	type ScheduledTask,
	type ScheduledTaskSummary,
	type ScheduledTaskRun,
	type ScheduledTaskCreateInput,
	type ScheduledTaskPatch,
	type SessionTarget,
	type ConcurrencyPolicy,
	type SchedulerPolicy,
	classifyLine,
	PROTOCOL_VERSION,
	SCHEDULED_TASK_FIRED,
	SCHEDULED_TASK_COMPLETED,
	SCHEDULE_INTENT_RESOLVED,
} from "@tomsun28/pizza-protocol";
// ---- AgentMessage (subset, for get_messages) ----
export interface AgentMessage {
	role: string;
	content: unknown;
	timestamp?: number;
	[key: string]: unknown;
}

export interface WorkspaceWorktreeMeta {
	/** Canonical cwd of the parent repository's main working tree. */
	repo_root: string;
	/** Stable hash of the git common-dir, used to group worktrees of one repo. */
	repo_id: string;
	/** Branch name of the worktree, when not detached. */
	branch?: string;
	/** Base ref the worktree was branched from (e.g. "main"). */
	base_ref?: string;
	/** True when created under ~/.pizza/worktrees/<repo>/<slug>. */
	managed: boolean;
	created_by?: "user" | "agent" | "delegation";
}

// ---- Workspace metadata (from ~/.pizza/agent/workspaces/*/meta.json) ----
export interface WorkspaceMeta {
	workspace_id: string;
	cwd: string;
	created_at: number;
	last_accessed_at: number;
	/** Local directories and SSH-backed workspaces share this metadata shape. */
	kind?: "local" | "remote";
	/** Friendly sidebar label for remote workspaces; local entries use basename(cwd). */
	display_name?: string;
	/** False when the project directory was removed externally — the entry is
	 * stale: switching must be blocked, deletion offered instead. */
	dir_exists?: boolean;
	/** Fast filesystem-detected git repo & worktree linkage fields from list_workspaces. */
	is_git_repo?: boolean;
	is_worktree?: boolean;
	git_repo_id?: string;
	git_repo_root?: string;
	git_branch?: string;
	worktree?: WorkspaceWorktreeMeta;
	/** True when backed by a Pizza-managed built-in folder under ~/.pizza/spaces/. */
	managed_space?: boolean;
	remote?: {
		ssh_target: string;
		port?: number | null;
		identity_file?: string | null;
		has_password?: boolean;
		remote_path: string;
		pizza_command?: string;
		sync_credentials?: boolean;
	};
}

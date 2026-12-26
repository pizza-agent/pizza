/**
 * Cross-component channel for asking the app shell to switch to a workspace
 * (e.g. a delegation entry in the main agent panel or a delegation card in
 * chat offering "jump to that workspace"). Mirrors composer-prefill.ts: the
 * requester and the workspace switcher are far apart in the tree, so a window
 * CustomEvent avoids prop-drilling.
 */
export const WORKSPACE_SELECT_EVENT = "pizza:workspace-select";

export interface WorkspaceSelectRequest {
	cwd: string;
	/** Optional originating workspace so the shell can offer a one-click return bar. */
	fromWorkspace?: string | null;
	/** Allow opening a local directory not yet listed in the sidebar (e.g. discovered git worktree). */
	allowOpen?: boolean;
}

/** Normalize either legacy string detail or structured WorkspaceSelectRequest. */
export function parseWorkspaceSelectDetail(detail: unknown): WorkspaceSelectRequest | null {
	if (typeof detail === "string" && detail) {
		return { cwd: detail };
	}
	if (detail && typeof detail === "object" && typeof (detail as { cwd?: unknown }).cwd === "string") {
		const req = detail as WorkspaceSelectRequest;
		if (!req.cwd) return null;
		return req;
	}
	return null;
}

/** Ask the app shell to switch to the workspace at `cwd`. */
export function requestWorkspaceSelect(
	cwd: string,
	options?: { fromWorkspace?: string | null; allowOpen?: boolean },
): void {
	if (typeof window === "undefined") return;
	const detail: WorkspaceSelectRequest = {
		cwd,
		...(options?.fromWorkspace ? { fromWorkspace: options.fromWorkspace } : {}),
		...(options?.allowOpen ? { allowOpen: true } : {}),
	};
	window.dispatchEvent(new CustomEvent<WorkspaceSelectRequest>(WORKSPACE_SELECT_EVENT, { detail }));
}

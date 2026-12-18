/**
 * Cross-component channel for asking the app shell to switch to a workspace
 * (e.g. a delegation entry in the main agent panel offering "jump to that
 * workspace"). Mirrors composer-prefill.ts: the requester and the workspace
 * switcher are far apart in the tree, so a window CustomEvent avoids
 * prop-drilling. There is exactly one workspace switcher (App), and switching
 * is global, so the event carries no target scoping.
 */
export const WORKSPACE_SELECT_EVENT = "pizza:workspace-select";

/** Ask the app shell to switch to the workspace at `cwd`. No-op when the
 *  workspace is unknown to the app — the shell validates. */
export function requestWorkspaceSelect(cwd: string): void {
	if (typeof window === "undefined") return;
	window.dispatchEvent(new CustomEvent<string>(WORKSPACE_SELECT_EVENT, { detail: cwd }));
}

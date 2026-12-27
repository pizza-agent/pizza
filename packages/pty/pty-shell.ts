/**
 * Default shell selection for the interactive terminal pane.
 *
 * The terminal is an interactive PTY, so it starts the shell without the
 * one-shot `-c` / `-Command` arguments used by the CLI shell fallback. On
 * Windows there is no $SHELL, so reuse the resolved Git Bash / PowerShell 7
 * backend instead of trying the Unix-only "sh" command.
 */
import { getShellConfig, type ShellConfig } from "../../src/utils/shell.js";

export interface PtyDefaultShell {
	file: string;
	args: string[];
}

export function resolvePtyShell(
	platform: NodeJS.Platform = process.platform,
	env: NodeJS.ProcessEnv = process.env,
	getConfig: () => ShellConfig = getShellConfig,
): PtyDefaultShell {
	if (platform !== "win32") {
		return { file: env.SHELL || "sh", args: [] };
	}
	return { file: getConfig().shell, args: [] };
}

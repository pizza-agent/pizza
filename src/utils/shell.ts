import { existsSync } from "node:fs";
import { spawn, spawnSync } from "child_process";
import { getBinDir } from "../config.js";
import { mergePathValues, resolveLoginShellPath } from "./login-shell-path.js";

export interface ShellConfig {
	shell: string;
	args: string[];
}

export interface ShellResolutionDeps {
	platform?: NodeJS.Platform;
	env?: NodeJS.ProcessEnv;
	exists?: (path: string) => boolean;
	findBash?: () => string | null;
}

let cachedDefaultShell: { key: string; config: ShellConfig } | undefined;

function shellCacheKey(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string {
	return [platform, env.ProgramFiles ?? "", env["ProgramFiles(x86)"] ?? "", env.PATH ?? env.Path ?? ""].join("\u0000");
}

/**
 * Find bash executable on PATH (cross-platform)
 */
function findBashOnPath(platform: NodeJS.Platform = process.platform, exists: (path: string) => boolean = existsSync): string | null {
	if (platform === "win32") {
		// Windows: Use 'where' and verify file exists (where can return non-existent paths)
		try {
			const result = spawnSync("where", ["bash.exe"], { encoding: "utf-8", timeout: 5000, windowsHide: true });
			if (result.status === 0 && result.stdout) {
				const firstMatch = result.stdout.trim().split(/\r?\n/)[0];
				if (firstMatch && exists(firstMatch)) {
					return firstMatch;
				}
			}
		} catch {
			// Ignore errors
		}
		return null;
	}

	// Unix: Use 'which' and trust its output (handles Termux and special filesystems)
	try {
		const result = spawnSync("which", ["bash"], { encoding: "utf-8", timeout: 5000, windowsHide: true });
		if (result.status === 0 && result.stdout) {
			const firstMatch = result.stdout.trim().split(/\r?\n/)[0];
			if (firstMatch) {
				return firstMatch;
			}
		}
	} catch {
		// Ignore errors
	}
	return null;
}

/**
 * Pure shell resolution with injectable platform/filesystem/PATH lookup.
 * Keeping this dependency-injected makes the Windows branch testable on Linux
 * and avoids spawning a `where` process in tests.
 */
export function resolveShellConfig(customShellPath?: string, deps: ShellResolutionDeps = {}): ShellConfig {
	const platform = deps.platform ?? process.platform;
	const env = deps.env ?? process.env;
	const exists = deps.exists ?? existsSync;
	const findBash = deps.findBash ?? (() => findBashOnPath(platform, exists));

	// 1. Check user-specified shell path
	if (customShellPath) {
		if (exists(customShellPath)) {
			return { shell: customShellPath, args: ["-c"] };
		}
		throw new Error(`Custom shell path not found: ${customShellPath}`);
	}

	if (platform === "win32") {
		// 2. Try Git Bash in known locations
		const paths: string[] = [];
		const programFiles = env.ProgramFiles;
		if (programFiles) {
			paths.push(`${programFiles}\\Git\\bin\\bash.exe`);
		}
		const programFilesX86 = env["ProgramFiles(x86)"];
		if (programFilesX86) {
			paths.push(`${programFilesX86}\\Git\\bin\\bash.exe`);
		}

		for (const path of paths) {
			if (exists(path)) {
				return { shell: path, args: ["-c"] };
			}
		}

		// 3. Fallback: search bash.exe on PATH (Cygwin, MSYS2, WSL, etc.)
		const bashOnPath = findBash();
		if (bashOnPath) {
			return { shell: bashOnPath, args: ["-c"] };
		}

		throw new Error(
			`No bash shell found. Options:\n` +
				`  1. Install Git for Windows: https://git-scm.com/download/win\n` +
				`  2. Add your bash to PATH (Cygwin, MSYS2, etc.)\n` +
				"  3. Set shellPath in settings.json\n\n" +
				`Searched Git Bash in:\n${paths.map((p) => `  ${p}`).join("\n")}`,
		);
	}

	// Unix: try /bin/bash, then bash on PATH, then fallback to sh
	if (exists("/bin/bash")) {
		return { shell: "/bin/bash", args: ["-c"] };
	}

	const bashOnPath = findBash();
	if (bashOnPath) {
		return { shell: bashOnPath, args: ["-c"] };
	}

	return { shell: "sh", args: ["-c"] };
}

/** Resolve the shell configuration, caching the default (no custom path). */
export function getShellConfig(customShellPath?: string): ShellConfig {
	if (customShellPath) return resolveShellConfig(customShellPath);
	const key = shellCacheKey(process.platform, process.env);
	if (cachedDefaultShell?.key === key) return cachedDefaultShell.config;
	const config = resolveShellConfig();
	cachedDefaultShell = { key, config };
	return config;
}

/** Clear the default cache (settings reload or tests). */
export function clearShellConfigCache(): void {
	cachedDefaultShell = undefined;
}

export function getShellEnv(): NodeJS.ProcessEnv {
	const binDir = getBinDir();
	const pathKey = Object.keys(process.env).find((key) => key.toLowerCase() === "path") ?? "PATH";
	const currentPath = process.env[pathKey] ?? "";
	// Priority: agent bin dir > inherited PATH > user login-shell PATH.
	//
	// The login-shell PATH is captured once (see login-shell-path.ts) so
	// processes that inherit a minimal PATH (GUI/launchd-launched, never
	// sourcing the user rc files) still find user-installed tools. It goes
	// LAST, as a fallback: the inherited PATH describes the environment the
	// agent was actually started in (an activated virtualenv, an nvm-selected
	// node, a direnv-provisioned toolchain), and those must keep winning over
	// whatever the login shell would have picked.
	return {
		...process.env,
		[pathKey]: mergePathValues(binDir, currentPath, resolveLoginShellPath()),
	};
}

/**
 * Sanitize binary output for display/storage.
 * Removes characters that crash string-width or cause display issues:
 * - Control characters (except tab, newline, carriage return)
 * - Lone surrogates
 * - Unicode Format characters (crash string-width due to a bug)
 * - Characters with undefined code points
 */
export function sanitizeBinaryOutput(str: string): string {
	// Use Array.from to properly iterate over code points (not code units)
	// This handles surrogate pairs correctly and catches edge cases where
	// codePointAt() might return undefined
	return Array.from(str)
		.filter((char) => {
			// Filter out characters that cause string-width to crash
			// This includes:
			// - Unicode format characters
			// - Lone surrogates (already filtered by Array.from)
			// - Control chars except \t \n \r
			// - Characters with undefined code points

			const code = char.codePointAt(0);

			// Skip if code point is undefined (edge case with invalid strings)
			if (code === undefined) return false;

			// Allow tab, newline, carriage return
			if (code === 0x09 || code === 0x0a || code === 0x0d) return true;

			// Filter out control characters (0x00-0x1F, except 0x09, 0x0a, 0x0x0d)
			if (code <= 0x1f) return false;

			// Filter out Unicode format characters
			if (code >= 0xfff9 && code <= 0xfffb) return false;

			return true;
		})
		.join("");
}

/**
 * Detached child processes must be tracked so they can be killed on parent
 * shutdown signals (SIGHUP/SIGTERM).
 */
const trackedDetachedChildPids = new Set<number>();

export function trackDetachedChildPid(pid: number): void {
	trackedDetachedChildPids.add(pid);
}

export function untrackDetachedChildPid(pid: number): void {
	trackedDetachedChildPids.delete(pid);
}

export function killTrackedDetachedChildren(): void {
	for (const pid of trackedDetachedChildPids) {
		killProcessTree(pid);
	}
	trackedDetachedChildPids.clear();
}

/**
 * Kill a process and all its children (cross-platform)
 */
export function killProcessTree(pid: number): void {
	if (process.platform === "win32") {
		// Use taskkill on Windows to kill process tree
		try {
			spawn("taskkill", ["/F", "/T", "/PID", String(pid)], {
				stdio: "ignore",
				detached: true,
				windowsHide: true,
			});
		} catch {
			// Ignore errors if taskkill fails
		}
	} else {
		// Use SIGKILL on Unix/Linux/Mac
		try {
			process.kill(-pid, "SIGKILL");
		} catch {
			// Fallback to killing just the child if process group kill fails
			try {
				process.kill(pid, "SIGKILL");
			} catch {
				// Process already dead
			}
		}
	}
}

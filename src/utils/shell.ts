import { existsSync } from "node:fs";
import { win32 } from "node:path";
import { spawn, spawnSync } from "child_process";
import { getBinDir } from "../config.js";
import { mergePathValues, resolveLoginShellPath } from "./login-shell-path.js";

export type ShellKind = "bash" | "powershell";

export interface ShellConfig {
	shell: string;
	args: string[];
	/** Bash/POSIX semantics by default; PowerShell 7 is a Windows fallback. */
	kind?: ShellKind;
}

export interface ShellResolutionDeps {
	platform?: NodeJS.Platform;
	env?: NodeJS.ProcessEnv;
	exists?: (path: string) => boolean;
	/** PATH used only for executable discovery (`where`/`which`). */
	lookupEnv?: NodeJS.ProcessEnv;
	findBash?: (lookupEnv?: NodeJS.ProcessEnv) => string | null;
	findPowerShell?: (lookupEnv?: NodeJS.ProcessEnv) => string | null;
}

export type ShellDiagnosticSource =
	| "custom"
	| "git-bash"
	| "bash-path"
	| "powershell-program-files"
	| "powershell-path"
	| "unix-bash"
	| "unix-path"
	| "unix-sh";

export interface ShellDiagnostics extends ShellResolutionDeps {
	platform: NodeJS.Platform;
	backend: ShellKind | "none";
	shell?: string;
	source?: ShellDiagnosticSource;
	gitBash?: string;
	powerShell7?: string;
	error?: string;
}

const POWERSHELL_ARGS = ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command"];

function shellKindForPath(shellPath: string): ShellKind {
	const name = shellPath.replace(/\\/g, "/").split("/").pop()?.toLowerCase() ?? "";
	return name === "pwsh" || name === "pwsh.exe" || name === "powershell" || name === "powershell.exe"
		? "powershell"
		: "bash";
}

function makeShellConfig(shell: string, kind: ShellKind = "bash"): ShellConfig {
	return { shell, args: kind === "powershell" ? POWERSHELL_ARGS : ["-c"], kind };
}

let cachedDefaultShell: { key: string; config: ShellConfig } | undefined;

function shellCacheKey(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string {
	return [
		platform,
		env.ProgramFiles ?? "",
		env["ProgramFiles(x86)"] ?? "",
		env.PATH ?? env.Path ?? "",
		env.SystemRoot || env.windir || "",
	].join("\u0000");
}

/**
 * True for the WSL launcher aliases (`C:\Windows\System32\bash.exe`,
 * `%LOCALAPPDATA%\Microsoft\WindowsApps\bash.exe`). They cannot run as a
 * local Windows shell: `-c` lands in a Linux filesystem and Windows cwd/path
 * arguments are not understood. Keep looking for Git Bash/MSYS2/Cygwin.
 */
export function isWslBashPath(path: string, env: NodeJS.ProcessEnv = process.env): boolean {
	const normalized = win32.normalize(path).toLowerCase();
	if (/(?:^|\\)windowsapps\\bash\.exe$/.test(normalized)) return true;

	const root = env.SystemRoot || env.windir;
	if (!root) return /(?:^|\\)windows\\(?:system32|syswow64|sysnative)\\bash\.exe$/.test(normalized);
	return ["System32", "SysWOW64", "Sysnative"].some(
		(dir) => win32.join(root, dir, "bash.exe").toLowerCase() === normalized,
	);
}

/**
 * Find bash executable on PATH (cross-platform)
 */
function findBashOnPath(
	platform: NodeJS.Platform,
	exists: (path: string) => boolean,
	env: NodeJS.ProcessEnv,
): string | null {
	if (platform === "win32") {
		// Windows: Use 'where' and verify file exists (where can return non-existent paths)
		try {
			// Pass the merged PATH (inherited + registry fallback); a GUI launch
			// otherwise cannot discover Git Bash installed only in the user's PATH.
			const result = spawnSync("where", ["bash.exe"], { encoding: "utf-8", timeout: 5000, windowsHide: true, env });
			if (result.status === 0 && result.stdout) {
				for (const candidate of result.stdout.split(/\r?\n/)) {
					const match = candidate.trim();
					if (match && exists(match) && !isWslBashPath(match, env)) {
						return match;
					}
				}
			}
		} catch {
			// Ignore errors
		}
		return null;
	}

	// Unix: Use 'which' and trust its output (handles Termux and special filesystems)
	try {
		const result = spawnSync("which", ["bash"], { encoding: "utf-8", timeout: 5000, windowsHide: true, env });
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

/** Locate PowerShell 7 (pwsh). Windows PowerShell 5 is deliberately not used. */
function findPowerShellOnPath(
	platform: NodeJS.Platform = process.platform,
	exists: (path: string) => boolean = existsSync,
	lookupEnv: NodeJS.ProcessEnv = getShellEnv(),
): string | null {
	try {
		const command = platform === "win32" ? "where" : "which";
		const name = platform === "win32" ? "pwsh.exe" : "pwsh";
		const result = spawnSync(command, [name], { encoding: "utf-8", timeout: 5000, windowsHide: true, env: lookupEnv });
		if (result.status === 0 && result.stdout) {
			const firstMatch = result.stdout.trim().split(/\r?\n/)[0];
			if (firstMatch && (platform !== "win32" || exists(firstMatch))) return firstMatch;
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
	const lookupEnv = deps.lookupEnv;
	const findBash = deps.findBash ?? ((lookup?: NodeJS.ProcessEnv) => findBashOnPath(platform, exists, lookup ?? lookupEnv ?? getShellEnv()));
	const findPowerShell = deps.findPowerShell ?? ((lookup?: NodeJS.ProcessEnv) => findPowerShellOnPath(platform, exists, lookup ?? lookupEnv ?? getShellEnv()));

	// 1. Check user-specified shell path
	if (customShellPath) {
		if (exists(customShellPath)) {
			return makeShellConfig(customShellPath, shellKindForPath(customShellPath));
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
				return makeShellConfig(path);
			}
		}

		// 3. Fallback: search bash.exe on PATH (Cygwin, MSYS2, etc.). Skip WSL's
		// bash.exe launcher even when where returns it first; it is not a local
		// Windows shell.
		const bashOnPath = findBash(lookupEnv);
		if (bashOnPath && !isWslBashPath(bashOnPath, env)) {
			return makeShellConfig(bashOnPath);
		}

		// 4. PowerShell 7 fallback for Windows users without Git Bash/Cygwin/MSYS2.
		const powerShellPaths: string[] = [];
		if (programFiles) powerShellPaths.push(`${programFiles}\\PowerShell\\7\\pwsh.exe`);
		if (programFilesX86) powerShellPaths.push(`${programFilesX86}\\PowerShell\\7\\pwsh.exe`);
		for (const path of powerShellPaths) {
			if (exists(path)) {
				return makeShellConfig(path, "powershell");
			}
		}
		const powerShellOnPath = findPowerShell(lookupEnv);
		if (powerShellOnPath) {
			return makeShellConfig(powerShellOnPath, "powershell");
		}

		throw new Error(
			`No bash or PowerShell 7 shell found. Options:\n` +
				`  1. Install Git for Windows: https://git-scm.com/download/win\n` +
				`  2. Install PowerShell 7: https://learn.microsoft.com/powershell/scripting/install/installing-powershell-on-windows\n` +
				`  3. Add bash to PATH (Cygwin, MSYS2, etc.) or set shellPath in settings.json\n\n` +
				`Searched Git Bash in:\n${paths.map((p) => `  ${p}`).join("\n")}\n` +
				`Searched PowerShell 7 in:\n${[...powerShellPaths, "PATH (pwsh.exe)"].map((p) => `  ${p}`).join("\n")}`,
		);
	}

	// Unix: try /bin/bash, then bash on PATH, then fallback to sh
	if (exists("/bin/bash")) {
		return makeShellConfig("/bin/bash");
	}

	const bashOnPath = findBash(lookupEnv);
	if (bashOnPath) {
		return makeShellConfig(bashOnPath);
	}

	return makeShellConfig("sh");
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

/**
 * Read-only shell diagnostics for `pizza --mode doctor`.
 * Mirrors the resolution order but reports what was found (including
 * fallback availability and why a shell was rejected) without changing state.
 */
export function getShellDiagnostics(deps: ShellResolutionDeps = {}): ShellDiagnostics {
	const platform = deps.platform ?? process.platform;
	const env = deps.env ?? process.env;
	const exists = deps.exists ?? existsSync;
	const lookupEnv = deps.lookupEnv;
	const findBash = deps.findBash ?? ((lookup?: NodeJS.ProcessEnv) => findBashOnPath(platform, exists, lookup ?? lookupEnv ?? getShellEnv()));
	const findPowerShell = deps.findPowerShell ?? ((lookup?: NodeJS.ProcessEnv) => findPowerShellOnPath(platform, exists, lookup ?? lookupEnv ?? getShellEnv()));

	let config: ShellConfig | undefined;
	let error: string | undefined;
	try {
		config = resolveShellConfig(undefined, { ...deps, platform, env, exists, findBash, findPowerShell });
	} catch (cause) {
		error = cause instanceof Error ? cause.message : String(cause);
	}

	let source: ShellDiagnosticSource | undefined;
	if (config) {
		if (platform !== "win32") {
			source = config.shell === "sh" ? "unix-sh" : exists("/bin/bash") && config.shell === "/bin/bash" ? "unix-bash" : "unix-path";
		} else if (config.kind === "powershell") {
			source = config.shell.toLowerCase().includes("\\powershell\\") ? "powershell-program-files" : "powershell-path";
		} else {
			source = config.shell.toLowerCase().includes("\\git\\") ? "git-bash" : "bash-path";
		}
	}

	let gitBash: string | undefined;
	let powerShell7: string | undefined;
	if (platform === "win32") {
		const programFiles = env.ProgramFiles;
		const programFilesX86 = env["ProgramFiles(x86)"];
		// Resolution already tried every local Bash candidate before falling back.
		gitBash = config?.kind === "bash" ? config.shell : undefined;
		const powerShellCandidates = [
			...(programFiles ? [`${programFiles}\\PowerShell\\7\\pwsh.exe`] : []),
			...(programFilesX86 ? [`${programFilesX86}\\PowerShell\\7\\pwsh.exe`] : []),
		];
		powerShell7 = powerShellCandidates.find((candidate) => exists(candidate)) ?? findPowerShell(lookupEnv) ?? undefined;
	} else {
		gitBash = config?.kind === "bash" && config.shell !== "sh" ? config.shell : undefined;
	}

	return {
		platform,
		backend: config?.kind ?? "none",
		...(config ? { shell: config.shell, source } : {}),
		...(gitBash ? { gitBash } : {}),
		...(powerShell7 ? { powerShell7 } : {}),
		...(error ? { error } : {}),
	};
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

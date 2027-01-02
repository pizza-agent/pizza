import { existsSync } from "node:fs";
import { basename, delimiter } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { platform } from "node:os";

/**
 * Capture the PATH the user's login shell would set, so processes that inherit
 * a minimal PATH (e.g. GUI/launchd-launched agents that never source
 * ~/.zprofile / ~/.bash_profile / ~/.zshrc) still find tools the user installed
 * via homebrew / cargo / nvm / etc.
 *
 * Direct port of the Rust desktop's `capture_login_shell_path()` /
 * `resolve_shell_path()` in apps/desktop/src/bridge.rs.
 *
 * Runs `<shell> -lic '<sentinel>$PATH'` with stdin wired to /dev/null and a
 * hard timeout, so a misbehaving rc file can't hang the process. Windows uses
 * the user and machine registry PATH instead. Both refresh in the background.
 */

const CAPTURE_TIMEOUT_MS = 3000;

/**
 * Marker printed immediately before the PATH. Interactive rc files routinely
 * echo banners, version-manager notices, motd, etc. to stdout; without a
 * sentinel that noise would be spliced into the PATH we hand to every child
 * process. Everything before the last marker is discarded.
 */
const SENTINEL = "__PIZZA_LOGIN_PATH__";

/** Shells whose `"$PATH"` expands to a single delimiter-separated string. */
const POSIX_SHELLS = new Set(["sh", "bash", "zsh", "ksh", "dash", "ash", "mksh"]);

/**
 * Env var carrying an already-captured login-shell PATH to child processes
 * ("" = capture was attempted and failed). Starting an interactive login
 * shell costs ~1s+ on a typical oh-my-zsh/nvm setup, and the sync capture
 * blocks the whole event loop — so the gateway captures once and every
 * agent it spawns inherits the result instead of re-running the shell.
 */
const INHERITED_ENV_KEY = "PIZZA_LOGIN_SHELL_PATH";
/** Epoch ms of the capture carried in {@link INHERITED_ENV_KEY}. */
const INHERITED_AT_ENV_KEY = "PIZZA_LOGIN_SHELL_PATH_AT";

/**
 * After this long a captured PATH is refreshed in the background
 * (stale-while-revalidate): callers keep getting the old value instantly, and
 * the next caller after the refresh lands sees the new one. Lets edits to the
 * user's rc files reach long-lived gateways/agents without a restart.
 */
export const LOGIN_SHELL_PATH_TTL_MS = 10 * 60_000;

/** null = never captured; path undefined = capture failed. */
let cached: { path: string | undefined; at: number } | null = null;
let pending: Promise<string | undefined> | null = null;

const captureArgs = ["-lic", `printf '%s%s' '${SENTINEL}' "$PATH"`];

const WINDOWS_PATH_KEYS = {
	user: "HKCU\\Environment",
	machine: "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment",
} as const;

/** Parse `reg query ... /v Path` output (also exported for tests). */
export function parseWindowsPathRegistryOutput(stdout: string): string | undefined {
	for (const line of stdout.split(/\r?\n/)) {
		const match = line.match(/^\s*Path\s+REG_(?:EXPAND_)?SZ\s+(.+?)\s*$/i);
		if (match) return match[1];
	}
	return undefined;
}

/** Expand %VAR% references using the supplied environment (case-insensitive). */
export function expandWindowsEnvironmentVariables(value: string, env: NodeJS.ProcessEnv = process.env): string {
	return value.replace(/%([^%]+)%/g, (whole, name: string) => {
		const key = Object.keys(env).find((candidate) => candidate.toLowerCase() === name.toLowerCase());
		return key ? env[key] ?? whole : whole;
	});
}

function readWindowsRegistryPath(key: string, env: NodeJS.ProcessEnv): string | undefined {
	try {
		const result = spawnSync("reg", ["query", key, "/v", "Path"], {
			encoding: "utf-8",
			timeout: CAPTURE_TIMEOUT_MS,
			windowsHide: true,
			stdio: ["ignore", "pipe", "ignore"],
		});
		if (result.status !== 0) return undefined;
		const value = parseWindowsPathRegistryOutput(result.stdout ?? "");
		return value ? expandWindowsEnvironmentVariables(value, env) : undefined;
	} catch {
		return undefined;
	}
}

function readWindowsRegistryPathAsync(key: string, env: NodeJS.ProcessEnv): Promise<string | undefined> {
	return new Promise((resolve) => {
		let stdout = "";
		let settled = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const finish = (value: string | undefined): void => {
			if (settled) return;
			settled = true;
			if (timer) clearTimeout(timer);
			resolve(value);
		};
		try {
			const child = spawn("reg", ["query", key, "/v", "Path"], {
				windowsHide: true,
				stdio: ["ignore", "pipe", "ignore"],
			});
			timer = setTimeout(() => {
				try {
					child.kill("SIGKILL");
				} catch {
					// Ignore a process that already exited.
				}
				finish(undefined);
			}, CAPTURE_TIMEOUT_MS);
			child.stdout?.setEncoding("utf-8").on("data", (chunk: string) => (stdout += chunk));
			child.on("error", () => finish(undefined));
			child.on("close", (code, signal) => {
				if (signal || code !== 0) {
					finish(undefined);
					return;
				}
				const value = parseWindowsPathRegistryOutput(stdout);
				finish(value ? expandWindowsEnvironmentVariables(value, env) : undefined);
			});
		} catch {
			finish(undefined);
		}
	});
}

async function captureWindowsRegistryPathAsync(env: NodeJS.ProcessEnv = process.env): Promise<string | undefined> {
	const [user, machine] = await Promise.all([
		readWindowsRegistryPathAsync(WINDOWS_PATH_KEYS.user, env),
		readWindowsRegistryPathAsync(WINDOWS_PATH_KEYS.machine, env),
	]);
	return mergePathValues(user, machine) || undefined;
}

/** GUI-launched Windows processes can inherit a reduced PATH; recover user/machine PATH. */
function captureWindowsRegistryPath(env: NodeJS.ProcessEnv = process.env): string | undefined {
	const user = readWindowsRegistryPath(WINDOWS_PATH_KEYS.user, env);
	const machine = readWindowsRegistryPath(WINDOWS_PATH_KEYS.machine, env);
	return mergePathValues(user, machine) || undefined;
}

function parseCaptureOutput(stdout: string): string | undefined {
	const marker = stdout.lastIndexOf(SENTINEL);
	// No marker means the shell never ran our command (or mangled it) — the
	// output is not a PATH, so refuse it rather than poisoning every child.
	if (marker < 0) return undefined;
	const path = stdout.slice(marker + SENTINEL.length).trim();
	return path.length > 0 ? path : undefined;
}

function runShellCapturePath(shell: string): string | undefined {
	const result = spawnSync(shell, captureArgs, {
		timeout: CAPTURE_TIMEOUT_MS,
		encoding: "utf-8",
		stdio: ["ignore", "pipe", "pipe"],
		windowsHide: true,
	});
	// Timed out / killed / non-zero exit -> no usable PATH.
	if (result.signal || result.status !== 0) return undefined;
	return parseCaptureOutput(result.stdout ?? "");
}

function runShellCapturePathAsync(shell: string): Promise<string | undefined> {
	return new Promise((resolve) => {
		let stdout = "";
		const child = spawn(shell, captureArgs, { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
		const timer = setTimeout(() => child.kill("SIGKILL"), CAPTURE_TIMEOUT_MS);
		child.stdout.setEncoding("utf-8").on("data", (chunk: string) => (stdout += chunk));
		child.on("error", () => {
			clearTimeout(timer);
			resolve(undefined);
		});
		child.on("close", (code, signal) => {
			clearTimeout(timer);
			resolve(signal || code !== 0 ? undefined : parseCaptureOutput(stdout));
		});
	});
}

function shellCandidates(): string[] {
	// POSIX shells only: on Windows PATH is captured from the user/machine
	// registry environment instead (see captureWindowsRegistryPath).
	if (platform() === "win32") return [];

	// Prefer the user's configured login shell, then common fallbacks.
	const configured = process.env.SHELL;
	const candidates: string[] = [];
	if (configured) candidates.push(configured);
	for (const fallback of ["/bin/zsh", "/bin/bash"]) {
		if (!candidates.includes(fallback)) candidates.push(fallback);
	}

	return candidates.filter((shell) => {
		// Only Bourne-family shells: `"$PATH"` in fish/csh is a list that
		// expands space-separated, so the "PATH" we'd read back is garbage.
		if (!POSIX_SHELLS.has(basename(shell))) return false;
		try {
			return existsSync(shell);
		} catch {
			return false;
		}
	});
}

/** Cache the result and export it so spawned children skip the capture. */
function store(path: string | undefined): string | undefined {
	// A failed refresh must not discard a previously good PATH.
	const value = path ?? cached?.path;
	cached = { path: value, at: Date.now() };
	process.env[INHERITED_ENV_KEY] = value ?? "";
	process.env[INHERITED_AT_ENV_KEY] = String(cached.at);
	return value;
}

/** Load the cache, adopting a PATH captured by an ancestor pizza process. Returns false if there is none. */
function loadCache(): boolean {
	if (cached) return true;
	const inherited = process.env[INHERITED_ENV_KEY];
	if (inherited === undefined) return false;
	// Missing/garbled timestamp → treat as stale so it gets refreshed.
	cached = { path: inherited || undefined, at: Number(process.env[INHERITED_AT_ENV_KEY]) || 0 };
	return true;
}

function captureAsync(): Promise<string | undefined> {
	pending ??= (async () => {
		if (platform() === "win32") return store(await captureWindowsRegistryPathAsync());
		let path: string | undefined;
		for (const shell of shellCandidates()) {
			path = await runShellCapturePathAsync(shell);
			if (path) break;
		}
		return store(path);
	})().finally(() => {
		pending = null;
	});
	return pending;
}

/** Kick off a background refresh when the cached PATH has expired. */
function revalidateIfStale(): void {
	if (cached && Date.now() - cached.at > LOGIN_SHELL_PATH_TTL_MS) void captureAsync();
}

/**
 * Join PATH-ish values in priority order, dropping empties and duplicates.
 * Earlier entries win, so callers list the environment they trust most first.
 */
export function mergePathValues(...values: Array<string | undefined>): string {
	const seen = new Set<string>();
	const merged: string[] = [];
	for (const value of values) {
		for (const dir of (value ?? "").split(delimiter)) {
			if (dir && !seen.has(dir)) {
				seen.add(dir);
				merged.push(dir);
			}
		}
	}
	return merged.join(delimiter);
}

/** Read an existing capture and refresh it if stale, without starting a cold lookup. */
export function getCachedLoginShellPath(): string | undefined {
	loadCache();
	revalidateIfStale();
	return cached?.path;
}

/** Resolve synchronously when no capture has been attempted or started yet. */
export function resolveLoginShellPath(): string | undefined {
	const current = getCachedLoginShellPath();
	if (cached) return current;
	if (platform() === "win32") {
		// A sync caller cannot wait for the in-flight registry reads. Use the
		// inherited PATH until they finish, without caching a failed capture.
		return pending ? undefined : store(captureWindowsRegistryPath());
	}
	let path: string | undefined;
	for (const shell of shellCandidates()) {
		path = runShellCapturePath(shell);
		if (path) break;
	}
	return store(path);
}

/**
 * Non-blocking variant of {@link resolveLoginShellPath}: runs the capture
 * without stalling the event loop and fills the same cache. Async callers
 * should prefer this; later sync calls then hit the cache.
 */
export function prefetchLoginShellPath(): Promise<string | undefined> {
	if (!loadCache()) return captureAsync();
	revalidateIfStale();
	return Promise.resolve(cached?.path);
}

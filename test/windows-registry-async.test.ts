import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";

const ENV_KEY = "PIZZA_LOGIN_SHELL_PATH";
const AT_KEY = "PIZZA_LOGIN_SHELL_PATH_AT";
const OLD_GIT = "D:\\OldGit\\bin";
const PORTABLE_GIT = "D:\\PortableGit\\bin";
const POWERSHELL = "C:\\Tools\\PowerShell";
const SYSTEM_BIN = "C:\\Windows\\System32";

function registryOutput(path: string): string {
	return "\r\nHKEY_CURRENT_USER\\Environment\r\n    Path    REG_EXPAND_SZ    " + path + "\r\n";
}

async function windowsLookup(inherited?: string) {
	vi.resetModules();
	vi.stubEnv("PATH", POWERSHELL);
	vi.stubEnv(ENV_KEY, inherited);
	vi.stubEnv(AT_KEY, inherited ? "0" : undefined);

	const files = new Set([OLD_GIT + "\\bash.exe", PORTABLE_GIT + "\\bash.exe", POWERSHELL + "\\pwsh.exe"]);
	const spawn = vi.fn(() => Object.assign(new EventEmitter(), { stdout: new PassThrough(), kill: () => true }));
	const syncReg = vi.fn((key: string) => ({
		status: 0,
		stdout: registryOutput(key.startsWith("HKCU") ? PORTABLE_GIT : SYSTEM_BIN),
	}));
	const spawnSync = vi.fn((command: string, args: string[], options: { env: NodeJS.ProcessEnv }) => {
		if (command === "reg") return syncReg(args[1]!);
		if (command !== "where") throw new Error("Unexpected command " + command);
		const path = options.env.PATH ?? options.env.Path ?? "";
		const matches = path.split(";").map((dir) => dir + "\\" + args[0]).filter((file) => files.has(file));
		return { status: matches.length ? 0 : 1, stdout: matches.join("\r\n") };
	});

	vi.doMock("node:os", async (orig) => ({ ...(await orig<typeof import("node:os")>()), platform: () => "win32" }));
	vi.doMock("node:path", async (orig) => ({ ...(await orig<typeof import("node:path")>()), delimiter: ";" }));
	vi.doMock("node:fs", () => ({ existsSync: (file: string) => files.has(file) }));
	vi.doMock("node:child_process", () => ({ spawn, spawnSync }));
	vi.doMock("../src/config.js", () => ({ getBinDir: () => "C:\\Pizza\\bin" }));
	const login = await import("../src/utils/login-shell-path.js");
	const shell = await import("../src/utils/shell.js");

	function getShellConfig() {
		const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
		Object.defineProperty(process, "platform", { ...platform, value: "win32" });
		try {
			return shell.getShellConfig();
		} finally {
			Object.defineProperty(process, "platform", platform);
		}
	}

	function finishQueries(userPath = PORTABLE_GIT) {
		expect(spawn).toHaveBeenCalledTimes(2);
		for (const [index, child] of spawn.mock.results.entries()) {
			child.value.stdout.end(registryOutput(index === 0 ? userPath : SYSTEM_BIN));
			child.value.emit("close", 0, null);
		}
	}
	return { ...login, getShellConfig, getShellEnv: shell.getShellEnv, spawn, syncReg, finishQueries, files };
}

describe("Windows registry PATH and default shell discovery", () => {
	afterEach(() => {
		vi.unstubAllEnvs();
		vi.doUnmock("node:os");
		vi.doUnmock("node:path");
		vi.doUnmock("node:fs");
		vi.doUnmock("node:child_process");
		vi.doUnmock("../src/config.js");
		vi.resetModules();
	});

	it("shares a cold prefetch with other prefetches and avoids synchronous registry queries during discovery", async () => {
		const win = await windowsLookup();
		const first = win.prefetchLoginShellPath();
		expect(win.prefetchLoginShellPath()).toBe(first);
		const interim = win.getShellConfig();
		win.finishQueries();
		await expect(first).resolves.toBe(PORTABLE_GIT + ";" + SYSTEM_BIN);
		expect(win.syncReg).not.toHaveBeenCalled();
		expect(interim.shell).toBe(POWERSHELL + "\\pwsh.exe");
		expect(win.getShellConfig().shell).toBe(PORTABLE_GIT + "\\bash.exe");
		expect(win.spawn).toHaveBeenCalledTimes(2);
	});

	it("finds PowerShell on the first lookup when only the registry contains its directory", async () => {
		const win = await windowsLookup();
		vi.stubEnv("PATH", SYSTEM_BIN);
		const ready = win.prefetchLoginShellPath();
		win.finishQueries(POWERSHELL);
		await ready;
		expect(win.getShellConfig()).toMatchObject({ shell: POWERSHELL + "\\pwsh.exe", kind: "powershell" });
		expect(win.syncReg).not.toHaveBeenCalled();
	});

	it("keeps the old shell during a refresh and replaces it once the registry PATH changes", async () => {
		const win = await windowsLookup(OLD_GIT);
		const original = win.getShellConfig();
		expect(original.shell).toBe(OLD_GIT + "\\bash.exe");
		await expect(win.prefetchLoginShellPath()).resolves.toBe(OLD_GIT);
		expect(win.getShellConfig()).toBe(original);
		win.finishQueries();
		await vi.waitFor(() => expect(process.env[ENV_KEY]).toBe(PORTABLE_GIT + ";" + SYSTEM_BIN));
		win.files.delete(original.shell);
		expect(win.getShellConfig().shell).toBe(PORTABLE_GIT + "\\bash.exe");
		expect(win.syncReg).not.toHaveBeenCalled();
	});

	it("captures once for a synchronous first lookup and passes the result to children", async () => {
		const win = await windowsLookup();
		const first = win.getShellConfig();
		expect(first.shell).toBe(PORTABLE_GIT + "\\bash.exe");
		expect(win.getShellConfig()).toBe(first);
		expect(win.syncReg).toHaveBeenCalledTimes(2);
		expect(win.spawn).not.toHaveBeenCalled();
		expect(win.getShellEnv()[ENV_KEY]).toBe(PORTABLE_GIT + ";" + SYSTEM_BIN);
	});
});

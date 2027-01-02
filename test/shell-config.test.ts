import { afterEach, describe, expect, it } from "vitest";
import { clearShellConfigCache, getShellConfig, resolveShellConfig } from "../src/utils/shell.js";

describe("shell config resolution", () => {
	afterEach(() => clearShellConfigCache());

	it("finds Git Bash in Program Files on Windows before PATH", () => {
		const path = "C:\\Program Files\\Git\\bin\\bash.exe";
		let searched = false;
		const config = resolveShellConfig(undefined, {
			platform: "win32",
			env: { ProgramFiles: "C:\\Program Files" },
			exists: (candidate) => candidate === path,
			findBash: () => {
				searched = true;
				return "C:\\cygwin\\bin\\bash.exe";
			},
		});
		expect(config).toEqual({ shell: path, args: ["-c"], kind: "bash" });
		expect(searched).toBe(false);
	});

	it("falls back to where/PATH lookup on Windows", () => {
		const config = resolveShellConfig(undefined, {
			platform: "win32",
			env: { ProgramFiles: "C:\\Program Files", "ProgramFiles(x86)": "C:\\Program Files (x86)" },
			exists: () => false,
			findBash: () => "C:\\msys64\\usr\\bin\\bash.exe",
		});
		expect(config).toEqual({ shell: "C:\\msys64\\usr\\bin\\bash.exe", args: ["-c"], kind: "bash" });
	});

	it("reports searched Windows locations when no bash exists", () => {
		expect(() => resolveShellConfig(undefined, {
			platform: "win32",
			env: { ProgramFiles: "C:\\Program Files" },
			exists: () => false,
			findBash: () => null,
			findPowerShell: () => null,
		})).toThrow(/PowerShell 7/);
	});

	it("prefers a custom shell path and rejects a missing one", () => {
		expect(resolveShellConfig("C:\\custom\\bash.exe", {
			platform: "win32",
			exists: () => true,
			findBash: () => null,
		})).toEqual({ shell: "C:\\custom\\bash.exe", args: ["-c"], kind: "bash" });
		expect(() => resolveShellConfig("C:\\missing\\bash.exe", {
			platform: "win32",
			exists: () => false,
			findBash: () => null,
		})).toThrow(/Custom shell path not found/);
	});

	it("falls back to PowerShell 7 in Program Files when bash is unavailable", () => {
		const path = "C:\\Program Files\\PowerShell\\7\\pwsh.exe";
		const config = resolveShellConfig(undefined, {
			platform: "win32",
			env: { ProgramFiles: "C:\\Program Files" },
			exists: (candidate) => candidate === path,
			findBash: () => null,
			findPowerShell: () => {
				throw new Error("should not search PATH");
			},
		});
		expect(config).toEqual({
			shell: path,
			args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command"],
			kind: "powershell",
		});
	});

	it("finds PowerShell 7 on PATH before giving up", () => {
		const path = "C:\\Tools\\pwsh\\pwsh.exe";
		const config = resolveShellConfig(undefined, {
			platform: "win32",
			env: { ProgramFiles: "C:\\Program Files" },
			exists: () => false,
			findBash: () => null,
			findPowerShell: () => path,
		});
		expect(config).toEqual({
			shell: path,
			args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command"],
			kind: "powershell",
		});
	});

	it("ignores WSL bash.exe from PATH and falls back to PowerShell 7", () => {
		const pwsh = "C:\\Program Files\\PowerShell\\7\\pwsh.exe";
		const config = resolveShellConfig(undefined, {
			platform: "win32",
			env: { ProgramFiles: "C:\\Program Files" },
			exists: (candidate) => candidate === pwsh,
			findBash: () => "C:\\Windows\\System32\\bash.exe",
			findPowerShell: () => pwsh,
		});
		expect(config).toMatchObject({ shell: pwsh, kind: "powershell" });
	});

	it("ignores the WindowsApps WSL bash alias", () => {
		expect(() => resolveShellConfig(undefined, {
			platform: "win32",
			env: {},
			exists: () => false,
			findBash: () => "C:\\Users\\me\\AppData\\Local\\Microsoft\\WindowsApps\\bash.exe",
			findPowerShell: () => null,
		})).toThrow(/PowerShell 7/);
	});

	it("prefers bash over PowerShell 7 when both exist", () => {
		const config = resolveShellConfig(undefined, {
			platform: "win32",
			env: { ProgramFiles: "C:\\Program Files" },
			exists: () => false,
			findBash: () => "C:\\cygwin\\bin\\bash.exe",
			findPowerShell: () => {
				throw new Error("PowerShell should not be searched");
			},
		});
		expect(config).toMatchObject({ shell: "C:\\cygwin\\bin\\bash.exe", kind: "bash" });
	});

	it("uses PowerShell arguments for an explicit pwsh.exe shellPath", () => {
		expect(resolveShellConfig("C:\\Program Files\\PowerShell\\7\\pwsh.exe", {
			platform: "win32",
			exists: () => true,
			findBash: () => null,
			findPowerShell: () => null,
		})).toEqual({
			shell: "C:\\Program Files\\PowerShell\\7\\pwsh.exe",
			args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command"],
			kind: "powershell",
		});
	});

	it("passes the merged registry PATH to where discovery and keeps inherited priority", () => {
		const inherited = "C:\\Windows\\System32";
		const registry = "D:\\PortableGit\\bin";
		let observed: string | undefined;
		const config = resolveShellConfig(undefined, {
			platform: "win32",
			env: {},
			exists: () => false,
			lookupEnv: { PATH: `${inherited};${registry}` },
			findBash: (lookupEnv) => {
				observed = lookupEnv?.PATH;
				return lookupEnv?.PATH?.includes("PortableGit") ? "D:\\PortableGit\\bin\\bash.exe" : null;
			},
			findPowerShell: () => null,
		});
		expect(observed).toBe(`${inherited};${registry}`);
		expect(observed?.startsWith(inherited)).toBe(true);
		expect(config).toMatchObject({ shell: "D:\\PortableGit\\bin\\bash.exe", kind: "bash" });
	});

	it("passes the merged registry PATH to PowerShell discovery too", () => {
		const pwsh = "D:\\Tools\\PowerShell\\7\\pwsh.exe";
		let observed: string | undefined;
		const config = resolveShellConfig(undefined, {
			platform: "win32",
			env: {},
			exists: () => false,
			lookupEnv: { PATH: "C:\\Windows\\System32;D:\\Tools\\PowerShell\\7" },
			findBash: () => null,
			findPowerShell: (lookupEnv) => {
				observed = lookupEnv?.PATH;
				return lookupEnv?.PATH?.includes("PowerShell") ? pwsh : null;
			},
		});
		expect(observed).toContain("PowerShell");
		expect(config).toMatchObject({ shell: pwsh, kind: "powershell" });
	});

	it("falls back to sh on Unix when bash is unavailable", () => {
		expect(resolveShellConfig(undefined, {
			platform: "linux",
			exists: () => false,
			findBash: () => null,
		})).toEqual({ shell: "sh", args: ["-c"], kind: "bash" });
	});

	it("caches the default resolution but not custom paths", () => {
		clearShellConfigCache();
		const first = getShellConfig();
		const second = getShellConfig();
		expect(second).toBe(first);
		const custom = getShellConfig(first.shell);
		expect(custom).toEqual(first);
		expect(custom).not.toBe(first);
	});
});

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
		expect(config).toEqual({ shell: path, args: ["-c"] });
		expect(searched).toBe(false);
	});

	it("falls back to where/PATH lookup on Windows", () => {
		const config = resolveShellConfig(undefined, {
			platform: "win32",
			env: { ProgramFiles: "C:\\Program Files", "ProgramFiles(x86)": "C:\\Program Files (x86)" },
			exists: () => false,
			findBash: () => "C:\\msys64\\usr\\bin\\bash.exe",
		});
		expect(config).toEqual({ shell: "C:\\msys64\\usr\\bin\\bash.exe", args: ["-c"] });
	});

	it("reports searched Windows locations when no bash exists", () => {
		expect(() => resolveShellConfig(undefined, {
			platform: "win32",
			env: { ProgramFiles: "C:\\Program Files" },
			exists: () => false,
			findBash: () => null,
		})).toThrow(/Program Files.*Git.*bash\.exe/);
	});

	it("prefers a custom shell path and rejects a missing one", () => {
		expect(resolveShellConfig("C:\\custom\\bash.exe", {
			platform: "win32",
			exists: () => true,
			findBash: () => null,
		})).toEqual({ shell: "C:\\custom\\bash.exe", args: ["-c"] });
		expect(() => resolveShellConfig("C:\\missing\\bash.exe", {
			platform: "win32",
			exists: () => false,
			findBash: () => null,
		})).toThrow(/Custom shell path not found/);
	});

	it("falls back to sh on Unix when bash is unavailable", () => {
		expect(resolveShellConfig(undefined, {
			platform: "linux",
			exists: () => false,
			findBash: () => null,
		})).toEqual({ shell: "sh", args: ["-c"] });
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

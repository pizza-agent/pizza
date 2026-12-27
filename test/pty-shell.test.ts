import { describe, expect, it } from "vitest";
import { resolvePtyShell } from "../packages/pty/pty-shell.js";

describe("PTY default shell", () => {
	it("uses the resolved Windows shell instead of Unix sh", () => {
		const file = "C:\\Program Files\\PowerShell\\7\\pwsh.exe";
		expect(resolvePtyShell("win32", {}, () => ({ shell: file, args: [], kind: "powershell" }))).toEqual({ file, args: [] });
	});

	it("uses Git Bash when that is the resolved Windows backend", () => {
		const file = "C:\\Program Files\\Git\\bin\\bash.exe";
		expect(resolvePtyShell("win32", {}, () => ({ shell: file, args: [], kind: "bash" }))).toEqual({ file, args: [] });
	});

	it("keeps the Unix SHELL behavior", () => {
		const called = { value: false };
		const result = resolvePtyShell("linux", { SHELL: "/usr/bin/zsh" }, () => {
			called.value = true;
			return { shell: "/bin/bash", args: [] };
		});
		expect(result).toEqual({ file: "/usr/bin/zsh", args: [] });
		expect(called.value).toBe(false);
	});

	it("falls back to sh on Unix when SHELL is unset", () => {
		expect(resolvePtyShell("linux", {}, () => ({ shell: "/bin/bash", args: [] }))).toEqual({ file: "sh", args: [] });
	});
});

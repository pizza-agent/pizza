import { describe, expect, it, vi } from "vitest";
import { formatShellReport, inspectShell } from "../src/core/shell-doctor.js";

describe("shell doctor", () => {
	it("reports PowerShell 7 fallback availability on Windows", () => {
		const path = "C:\\Program Files\\PowerShell\\7\\pwsh.exe";
		const report = inspectShell({
			platform: "win32",
			env: { ProgramFiles: "C:\\Program Files" },
			exists: (candidate) => candidate === path,
			findBash: () => null,
			findPowerShell: () => {
				throw new Error("Program Files PowerShell should be found before PATH");
			},
		});
		expect(report.backend).toBe("powershell");
		expect(report.shell).toBe(path);
		expect(report.source).toBe("powershell-program-files");
		expect(report.gitBash).toBeUndefined();
		expect(report.powerShell7).toBe(path);
		const text = formatShellReport(report);
		expect(text).toContain("Backend: PowerShell 7");
		expect(text).toContain("PowerShell 7: found");
		expect(text).toContain("Git Bash: not found");
		expect(text).toContain("POSIX path shims: skipped (PowerShell mode)");
	});

	it("reports Git Bash as the active backend when available", () => {
		const path = "C:\\Program Files\\Git\\bin\\bash.exe";
		const findBash = vi.fn(() => null);
		const report = inspectShell({
			platform: "win32",
			env: { ProgramFiles: "C:\\Program Files" },
			exists: (candidate) => candidate === path,
			findBash,
			findPowerShell: () => null,
		});
		expect(findBash).not.toHaveBeenCalled();
		expect(report.backend).toBe("bash");
		expect(report.shell).toBe(path);
		expect(report.source).toBe("git-bash");
		expect(report.gitBash).toBe(path);
		expect(report.powerShell7).toBeUndefined();
		expect(formatShellReport(report)).toContain("POSIX path shims: active");
	});

	it.each([
		[{ SystemRoot: "D:\\WinNT\\" }, "d:/winnt/SYSTEM32/bash.exe"],
		[{ windir: "D:\\WinNT" }, "D:\\WinNT\\SysWOW64\\bash.exe"],
		[{ SystemRoot: "D:\\WinNT" }, "D:\\WinNT\\Sysnative\\bash.exe"],
	] as const)("ignores WSL aliases under %o during resolution and diagnostics", (env, launcher) => {
		const findBash = vi.fn(() => launcher);
		const report = inspectShell({
			platform: "win32",
			env,
			exists: () => false,
			findBash,
			findPowerShell: () => "D:\\Tools\\pwsh.exe",
		});
		expect(findBash).toHaveBeenCalledTimes(1);
		expect(report.backend).toBe("powershell");
		expect(report.gitBash).toBeUndefined();
	});

	it("gives a clear no-shell diagnosis with both options absent", () => {
		const report = inspectShell({
			platform: "win32",
			env: { ProgramFiles: "C:\\Program Files" },
			exists: () => false,
			findBash: () => null,
			findPowerShell: () => null,
		});
		expect(report.backend).toBe("none");
		expect(report.shell).toBeUndefined();
		expect(report.error).toContain("PowerShell 7");
		const text = formatShellReport(report);
		expect(text).toContain("Backend: none");
		expect(text).toContain("Git Bash: not found");
		expect(text).toContain("PowerShell 7: not found");
		expect(text).toContain("Error:");
	});
});

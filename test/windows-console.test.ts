import { describe, expect, it } from "vitest";
import {
	formatWindowsConsoleReport,
	inspectWindowsConsole,
	parseWindowsCodePage,
} from "../src/core/windows-console.js";

describe("Windows console diagnostics", () => {
	it("parses chcp output including localized text", () => {
		expect(parseWindowsCodePage("Active code page: 65001\r\n")).toBe(65001);
		expect(parseWindowsCodePage("活动代码页: 936\r\n")).toBe(936);
		expect(parseWindowsCodePage("not a code page")).toBeUndefined();
	});

	it("reports a modern Windows Terminal session without a notice", () => {
		const report = inspectWindowsConsole({
			platform: "win32",
			env: { WT_SESSION: "1", TERM: "xterm-256color" },
			isTTY: true,
			codePage: 65001,
		});
		expect(report).toMatchObject({ codePage: 65001, terminal: "Windows Terminal", modernTerminal: true });
		expect(report.notice).toBeUndefined();
	});

	it("recognizes ConEmu with ANSI disabled even when TERM advertises colors", () => {
		const report = inspectWindowsConsole({
			platform: "win32",
			env: { ConEmuANSI: "OFF", TERM: "xterm-256color" },
			isTTY: true,
			codePage: 65001,
		});
		expect(report).toMatchObject({ terminal: "ConEmu", modernTerminal: false });
		expect(report.notice).toContain("ANSI processing is disabled");
		expect(formatWindowsConsoleReport(report)).toContain("environment hint): not detected");
	});

	it("treats ConEmu ANSI support as a terminal hint when enabled", () => {
		const report = inspectWindowsConsole({
			platform: "win32",
			env: { ConEmuANSI: "ON" },
			isTTY: true,
			codePage: 65001,
		});
		expect(report).toMatchObject({ terminal: "ConEmu", modernTerminal: true });
		expect(report.notice).toBeUndefined();
		expect(formatWindowsConsoleReport(report)).toContain("environment hint): detected");
	});

	it("skips interactive advice when output is redirected", () => {
		const report = inspectWindowsConsole({
			platform: "win32",
			env: { ConEmuANSI: "OFF" },
			isTTY: false,
			codePage: 936,
		});
		expect(report.notice).toContain("not a TTY");
	});

	it("warns on a legacy OEM code page and suggests switching to UTF-8", () => {
		const report = inspectWindowsConsole({
			platform: "win32",
			env: { TERM: "xterm" },
			isTTY: true,
			codePage: 437,
		});
		expect(report.notice).toContain("chcp 65001");
		const text = formatWindowsConsoleReport(report);
		expect(text).toContain("Code page: 437");
		expect(text).toContain("Notice:");
	});

	it("is not applicable outside Windows", () => {
		expect(inspectWindowsConsole({ platform: "linux", env: {}, isTTY: true, codePage: 437 }).notice).toBeUndefined();
		expect(formatWindowsConsoleReport(inspectWindowsConsole({ platform: "linux", env: {}, isTTY: true }))).toContain("Not applicable");
	});
});

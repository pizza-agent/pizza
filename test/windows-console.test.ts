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

	it("warns on a legacy OEM code page and suggests chcp/Windows Terminal", () => {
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

import { describe, expect, it } from "vitest";
import {
	expandWindowsEnvironmentVariables,
	parseWindowsPathRegistryOutput,
} from "../src/utils/login-shell-path.js";

describe("Windows registry PATH capture helpers", () => {
	it("parses REG_EXPAND_SZ and REG_SZ Path values", () => {
		expect(
			parseWindowsPathRegistryOutput(
				"\r\nHKEY_CURRENT_USER\\Environment\r\n    Path    REG_EXPAND_SZ    %USERPROFILE%\\bin;C:\\Tools\r\n\r\n",
			),
		).toBe("%USERPROFILE%\\bin;C:\\Tools");
		expect(parseWindowsPathRegistryOutput("    PATH    REG_SZ    C:\\Tools\r\n")).toBe("C:\\Tools");
	});

	it("returns undefined when Path is absent or malformed", () => {
		expect(parseWindowsPathRegistryOutput("HKEY_CURRENT_USER\\Environment\r\n")).toBeUndefined();
		expect(parseWindowsPathRegistryOutput("Path REG_DWORD 1")).toBeUndefined();
	});

	it("expands Windows environment references case-insensitively", () => {
		expect(
			expandWindowsEnvironmentVariables("%USERPROFILE%\\bin;%missing%;%SystemRoot%\\System32", {
				UserProfile: "C:\\Users\\me",
				SYSTEMROOT: "C:\\Windows",
			}),
		).toBe("C:\\Users\\me\\bin;%missing%;C:\\Windows\\System32");
	});

	it("leaves values without variables unchanged", () => {
		expect(expandWindowsEnvironmentVariables("C:\\Tools;C:\\Python", {})).toBe("C:\\Tools;C:\\Python");
	});
});

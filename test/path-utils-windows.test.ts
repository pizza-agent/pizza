import { homedir } from "node:os";
import { describe, expect, it } from "vitest";
import { expandPath, resolveToCwd, tryWindowsCaseInsensitivePath } from "../src/core/tools/path-utils.js";

describe("Windows path-utils", () => {
	it("expands ~\\ home shorthand", () => {
		expect(expandPath("~\\Documents\\file.txt")).toBe(`${homedir()}\\Documents\\file.txt`);
	});

	it("resolves Windows drive-relative paths with win32 semantics", () => {
		expect(resolveToCwd("src\\main.ts", "C:\\repo")).toBe("C:\\repo\\src\\main.ts");
	});

	it("keeps Windows drive, UNC and long absolute paths absolute", () => {
		expect(resolveToCwd("D:\\Tools\\bash.exe", "C:\\repo")).toBe("D:\\Tools\\bash.exe");
		expect(resolveToCwd("\\\\server\\share\\a.txt", "C:\\repo")).toBe("\\\\server\\share\\a.txt");
		expect(resolveToCwd("\\\\?\\C:\\very-long\\file.txt", "C:\\repo")).toBe("\\\\?\\C:\\very-long\\file.txt");
	});

	it("returns actual Windows on-disk casing for case-mismatched paths", () => {
		const entries: Record<string, string[]> = {
			"c:\\": ["Repo"],
			"c:\\repo": ["src"],
			"c:\\repo\\src": ["main.ts"],
		};
		expect(tryWindowsCaseInsensitivePath("C:\\REPO\\SRC\\MAIN.TS", {
			platform: "win32",
			readdir: (directory) => {
				const value = entries[directory.toLowerCase()];
				if (!value) throw new Error("missing");
				return value;
			},
		})).toBe("C:\\Repo\\src\\main.ts");
	});

	it("returns undefined when a Windows path component is missing", () => {
		expect(tryWindowsCaseInsensitivePath("C:\\Repo\\missing.txt", {
			platform: "win32",
			readdir: () => ["other.txt"],
		})).toBeUndefined();
	});
});

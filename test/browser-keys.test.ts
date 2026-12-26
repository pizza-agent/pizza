import { describe, expect, it } from "vitest";
import { parseKeyChord } from "../src/core/browser/keys.js";

describe("parseKeyChord", () => {
	it("maps named keys and chords used by _browser key", () => {
		expect(parseKeyChord("Enter")).toMatchObject({ key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
		expect(parseKeyChord("Tab")).toMatchObject({ key: "Tab", modifiers: 0 });
		expect(parseKeyChord("Escape")).toMatchObject({ key: "Escape" });
		expect(parseKeyChord("Control+A")).toMatchObject({ key: "a", code: "KeyA", modifiers: 2 });
		expect(parseKeyChord("Shift+Tab")).toMatchObject({ key: "Tab", modifiers: 8 });
	});

	it("expands ControlOrMeta per platform and attaches editing commands", () => {
		expect(parseKeyChord("ControlOrMeta+A", "darwin")).toMatchObject({
			key: "a",
			code: "KeyA",
			modifiers: 4,
			commands: ["selectAll"],
		});
		expect(parseKeyChord("ControlOrMeta+A", "linux")).toMatchObject({
			key: "a",
			code: "KeyA",
			modifiers: 2,
			commands: ["selectAll"],
		});
		expect(parseKeyChord("CmdOrCtrl+Shift+Z", "darwin")).toMatchObject({
			modifiers: 12,
			commands: ["redo"],
		});
	});

	it("rejects an empty or unknown chord", () => {
		expect(() => parseKeyChord("")).toThrow(/key requires/);
		expect(() => parseKeyChord("Control+NotAKey")).toThrow(/Unknown key/);
	});
});

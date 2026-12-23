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

	it("rejects an empty or unknown chord", () => {
		expect(() => parseKeyChord("")).toThrow(/key requires/);
		expect(() => parseKeyChord("Control+NotAKey")).toThrow(/Unknown key/);
	});
});

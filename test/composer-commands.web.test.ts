import { describe, expect, it } from "vitest";
import { parseLocalCommand } from "../apps/web/src/lib/slash-commands";

describe("composer without a configured model", () => {
	it("keeps shell and desktop commands available", () => {
		expect(parseLocalCommand("!echo ok")).toEqual({ kind: "shell", command: "echo ok" });
		expect(parseLocalCommand("!! npm run dev")).toEqual({ kind: "shell", command: "npm run dev" });
		expect(parseLocalCommand("/settings")).toEqual({ kind: "builtin", name: "settings", args: "" });
		expect(parseLocalCommand("/model test")).toEqual({ kind: "builtin", name: "model", args: "test" });
	});

	it("leaves prompts, skills and incomplete commands in the draft", () => {
		for (const input of ["", "!", "!!", "Hello!", "/skill:example", "/settings-other"]) {
			expect(parseLocalCommand(input)).toBeNull();
		}
	});
});

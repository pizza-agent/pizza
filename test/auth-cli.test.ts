import { describe, expect, test } from "vitest";
import { takeCompletedAnswerLines } from "../src/auth-cli.js";

describe("takeCompletedAnswerLines", () => {
	test("keeps a blank line so optional Copilot enterprise prompts can submit", () => {
		expect(takeCompletedAnswerLines("\n", true)).toEqual({ lines: [""], rest: "" });
		expect(takeCompletedAnswerLines("  \ncompany.ghe.com\n", true)).toEqual({
			lines: ["", "company.ghe.com"],
			rest: "",
		});
	});

	test("still skips blank lines for JSONL host answers", () => {
		expect(takeCompletedAnswerLines("\n{\"answer\":\"\"}\n", false)).toEqual({
			lines: ['{"answer":""}'],
			rest: "",
		});
	});

	test("holds an incomplete trailing fragment", () => {
		expect(takeCompletedAnswerLines("github.com", true)).toEqual({ lines: [], rest: "github.com" });
	});
});

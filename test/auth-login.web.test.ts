import { describe, expect, test } from "vitest";
import { authLoginAnswerAllowsEmpty, normalizeAuthLoginAnswer } from "../apps/web/src/lib/auth-login.js";

describe("normalizeAuthLoginAnswer", () => {
	test("lets GitHub Copilot submit a blank enterprise domain", () => {
		expect(authLoginAnswerAllowsEmpty("text")).toBe(true);
		expect(normalizeAuthLoginAnswer("text", "")).toBe("");
		expect(normalizeAuthLoginAnswer("text", "  ")).toBe("");
		expect(normalizeAuthLoginAnswer("text", " company.ghe.com ")).toBe("company.ghe.com");
	});

	test("still requires a value for secret, select, and manual-code prompts", () => {
		expect(normalizeAuthLoginAnswer("secret", "")).toBeNull();
		expect(normalizeAuthLoginAnswer("select", "  ")).toBeNull();
		expect(normalizeAuthLoginAnswer("manual_code", "")).toBeNull();
		expect(normalizeAuthLoginAnswer("select", "browser")).toBe("browser");
	});
});

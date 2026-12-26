import { describe, expect, it } from "vitest";
import {
	buildIndicatorCursorScript,
	buildIndicatorInstallScript,
	buildIndicatorRemoveScript,
	stripPizzaTitlePrefix,
} from "../src/core/browser/indicator.js";
import { isBrowserTarget, parseBrowserTarget } from "../src/core/browser/locators.js";

describe("browser hybrid locators", () => {
	it("parses snapshot refs, css, text, and role targets", () => {
		expect(parseBrowserTarget("@e12")).toEqual({ kind: "ref", ref: "e12" });
		expect(parseBrowserTarget("e3")).toEqual({ kind: "ref", ref: "e3" });
		expect(parseBrowserTarget("css=#login button.primary")).toEqual({
			kind: "css",
			selector: "#login button.primary",
		});
		expect(parseBrowserTarget("text=Sign in")).toEqual({
			kind: "text",
			text: "Sign in",
			exact: false,
		});
		expect(parseBrowserTarget('text="Exact Match"')).toEqual({
			kind: "text",
			text: "Exact Match",
			exact: true,
		});
		expect(parseBrowserTarget('role=button[name="Submit"]')).toEqual({
			kind: "role",
			role: "button",
			name: "Submit",
			nameExact: true,
		});
		expect(parseBrowserTarget('role=link[name*="Docs"]')).toEqual({
			kind: "role",
			role: "link",
			name: "Docs",
			nameExact: false,
		});
		expect(parseBrowserTarget("role=textbox")).toEqual({
			kind: "role",
			role: "textbox",
		});
	});

	it("rejects malformed targets", () => {
		expect(isBrowserTarget("")).toBe(false);
		expect(isBrowserTarget("css=")).toBe(false);
		expect(isBrowserTarget("text=")).toBe(false);
		expect(isBrowserTarget("plain-word")).toBe(false);
	});
});

describe("browser Pizza indicator helpers", () => {
	it("strips Pizza tab title prefixes without touching normal titles", () => {
		expect(stripPizzaTitlePrefix("🍕 [Pizza] GitHub")).toBe("GitHub");
		expect(stripPizzaTitlePrefix("🍕 [Pizza: Reviewing PR #42] Pull Requests")).toBe("Pull Requests");
		expect(stripPizzaTitlePrefix("Regular Page Title")).toBe("Regular Page Title");
	});

	it("builds valid install, cursor, and remove scripts", () => {
		const install = buildIndicatorInstallScript({ enabled: true, title: "QA Check", action: "Clicking" });
		expect(install).toContain("__pizza_browser_hud__");
		expect(install).toContain("QA Check");
		expect(install).toContain('mode: "closed"');
		expect(buildIndicatorCursorScript(100, 200, "Click Go")).toContain("Click Go");
		expect(buildIndicatorRemoveScript()).toContain("__pizzaHudRemove");
	});
});

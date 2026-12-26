import { describe, expect, it } from "vitest";
import {
	browserBuiltinCommand,
	classifyBrowserCommand,
	redactBrowserCommandLine,
} from "../src/builtin-extensions/agent-browser/browser-builtin.js";

const parse = (args: string[], heredoc?: string) =>
	browserBuiltinCommand.parseArguments!(args, heredoc, { quoteDelimitersConsumed: 0 });

describe("_browser parseArguments, classify, and redaction", () => {
	it("accepts all enriched CDP commands, branding, and hybrid locators", () => {
		expect(parse(["snapshot"]).subcommand).toBe("snapshot");
		expect(parse(["snapshot", "-i", "--query", "login", "--selector", "form"]).flags).toEqual({
			interactive: "1",
			query: "login",
			selector: "form",
		});
		expect(parse(["connect", "--port", "9222", "--title", "Checkout QA"]).flags).toEqual({ title: "Checkout QA" });
		expect(parse(["connect", "chrome", "--no-indicator"]).flags).toEqual({ noIndicator: "1" });
		expect(parse(["label", "Reviewing", "PRs"]).args).toEqual(["Reviewing", "PRs"]);
		expect(parse(["label", "--clear"]).flags).toEqual({ clear: "1" });
		expect(parse(["indicator", "off"]).args).toEqual(["off"]);
		expect(parse(["indicator", "on", "--no-tab-title"]).flags).toEqual({ noTabTitle: "1" });
		expect(parse(["handoff", "Complete", "2FA"]).args).toEqual(["Complete", "2FA"]);

		expect(parse(["goto", "https://example.com"]).args).toEqual(["https://example.com"]);
		expect(parse(["close", "t2", "--force"]).flags).toEqual({ force: "1" });
		expect(parse(["back"]).subcommand).toBe("back");
		expect(parse(["forward"]).subcommand).toBe("forward");
		expect(parse(["reload", "--ignore-cache"]).flags).toEqual({ ignoreCache: "1" });

		expect(parse(["click", 'role=button[name="Sign in"]']).args).toEqual(['role=button[name="Sign in"]']);
		expect(parse(["dblclick", "css=#cell-1"]).args).toEqual(["css=#cell-1"]);
		expect(parse(["right-click", "text=Folder"]).args).toEqual(["text=Folder"]);
		expect(parse(["hover", "@e3"]).args).toEqual(["@e3"]);
		expect(parse(["focus", "css=#email"]).args).toEqual(["css=#email"]);
		expect(parse(["check", "css=#agree"]).args).toEqual(["css=#agree"]);
		expect(parse(["uncheck", "@e7"]).args).toEqual(["@e7"]);
		expect(parse(["drag", "@e1", "css=#dropzone"]).args).toEqual(["@e1", "css=#dropzone"]);

		expect(parse(["mouse", "click", "120", "240", "--button", "right", "--double"]).flags).toEqual({
			button: "right",
			double: "1",
		});
		expect(parse(["mouse", "move", "10", "20"]).args).toEqual(["move", "10", "20"]);
		expect(parse(["mouse", "wheel", "10", "20", "0", "300"]).args).toEqual(["wheel", "10", "20", "0", "300"]);
		expect(parse(["mouse", "drag", "10", "20", "100", "200"]).args).toEqual(["drag", "10", "20", "100", "200"]);

		expect(parse(["select", "@e4", "Blue"]).args).toEqual(["@e4", "Blue"]);
		expect(parse(["upload", "@e5", "/tmp/a.txt"]).args).toEqual(["@e5", "/tmp/a.txt"]);
		expect(parse(["type", "@e2", "hello", "--append", "--submit"]).flags).toEqual({ append: "1", submit: "1" });
		expect(parse(["type", "css=textarea"], "line1\nline2").args).toEqual(["css=textarea", "line1\nline2"]);
		expect(parse(["scroll", "@e9", "down", "400"]).args).toEqual(["@e9", "down", "400"]);

		expect(parse(["get", "css=a.main", "--prop", "href"]).flags).toEqual({ prop: "href" });
		expect(parse(["extract", "links", "--selector", "main"]).flags).toEqual({ selector: "main" });
		expect(parse(["fetch", "/api/items", "--method", "POST", "-H", "Content-Type: application/json", "--body", "{}"])).toMatchObject({
			subcommand: "fetch",
			args: ["/api/items"],
		});
		expect(parse(["viewport", "390", "844", "--mobile"]).flags).toEqual({ mobile: "1" });
		expect(parse(["viewport", "reset"]).args).toEqual(["reset"]);
		expect(parse(["pdf", "/tmp/page.pdf"]).args).toEqual(["/tmp/page.pdf"]);
		expect(parse(["storage", "local", "set", "theme", "dark"]).args).toEqual(["local", "set", "theme", "dark"]);
		expect(parse(["cookies", "list"]).args).toEqual(["list"]);
		expect(parse(["permission", "notifications", "denied"]).args).toEqual(["notifications", "denied"]);

		expect(parse(["screenshot", "--full", "--jpeg", "--quality", "70", "--max-edge", "1280", "--with-overlay"]).flags).toEqual({
			full: "1",
			jpeg: "1",
			quality: "70",
			maxEdge: "1280",
			withOverlay: "1",
		});
		expect(parse(["wait", "--text", "Welcome", "--gone", "Loading", "--selector", "#ready", "--hidden", ".spinner", "--network-idle", "--ms", "3000"]).flags).toEqual({
			text: "Welcome",
			gone: "Loading",
			selector: "#ready",
			hidden: ".spinner",
			networkIdle: "1",
			ms: "3000",
		});
		expect(parse(["key", "Tab"]).args).toEqual(["Tab"]);
		expect(parse(["key", "Control+A"]).args).toEqual(["Control+A"]);
		expect(parse(["console", "--clear", "--errors"]).flags).toEqual({ clear: "1", errors: "1" });
		expect(parse(["network", "--all"]).flags).toEqual({ all: "1" });
		expect(parse(["dialog", "accept"]).args).toEqual(["accept"]);
		expect(parse(["downloads"]).subcommand).toBe("downloads");
		expect(() => parse(["key"])).toThrow();
		expect(() => parse(["dialog", "later"])).toThrow();
	});

	it("classifies read-only vs dangerous commands and multi-step runs accurately", () => {
		expect(classifyBrowserCommand(parse(["get", "css=h1"])).category).toBe("shell_safe");
		expect(classifyBrowserCommand(parse(["extract", "links"])).category).toBe("shell_safe");
		expect(classifyBrowserCommand(parse(["label", "Docs"])).category).toBe("shell_safe");
		expect(classifyBrowserCommand(parse(["fetch", "/api/data"])).category).toBe("shell_safe");
		expect(classifyBrowserCommand(parse(["fetch", "/api/data", "--method", "POST"])).forceApproval).toBe(true);
		expect(classifyBrowserCommand(parse(["cookies", "list"])).category).toBe("shell_safe");
		expect(classifyBrowserCommand(parse(["cookies", "clear"])).forceApproval).toBe(true);
		expect(classifyBrowserCommand(parse(["storage", "local", "list"])).category).toBe("shell_safe");
		expect(classifyBrowserCommand(parse(["storage", "local", "clear"])).forceApproval).toBe(true);
		expect(classifyBrowserCommand(parse(["permission", "geolocation", "granted"])).forceApproval).toBe(true);
		expect(classifyBrowserCommand(parse(["permission", "geolocation", "denied"])).forceApproval).toBeFalsy();
		expect(classifyBrowserCommand(parse(["click", 'text="Delete account"'])).forceApproval).toBe(true);

		const safeRun = parse(["run"], "goto https://example.com\nwait --text Example\nsnapshot -i");
		expect(safeRun.steps).toHaveLength(3);
		expect(classifyBrowserCommand(safeRun).forceApproval).toBeFalsy();

		const evalRun = parse(["run"], "snapshot -i\neval document.cookie");
		expect(classifyBrowserCommand(evalRun).forceApproval).toBe(true);
	});

	it("redacts --secret text from _browser type command lines idempotently", () => {
		const redacted = redactBrowserCommandLine("_browser type @e1 my-super-secret --secret");
		expect(redacted).not.toContain("my-super-secret");
		expect(redacted).toContain("--secret-ref");
		expect(redactBrowserCommandLine(redacted)).toBe(redacted);
	});
});

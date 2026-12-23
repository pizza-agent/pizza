import { describe, expect, it } from "vitest";
import { browserBuiltinCommand } from "../src/builtin-extensions/agent-browser/browser-builtin.js";

describe("_browser parseArguments", () => {
	it("accepts the enriched CDP commands and still requires Enter-style key names", () => {
		expect(browserBuiltinCommand.parseArguments!(["snapshot"], undefined, { quoteDelimitersConsumed: 0 }).subcommand).toBe("snapshot");
		expect(browserBuiltinCommand.parseArguments!(["key", "Tab"], undefined, { quoteDelimitersConsumed: 0 }).args).toEqual(["Tab"]);
		expect(browserBuiltinCommand.parseArguments!(["key", "Control+A"], undefined, { quoteDelimitersConsumed: 0 }).args).toEqual(["Control+A"]);
		expect(browserBuiltinCommand.parseArguments!(["console", "--clear"], undefined, { quoteDelimitersConsumed: 0 }).flags).toEqual({ clear: "1" });
		expect(browserBuiltinCommand.parseArguments!(["network"], undefined, { quoteDelimitersConsumed: 0 }).subcommand).toBe("network");
		expect(browserBuiltinCommand.parseArguments!(["dialog", "accept"], undefined, { quoteDelimitersConsumed: 0 }).args).toEqual(["accept"]);
		expect(browserBuiltinCommand.parseArguments!(["downloads"], undefined, { quoteDelimitersConsumed: 0 }).subcommand).toBe("downloads");
		expect(() => browserBuiltinCommand.parseArguments!(["key"], undefined, { quoteDelimitersConsumed: 0 })).toThrow();
		expect(() => browserBuiltinCommand.parseArguments!(["dialog", "later"], undefined, { quoteDelimitersConsumed: 0 })).toThrow();
	});
});

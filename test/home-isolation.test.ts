/**
 * Regression guard for test isolation. We once accumulated 39
 * ~/.pizza/workspaces/rpc-facade-* scheduler dirs in the REAL user home
 * because tests ran without PIZZA_HOME isolation. The fix is the global
 * setupFiles hook (test/setup-isolation.ts); this test fails loudly if
 * that hook ever gets dropped from the vitest config or stops pointing
 * at a throwaway directory.
 */
import { homedir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

describe("test home isolation", () => {
	it("PIZZA_HOME points away from the real user home", () => {
		const pizzaHome = process.env.PIZZA_HOME;
		expect(pizzaHome, "PIZZA_HOME must be set by test/setup-isolation.ts").toBeTruthy();
		const realHome = join(homedir(), ".pizza");
		expect(
			pizzaHome,
			`PIZZA_HOME (${pizzaHome}) must not be the real ${realHome} — tests would pollute user data`,
		).not.toBe(realHome);
	});

	it("PIZZA_CODING_AGENT_DIR points inside the isolated home", () => {
		const agentDir = process.env.PIZZA_CODING_AGENT_DIR;
		expect(agentDir, "PIZZA_CODING_AGENT_DIR must be set by test/setup-isolation.ts").toBeTruthy();
		expect(agentDir).toContain(process.env.PIZZA_HOME);
	});
});

import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
	GOOGLE_API_SERVICES, MCP_CONNECTOR_CATALOG, PIZZA_GMAIL_DESKTOP_CLIENT_ID, PIZZA_GMAIL_MCP_URL, PIZZA_GOOGLE_BROKER_CLIENT_ID,
} from "../src/builtin-extensions/connectors/catalog.js";
import { resolveConnectorOAuth } from "../src/builtin-extensions/connectors/registry.js";

it("removes old registration assets even if legacy release variables are present", () => {
	const dir = mkdtempSync(join(tmpdir(), "pizza-google-registration-"));
	try {
		const script = join(dir, "scripts", "prepare.mjs");
		const output = join(dir, "dist", "assets", "google-desktop-oauth.json");
		const modules = join(dir, "dist", "src", "builtin-extensions", "connectors");
		mkdirSync(join(dir, "scripts"));
		mkdirSync(join(dir, "dist", "assets"), { recursive: true });
		mkdirSync(modules, { recursive: true });
		copyFileSync("scripts/prepare-google-desktop-oauth.mjs", script);
		const stale = [output, join(modules, "google-desktop-client.js"), join(modules, "google-desktop-client.d.ts")];
		for (const path of stale) writeFileSync(path, "stale");
		const env = { ...process.env, PIZZA_REQUIRE_GOOGLE_DESKTOP_CLIENT: "1", PIZZA_GOOGLE_DESKTOP_CLIENT_JSON: "unused" };
		execFileSync(process.execPath, [script], { env });
		for (const path of stale) expect(existsSync(path)).toBe(false);
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

it("never forwards leftover Workspace client secrets to the public broker", () => {
	const resolve = (clientId: string) => resolveConnectorOAuth({
		name: "gmail-workspace", source: "global",
		config: { url: PIZZA_GMAIL_MCP_URL, oauth: { clientId, clientSecret: "configured-by-user" } },
	});
	expect(resolve(PIZZA_GOOGLE_BROKER_CLIENT_ID)?.clientSecret).toBeUndefined();
	expect(resolve("my-client")?.clientSecret).toBe("configured-by-user");
});

it.each(GOOGLE_API_SERVICES)("routes legacy $product clients through the broker and preserves custom registrations", service => {
	const config = MCP_CONNECTOR_CATALOG.find(entry => entry.name === service.name)!.config;
	const resolve = (oauth: { clientId: string; clientSecret?: string }) =>
		resolveConnectorOAuth({ name: service.name, source: "global", config: { ...config, oauth } });
	const legacy = resolve({ clientId: PIZZA_GMAIL_DESKTOP_CLIENT_ID });
	expect(legacy?.clientId).toBe(PIZZA_GOOGLE_BROKER_CLIENT_ID);
	expect(legacy?.clientSecret).toBeUndefined();
	const custom = { clientId: "my-client", clientSecret: "configured-by-user" };
	expect(resolve(custom)).toMatchObject(custom);
});

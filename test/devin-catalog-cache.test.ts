import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AuthStorage } from "../src/core/auth/auth-storage.js";
import { ModelRegistry } from "../src/core/models/model-registry.js";

describe("ModelRegistry Devin catalog disk cache", () => {
	const dirs: string[] = [];

	afterEach(() => {
		for (const dir of dirs.splice(0)) {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("loads cached Devin models synchronously on startup without waiting for network", () => {
		const dir = mkdtempSync(join(tmpdir(), "pizza-devin-cache-"));
		dirs.push(dir);
		const authPath = join(dir, "auth.json");
		const modelsPath = join(dir, "models.json");
		const cachePath = join(dir, "devin-catalog-cache.json");

		writeFileSync(
			authPath,
			JSON.stringify({
				devin: {
					type: "oauth",
					access: "devin-session-token$test",
					refresh: "",
					expires: Date.now() + 3_600_000,
				},
			}),
		);
		writeFileSync(
			cachePath,
			JSON.stringify({
				fetchedAt: Date.now(),
				models: [
					{
						id: "swe-2-flash-medium",
						name: "SWE-2 Flash Medium",
						reasoning: true,
						input: ["text", "image"],
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
						contextWindow: 524288,
						maxTokens: 128000,
					},
				],
			}),
		);

		const authStorage = AuthStorage.create(authPath);
		const registry = ModelRegistry.create(authStorage, modelsPath);
		// Synchronously available immediately after construction — no network await needed!
		const found = registry.find("devin", "swe-2-flash-medium");
		expect(found).toBeDefined();
		expect(found?.name).toBe("SWE-2 Flash Medium");
	});
});

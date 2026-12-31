import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";

it("bumps Pizza manifests and both npm locks without rewriting dependency versions", () => {
	const root = mkdtempSync(join(tmpdir(), "pizza-version-"));
	const files = ["package.json", "dist/package.json", "apps/web/package.json", "apps/desktop/tauri.conf.json"];
	const locks = ["package-lock.json", "apps/web/package-lock.json"];
	const script = join(root, "scripts", "bump-version.mjs");
	const read = (file: string) => readFileSync(join(root, file), "utf8");
	try {
		mkdirSync(dirname(script));
		copyFileSync("scripts/bump-version.mjs", script);
		for (const file of files) {
			mkdirSync(dirname(join(root, file)), { recursive: true });
			writeFileSync(join(root, file), '{"version":"1.2.3"}');
		}
		for (const file of locks) {
			writeFileSync(join(root, file), JSON.stringify({
				version: "1.2.3", packages: { "": { version: "1.2.3" }, "node_modules/fixture": { version: "1.2.3" } },
			}));
		}
		writeFileSync(join(root, "apps/desktop/Cargo.toml"), 'version = "1.2.3"');
		writeFileSync(join(root, "apps/desktop/Cargo.lock"), '[[package]]\nname = "pizza-gui"\nversion = "1.2.3"');
		execFileSync(process.execPath, [script, "patch"]);
		for (const file of [...files, ...locks]) expect(JSON.parse(read(file)).version).toBe("1.2.4");
		for (const file of locks) {
			const { packages } = JSON.parse(read(file));
			expect(packages[""].version).toBe("1.2.4");
			expect(packages["node_modules/fixture"].version).toBe("1.2.3");
		}
		for (const file of ["Cargo.toml", "Cargo.lock"]) expect(read("apps/desktop/" + file)).toContain('version = "1.2.4"');
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { globSync } from "glob";
import { afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";

const workflow = parse(readFileSync(".github/workflows/desktop-release.yaml", "utf8"));
const steps = workflow.jobs.build.steps;
const rename = steps.find((step: { name: string }) => step.name === "Rename artifacts with platform name").run;
const paths = steps.find((step: { name: string }) => step.name === "Upload artifacts").with.path.trim().split("\n");
const bundle = "apps/desktop/target/release/bundle";

describe.skipIf(process.platform === "win32")("desktop release artifacts", () => {
	const dirs: string[] = [];
	afterEach(() => dirs.splice(0).forEach(dir => rmSync(dir, { recursive: true, force: true })));

	function stage(files: string[], label = "linux-x64") {
		const cwd = mkdtempSync(join(tmpdir(), "pizza-bundles-"));
		dirs.push(cwd);
		for (const file of files) {
			const path = join(cwd, bundle, file);
			mkdirSync(dirname(path), { recursive: true });
			writeFileSync(path, file);
		}
		writeFileSync(join(cwd, "apps/desktop/tauri.conf.json"), '{"version": "1.2.3"}');
		const script = rename.replace("${{ matrix.label }}", label);
		const result = spawnSync("bash", ["-eo", "pipefail", "-c", script], { cwd, encoding: "utf8" });
		const uploads = globSync(paths, { cwd, nodir: true }).sort();
		return { result, uploads, cwd };
	}

	it("uploads the signed Pizza AppImage once and leaves linuxdeploy tools alone", () => {
		const app = "appimage/Pizza_1.2.3_amd64.AppImage";
		const tool = "appimage/tools/linuxdeploy.AppImage";
		const deb = "deb/Pizza_1.2.3_amd64.deb";
		const rpm = "rpm/Pizza-1.2.3-1.x86_64.rpm";
		const signed = (files: string[]) => files.flatMap(file => [file, file + ".sig"]);
		const { result, uploads, cwd } = stage([...signed([app, deb, rpm]), tool, "appimage/tools/plugin.AppImage"]);
		const target = bundle + "/appimage/Pizza_1.2.3_linux_x64.AppImage";
		expect(result.status, result.stderr).toBe(0);
		expect(uploads).toEqual(signed([target, bundle + "/deb/Pizza_1.2.3_linux_x64.deb", bundle + "/rpm/Pizza_1.2.3_linux_x64.rpm"]));
		expect(readFileSync(join(cwd, target), "utf8")).toBe(app);
		expect(readFileSync(join(cwd, bundle, tool), "utf8")).toBe(tool);
	});

	it("rejects an unsigned or ambiguous AppImage", () => {
		const app = "appimage/Pizza_1.2.3_amd64.AppImage";
		expect(stage([app]).result.status).toBe(1);
		expect(stage([app, app + ".sig", "appimage/another.AppImage"]).result.status).toBe(1);
	});

	it.each([
		["macos-arm64", "dmg/Pizza_1.2.3_aarch64.dmg", "dmg/Pizza_1.2.3_macos_arm64.dmg"],
		["macos-arm64", "macos/Pizza.app.tar.gz", "macos/Pizza_1.2.3_macos_arm64.app.tar.gz"],
		["windows-x64", "nsis/Pizza_1.2.3_x64-setup.exe", "nsis/Pizza_1.2.3_windows_x64-setup.exe"],
		["windows-x64", "msi/Pizza_1.2.3_x64_en-US.msi", "msi/Pizza_1.2.3_windows_x64_en-US.msi"],
		["windows-arm64", "nsis/Pizza_1.2.3_arm64-setup.exe", "nsis/Pizza_1.2.3_windows_arm64-setup.exe"],
		["windows-arm64", "msi/Pizza_1.2.3_arm64_en-US.msi", "msi/Pizza_1.2.3_windows_arm64_en-US.msi"],
	])("keeps the %s bundle %s", (label, source, target) => {
		const suffixes = source.endsWith(".dmg") ? [""] : ["", ".sig"];
		const { result, uploads } = stage(suffixes.map(suffix => source + suffix), label);
		expect(result.status, result.stderr).toBe(0);
		expect(uploads).toEqual(suffixes.map(suffix => bundle + "/" + target + suffix));
	});
});

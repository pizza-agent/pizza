import { describe, expect, it } from "vitest";
import { classifyChangedFiles } from "../scripts/ci-changes.mjs";

describe("classifyChangedFiles", () => {
	it("skips all heavy modules for docs-only changes", () => {
		expect(classifyChangedFiles(["README.md", "AGENTS.md", "docs/guide.md"])).toEqual({
			core: false,
			web: false,
			website: false,
			desktop: false,
		});
	});

	it("runs only core for backend src/ changes unrelated to web", () => {
		expect(classifyChangedFiles(["src/core/tools/cron.ts", "test/tools.test.ts"])).toEqual({
			core: true,
			web: false,
			website: false,
			desktop: false,
		});
	});

	it("runs core and web for apps/web/src/ changes (root vitest covers *.web.test.ts)", () => {
		expect(classifyChangedFiles(["apps/web/src/views/AgentView.tsx"])).toEqual({
			core: true,
			web: true,
			website: false,
			desktop: false,
		});
	});

	it("runs web when shared protocol or cross-imported core files change", () => {
		expect(classifyChangedFiles(["packages/protocol/index.ts"])).toEqual({
			core: true,
			web: true,
			website: false,
			desktop: false,
		});
		expect(classifyChangedFiles(["src/builtin-extensions/connectors/catalog.ts"])).toEqual({
			core: true,
			web: true,
			website: false,
			desktop: false,
		});
		expect(classifyChangedFiles(["src/core/context/personal-memory.ts"])).toEqual({
			core: true,
			web: true,
			website: false,
			desktop: false,
		});
	});

	it("runs only website for infra/website and infra/mcp-oauth changes", () => {
		expect(classifyChangedFiles(["infra/website/src/index.ts", "infra/mcp-oauth/src/index.ts"])).toEqual({
			core: false,
			web: false,
			website: true,
			desktop: false,
		});
	});

	it("runs only desktop for apps/desktop changes", () => {
		expect(classifyChangedFiles(["apps/desktop/src/pid_lock.rs"])).toEqual({
			core: false,
			web: false,
			website: false,
			desktop: true,
		});
	});

	it("runs all modules when CI workflow or filter script itself changes", () => {
		expect(classifyChangedFiles([".github/workflows/ci.yaml"])).toEqual({
			core: true,
			web: true,
			website: true,
			desktop: true,
		});
		expect(classifyChangedFiles(["scripts/ci-changes.mjs"])).toEqual({
			core: true,
			web: true,
			website: true,
			desktop: true,
		});
	});
});

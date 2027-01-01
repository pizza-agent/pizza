/**
 * Determine which CI modules need to run for a set of changed repository paths.
 *
 * Used by `.github/workflows/ci.yaml` so PRs and pushes only execute jobs whose
 * inputs actually changed, while keeping required GitHub status checks intact
 * (skipped jobs satisfy required checks; workflow-level `paths:` filters would
 * leave them stuck in "Expected").
 *
 * Fail-safe: if changed files cannot be determined (e.g. missing git history),
 * every module defaults to `true`.
 */

import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ALL_MODULES = ["core", "web", "website", "desktop"];

const CI_SELF_PATTERNS = [
	/^\.github\/workflows\/ci\.yaml$/,
	/^scripts\/ci-changes\.mjs$/,
];

const MODULE_PATTERNS = {
	core: [
		/^src\//,
		/^packages\//,
		/^test\//,
		/^scripts\//,
		/^apps\/web\/src\//,
		/^package\.json$/,
		/^package-lock\.json$/,
		/^tsconfig(\..+)?\.json$/,
		/^vitest\.config\.ts$/,
	],
	web: [
		/^apps\/web\//,
		/^packages\/protocol\//,
		/^src\/builtin-extensions\/connectors\/catalog\.ts$/,
		/^src\/core\/context\/goal-pins\.ts$/,
		/^src\/core\/context\/personal-memory\.ts$/,
	],
	website: [
		/^infra\/website\//,
		/^infra\/mcp-oauth\//,
	],
	desktop: [
		/^apps\/desktop\//,
		/^scripts\/copy-agent-desktop\.mjs$/,
		/^scripts\/generate-updater-manifest\.mjs$/,
		/^\.github\/workflows\/desktop-release\.yaml$/,
		/^package\.json$/,
		/^package-lock\.json$/,
	],
};

/**
 * Map a list of repo-relative file paths to per-module boolean flags.
 * @param {string[]} files
 * @returns {{ core: boolean, web: boolean, website: boolean, desktop: boolean }}
 */
export function classifyChangedFiles(files) {
	const result = { core: false, web: false, website: false, desktop: false };
	for (const raw of files) {
		const file = raw.trim().replace(/\\/g, "/");
		if (!file) continue;
		if (CI_SELF_PATTERNS.some((re) => re.test(file))) {
			return { core: true, web: true, website: true, desktop: true };
		}
		for (const mod of ALL_MODULES) {
			if (!result[mod] && MODULE_PATTERNS[mod].some((re) => re.test(file))) {
				result[mod] = true;
			}
		}
	}
	return result;
}

function git(args) {
	return execFileSync("git", args, { encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function resolveChangedFiles() {
	const eventName = process.env.GITHUB_EVENT_NAME ?? "";
	if (eventName === "pull_request") {
		// GitHub Actions checks out the synthetic PR merge commit where HEAD^1 is
		// the base branch tip and HEAD is the merge result.
		const out = git(["diff", "--name-only", "HEAD^1", "HEAD"]);
		return out ? out.split("\n") : [];
	}

	const before = process.env.GITHUB_EVENT_BEFORE ?? "";
	const zeroSha = /^0+$/;
	if (before && !zeroSha.test(before)) {
		try {
			const out = git(["diff", "--name-only", before, "HEAD"]);
			return out ? out.split("\n") : [];
		} catch {
			// Shallow clone may not contain `before`; try fetching it once before falling back.
			try {
				git(["fetch", "--no-tags", "--depth=1", "origin", before]);
				const out = git(["diff", "--name-only", before, "HEAD"]);
				return out ? out.split("\n") : [];
			} catch {
				// Fall through to parent diff / fail-safe.
			}
		}
	}

	const out = git(["diff", "--name-only", "HEAD~1", "HEAD"]);
	return out ? out.split("\n") : [];
}

function main() {
	let flags;
	let files = null;
	try {
		files = resolveChangedFiles();
		flags = classifyChangedFiles(files);
	} catch (error) {
		console.warn(
			`[ci-changes] Could not compute changed files (${error instanceof Error ? error.message : String(error)}); running all modules.`,
		);
		flags = { core: true, web: true, website: true, desktop: true };
	}

	if (files) {
		console.log(`[ci-changes] ${files.length} changed file(s):`);
		for (const f of files.slice(0, 50)) console.log(`  - ${f}`);
		if (files.length > 50) console.log(`  ... and ${files.length - 50} more`);
	}
	console.log(`[ci-changes] modules:`, JSON.stringify(flags));

	const outputPath = process.env.GITHUB_OUTPUT;
	if (outputPath) {
		const lines = ALL_MODULES.map((mod) => `${mod}=${flags[mod]}`).join("\n") + "\n";
		appendFileSync(outputPath, lines, "utf-8");
	}
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
	main();
}

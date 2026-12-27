import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { radarFieldError, type RadarSuggestions } from "../../../packages/protocol/radar.js";

const run = promisify(execFile);

// Only inspect the attached checkout. Never return credentials, paths or raw
// Git errors, and never contact a remote to fill in a form.
export async function radarSuggestions(cwd: string): Promise<RadarSuggestions> {
	const git = async (...args: string[]) => {
		try {
			const { stdout } = await run("git", args, { cwd, timeout: 2500, maxBuffer: 65536, windowsHide: true });
			return stdout.trim();
		} catch {
			return "";
		}
	};
	const [url, head, files] = await Promise.all([
		git("remote", "get-url", "origin"),
		git("symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"),
		git("ls-files", "--full-name", "--", ":(top).github/workflows/"),
	]);
	const match = /^(?:https:\/\/(?:[^/@\s]+@)?github\.com\/|(?:ssh:\/\/)?git@github\.com[:/])([\w-]+\/[\w.-]+?)\/?$/i.exec(url);
	const repo = match?.[1].replace(/\.git$/i, "").toLowerCase();
	const spec = { repo: "owner/repo", workflow: "ci.yml", branch: "main", waitMinutes: 5 };
	const workflows = files.split("\n").map(file => file.replace(/^\.github\/workflows\//, ""))
		.filter(workflow => !radarFieldError({ ...spec, workflow })).slice(0, 100);
	const branch = head.replace(/^origin\//, "");
	return {
		repo: repo && !radarFieldError({ ...spec, repo }) ? repo : undefined,
		branch: radarFieldError({ ...spec, branch }) ? undefined : branch,
		workflows,
	};
}

import { createHash } from "node:crypto";
import stripAnsi from "strip-ansi";
import type { RadarPull } from "../../../packages/protocol/radar.js";
import { splitShellCommands, splitShellWords } from "../exec/shell-words.js";
import { api } from "./github.js";
import { githubRepository } from "./suggestions.js";

export type PullTarget = { repo: string; number: number } | { repo: string; branch: string; prefix?: string };
export type PullResult = Omit<RadarPull, "links" | "updated" | "read" | "stopped" | "until">;

export function pullUrl(url: string) {
	const m = /^https:\/\/github\.com\/([a-z0-9-]{1,39}\/[\w-][\w.-]{0,99})\/pull\/([1-9]\d{0,9})\/?$/i.exec(url.trim());
	return m ? { repo: m[1].toLowerCase(), number: Number(m[2]) } : undefined;
}

// Only consider completed commands with matching output. Quoted examples, dry
// runs, ambiguous output and arbitrary links in agent messages are not signals.
export function pullSignal(command: string, output: string): PullTarget | undefined {
	if (!/\b(?:gh|git)\s/.test(command) || command.length > 65536) return;
	const commands = splitShellCommands(command).map(piece =>
		splitShellWords(piece.replace(/(?:&&|\|\||[;|&\n])\s*$/, "").trim()));
	const create = commands.some(([cmd, sub, verb, ...args]) =>
		cmd === "gh" && sub === "pr" && verb === "create" && !args.some(w => ["--dry-run", "--web", "-w", "--help", "-h"].includes(w)));
	if (create) {
		const urls = stripAnsi(output).split(/[\r\n]/).map(pullUrl).filter(Boolean);
		return urls.length === 1 ? urls[0] : undefined;
	}
	const pushed = commands.some(words => {
		let i = 1;
		while (words[i] === "-C" || words[i] === "-c") i += 2;
		return words[0] === "git" && words[i] === "push" &&
			!words.some(w => w === "--dry-run" || w === "--help" || /^-[^-]*[nh]/.test(w));
	});
	if (!pushed) return;
	const text = stripAnsi(output);
	const targets = [...text.matchAll(/^To (\S+)\s*$/gm)];
	if (targets.length !== 1) return;
	const repo = githubRepository(targets[0][1].replace(/^github\.com:/i, "git@github.com:"));
	const lines = [...text.matchAll(/^[ \t]*(?:[+*][ \t]*)?(?:\[new branch\]|[a-f0-9]{4,40}\.{2,3}([a-f0-9]{4,40}))\s+\S+ -> ([^\s]+)(?: \(forced update\))?\s*$/gim)];
	if (!repo || lines.length !== 1) return;
	const branch = lines[0][2].replace(/^refs\/heads\//, "");
	if (!/^[\w-][\w./-]{0,199}$/.test(branch) || branch.includes("..")) return;
	return { repo, branch, prefix: lines[0][1] };
}

type Check = { name: string; id: number; status: string; conclusion: string | null; completed_at?: string };
type Status = { context: string; id: number; state: string };
type Head = { ref: string; sha: string; repo?: { full_name?: string } | null };
type Pull = {
	number: number; base: Head; head: Head; merged?: boolean; state: string; draft: boolean;
	mergeable: boolean | null; mergeable_state?: string;
};

function summarize(checks: Check[], statuses: Status[], total: number) {
	const failures: RadarPull["failures"] = [];
	const attempts: string[] = [];
	let pending = 0;
	let passed = 0;
	let failed = 0;
	function add(name: string, state: string, attempt: string, job?: number) {
		if (state === "success") passed++;
		else if (["failure", "error", "timed_out", "action_required", "startup_failure"].includes(state)) {
			failed++;
			attempts.push(attempt);
			if (failures.length < 10) failures.push({
				name: name.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, "").slice(0, 120),
				...(job && Number.isSafeInteger(job) && job > 0 ? { job } : {}),
			});
		} else if (!["cancelled", "skipped", "neutral", "stale"].includes(state)) pending++;
	}
	for (const check of checks) {
		add(check.name, check.status === "completed" ? check.conclusion ?? "pending" : "pending",
			"c" + check.id + ":" + (check.completed_at ?? ""), check.id);
	}
	for (const status of statuses) {
		add(status.context, status.state, "s" + status.id);
	}
	// A partial read cannot establish success. Keep known failures actionable
	// while other jobs run, and show the number still pending separately.
	const ci: RadarPull["ci"] = failed ? "failed" : total > checks.length + statuses.length ? "incomplete" :
		pending ? "pending" : passed ? "passed" : total ? "neutral" : "waiting";
	const attempt = createHash("sha256").update(attempts.sort().join(",")).digest("hex").slice(0, 20);
	return { total, pending, failed, failures, ci, attempt };
}

/** Read the PR first, then pin both kinds of checks to that exact commit.
 * Never follow an output URL or a provider-supplied details URL. */
export async function githubPull(target: PullTarget, signal: AbortSignal, request = api): Promise<PullResult | undefined> {
	const { repo } = target;
	const path = "repos/" + repo;
	let number: number;
	if ("branch" in target) {
		const head = encodeURIComponent(repo.split("/")[0] + ":" + target.branch);
		const matches = await request(path + "/pulls?state=open&per_page=2&head=" + head, signal) as Pull[];
		if (matches.length !== 1 || !Number.isSafeInteger(matches[0].number)) return;
		number = matches[0].number;
	} else number = target.number;
	const pr = await request(path + "/pulls/" + number, signal) as Pull;
	const sha = pr.head.sha;
	if (pr.number !== number || pr.base.repo?.full_name?.toLowerCase() !== repo ||
		!/^[a-f0-9]{40}$/.test(sha) || !/^[a-f0-9]{40}$/.test(pr.base.sha) ||
		!["open", "closed"].includes(pr.state) || typeof pr.head.ref !== "string" ||
		typeof pr.base.ref !== "string") throw new Error("Invalid GitHub pull request");
	if ("branch" in target && (pr.head.repo?.full_name?.toLowerCase() !== repo ||
		pr.head.ref !== target.branch || (target.prefix && !sha.startsWith(target.prefix)))) return;
	const state = pr.merged ? "merged" : pr.state === "closed" ? "closed" : pr.draft ? "draft" : "open";
	const merge = pr.mergeable === false || pr.mergeable_state === "dirty" ? "conflict" :
		pr.mergeable == null ? "unknown" : ["blocked", "behind"].includes(pr.mergeable_state ?? "") ? "blocked" : "clear";
	const info = { id: repo + "#" + number, repo, number, sha, branch: pr.head.ref, base: pr.base.ref, state, merge } as const;
	if (state === "closed" || state === "merged") {
		// A deleted fork can make the old head inaccessible. End the watch anyway.
		return { ...info, baseSha: pr.base.sha, ...summarize([], [], 0) };
	}
	const commit = path + "/commits/" + sha;
	const [runs, combined] = await Promise.all([
		request(commit + "/check-runs?filter=latest&per_page=100", signal) as Promise<{ check_runs: Check[]; total_count: number }>,
		request(commit + "/status?per_page=100", signal) as Promise<{ statuses: Status[]; total_count: number }>,
	]);
	if (!Number.isSafeInteger(runs.total_count) || !Number.isSafeInteger(combined.total_count)) throw new Error("Invalid GitHub checks");
	const checks = summarize(runs.check_runs, combined.statuses, runs.total_count + combined.total_count);
	let baseSha = pr.base.sha;
	// The pull response can still name the original base after the branch advanced.
	// Pin actionable drafts to the live target and fail closed if it cannot be verified.
	if (merge === "conflict" || checks.failed) {
		const branch = await request(path + "/branches/" + encodeURIComponent(pr.base.ref), signal) as { commit: { sha: string } };
		if (!/^[a-f0-9]{40}$/.test(branch.commit.sha)) throw new Error("Invalid PR base");
		baseSha = branch.commit.sha;
	}
	return { ...info, baseSha, ...checks };
}

import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { RadarRun, RadarSpec } from "../../../packages/protocol/radar.js";
import { validateSpec } from "./rules.js";

const execute = promisify(execFile);
export async function api(path: string, signal: AbortSignal): Promise<unknown> {
	if (process.env.PIZZA_OFFLINE === "1") throw new Error("offline");
	try {
		const { stdout } = await execute("gh", ["api", "--hostname", "github.com", path], {
			signal, timeout: 15_000, maxBuffer: 8_000_000,
			env: { ...process.env, GH_PROMPT_DISABLED: "1" },
		});
		return JSON.parse(stdout);
	} catch (e) {
		// gh errors may contain response bodies. Only expose known categories.
		const err = e as { code?: string; stderr?: string };
		if (err.code === "ENOENT") throw new Error("Install GitHub CLI (gh) and sign in");
		const status = err.stderr?.match(/HTTP (\d{3})/)?.[1];
		throw new Error(status ? "GitHub HTTP " + status : "Check gh auth status and network access");
	}
}

function parseRun(value: unknown): RadarRun {
	const row = value as Record<string, unknown>;
	const { id, run_attempt: attempt, head_sha: sha, updated_at: time } = row;
	const at = Date.parse(String(time));
	if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0 ||
		typeof attempt !== "number" || !Number.isSafeInteger(attempt) || attempt <= 0 ||
		typeof sha !== "string" || !/^[a-f0-9]{40}$/.test(sha) || !Number.isFinite(at)) throw new Error("Invalid GitHub run");
	const result = row.status !== "completed" ? "pending" :
		row.conclusion === "success" || row.conclusion === "failure" ? row.conclusion : "other";
	return { id, attempt, sha, at, result };
}

export async function github(spec: RadarSpec, signal: AbortSignal, preview: boolean, request = api) {
	const { repo, workflow, branch } = validateSpec(spec);
	const base = "repos/" + repo;
	const ref = encodeURIComponent(branch);
	const branchInfo = await request(base + "/branches/" + ref, signal) as { commit: { sha: string } };
	const head = branchInfo.commit.sha;
	if (typeof head !== "string" || !/^[a-f0-9]{40}$/.test(head)) throw new Error("Invalid GitHub branch");
	const path = base + "/actions/workflows/" + workflow + "/runs?branch=" + ref +
		(preview ? "&per_page=100" : "&head_sha=" + head + "&per_page=10");
	const data = await request(path, signal) as { workflow_runs: unknown[]; total_count: number };
	const runs = data.workflow_runs.map(parseRun).sort((a, b) => b.id - a.id || b.attempt - a.attempt);
	return { head, runs, truncated: data.total_count > runs.length };
}

// Compare the same failed job and step without storing their user-controlled
// names, log content, or commit messages in the permanent event log.
export async function failureKey(repo: string, run: RadarRun, signal: AbortSignal, request = api) {
	const path = "repos/" + repo + "/actions/runs/" + run.id + "/attempts/" + run.attempt + "/jobs?per_page=100";
	const data = await request(path, signal) as {
		jobs: { id: number; name: string; conclusion: string; steps?: { number: number; name: string; conclusion: string }[] }[];
	};
	for (const job of data.jobs) {
		if (job.conclusion !== "failure" || typeof job.name !== "string") continue;
		const step = job.steps?.find(s => s.conclusion === "failure");
		if (typeof step?.name === "string") {
			return {
				key: createHash("sha256").update(JSON.stringify([job.name, step.name])).digest("hex"),
				job: Number.isSafeInteger(job.id) ? job.id : undefined,
				step: Number.isSafeInteger(step.number) ? step.number : undefined,
			};
		}
	}
}

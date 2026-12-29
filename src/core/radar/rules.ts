import { radarFieldError } from "../../../packages/protocol/radar.js";
import type { RadarIncident, RadarRule, RadarRun, RadarSpec } from "../../../packages/protocol/radar.js";
import { normalizeAction } from "./probes.js";

export function validateSpec(spec: RadarSpec): RadarSpec {
	const { repo, workflow, branch, waitMinutes, action } = spec;
	if (Object.keys(spec).some(k => !["repo", "workflow", "branch", "waitMinutes", "action"].includes(k)) || radarFieldError(spec)) {
		throw new Error("Expected owner/repo, workflow filename or ID, branch and 1–720 minutes");
	}
	return {
		repo: repo.toLowerCase(),
		workflow,
		branch,
		waitMinutes,
		...(action && action.kind === "agent" ? { action: normalizeAction(action) } : {}),
	};
}

export const DAY = 86_400_000;
export const active = (item: RadarIncident) => ["observing", "open", "muted"].includes(item.state);

// A snapshot is authoritative only for the current branch head. A pending
// rerun defers a decision even when the original deadline has passed.
export function evaluate(rule: RadarRule, previous: RadarIncident | undefined, head: string,
	run: RadarRun | undefined, now: number, allowOpen = true): RadarIncident[] {
	const changes: RadarIncident[] = [];
	let item = previous;
	if (item && item.last.sha !== head) {
		changes.push({ ...item, state: "superseded" });
		item = undefined;
	}
	if (item && now - item.first >= DAY) {
		changes.push({ ...item, state: "expired" });
		item = undefined;
	}
	if (!run || run.sha !== head || run.at > now || run.at < Math.max(rule.since, now - DAY + 1)) return changes;
	if (item && (run.id < item.last.id || (run.id === item.last.id && run.attempt < item.last.attempt))) return changes;
	if (run.result === "success" && item) changes.push({ ...item, last: run, state: "resolved" });
	if (run.result !== "failure") return changes;
	const { repo, branch, workflow, waitMinutes } = rule;
	const next: RadarIncident = item ? { ...item } : {
		id: [rule.id, rule.revision, run.id, run.attempt].join("-"),
		ruleId: rule.id, spec: { repo, branch, workflow, waitMinutes },
		state: "observing", first: run.at, due: run.at + waitMinutes * 60_000,
		last: run, failures: 1, read: false,
	};
	if (item && (run.id !== item.last.id || run.attempt !== item.last.attempt)) {
		next.last = run;
		next.failures++;
	}
	if (allowOpen && next.state === "observing" && now >= next.due) {
		next.state = "open";
		next.openedAt = now;
	}
	if (!item || item.state !== next.state || item.failures !== next.failures) changes.push(next);
	return changes;
}

// Historical runs expose the latest attempt, so this is an estimate only.
export function simulate(spec: RadarSpec, runs: RadarRun[], now: number) {
	const ordered = [...runs].sort((a, b) => a.at - b.at);
	const rule = { ...spec, id: "preview", revision: 1, enabled: true, since: 0 };
	let alerts = 0;
	let item: RadarIncident | undefined;
	for (const [index, run] of ordered.entries()) {
		const next = ordered[index + 1];
		for (const change of evaluate(rule, item, run.sha, run, run.at, false)) {
			item = active(change) ? change : undefined;
		}
		// At the deadline the new result takes precedence over the last failure.
		if (item?.state === "observing" && run.result === "failure" && (next ? item.due < next.at : item.due <= now)) {
			alerts++;
			item = { ...item, state: "open" };
		}
	}
	return { runs: runs.length, failures: runs.filter(r => r.result === "failure").length, alerts, oldest: ordered[0]?.at };
}

// A single poll can span a recovery and a second failure. Close the old
// cycle first so its deadline and mute setting cannot leak into the new one.
export function reconcile(rule: RadarRule, current: RadarIncident | undefined, head: string,
	runs: RadarRun[], now: number, closed?: RadarRun): RadarIncident[] {
	const ordered = runs.filter(r => r.sha === head && r.at <= now &&
		r.at >= Math.max(rule.since, now - DAY + 1) &&
		(!closed || r.id > closed.id || (r.id === closed.id && r.attempt > closed.attempt)))
		.sort((a, b) => b.id - a.id || b.attempt - a.attempt);
	const recovered = ordered.findIndex(r => r.result === "success");
	const changes = evaluate(rule, current, head, ordered[recovered], now);
	let item = changes.length ? undefined : current;
	const failures = ordered.slice(0, recovered < 0 ? ordered.length : recovered);
	for (const run of failures.reverse()) {
		if (run.result !== "failure") continue;
		// Only the newest authoritative failure may open an alert.
		item = evaluate(rule, item, head, run, now, run === ordered[0])[0] ?? item;
	}
	if (item && item !== current) changes.push(item);
	return changes;
}

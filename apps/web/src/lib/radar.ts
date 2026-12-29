import type { RadarIncident, RadarRule, RadarSpec, RadarSuggestions } from "@tomsun28/pizza-protocol";

export function repositoryInput(raw: string) {
	const repo = raw.trim();
	const remote = /^(?:https:\/\/github\.com\/|git@github\.com:)([\w-]+\/[\w.-]+)\/?$/i.exec(repo);
	return (remote ? remote[1].replace(/\.git$/i, "") : repo).toLowerCase();
}

export function suggestedSpec(local?: RadarSuggestions, rules: RadarRule[] = []): RadarSpec {
	const workflows = (local?.workflows ?? []).filter(file => !rules.some(rule =>
		rule.repo === local?.repo && rule.branch === (local?.branch ?? "main") && rule.workflow === file));
	const ci = workflows.find(w => /^ci\.ya?ml$/i.test(w));
	return {
		repo: local?.repo ?? "",
		branch: local?.branch ?? "main",
		workflow: ci ?? workflows[0] ?? "",
		waitMinutes: 5,
	};
}

export function searchHistory(items: RadarIncident[], query: string, state: string) {
	const needle = query.trim().toLowerCase();
	return items.filter(({ state: status, spec, last }) => (!state || status === state) &&
		[spec.repo, spec.branch, spec.workflow, last.sha, String(last.id)].some(s => s.toLowerCase().includes(needle)));
}

export function radarErrorKey(error: string) {
	if (/Invalid PR link/.test(error)) return "invalidPull";
	if (/HTTP 404/.test(error)) return "missing";
	if (/HTTP 403|HTTP 429/.test(error)) return "access";
	if (/HTTP 401/.test(error)) return "auth";
	if (/Install GitHub CLI/.test(error)) return "missingGh";
	if (/Check gh auth/.test(error)) return "network";
	if (/owner unavailable/.test(error)) return "owner";
	if (/Rule changed|Incident no longer|stream changed/.test(error)) return "changed";
	if (/Preview expired/.test(error)) return "expires";
	if (/already watched/.test(error)) return "already";
	if (/Check in progress/.test(error)) return "busy";
}

export function runLink(repo: string, id: number, attempt?: number) {
	return "https://github.com/" + repo + "/actions/runs/" + id + (attempt ? "/attempts/" + attempt : "");
}

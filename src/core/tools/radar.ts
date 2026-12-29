import { Type } from "@sinclair/typebox";
import { defineTool } from "../extensions/types.js";
import type { RadarEngine } from "../radar/engine.js";

export function createRadarTool(getEngine: () => RadarEngine | undefined) {
	return defineTool({
		name: "radar",
		label: "PR & CI tracking",
		description: "Inspect CI incidents and draft GitHub Actions watches",
		promptGuidelines: ["For CI monitoring use _radar propose owner/repo workflow.yml branch minutes. Ask the user to preview and confirm in PR & CI tracking. Drafts do not start monitoring."],
		parameters: Type.Object({ args: Type.Array(Type.String()) }),
		async execute(_id, { args }) {
			const engine = getEngine();
			if (!engine) throw new Error("PR & CI tracking requires a local RPC workspace");
			const [op, repo, workflow, branch = "main", minutes = "5"] = args;
			let result: unknown;
			if (op === "propose" && args.length >= 3 && args.length <= 5) {
				result = { draft: engine.propose({ repo, workflow, branch, waitMinutes: Number(minutes) }), enabled: false };
			} else if (op === "list" && args.length === 1) {
				const { pulls, ...snapshot } = engine.snapshot();
				// Session links and GitHub-provided display strings belong only in the UI.
				result = { ...snapshot, pulls: pulls.map(({ id, state, sha, merge, ci, failed, stopped, until }) =>
					({ id, state, sha, merge, ci, failed, stopped, until })) };
			} else if (op === "explain" && args.length === 2) {
				result = engine.snapshot().items.find(item => item.id === repo);
				if (!result) throw new Error("Unknown incident");
			} else throw new Error("See _radar --help");
			return { content: [{ type: "text", text: JSON.stringify(result) }], details: undefined };
		},
	});
}

import { Type } from "@sinclair/typebox";
import { defineTool } from "../extensions/types.js";
import type { RadarEngine } from "../radar/engine.js";

export function createRadarTool(getEngine: () => RadarEngine | undefined) {
	return defineTool({
		name: "radar",
		label: "Event watches",
		description: "Inspect event watches and stage command, HTTP, or GitHub Actions watch drafts",
		promptGuidelines: [
			"For background event monitoring use _radar propose-command <name> <command> [intervalSec] [waitMin], _radar propose-http <name> <url> [expectStatus] [intervalSec] [waitMin], or _radar propose <owner/repo> <workflow.yml> [branch] [minutes]. Ask the user to test/preview and confirm in Event watches. Drafts do not start monitoring.",
		],
		parameters: Type.Object({ args: Type.Array(Type.String()) }),
		async execute(_id, { args }) {
			const engine = getEngine();
			if (!engine) throw new Error("Event watches require a local RPC workspace");
			const [op, ...rest] = args;
			let result: unknown;
			if (op === "propose" && rest.length >= 2 && rest.length <= 4) {
				const [repo, workflow, branch = "main", minutes = "5"] = rest;
				result = { draft: engine.propose({ repo, workflow, branch, waitMinutes: Number(minutes) }), enabled: false };
			} else if (op === "propose-command" && rest.length >= 2 && rest.length <= 4) {
				const [name, command, interval = "60", minutes = "1"] = rest;
				result = {
					watchDraft: engine.proposeWatch({
						name,
						source: { kind: "command", command, condition: "exit_nonzero" },
						intervalSeconds: Number(interval),
						waitMinutes: Number(minutes),
						action: { kind: "notify" },
					}),
					enabled: false,
				};
			} else if (op === "propose-http" && rest.length >= 2 && rest.length <= 5) {
				const [name, url, statusArg, interval = "60", minutes = "1"] = rest;
				const expectStatus = statusArg && statusArg !== "2xx" ? Number(statusArg) : undefined;
				result = {
					watchDraft: engine.proposeWatch({
						name,
						source: {
							kind: "http",
							url,
							method: "GET",
							condition: "status_error",
							...(expectStatus !== undefined ? { expectStatus } : {}),
						},
						intervalSeconds: Number(interval),
						waitMinutes: Number(minutes),
						action: { kind: "notify" },
					}),
					enabled: false,
				};
			} else if (op === "list" && rest.length === 0) {
				const { pulls, ...snapshot } = engine.snapshot();
				// Session links and GitHub-provided display strings belong only in the UI.
				result = {
					...snapshot,
					pulls: pulls.map(({ id, state, sha, merge, ci, failed, stopped, until }) =>
						({ id, state, sha, merge, ci, failed, stopped, until })),
				};
			} else if (op === "explain" && rest.length === 1) {
				const snapshot = engine.snapshot();
				result = snapshot.watchEvents.find(item => item.id === rest[0])
					?? snapshot.items.find(item => item.id === rest[0]);
				if (!result) throw new Error("Unknown incident");
			} else {
				throw new Error("See _radar --help");
			}
			return { content: [{ type: "text", text: JSON.stringify(result) }], details: undefined };
		},
	});
}

import { GatewayClient, resolveGatewaySocket } from "../../../packages/gateway/index.js";
import type { GatewayTellState } from "../../../packages/gateway/protocol.js";
import type { EventStore } from "../event-store/store.js";
import type { CliCommandDefinition } from "../extensions/types.js";
import { projectOpenTasks } from "../projection/open-tasks.js";
import { nextRunAt, readTasks, type SchedulerEngine } from "../scheduler/index.js";

const usage = "_tasks [--offset N]";
export function createOpenTasksCommand(
	store: EventStore,
	mainDir: string,
	agentDir: string,
	getScheduler: () => SchedulerEngine | undefined,
): CliCommandDefinition<{ offset: number }> {
	return {
		name: "_tasks",
		usage,
		description: "Check unfinished Main tasks, delegations, questions and schedules across conversations.",
		promptGuidelines: ["Use _tasks to check outstanding work on request. Report any gaps in coverage."],
		help: usage + "\nRead up to 20 items, newest first. Use nextOffset to continue. Timestamps are Unix milliseconds. Use _tell status or _cron show for details.",
		parseArguments(args) {
			if (!args.length) return { offset: 0 };
			const offset = Number(args[1]);
			if (args.length !== 2 || args[0] !== "--offset" || !Number.isSafeInteger(offset) || offset < 0) {
				throw Error("Usage: " + usage);
			}
			return { offset };
		},
		classify: () => ({ category: "file_read", description: "Inspect open tasks" }),
		async execute(_id, { offset }) {
			// A read must not start a daemon. If it is offline, report partial
			// coverage rather than treating stale on-disk tells as active.
			let tells: GatewayTellState[] = [];
			const warnings: string[] = [];
			const client = new GatewayClient({ socketPath: resolveGatewaySocket(agentDir), connectTimeout: 1000 });
			try {
				await client.connect();
				tells = (await client.status({ activeOnly: true })).tells ?? [];
			} catch {
				warnings.push("Gateway unavailable. Delegations omitted.");
			} finally {
				await client.disconnect().catch(() => {});
			}
			const scheduler = getScheduler();
			const schedules = scheduler?.list() ?? readTasks("main").map((task) => ({ ...task, nextRunAt: nextRunAt(task) }));
			if (!scheduler) warnings.push("Schedules from disk. No scheduler attached to this session.");
			const items = projectOpenTasks(store, mainDir, schedules, tells);
			const page = items.slice(offset, offset + 20).map((item) => ({ ...item, title: item.title.slice(0, 180) }));
			const result = { total: items.length, items: page, nextOffset: offset + page.length < items.length ? offset + page.length : undefined, warnings };
			return { content: [{ type: "text", text: JSON.stringify(result) }], details: result };
		},
	};
}

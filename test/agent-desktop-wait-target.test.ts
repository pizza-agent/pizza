import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	AGENT_DESKTOP_EXTENSION_ID,
	desktopBuiltinCommand,
	resetDesktopPermissionCache,
	setActiveDesktopCwd,
} from "../src/builtin-extensions/agent-desktop/cli-command.js";
import { resetDesktopSecretsForTests } from "../src/builtin-extensions/agent-desktop/secrets.js";
import { resetDesktopSessionsForTests } from "../src/builtin-extensions/agent-desktop/session.js";
import { setDesktopRunnerForTests } from "../src/builtin-extensions/agent-desktop/runner.js";
import { SettingsManager } from "../src/core/config/settings-manager.js";
import type { ExtensionContext } from "../src/core/extensions/types.js";
import { IntentClassifier, needsRuntimeApproval } from "../src/core/intent/classifier.js";
import { createAgentDesktopSimulator } from "./agent-desktop-simulator.js";

describe("agent-desktop event-driven deferred --target actions", () => {
	let root: string;
	let agentDir: string;
	let cwd: string;
	const originalAgentDir = process.env.PIZZA_CODING_AGENT_DIR;

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "pizza-wait-target-"));
		agentDir = join(root, "agent");
		cwd = join(root, "ws");
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(cwd, { recursive: true });
		process.env.PIZZA_CODING_AGENT_DIR = agentDir;
		resetDesktopSecretsForTests();
		resetDesktopSessionsForTests();
		resetDesktopPermissionCache();
		SettingsManager.create(cwd, agentDir).setBuiltinExtensionDisabled(AGENT_DESKTOP_EXTENSION_ID, false);
		setActiveDesktopCwd(cwd);
	});

	afterEach(() => {
		setDesktopRunnerForTests(undefined);
		setActiveDesktopCwd(undefined);
		if (originalAgentDir === undefined) delete process.env.PIZZA_CODING_AGENT_DIR;
		else process.env.PIZZA_CODING_AGENT_DIR = originalAgentDir;
		rmSync(root, { recursive: true, force: true });
	});

	function ctx(): ExtensionContext {
		return {
			cwd,
			hasUI: false,
			sessionManager: {
				projection: {
					getDescriptor: () => ({ session_id: "sess-menu", workspace_id: "ws" }),
				},
			},
		} as unknown as ExtensionContext;
	}

	async function invoke(args: string[]) {
		const params = desktopBuiltinCommand.parseArguments!(args, undefined, { quoteDelimitersConsumed: 0 });
		const res = await desktopBuiltinCommand.execute("call-1", params, undefined, undefined, ctx());
		const text = res.content[0]?.text ?? "";
		const firstLine = text.split("\n")[0]?.trim() ?? "";
		let body: Record<string, any> = {};
		if (text.trim().startsWith("{")) {
			try {
				body = JSON.parse(text);
			} catch {
				if (firstLine.startsWith("{")) body = JSON.parse(firstLine);
			}
		}
		return { params, text, body };
	}

	it.each([false, true])("waits for an asynchronous menu item and clicks it once (opener --no-observe=%s)", async (noObserve) => {
		const clicked: string[] = [];
		let menuOpenedAt = 0;
		const timers: ReturnType<typeof setTimeout>[] = [];

		const sim = createAgentDesktopSimulator({
			apps: [
				{
					name: "Fixture",
					elements: [{ role: "button", name: "Actions" }],
				},
			],
			onAction({ command, name }) {
				if (command === "click" && name) clicked.push(name);
				if (command === "click" && name === "Actions") {
					// Simulate asynchronous menu expansion after 70ms.
					timers.push(
						setTimeout(() => {
							menuOpenedAt = performance.now();
							sim.setAppElements("Fixture", [
								{ role: "button", name: "Actions" },
								{ role: "menuitem", name: "Rename" },
								{ role: "menuitem", name: "Export" },
							]);
						}, 70),
					);
				}
			},
		});
		setDesktopRunnerForTests(sim.runner);

		try {
			const snap = await invoke(["snapshot", "--app", "Fixture", "-i", "--compact", "--json"]);
			const actionsRef = (snap.body.elements as Array<{ ref_id: string }>)[0]!.ref_id;

			const opened = await invoke(["click", actionsRef, ...(noObserve ? ["--no-observe"] : [])]);
			expect(opened.body.ok).toBe(true);
			// In the paired call path only the menu waiter should observe after opening.
			expect(sim.calls.filter((c) => c.args[0] === "snapshot")).toHaveLength(noObserve ? 1 : 2);

			const chosen = await invoke([
				"click",
				"--app",
				"Fixture",
				"--surface",
				"menu",
				"--target",
				"menuitem:Export",
				"--target-timeout-ms",
				"1500",
			]);
			const clickedAt = performance.now();

			expect(chosen.body.ok).toBe(true);
			expect(chosen.body.target_selector).toBe("menuitem:Export");
			expect(chosen.body.wait_attempts).toBeGreaterThanOrEqual(2);
			expect(menuOpenedAt).toBeGreaterThan(0);
			expect(clickedAt).toBeGreaterThanOrEqual(menuOpenedAt);
			expect(clicked).toEqual(["Actions", "Export"]);
			// Post-click auto-observe must snapshot the main window, not stay stuck on the ephemeral menu surface.
			const snapshots = sim.calls.filter((c) => c.args[0] === "snapshot");
			const polls = snapshots.slice(noObserve ? 1 : 2, -1);
			expect(polls).toHaveLength(chosen.body.wait_attempts);
			for (const poll of polls) {
				expect(poll.args).toEqual(expect.arrayContaining(["--app", "Fixture", "--surface", "menu"]));
			}
			expect(snapshots.at(-1)?.args).not.toContain("--surface");
		} finally {
			for (const t of timers) clearTimeout(t);
		}
	});

	it("times out cleanly with zero clicks when target never appears, and refuses ambiguous twins immediately", async () => {
		const sim = createAgentDesktopSimulator({
			apps: [
				{
					name: "Fixture",
					elements: [
						{ role: "menuitem", name: "Copy" },
						{ role: "menuitem", name: "Copy" },
					],
				},
			],
		});
		setDesktopRunnerForTests(sim.runner);

		const missing = await invoke([
			"click",
			"--app",
			"Fixture",
			"--surface",
			"menu",
			"--target",
			"menuitem:Nonexistent",
			"--target-timeout-ms",
			"120",
		]);
		expect(missing.body.error.code).toBe("TIMEOUT");
		expect(sim.calls.filter((c) => c.args[0] === "click")).toHaveLength(0);

		const ambiguous = await invoke([
			"click",
			"--app",
			"Fixture",
			"--surface",
			"menu",
			"--target",
			"menuitem:Copy",
			"--target-timeout-ms",
			"500",
		]);
		expect(ambiguous.body.error.code).toBe("AMBIGUOUS_TARGET");
		expect(sim.calls.filter((c) => c.args[0] === "click")).toHaveLength(0);
	});

	it("transparently unwraps `--target @s1:e1` (with optional --app) onto the fast positional ref path", async () => {
		const clicked: string[] = [];
		const sim = createAgentDesktopSimulator({
			apps: [{ name: "Fixture", elements: [{ role: "button", name: "Alpha" }, { role: "button", name: "Beta" }] }],
			onAction({ command, name }) {
				if (command === "click" && name) clicked.push(name);
			},
		});
		setDesktopRunnerForTests(sim.runner);

		const snap = await invoke(["snapshot", "--app", "Fixture", "-i", "--compact", "--json"]);
		const [alpha, beta] = snap.body.elements as Array<{ ref_id: string }>;

		const r1 = await invoke(["click", "--app", "Fixture", "--target", alpha!.ref_id]);
		const r2 = await invoke(["click", "--app", "Fixture", "--target", beta!.ref_id]);
		expect(r1.body.ok).toBe(true);
		expect(r2.body.ok).toBe(true);
		expect(r2.body.regrounded_from).toBe(beta!.ref_id);
		expect(clicked).toEqual(["Alpha", "Beta"]);
	});

	it("forces runtime approval for destructive --target labels at classify time", () => {
		const params = desktopBuiltinCommand.parseArguments!(
			["click", "--app", "Mail", "--surface", "menu", "--target", "menuitem:Delete"],
			undefined,
			{ quoteDelimitersConsumed: 0 },
		);
		expect(params.targetNames).toContain("Delete");
		const intent = desktopBuiltinCommand.classify!(params);
		expect(intent.forceApproval).toBe(true);
		const classifier = new IntentClassifier({ safe_mode: false });
		const decision = classifier.classify("cli", { command: '_desktop click --target "menuitem:Delete"' }, { intent });
		expect(needsRuntimeApproval(decision.requires_approval, decision, new Set(["shell_dangerous"]))).toBe(true);
	});

	it.each(["Delete:", "  Delete:  ", "button:Delete:"])("classifies the exact deferred label in %s", (target) => {
		const params = desktopBuiltinCommand.parseArguments!(["click", "--target", target], undefined, { quoteDelimitersConsumed: 0 });
		expect(params.targetNames).toEqual(["Delete:"]);
		expect(desktopBuiltinCommand.classify!(params).forceApproval).toBe(true);
	});
});

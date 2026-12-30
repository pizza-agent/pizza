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
import { buildSnapshotRecord, regroundRef, resolveTargetInSnapshot } from "../src/builtin-extensions/agent-desktop/reground.js";
import { DesktopObservationCache } from "../src/builtin-extensions/agent-desktop/observation-cache.js";
import { createAgentDesktopSimulator, type AgentDesktopSimulator, type SimulatedApp } from "./agent-desktop-simulator.js";

describe("agent-desktop local target re-grounding", () => {
	let root: string;
	let agentDir: string;
	let cwd: string;
	const originalAgentDir = process.env.PIZZA_CODING_AGENT_DIR;

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "pizza-reground-"));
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

	function ctx(threadId = "thread-a"): ExtensionContext {
		return {
			cwd,
			hasUI: false,
			sessionManager: {
				projection: {
					getDescriptor: () => ({ session_id: threadId, workspace_id: "ws" }),
				},
			},
		} as unknown as ExtensionContext;
	}

	async function invoke(args: string[], threadId = "thread-a") {
		const params = desktopBuiltinCommand.parseArguments!(args, undefined, { quoteDelimitersConsumed: 0 });
		const res = await desktopBuiltinCommand.execute("call-1", params, undefined, undefined, ctx(threadId));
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

	function setupSim(apps: SimulatedApp[], onAction?: Parameters<typeof createAgentDesktopSimulator>[0]["onAction"]): AgentDesktopSimulator {
		const sim = createAgentDesktopSimulator({ apps, onAction });
		setDesktopRunnerForTests(sim.runner);
		return sim;
	}

	it("uses native window and control IDs, even when the window title and path stay identical", () => {
		const snapshot = (snapshotId: string, windowId: string, identifier: string) => buildSnapshotRecord({
			app: "Editor", snapshot_id: snapshotId, window: { id: windowId, title: "Untitled" },
			tree: { role: "window", name: "Untitled", children: [{
				role: "button", name: "Next", ref_id: `@${snapshotId}:e1`,
				native_id: { kind: "ax_dom_identifier", value: identifier },
			}] },
		}, undefined)!;
		const match = (windowId: string, identifier: string) => regroundRef({
			subcommand: "click", args: ["@s1:e1"], oldRef: "@s1:e1",
			originalSnapshot: snapshot("s1", "w-11", "control-1"),
			freshSnapshot: snapshot("s2", windowId, identifier),
		});
		expect(match("w-22", "control-1")).toMatchObject({ ok: false, reason: "window_changed" });
		expect(match("w-11", "control-2")).toMatchObject({ ok: false, code: "STALE_REF" });
		expect(match("w-11", "control-1")).toMatchObject({ ok: true, tier: "identifier" });
	});

	it("does not claim uniqueness when a duplicate falls beyond the index or the provider truncated the tree", () => {
		const children = Array.from({ length: 401 }, (_, i) => ({
			role: "button", name: i === 0 || i === 400 ? "Next" : String(i), ref_id: `@s2:e${i + 1}`,
		}));
		const originalSnapshot = buildSnapshotRecord({
			snapshot_id: "s1", tree: [{ ...children[0], ref_id: "@s1:e1" }],
		}, undefined)!;
		for (const data of [{ tree: children }, { tree: children.slice(0, 1), complete: false }]) {
			const freshSnapshot = buildSnapshotRecord({ snapshot_id: "s2", ...data }, undefined)!;
			expect(resolveTargetInSnapshot({ role: "button", name: "Next", raw: "button:Next" }, freshSnapshot))
				.toMatchObject({ ok: false, retryable: false });
			expect(regroundRef({ subcommand: "click", args: ["@s1:e1"], oldRef: "@s1:e1", originalSnapshot, freshSnapshot }))
				.toMatchObject({ ok: false });
		}
	});

	it("halts the rest of a snapshot sequence after a missing target, then allows a new snapshot", async () => {
		const names = ["Alpha", "Beta", "Gamma"];
		const elements = names.map((name) => ({ role: "button", name }));
		const clicked: string[] = [];
		const sim = setupSim([{ name: "Editor", elements }], ({ name }) => { if (name) clicked.push(name); });
		const args = ["snapshot", "--app", "Editor", "-i", "--json"];
		const [a, b, c] = (await invoke(args)).body.elements;
		sim.setAppElements("Editor", elements.filter((e) => e.name !== "Beta"));
		expect((await invoke(["click", a.ref_id])).body.ok).toBe(true);
		expect((await invoke(["click", b.ref_id])).body.error.code).toBe("STALE_REF");
		expect((await invoke(["click", c.ref_id])).body.error?.code).toBe("STALE_REF");
		expect(clicked).toEqual(["Alpha"]);
		const fresh = await invoke(args);
		expect((await invoke(["click", fresh.body.elements[1].ref_id])).body.ok).toBe(true);
		expect(clicked).toEqual(["Alpha", "Gamma"]);
	});

	it("invalidates the worker's whole session, including other cached argument combinations", async () => {
		const sim = setupSim([{ name: "Editor", elements: [{ role: "button", name: "Before" }] }]);
		const cache = new DesktopObservationCache({ now: () => 100 });
		setDesktopRunnerForTests((args, options) => cache.execute(args, () => sim.runner(args, options), options));
		try {
			const args = ["snapshot", "--app", "Editor", "--json"];
			await invoke(args);
			await invoke([...args, "-i"]);
			sim.setAppElements("Editor", [{ role: "button", name: "After" }]);
			await invoke(["invalidate"]);
			expect(cache.size).toBe(0);
			expect((await invoke(args)).body.elements[0].name).toBe("After");
			expect((await invoke([...args, "-i"])).body.elements[0].name).toBe("After");
		} finally { cache.dispose(); }
	});

	it("re-grounds consecutive clicks on distinct controls without extra snapshot calls", async () => {
		const clicked: string[] = [];
		const sim = setupSim(
			[
				{
					name: "Prefs",
					elements: [
						{ role: "checkbox", name: "Wi-Fi", value: "off" },
						{ role: "checkbox", name: "Bluetooth", value: "off" },
						{ role: "checkbox", name: "AirDrop", value: "off" },
					],
				},
			],
			({ command, name }) => {
				if (command === "click" && name) clicked.push(name);
			},
		);

		const snap = await invoke(["snapshot", "--app", "Prefs", "-i", "--compact", "--json"]);
		const [wifi, bt, airdrop] = snap.body.elements as Array<{ ref_id: string }>;
		const snapsBefore = sim.calls.filter((c) => c.args[0] === "snapshot").length;

		const r1 = await invoke(["click", wifi!.ref_id]);
		const r2 = await invoke(["click", bt!.ref_id]);
		const r3 = await invoke(["click", airdrop!.ref_id]);

		expect(r1.body.ok).toBe(true);
		expect(r2.body.ok).toBe(true);
		expect(r2.body.regrounded_from).toBe(bt!.ref_id);
		expect(r2.body.regrounded_to).toMatch(/^@s2:e\d+$/);
		expect(r3.body.ok).toBe(true);
		expect(r3.body.regrounded_from).toBe(airdrop!.ref_id);
		expect(r3.body.regrounded_to).toMatch(/^@s3:e\d+$/);
		expect(clicked).toEqual(["Wi-Fi", "Bluetooth", "AirDrop"]);
		// Exactly 1 auto-observe snapshot per click (zero pre-click refresh snapshots).
		expect(sim.calls.filter((c) => c.args[0] === "snapshot").length - snapsBefore).toBe(3);
	});

	it("re-grounds across --no-observe by refreshing locally, and supports click -> type -> click", async () => {
		const actions: string[] = [];
		setupSim(
			[
				{
					name: "Finder",
					elements: [
						{ role: "textfield", name: "Search" },
						{ role: "button", name: "Go" },
					],
				},
			],
			({ command, name, text }) => {
				actions.push(`${command}:${name}${text ? `=${text}` : ""}`);
			},
		);

		const snap = await invoke(["snapshot", "--app", "Finder", "-i", "--compact", "--json"]);
		const [field, go] = snap.body.elements as Array<{ ref_id: string }>;

		const focusClick = await invoke(["click", field!.ref_id, "--no-observe"]);
		expect(focusClick.body.ok).toBe(true);

		const typed = await invoke(["type", field!.ref_id, "quarterly report"]);
		expect(typed.body.ok).toBe(true);
		expect(typed.body.regrounded_from).toBe(field!.ref_id);

		const submitted = await invoke(["click", go!.ref_id]);
		expect(submitted.body.ok).toBe(true);
		expect(submitted.body.regrounded_from).toBe(go!.ref_id);
		expect(actions).toEqual(["click:Search", "type:Search=quarterly report", "click:Go"]);
	});

	it("rejects repeating the same already-acted click without --reground, and allows it with --reground", async () => {
		const sim = setupSim([
			{
				name: "Counter",
				elements: [{ role: "button", name: "Increment" }],
			},
		]);

		const snap = await invoke(["snapshot", "--app", "Counter", "-i", "--compact", "--json"]);
		const [inc] = snap.body.elements as Array<{ ref_id: string }>;
		expect((await invoke(["click", inc!.ref_id])).body.ok).toBe(true);

		const repeat = await invoke(["click", inc!.ref_id]);
		expect(repeat.body.error.code).toBe("STALE_REF");
		expect(sim.calls.filter((c) => c.args[0] === "click")).toHaveLength(1);

		const explicit = await invoke(["click", inc!.ref_id, "--reground"]);
		expect(explicit.body.ok).toBe(true);
		expect(sim.calls.filter((c) => c.args[0] === "click")).toHaveLength(2);
	});

	it("never automatically re-grounds destructive controls and keeps their names visible to classification", async () => {
		const sim = setupSim([
			{
				name: "Mail",
				elements: [
					{ role: "textfield", name: "Subject" },
					{ role: "button", name: "Send" },
				],
			},
		]);
		const snap = await invoke(["snapshot", "--app", "Mail", "-i", "--compact", "--json"]);
		const [subject, send] = snap.body.elements as Array<{ ref_id: string }>;

		expect((await invoke(["type", subject!.ref_id, "Hello"])).body.ok).toBe(true);

		// Classification after auto-observe still knows @s1:e2 is "Send" and forces approval.
		const parsed = desktopBuiltinCommand.parseArguments!(["click", send!.ref_id], undefined, { quoteDelimitersConsumed: 0 });
		const intent = desktopBuiltinCommand.classify!(parsed);
		expect(intent.forceApproval).toBe(true);
		const classifier = new IntentClassifier({ safe_mode: false });
		const decision = classifier.classify("cli", { command: `_desktop click ${send!.ref_id}` }, { intent });
		expect(needsRuntimeApproval(decision.requires_approval, decision, new Set(["shell_dangerous"]))).toBe(true);

		// Even if executed directly, destructive actions refuse automatic re-grounding.
		const refused = await invoke(["click", send!.ref_id]);
		expect(refused.body.error.code).toBe("STALE_REF");
		expect(refused.body.error.message).toContain("Destructive");
		expect(sim.calls.filter((c) => c.args[0] === "click")).toHaveLength(0);
	});

	it("refuses re-grounding when an unexpected alert/sheet overlay appears", async () => {
		const sim = setupSim(
			[
				{
					name: "Editor",
					elements: [
						{ role: "button", name: "Format" },
						{ role: "button", name: "Export" },
					],
				},
			],
			({ command, name }) => {
				if (command === "click" && name === "Format") {
					sim.setAppSurfaces("Editor", ["alert"]);
				}
			},
		);

		const snap = await invoke(["snapshot", "--app", "Editor", "-i", "--compact", "--json"]);
		const [format, exp] = snap.body.elements as Array<{ ref_id: string }>;
		const r1 = await invoke(["click", format!.ref_id]);
		expect(r1.body.ok).toBe(true);
		expect(r1.body.surfaces).toEqual(["alert"]);

		const r2 = await invoke(["click", exp!.ref_id]);
		expect(r2.body.error.code).toBe("STALE_REF");
		expect(r2.body.error.message).toContain("overlay (alert)");
		expect(sim.calls.filter((c) => c.args[0] === "click")).toHaveLength(1);
	});

	it("refuses re-grounding when target becomes ambiguous (twins), disabled, or window changes", async () => {
		const sim = setupSim([
			{
				name: "App",
				windowTitle: "Doc 1",
				elements: [
					{ role: "button", name: "Step1" },
					{ role: "button", name: "Edit" },
					{ role: "button", name: "Publish" },
				],
			},
		]);

		const snap = await invoke(["snapshot", "--app", "App", "-i", "--compact", "--json"]);
		const [step1, edit, publish] = snap.body.elements as Array<{ ref_id: string }>;

		// Clicking Step1 duplicates "Edit" and disables "Publish".
		sim.setAppElements("App", [
			{ role: "button", name: "Step1" },
			{ role: "button", name: "Edit" },
			{ role: "button", name: "Edit" },
			{ role: "button", name: "Publish", states: ["disabled"] },
		]);
		expect((await invoke(["click", step1!.ref_id])).body.ok).toBe(true);

		const ambig = await invoke(["click", edit!.ref_id]);
		expect(ambig.body.error.code).toBe("AMBIGUOUS_TARGET");

		const disabled = await invoke(["click", publish!.ref_id]);
		expect(disabled.body.error.code).toBe("STALE_REF");
		expect(disabled.body.error.message).toContain("disabled");

		// Window switch blocks re-grounding.
		sim.setAppElements("App", [
			{ role: "button", name: "One" },
			{ role: "button", name: "Two" },
		]);
		const snap2 = await invoke(["snapshot", "--app", "App", "-i", "--compact", "--json"]);
		const [one, two] = snap2.body.elements as Array<{ ref_id: string }>;
		sim.setWindowTitle("App", "Doc 2");
		expect((await invoke(["click", one!.ref_id])).body.ok).toBe(true);
		const switched = await invoke(["click", two!.ref_id]);
		expect(switched.body.error.code).toBe("STALE_REF");
		expect(switched.body.error.message).toContain("window changed");
	});

	it("blocks re-grounding when real agent-desktop v1.3+ object-shaped surfaces report a sheet or alert", () => {
		const orig = buildSnapshotRecord(
			{
				app: "Fixture",
				snapshot_id: "s1",
				tree: {
					role: "window",
					name: "Fixture",
					children: [
						{ role: "button", name: "Open Sheet", ref_id: "@s1:e1" },
						{ role: "button", name: "Next Target", ref_id: "@s1:e2" },
					],
				},
			},
			undefined,
		)!;
		const fresh = buildSnapshotRecord(
			{
				app: "Fixture",
				snapshot_id: "s2",
				surfaces: [
					{ id: "focused-window", title: "alert", type: "sheet" },
				],
				tree: {
					role: "window",
					name: "Fixture",
					children: [
						{ role: "button", name: "Open Sheet", ref_id: "@s2:e1" },
						{ role: "button", name: "Next Target", ref_id: "@s2:e2" },
					],
				},
			},
			undefined,
		)!;

		const res = regroundRef({
			subcommand: "click",
			args: ["@s1:e2"],
			oldRef: "@s1:e2",
			originalSnapshot: orig,
			freshSnapshot: fresh,
		});
		expect(res.ok).toBe(false);
		if (!res.ok) {
			expect(res.code).toBe("STALE_REF");
			expect(res.reason).toBe("unexpected_overlay");
		}
	});

	it("enforces the 6-action consecutive re-grounding cap per base snapshot", async () => {
		const buttons = Array.from({ length: 8 }, (_, idx) => ({ role: "button", name: `Btn${idx + 1}` }));
		setupSim([{ name: "Grid", elements: buttons }]);
		const snap = await invoke(["snapshot", "--app", "Grid", "-i", "--compact", "--json"]);
		const refs = (snap.body.elements as Array<{ ref_id: string }>).map((el) => el.ref_id);

		// Initial action (0 regrounds) + 6 re-grounded actions = 7 total actions succeed.
		for (let i = 0; i < 7; i++) {
			const res = await invoke(["click", refs[i]!]);
			expect(res.body.ok).toBe(true);
		}
		// 8th action (7th reground) hits the burst limit and stops.
		const capped = await invoke(["click", refs[7]!]);
		expect(capped.body.error.code).toBe("STALE_REF");
		expect(capped.body.error.message).toContain("maximum of 6");
	});
});

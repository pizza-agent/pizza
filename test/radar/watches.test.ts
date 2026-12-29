import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventSourcedRuntime } from "../../src/core/runtime/runtime.js";
import { RadarEngine, type WatchDispatcher } from "../../src/core/radar/engine.js";
import { runWatchProbe, type WatchProbeRunner } from "../../src/core/radar/probes.js";
import { createRadarTool } from "../../src/core/tools/radar.js";
import {
	watchActionError,
	watchFieldError,
	type WatchSpec,
} from "../../packages/protocol/radar.js";
import { deriveWatchName, formatInterval, searchWatchHistory, watchDraft } from "../../apps/web/src/lib/radar.js";

const cleanup: (() => void)[] = [];
afterEach(() => {
	while (cleanup.length) cleanup.pop()!();
});

function fixture(opts?: { probe?: WatchProbeRunner; onDispatch?: WatchDispatcher }) {
	const cwd = mkdtempSync(join(tmpdir(), "pizza-watches-"));
	const marker = join(cwd, "radar.active");
	cleanup.push(() => rmSync(cwd, { recursive: true, force: true }));
	const runtime = new EventSourcedRuntime({
		cwd,
		agentDir: cwd,
		threadId: "foreground",
		storagePath: join(cwd, "db.sqlite"),
		toolRegistry: { get: () => undefined, list: () => [] },
		llmClient: { complete: async () => { throw new Error("Must not call model"); } },
		systemPrompt: "",
		model: { provider: "test", model_id: "test" },
		tools: [],
	});
	cleanup.push(() => runtime.dispose());
	const log = runtime.getRadarLog()!;
	const clock = { now: 10_000, owner: true, offline: false };
	const githubSource = vi.fn(async () => ({ head: "a".repeat(40), runs: [], truncated: false }));
	function start() {
		const engine = new RadarEngine(
			log,
			marker,
			() => clock.owner,
			githubSource,
			() => clock.now,
			() => clock.offline,
			undefined,
			undefined,
			{ cwd, probe: opts?.probe, onDispatch: opts?.onDispatch },
		);
		cleanup.push(() => engine.dispose());
		return engine;
	}
	return { cwd, marker, log, clock, githubSource, start };
}

describe("Universal Event Watches", () => {
	it("validates command, http, and agent action specs cleanly", () => {
		const cmd: WatchSpec = {
			name: "Local check",
			source: { kind: "command", command: "echo ok", condition: "exit_nonzero" },
			intervalSeconds: 60,
			waitMinutes: 0,
			action: { kind: "notify" },
		};
		expect(watchFieldError(cmd)).toBeUndefined();
		expect(watchFieldError({ ...cmd, name: "   " })).toBe("name");
		expect(watchFieldError({ ...cmd, intervalSeconds: 5 })).toBe("intervalSeconds");
		expect(watchFieldError({ ...cmd, source: { kind: "command", command: "echo hi", condition: "output_match", pattern: "" } })).toBe("pattern");

		const http: WatchSpec = {
			name: "Health",
			source: { kind: "http", url: "https://example.com/health", condition: "status_error", expectStatus: 200 },
			intervalSeconds: 30,
			waitMinutes: 5,
			action: { kind: "agent", prompt: "Check logs", sessionTarget: { kind: "new", purpose: "Incident" } },
		};
		expect(watchFieldError(http)).toBeUndefined();
		expect(watchFieldError({ ...http, source: { ...http.source, url: "ftp://bad" } })).toBe("url");
		expect(watchActionError({ kind: "agent", prompt: "", sessionTarget: { kind: "new", purpose: "" } })).toBe("actionPrompt");
		expect(watchActionError({ kind: "agent", prompt: "Fix", sessionTarget: { kind: "pinned", sessionId: "" } })).toBe("actionTarget");
	});

	it("runs real shell command probes for exit code, pattern match, and output change", async () => {
		const controller = new AbortController();
		const ok = await runWatchProbe(
			{ kind: "command", command: "node -e \"console.log('healthy')\"", condition: "exit_nonzero" },
			{ signal: controller.signal, offline: true, now: Date.now },
		);
		expect(ok.triggered).toBe(false);
		expect(ok.exitCode).toBe(0);
		expect(ok.snippet).toContain("healthy");

		const fail = await runWatchProbe(
			{ kind: "command", command: "node -e \"console.error('boom'); process.exit(2)\"", condition: "exit_nonzero" },
			{ signal: controller.signal, offline: true, now: Date.now },
		);
		expect(fail.triggered).toBe(true);
		expect(fail.exitCode).toBe(2);
		expect(fail.summary).toContain("Exit 2");

		const matched = await runWatchProbe(
			{ kind: "command", command: "node -e \"console.log('WARN: OOM killed')\"", condition: "output_match", pattern: "/oom|crash/i" },
			{ signal: controller.signal, offline: true, now: Date.now },
		);
		expect(matched.triggered).toBe(true);

		const baseline = await runWatchProbe(
			{ kind: "command", command: "node -e \"console.log('v1')\"", condition: "output_change" },
			{ signal: controller.signal, offline: true, now: Date.now },
		);
		expect(baseline.triggered).toBe(false);

		const changed = await runWatchProbe(
			{ kind: "command", command: "node -e \"console.log('v2')\"", condition: "output_change" },
			{ signal: controller.signal, baseline: baseline.fingerprint, offline: true, now: Date.now },
		);
		expect(changed.triggered).toBe(true);
	});

	it("runs HTTP probes against a local server and respects offline mode", async () => {
		let status = 200;
		let body = JSON.stringify({ status: "ok" });
		const server = createServer((_req, res) => {
			res.writeHead(status, { "content-type": "application/json" });
			res.end(body);
		});
		await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
		cleanup.push(() => server.close());
		const addr = server.address();
		const port = typeof addr === "object" && addr ? addr.port : 0;
		const url = `http://127.0.0.1:${port}/health`;
		const signal = new AbortController().signal;

		await expect(runWatchProbe(
			{ kind: "http", url, condition: "status_error" },
			{ signal, offline: true, now: Date.now },
		)).rejects.toThrow(/Offline/);

		const healthy = await runWatchProbe(
			{ kind: "http", url, condition: "body_missing", expectStatus: 200, pattern: "\"status\":\"ok\"" },
			{ signal, offline: false, now: Date.now },
		);
		expect(healthy.triggered).toBe(false);
		expect(healthy.statusCode).toBe(200);

		status = 503;
		const badStatus = await runWatchProbe(
			{ kind: "http", url, condition: "status_error", expectStatus: 200 },
			{ signal, offline: false, now: Date.now },
		);
		expect(badStatus.triggered).toBe(true);
		expect(badStatus.statusCode).toBe(503);

		status = 200;
		body = JSON.stringify({ status: "degraded" });
		const missing = await runWatchProbe(
			{ kind: "http", url, condition: "body_missing", pattern: "\"status\":\"ok\"" },
			{ signal, offline: false, now: Date.now },
		);
		expect(missing.triggered).toBe(true);
	});

	it("manages generic watch lifecycle, debounce, auto-dispatch once per incident, and persistence", async () => {
		let triggered = false;
		let fingerprint = "fp-ok";
		const probe: WatchProbeRunner = vi.fn(async (_source, ctx) => ({
			at: ctx.now(),
			triggered,
			durationMs: 12,
			summary: triggered ? "Exit 1 · service down" : "Exit 0 · ok",
			snippet: triggered ? "connection refused" : "ok",
			fingerprint,
			exitCode: triggered ? 1 : 0,
		}));
		const onDispatch = vi.fn(async () => ({ sessionId: "sess-auto" }));
		const { marker, clock, start } = fixture({ probe, onDispatch });
		const engine = start();

		const spec: WatchSpec = {
			name: "API daemon",
			source: { kind: "command", command: "check-api", condition: "exit_nonzero" },
			intervalSeconds: 30,
			waitMinutes: 2,
			action: {
				kind: "agent",
				prompt: "Diagnose the API daemon failure",
				sessionTarget: { kind: "new", purpose: "API alert" },
			},
		};

		const preview = await engine.handle({ op: "testWatch", spec });
		if (!("probe" in preview)) throw new Error("Expected WatchPreview");
		expect(preview.probe?.triggered).toBe(false);

		await engine.handle({ op: "createWatch", ticket: preview.ticket });
		// Single-use confirmation ticket.
		await expect(engine.handle({ op: "createWatch", ticket: preview.ticket })).rejects.toThrow(/expired/i);
		expect(existsSync(marker)).toBe(true);

		const created = engine.snapshot().watches[0];
		expect(created.name).toBe("API daemon");
		expect(engine.snapshot().watchHealth[created.id]?.last?.summary).toBe("Exit 0 · ok");

		// Failure starts observing (waitMinutes = 2 -> due at +120_000).
		triggered = true;
		fingerprint = "fp-err";
		clock.now += 30_000;
		await engine.poll();
		expect(engine.snapshot().watchEvents[0].state).toBe("observing");
		expect(onDispatch).not.toHaveBeenCalled();

		// Still failing after 2 min -> opens alert and dispatches ONCE to agent.
		clock.now += 120_000;
		await engine.poll();
		await Promise.resolve();
		await Promise.resolve();
		const opened = engine.snapshot().watchEvents[0];
		expect(opened.state).toBe("open");
		expect(opened.dispatch?.sessionId).toBe("sess-auto");
		expect(onDispatch).toHaveBeenCalledTimes(1);
		expect(onDispatch.mock.calls[0][0].prompt).toContain("Diagnose the API daemon failure");
		expect(onDispatch.mock.calls[0][0].prompt).toContain("connection refused");

		// Repeated failure while already open must NOT re-dispatch.
		clock.now += 30_000;
		await engine.poll();
		expect(onDispatch).toHaveBeenCalledTimes(1);

		// Command watches continue polling even when offline.
		clock.offline = true;
		triggered = false;
		fingerprint = "fp-ok";
		clock.now += 30_000;
		await engine.poll();
		expect(engine.snapshot().watchEvents[0].state).toBe("resolved");

		// Persists cleanly across restart.
		engine.dispose();
		const restored = start();
		expect(restored.snapshot().watches).toHaveLength(1);
		expect(restored.snapshot().watchEvents[0].state).toBe("resolved");

		// Delete clears active marker.
		const saved = restored.snapshot().watches[0];
		await restored.handle({ op: "deleteWatch", watchId: saved.id, revision: saved.revision });
		expect(restored.snapshot().watches).toHaveLength(0);
		expect(existsSync(marker)).toBe(false);
	});

	it("stages command and HTTP drafts via _radar CLI without starting background checks", async () => {
		const { marker, start } = fixture();
		const engine = start();
		const tool = createRadarTool(() => engine);

		const cmdRes = await tool.execute("1", { args: ["propose-command", "Disk check", "df -h", "300", "5"] });
		expect(JSON.parse(cmdRes.content[0].type === "text" ? cmdRes.content[0].text : "{}")).toMatchObject({
			enabled: false,
			watchDraft: { name: "Disk check", intervalSeconds: 300, waitMinutes: 5 },
		});
		expect(existsSync(marker)).toBe(false);

		const httpRes = await tool.execute("2", { args: ["propose-http", "Status", "https://example.com/health", "200", "60", "1"] });
		expect(JSON.parse(httpRes.content[0].type === "text" ? httpRes.content[0].text : "{}")).toMatchObject({
			enabled: false,
			watchDraft: { name: "Status", source: { kind: "http", url: "https://example.com/health", expectStatus: 200 } },
		});
		expect(engine.snapshot().watchDraft?.name).toBe("Status");
	});

	it("formats watch helpers and history search cleanly", () => {
		expect(formatInterval(30, true)).toBe("30 秒");
		expect(formatInterval(300, false)).toBe("5m");
		expect(deriveWatchName({
			name: "",
			source: { kind: "http", url: "https://api.example.com/v1/health", condition: "status_error" },
			intervalSeconds: 60,
			waitMinutes: 0,
			action: { kind: "notify" },
		})).toBe("api.example.com/v1/health");

		const incident = {
			id: "inc-1",
			watchId: "w-1",
			watchName: "API health",
			source: { kind: "http" as const, url: "https://api.example.com/health", method: "GET" as const, condition: "status_error" as const },
			state: "open" as const,
			first: 1000,
			due: 1000,
			last: { at: 1000, triggered: true, durationMs: 42, summary: "HTTP 502", snippet: "Bad Gateway", fingerprint: "fp" },
			triggers: 1,
			read: false,
		};
		expect(watchDraft(incident, true)).toContain("API health");
		expect(watchDraft(incident, false)).toContain("HTTP 502");
		expect(searchWatchHistory([incident], "502", "open")).toHaveLength(1);
		expect(searchWatchHistory([incident], "502", "resolved")).toHaveLength(0);
	});

	it("clears GitHub Actions agent action when updated back to notify and cancels stale incidents on source change", async () => {
		const probe: WatchProbeRunner = vi.fn(async (_source, ctx) => ({
			at: ctx.now(),
			triggered: true,
			durationMs: 5,
			summary: "Exit 1",
			fingerprint: "fp-1",
			exitCode: 1,
		}));
		const { clock, start } = fixture({ probe });
		const engine = start();

		// 1. GitHub Actions rule: agent -> notify clears action cleanly.
		const ghPreview1 = await engine.handle({
			op: "preview",
			spec: {
				repo: "pizza-agent/pizza",
				workflow: "ci.yaml",
				branch: "main",
				waitMinutes: 5,
				action: { kind: "agent", prompt: "Fix CI", sessionTarget: { kind: "new", purpose: "CI" } },
			},
		});
		if (!("runs" in ghPreview1)) throw new Error("Expected RadarPreview");
		await engine.handle({ op: "enable", ticket: ghPreview1.ticket });
		const ghRule = engine.snapshot().rules[0];
		expect(ghRule.action?.kind).toBe("agent");

		const ghPreview2 = await engine.handle({
			op: "preview",
			spec: { repo: "pizza-agent/pizza", workflow: "ci.yaml", branch: "main", waitMinutes: 15, action: { kind: "notify" } },
		});
		if (!("runs" in ghPreview2)) throw new Error("Expected RadarPreview");
		await engine.handle({ op: "updateDelay", ticket: ghPreview2.ticket, ruleId: ghRule.id, revision: ghRule.revision });
		expect(engine.snapshot().rules[0].action).toBeUndefined();

		// 2. Generic watch: changing source cancels the prior open incident.
		const spec1: WatchSpec = {
			name: "Probe A",
			source: { kind: "command", command: "exit 1", condition: "exit_nonzero" },
			intervalSeconds: 30,
			waitMinutes: 0,
			action: { kind: "notify" },
		};
		const test1 = await engine.handle({ op: "testWatch", spec: spec1 });
		if (!("probe" in test1)) throw new Error("Expected WatchPreview");
		await engine.handle({ op: "createWatch", ticket: test1.ticket });
		clock.now += 30_000;
		await engine.poll();
		expect(engine.snapshot().watchEvents[0].state).toBe("open");

		const watch = engine.snapshot().watches[0];
		const test2 = await engine.handle({
			op: "testWatch",
			spec: { ...spec1, source: { kind: "command", command: "exit 2", condition: "exit_nonzero" } },
		});
		if (!("probe" in test2)) throw new Error("Expected WatchPreview");
		await engine.handle({ op: "updateWatch", ticket: test2.ticket, watchId: watch.id, revision: watch.revision });
		expect(engine.snapshot().watchEvents[0].state).toBe("cancelled");
	});

	it("enforces command timeout, sets SQLite correlation_id, and handles dispatch failures safely", async () => {
		const timedOut = await runWatchProbe(
			{ kind: "command", command: "node -e \"setTimeout(() => {}, 10000)\"", condition: "exit_nonzero", timeoutSeconds: 1 },
			{ signal: new AbortController().signal, offline: true, now: Date.now },
		);
		expect(timedOut.triggered).toBe(true);
		expect(timedOut.summary).toContain("Timed out");

		const probe: WatchProbeRunner = vi.fn(async (_source, ctx) => ({
			at: ctx.now(),
			triggered: true,
			durationMs: 4,
			summary: "Exit 1",
			fingerprint: "fp-err",
			exitCode: 1,
		}));
		const onDispatch = vi.fn(async () => { throw new Error("session locked"); });
		const { log, clock, start } = fixture({ probe, onDispatch });
		const engine = start();

		const spec: WatchSpec = {
			name: "Kernel check",
			source: { kind: "command", command: "exit 1", condition: "exit_nonzero" },
			intervalSeconds: 30,
			waitMinutes: 0,
			action: { kind: "agent", prompt: "Inspect", sessionTarget: { kind: "new", purpose: "Check" } },
		};
		const preview = await engine.handle({ op: "testWatch", spec });
		if (!("probe" in preview)) throw new Error("Expected WatchPreview");
		await engine.handle({ op: "createWatch", ticket: preview.ticket });
		const created = engine.snapshot().watches[0];

		clock.now += 30_000;
		await engine.poll();
		await new Promise(r => setTimeout(r, 10));

		const incident = engine.snapshot().watchEvents[0];
		expect(incident.dispatch?.error).toBe("session locked");
		const events = log.read(0);
		expect(events[0].correlation_id).toBe(created.id);
		expect(events.some(e => e.correlation_id === incident.id)).toBe(true);
	});
});

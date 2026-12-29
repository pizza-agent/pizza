import { randomUUID } from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import type { PtyProc } from "../../../packages/pty/pty-server.js";
import type { ProcessChange, ProcessInfo, ProcessReply, ProcessRequest } from "../../../packages/protocol/process.js";
import { getShellConfig, getShellEnv, killProcessTree, trackDetachedChildPid, untrackDetachedChildPid } from "../../utils/shell.js";
import { injectPizzaPathShims } from "../../utils/path-shims.js";
import { checkShellPolicy, createLocalBashOperations, type BashOperations, type ShellOptions } from "../tools/shell.js";
import { OutputTail, sampleResources } from "./output.js";

interface Job {
	info: ProcessInfo;
	output: OutputTail;
	pty?: PtyProc;
	cancel?: () => void;
	release?: () => void;
	visible: boolean;
}

interface Options {
	cwd: string;
	shell: ShellOptions;
	currentSession: () => string | undefined;
	changed: (change: ProcessChange) => void;
}

const live = (job: Job) => job.info.state === "running" || job.info.state === "stopping";
const MAX_ACTIVE = 16;
const KEEP_FINISHED = 30;

/** One manager per workspace RPC runtime. Views may detach without owning the process. */
export class ProcessManager {
	private jobs = new Map<string, Job>();
	private closed = false;
	/** Agent tools run in the active projection, the UI can be viewing a different thread. */
	userSession?: () => string | undefined;
	onCompletion?: (info: ProcessInfo) => Promise<void>;
	onCommand?: (sessionId: string, command: string, output: string) => Promise<void>;

	/** Observers run independently of shell completion and optional model follow-ups. */
	agentCommandObserver(command: string) {
		const sessionId = this.options.currentSession();
		return (output: () => string) => this.observeCommand(command, output, sessionId);
	}

	private observeCommand(command: string, output: () => string, sessionId?: string) {
		if (!this.closed && this.onCommand && sessionId && /\b(?:git|gh)\s/.test(command)) {
			void this.onCommand(sessionId, command, output()).catch(() => console.error("Radar PR lookup failed"));
		}
	}

	constructor(private readonly options: Options) {}

	private create(command: string, origin: ProcessInfo["origin"], foreground: boolean, notify = false, runId?: string) {
		if (this.closed) throw new Error("Workspace is closing");
		if (typeof command !== "string" || !command.trim() || command.includes("\0") || (!foreground && command.length > 32768)) {
			throw new Error("Expected a command of 1–32768 characters");
		}
		if (this.activeCount >= MAX_ACTIVE) throw new Error("Too many active tasks");
		if (runId !== undefined && (typeof runId !== "string" || !/^[0-9a-f]{12}$/.test(runId) || this.jobs.has(runId))) {
			throw new Error("Invalid or duplicate command ID");
		}
		const job: Job = {
			info: {
				id: runId ?? randomUUID().replaceAll("-", "").slice(0, 12), command, origin, foreground, notify,
				sessionId: origin === "user" && this.userSession ? this.userSession() : this.options.currentSession(),
				interactive: !foreground,
				startedAt: Date.now(), state: "running",
			},
			output: new OutputTail(), visible: !foreground,
		};
		this.jobs.set(job.info.id, job);
		return job;
	}

	get activeCount() {
		return [...this.jobs.values()].filter(live).length;
	}

	private publish(job: Job) {
		if (!job.visible || this.closed) return;
		const { id, state, foreground, exitCode } = job.info;
		const active = [...this.jobs.values()].filter(j => j.visible && live(j)).length;
		try {
			this.options.changed({ id, state, foreground, exitCode, active });
		} catch (error) {
			// A failed event sink must never strand a running child or its caller.
			console.error("Failed to publish task state", error);
		}
	}

	private finish(job: Job, code: number | null, error?: unknown) {
		if (!live(job)) return;
		const { info } = job;
		if (job.pty) untrackDetachedChildPid(job.pty.pid);
		job.pty = undefined;
		job.release = undefined;
		job.cancel = undefined;
		const stopped = info.state === "stopping";
		if (error && !stopped) job.output.push("\r\n" + String(error) + "\r\n");
		info.state = stopped ? "stopped" : code === 0 && !error ? "succeeded" : "failed";
		info.endedAt = Date.now();
		info.exitCode = stopped ? undefined : code ?? undefined;
		info.foreground = false;
		if (!job.visible) this.jobs.delete(info.id);
		const history = [...this.jobs.values()].filter(j => !live(j));
		for (const old of history.slice(0, -KEEP_FINISHED)) this.jobs.delete(old.info.id);
		this.publish(job);
		if (info.state === "succeeded" && info.sessionId) {
			this.observeCommand(info.command, () => job.output.read().text, info.sessionId);
		}
		if (!this.closed && info.notify && !stopped && info.sessionId) {
			void this.onCompletion?.({ ...info }).catch(() => console.error("Background completion delivery failed"));
		}
	}

	private require(id: string) {
		const job = this.jobs.get(id);
		if (!job?.visible) throw new Error("Unknown task");
		return job;
	}

	list() {
		return [...this.jobs.values()].filter(j => j.visible).reverse().map(({ info, output }) => ({
			...info, preview: output.preview(), url: output.url,
		}));
	}

	async start(command: string, origin: ProcessInfo["origin"], notify = false, signal?: AbortSignal) {
		const job = this.create(command, origin, false, notify);
		const { cwd, shell } = this.options;
		try {
			const config = getShellConfig(shell.shellPath);
			const denied = checkShellPolicy(command, shell.policy, config.kind);
			if (denied) throw new Error(denied);
			const base = {
				cwd, env: { ...getShellEnv() },
				command: shell.commandPrefix ? shell.commandPrefix + "\n" + command : command,
			};
			const ctx = shell.spawnHook?.(base) ?? base;
			const env = config.kind === "powershell" ? ctx.env : injectPizzaPathShims(ctx.env);
			const { spawnPty } = await import("../../../packages/pty/pty-server.js");
			if (this.closed || signal?.aborted) throw new Error("aborted");
			const pty = await spawnPty(config.shell, [...config.args, ctx.command], {
				cwd: ctx.cwd, env: { ...env, TERM: "xterm-256color" } as Record<string, string>, cols: 100, rows: 24,
			});
			job.pty = pty;
			job.info.pid = pty.pid;
			trackDetachedChildPid(pty.pid);
			job.cancel = () => killProcessTree(pty.pid);
			pty.onData(data => job.output.push(data));
			pty.onExit(code => this.finish(job, code));
			if (this.closed || signal?.aborted || job.info.state === "stopping") {
				job.info.state = "stopping";
				job.cancel();
				throw new Error("aborted");
			}
			this.publish(job);
			return job.info.id;
		} catch (error) {
			if (!job.pty) this.jobs.delete(job.info.id);
			throw error;
		}
	}

	/**
	 * Keep ordinary shell semantics (non-TTY, closed stdin, streaming updates).
	 * Releasing a foreground call transfers ownership of the *same* process.
	 * Never rerun the command or let a later turn's cancellation kill it.
	 */
	foreground(raw: string, origin: ProcessInfo["origin"], autoAfterMs: number, runId?: string): BashOperations {
		return {
			exec: (command, cwd, options) => new Promise((resolve, reject) => {
				const job = this.create(raw, origin, true, false, runId);
				const abort = new AbortController();
				const decoder = new StringDecoder();
				const cancel = () => {
					job.info.state = "stopping";
					abort.abort();
				};
				job.cancel = cancel;
				let stream: typeof options.onData | undefined = options.onData;
				const show = setTimeout(() => {
					job.visible = true;
					this.publish(job);
				}, Math.min(1200, autoAfterMs));
				const timer = setTimeout(() => job.release?.(), autoAfterMs);
				const detach = () => {
					clearTimeout(show);
					clearTimeout(timer);
					options.signal?.removeEventListener("abort", cancel);
				};
				job.release = () => {
					if (job.info.state !== "running" || !stream) return;
					detach();
					stream = undefined;
					job.info.foreground = false;
					job.visible = true;
					job.release = undefined;
					this.publish(job);
					resolve({ exitCode: null, backgroundId: job.info.id });
				};
				options.signal?.addEventListener("abort", cancel, { once: true });
				if (options.signal?.aborted) cancel();
				const operations = createLocalBashOperations({
					shellPath: this.options.shell.shellPath,
					onSpawn: pid => { job.info.pid = pid; },
				});
				void operations.exec(command, cwd, {
					env: options.env, signal: abort.signal,
					onData: data => {
						job.output.push(decoder.write(data));
						stream?.(data);
					},
				}).then(result => {
					detach();
					job.output.push(decoder.end());
					this.finish(job, result.exitCode);
					resolve(result);
				}, error => {
					detach();
					this.finish(job, null, error);
					reject(error);
				});
			}),
		};
	}

	async handle(request: ProcessRequest): Promise<ProcessReply> {
		if (this.closed) throw new Error("Workspace is closing");
		let selectedId: string | undefined;
		if (request.op === "list") {
			const tasks = this.list();
			if (request.metrics) await sampleResources(tasks).catch(() => {});
			return { tasks };
		}
		if (request.op === "start") {
			selectedId = await this.start(request.command, "user", request.notify === true);
		} else if (request.op === "clear") {
			for (const [id, job] of this.jobs) if (!live(job)) this.jobs.delete(id);
		} else if (request.op === "background") {
			// A command card can transfer immediately, before the task appears in the list.
			const job = this.jobs.get(request.id);
			if (!job?.release || job.info.state !== "running") throw new Error("No foreground command");
			job.release();
		} else {
			const job = this.require(request.id);
			const { info } = job;
			switch (request.op) {
				case "read":
					return job.output.read(request.cursor, undefined, !live(job));
				case "stop":
					if (info.state !== "running") throw new Error("Task already stopped");
					info.state = "stopping";
					job.cancel?.();
					this.publish(job);
					break;
				case "restart":
					if (live(job)) throw new Error("Stop the task first");
					selectedId = await this.start(info.command, "user");
					break;
				case "notify":
					if (info.state !== "running" || !info.sessionId) throw new Error("No active task session");
					info.notify = request.enabled === true;
					break;
				case "remove":
					if (live(job)) throw new Error("Stop the task first");
					this.jobs.delete(info.id);
					break;
				case "resize":
					if (!Number.isInteger(request.cols) || !Number.isInteger(request.rows) ||
						request.cols < 2 || request.cols > 1000 || request.rows < 1 || request.rows > 500) throw new Error("Invalid terminal size");
					job.pty?.resize(request.cols, request.rows);
					return { ok: true };
				case "input":
					if (!job.pty || info.state !== "running") throw new Error("No interactive terminal");
					if (typeof request.text !== "string" || request.text.length > 65536) throw new Error("Invalid terminal input");
					job.pty.write(request.text);
					return { ok: true };
				default: throw new Error("Invalid task operation");
			}
		}
		return { tasks: this.list(), selectedId };
	}

	readForAgent(id: string) {
		const job = this.require(id);
		return { ...job.info, ...job.output.read(undefined, 12000, !live(job)) };
	}

	dispose() {
		this.closed = true;
		for (const job of this.jobs.values()) {
			if (!live(job)) continue;
			job.info.state = "stopping";
			job.cancel?.();
		}
		this.jobs.clear();
	}
}

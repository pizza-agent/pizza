import { execFile } from "node:child_process";
import { promisify } from "node:util";
import stripAnsi from "strip-ansi";
import type { ProcessInfo, ProcessOutput } from "../../../packages/protocol/process.js";

const SIZE = 256 * 1024;
const PAGE = 64 * 1024;

// Treat output as untrusted. Never pass credentials, arbitrary schemes, hostnames,
// query parameters or fragments from a build log to the operating system.
export function localService(text: string): string | undefined {
	const match = /\b(https?):\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]):(\d{1,5})(?=[/\s?#]|$)/i.exec(text);
	if (!match || Number(match[3]) < 1 || Number(match[3]) > 65535) return;
	const host = match[2] === "0.0.0.0" ? "localhost" : match[2];
	return match[1].toLowerCase() + "://" + host.toLowerCase() + ":" + Number(match[3]);
}

/** Absolute UTF-16 cursor. Trimming the oldest text doesn't invalidate a reader's offset. */
export class OutputTail {
	private data = "";
	private end = 0;
	private last = "";
	url?: string;

	push(text: string) {
		this.end += text.length;
		this.data += text;
		if (this.data.length > SIZE + PAGE) this.data = this.data.slice(-SIZE);
		this.last = (this.last + text).slice(-1024);
		if (!this.url || /https?:\/\//.test(this.last)) {
			this.url = localService(stripAnsi(this.last)) ?? this.url;
		}
	}

	preview() {
		return stripAnsi(this.last).trim().split(/[\r\n]/).pop()?.slice(-150);
	}

	read(cursor?: number, limit = PAGE, done = false): ProcessOutput {
		const start = Math.max(0, this.end - SIZE);
		const wanted = cursor ?? Math.max(0, this.end - limit);
		if (!Number.isSafeInteger(wanted) || wanted < 0 || wanted > this.end) throw new Error("Invalid output cursor");
		const from = Math.max(start, wanted);
		let to = Math.min(this.end, from + limit);
		const base = this.end - this.data.length;
		if (to < this.end && /[\uD800-\uDBFF]/.test(this.data[to - base - 1])) to--;
		return {
			text: this.data.slice(from - base, to - base), cursor: to,
			truncated: from !== (cursor ?? 0), done: done && to === this.end,
		};
	}
}

const exec = promisify(execFile);

// Sample only while the panel is visible. Include children of npm/shell wrappers.
export async function sampleResources(tasks: ProcessInfo[]) {
	if (process.platform === "win32" || !tasks.some(t => t.pid && t.state === "running")) return;
	const { stdout } = await exec("ps", ["-axo", "pid=,ppid=,%cpu=,rss="], {
		timeout: 1800, maxBuffer: 4 * 1024 * 1024, env: { ...process.env, LC_ALL: "C" },
	});
	const roots = new Map(tasks.filter(t => t.pid && t.state === "running").map(t => [t.pid!, t]));
	const rows = stdout.trim().split("\n").map(line => line.trim().split(/\s+/).map(Number));
	const parents = new Map(rows.map(([pid, parent]) => [pid, parent]));
	for (const [pid, , cpu, rss] of rows) {
		let id = pid;
		for (let depth = 0; id && depth < 64; depth++) {
			const task = roots.get(id);
			if (task) {
				task.cpu = (task.cpu ?? 0) + cpu;
				task.rssKB = (task.rssKB ?? 0) + rss;
				break;
			}
			id = parents.get(id) ?? 0;
		}
	}
}

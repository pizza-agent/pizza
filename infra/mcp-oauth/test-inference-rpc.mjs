import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

// Share the real desktop RPC transport between the local and live fixtures.
export function desktopRPC(cwd, { origin, agentDir = cwd, paired } = {}) {
	const child = spawn(process.execPath, [fileURLToPath(new URL("../../dist/src/cli.js", import.meta.url)), "--mode", "rpc", "--main",
		...(origin ? [] : ["--session-dir", join(cwd, "store")])], {
		cwd, env: { HOME: cwd, PATH: process.env.PATH, PIZZA_CODING_AGENT_DIR: agentDir, PIZZA_CODEX_TEST_PROFILE: paired,
			PIZZA_ACCOUNT_URL: origin, PIZZA_SKIP_VERSION_CHECK: "1" },
	});
	const pending = new Map();
	let stderr = "";
	child.stderr.on("data", b => { if (origin) stderr = (stderr + b).slice(-1000); });
	createInterface({ input: child.stdout }).on("line", line => {
		if (!line.startsWith("{")) return;
		const message = JSON.parse(line);
		if (message.type === "response") pending.get(message.id)?.(message);
	});
	const send = cmd => new Promise((resolve, reject) => {
		const id = randomUUID();
		const timer = setTimeout(() => {
			pending.delete(id);
			reject(Error("Timed out: " + cmd.type + " " + stderr));
		}, 30000);
		pending.set(id, result => {
			pending.delete(id);
			clearTimeout(timer);
			if (result.success) resolve(result.data);
			else reject(Error(result.error));
		});
		child.stdin.write(JSON.stringify({ ...cmd, id }) + "\n");
	});
	const close = async () => {
		if (child.exitCode !== null || child.signalCode) return;
		const exit = once(child, "exit");
		child.kill();
		await exit;
	};
	return { send, pool: request => send({ type: "inference_pool", request }), close };
}

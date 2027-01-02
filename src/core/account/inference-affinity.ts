import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Context } from "@earendil-works/pi-ai/compat";
import type { NativeRoute } from "../../../packages/protocol/inference.js";
import { opaqueId, validRoute } from "../../../packages/protocol/inference-wire.js";

export interface Affinity {
	model: string;
	route: NativeRoute;
	id: string;
	history: Context["messages"];
}

const lifetime = 24 * 60 * 60 * 1000;
const capacity = 24;
const maxSize = 2 * 1024 * 1024;

// The EventStore intentionally has neither vendor signatures nor upstream call IDs.
// Keep only the last complete native transcript per chat, sealed to this login.
// No DB, prompt, path or local chat identifier is sent to the pool for affinity.
export class AffinityBook {
	private readonly dir: string;
	private readonly key: Buffer;
	private readonly memory = new Map<string, { value: Affinity; at: number }>();

	constructor(dir: string, token: string) {
		this.dir = join(dir, "inference-cache");
		this.key = createHmac("sha256", token).update("pizza/native-history/v1").digest();
	}

	private path(chat: string) {
		return join(this.dir, createHmac("sha256", this.key).update(chat).digest("hex") + ".bin");
	}

	private remember(chat: string, value: Affinity, at: number) {
		this.memory.delete(chat);
		if (this.memory.size >= capacity) this.memory.delete(this.memory.keys().next().value!);
		this.memory.set(chat, { value, at });
	}

	read(chat: string) {
		const cached = this.memory.get(chat);
		if (cached && Date.now() - cached.at < lifetime) return cached.value;
		this.memory.delete(chat);
		const path = this.path(chat);
		try {
			const info = statSync(path);
			if (info.size > maxSize || info.mtimeMs < Date.now() - lifetime) return;
			const bytes = readFileSync(path);
			const decipher = createDecipheriv("aes-256-gcm", this.key, bytes.subarray(0, 12));
			decipher.setAAD(Buffer.from(chat));
			decipher.setAuthTag(bytes.subarray(12, 28));
			const data = Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]);
			const { at, value } = JSON.parse(data.toString()) as { at: number; value: Affinity };
			if (!Number.isSafeInteger(at) || Date.now() - at >= lifetime || !validRoute(value.route) ||
				!opaqueId(value.id) || !Array.isArray(value.history)) return;
			this.remember(chat, value, at);
			return value;
		} catch { return; }
	}

	save(chat: string, value: Affinity) {
		const at = Date.now();
		this.remember(chat, value, at);
		const path = this.path(chat);
		const nonce = randomBytes(12);
		const tmp = path + "." + nonce.toString("hex") + ".tmp";
		try {
			mkdirSync(this.dir, { recursive: true, mode: 0o700 });
			const cipher = createCipheriv("aes-256-gcm", this.key, nonce);
			cipher.setAAD(Buffer.from(chat));
			const data = Buffer.concat([cipher.update(JSON.stringify({ at, value })), cipher.final()]);
			if (data.length + 28 > maxSize) { rmSync(path, { force: true }); return; }
			writeFileSync(tmp, Buffer.concat([nonce, cipher.getAuthTag(), data]), { mode: 0o600, flag: "wx" });
			renameSync(tmp, path);
			const files = readdirSync(this.dir).filter(f => /^[a-f0-9]{64}\.bin$/.test(f))
				.map(f => join(this.dir, f)).map(file => ({ file, time: statSync(file).mtimeMs }))
				.sort((a, b) => b.time - a.time);
			files.forEach(({ file, time }, i) => {
				if (i >= capacity || time < at - lifetime) rmSync(file, { force: true });
			});
		} catch {
			try { rmSync(tmp, { force: true }); } catch { /* Best effort cache. */ }
		}
	}

	forget(chat: string) {
		this.memory.delete(chat);
		try { rmSync(this.path(chat), { force: true }); } catch { /* Read-only home. */ }
	}
}

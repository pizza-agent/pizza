import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	credentialFromCodexCliAuth,
	readCodexCliCredential,
	writeBackCodexCliAuth,
	type CodexCliAuthFile,
} from "../src/core/openai-codex/credentials.js";

function makeJwt(payload: Record<string, unknown>): string {
	const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
	const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
	return `${header}.${body}.fakesig`;
}

const ACCOUNT_ID = "acct-123";
function validAuthFile(expiresInSec = 3600): CodexCliAuthFile {
	const exp = Math.floor(Date.now() / 1000) + expiresInSec;
	return {
		auth_mode: "chatgpt",
		OPENAI_API_KEY: null,
		tokens: {
			id_token: "id",
			access_token: makeJwt({
				exp,
				"https://api.openai.com/auth": { chatgpt_account_id: ACCOUNT_ID },
			}),
			refresh_token: "rt-abc",
			account_id: ACCOUNT_ID,
		},
		last_refresh: "2025-01-01T00:00:00Z",
	};
}

describe("codex-cli credentials", () => {
	let dir: string;
	let path: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "codex-auth-"));
		path = join(dir, "auth.json");
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	it("converts a valid auth.json into a credential", () => {
		const auth = validAuthFile();
		const cred = credentialFromCodexCliAuth(auth)!;
		expect(cred.type).toBe("oauth");
		expect(cred.refresh).toBe("rt-abc");
		expect(cred.accountId).toBe(ACCOUNT_ID);
		expect(cred.codexCliImport).toBe(true);
		expect(cred.expires).toBeGreaterThan(Date.now());
	});

	it("round-trips through the file", () => {
		writeFileSync(path, JSON.stringify(validAuthFile()));
		const cred = readCodexCliCredential(path)!;
		expect(cred.accountId).toBe(ACCOUNT_ID);
	});

	it("returns undefined for missing/garbage files", () => {
		expect(readCodexCliCredential(path)).toBeUndefined();
		writeFileSync(path, "not json");
		expect(readCodexCliCredential(path)).toBeUndefined();
		writeFileSync(path, JSON.stringify({ tokens: {} }));
		expect(readCodexCliCredential(path)).toBeUndefined();
	});

	it("write-back preserves other fields and rotates tokens", () => {
		writeFileSync(path, JSON.stringify(validAuthFile()));
		const ok = writeBackCodexCliAuth({ access: makeJwt({ exp: 1 }), refresh: "rt-new", accountId: ACCOUNT_ID }, path);
		expect(ok).toBe(true);
		const after = JSON.parse(readFileSync(path, "utf8")) as CodexCliAuthFile;
		expect(after.tokens?.refresh_token).toBe("rt-new");
		expect(after.tokens?.account_id).toBe(ACCOUNT_ID);
		expect(after.auth_mode).toBe("chatgpt");
		expect(typeof after.last_refresh).toBe("string");
	});

	it("write-back is a no-op when the file is missing", () => {
		expect(writeBackCodexCliAuth({ access: "a", refresh: "r" }, path)).toBe(false);
		expect(existsSync(path)).toBe(false);
	});
});

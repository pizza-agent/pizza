/**
 * Reuse of the Codex CLI's own login (`~/.codex/auth.json`) for the
 * openai-codex provider.
 *
 * pi-ai's Codex OAuth flow uses the Codex CLI's public client id, so tokens
 * are interchangeable — but OpenAI rotates refresh tokens, meaning a copied
 * credential goes stale the moment either side refreshes. To keep both sides
 * working we treat `~/.codex/auth.json` as the upstream source of truth:
 *
 * - login: import the CLI credential directly (no browser, no port 1455)
 * - refresh: before refreshing ourselves, re-read the CLI file and adopt a
 *   newer token if the Codex CLI refreshed in the meantime; when we do
 *   refresh ourselves, write the rotated tokens back to the CLI file so the
 *   Codex CLI does not die with invalid_grant either.
 */

import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** Shape of `~/.codex/auth.json` (only the fields we care about). */
export interface CodexCliAuthFile {
	auth_mode?: string;
	OPENAI_API_KEY?: string | null;
	tokens?: {
		id_token?: string;
		access_token?: string;
		refresh_token?: string;
		account_id?: string;
	};
	last_refresh?: string;
}

export function codexCliAuthPath(): string {
	return join(homedir(), ".codex", "auth.json");
}

export function readCodexCliAuth(path: string = codexCliAuthPath()): CodexCliAuthFile | undefined {
	try {
		if (!existsSync(path)) return undefined;
		const parsed = JSON.parse(readFileSync(path, "utf8")) as CodexCliAuthFile;
		if (!parsed || typeof parsed !== "object") return undefined;
		return parsed;
	} catch {
		return undefined;
	}
}

function decodeJwtPayload(token: string): Record<string, unknown> | undefined {
	try {
		const parts = token.split(".");
		if (parts.length !== 3) return undefined;
		const payload = parts[1] ?? "";
		return JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Record<string, unknown>;
	} catch {
		return undefined;
	}
}

/** Pizza credential shape for openai-codex (matches pi-ai's OAuthCredential). */
export interface CodexCliCredential {
	type: "oauth";
	access: string;
	refresh: string;
	expires: number;
	accountId: string;
	/** Marks the credential as imported from the Codex CLI (provenance). */
	codexCliImport: true;
	[key: string]: unknown;
}

/**
 * Convert a Codex CLI auth file into a pizza OAuth credential, or undefined
 * when the file is missing/incomplete or the access token is not a decodable
 * JWT. `expires` comes from the JWT `exp` claim (Codex CLI stores no expiry).
 */
export function credentialFromCodexCliAuth(auth: CodexCliAuthFile): CodexCliCredential | undefined {
	const tokens = auth.tokens;
	if (!tokens?.access_token || !tokens.refresh_token) return undefined;
	const payload = decodeJwtPayload(tokens.access_token);
	if (!payload) return undefined;
	const exp = typeof payload.exp === "number" ? payload.exp : undefined;
	if (!exp) return undefined;
	const claims = payload["https://api.openai.com/auth"] as { chatgpt_account_id?: unknown } | undefined;
	const accountId =
		tokens.account_id ?? (typeof claims?.chatgpt_account_id === "string" ? claims.chatgpt_account_id : undefined);
	if (!accountId) return undefined;
	return {
		type: "oauth",
		access: tokens.access_token,
		refresh: tokens.refresh_token,
		expires: exp * 1000,
		accountId,
		codexCliImport: true,
	};
}

/** Read the Codex CLI auth file and convert it to a credential in one step. */
export function readCodexCliCredential(path?: string): CodexCliCredential | undefined {
	const auth = readCodexCliAuth(path);
	return auth ? credentialFromCodexCliAuth(auth) : undefined;
}

/**
 * Merge rotated tokens back into `~/.codex/auth.json`, preserving every other
 * field. Best-effort: failures are swallowed (a read-only home dir must not
 * break our own token refresh).
 */
export function writeBackCodexCliAuth(
	credential: { access: string; refresh: string; accountId?: string },
	path: string = codexCliAuthPath(),
): boolean {
	try {
		const existing = readCodexCliAuth(path);
		if (!existing?.tokens) return false;
		const next: CodexCliAuthFile = {
			...existing,
			tokens: {
				...existing.tokens,
				access_token: credential.access,
				refresh_token: credential.refresh,
				account_id: credential.accountId ?? existing.tokens.account_id,
			},
			last_refresh: new Date().toISOString(),
		};
		const tmp = `${path}.pizza-tmp`;
		writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
		renameSync(tmp, path);
		return true;
	} catch {
		return false;
	}
}

/** Shape of `~/.codex/models_cache.json` — the server-published list of
 * models the account can actually use (Codex CLI caches it locally). */
export interface CodexCliModelsCache {
	fetched_at?: string;
	models?: Array<{ slug?: string; id?: string }>;
}

export function codexCliModelsCachePath(): string {
	return join(homedir(), ".codex", "models_cache.json");
}

/**
 * Slugs of the models the ChatGPT account can use, or undefined when the
 * cache is missing/unreadable (callers treat that as "no information —
 * don't filter"). Entries can be objects ({slug}) or plain strings.
 */
export function readCodexCliAvailableModelIds(
	path: string = codexCliModelsCachePath(),
): string[] | undefined {
	try {
		if (!existsSync(path)) return undefined;
		const parsed = JSON.parse(readFileSync(path, "utf8")) as CodexCliModelsCache;
		if (!Array.isArray(parsed?.models) || parsed.models.length === 0) return undefined;
		const ids = parsed.models
			.map((m) => (typeof m === "string" ? m : m?.slug ?? m?.id))
			.filter((id): id is string => typeof id === "string" && id.length > 0);
		return ids.length > 0 ? ids : undefined;
	} catch {
		return undefined;
	}
}

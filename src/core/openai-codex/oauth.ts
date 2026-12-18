/**
 * openai-codex OAuth override: prefer the Codex CLI's existing login.
 *
 * Wraps pi-ai's interactive flow so that `pizza auth login --provider
 * openai-codex` (and the GUI/TUI login) imports `~/.codex/auth.json` when
 * present instead of opening a browser, while keeping the original
 * browser/device-code flow as fallback. Refresh treats the CLI auth file as
 * upstream truth and writes rotated tokens back so the Codex CLI keeps
 * working (OpenAI rotates refresh tokens; without the write-back one of the
 * two clients eventually dies with invalid_grant).
 *
 * The wrapped flow is the built-in one captured at registration time —
 * pi-ai does not export its flow modules through the package "exports" map,
 * so the override must be installed via `installCodexCliReuse()` rather than
 * constructed standalone.
 */

import type { OAuthAuth, OAuthCredential } from "@earendil-works/pi-ai/compat";
import {
	readCodexCliAuth,
	readCodexCliAvailableModelIds,
	readCodexCliCredential,
	writeBackCodexCliAuth,
} from "./credentials.js";

/** Extra safety margin: adopt the CLI token only if it still has this much life left. */
const CLI_TOKEN_MIN_REMAINING_MS = 60 * 1000;

interface CodexCliCredentialShape extends OAuthCredential {
	codexCliImport?: boolean;
}

/**
 * Stamp the account's usable model ids (from ~/.codex/models_cache.json,
 * which the Codex CLI fetches from the server) onto the credential. The
 * model registry filters its catalog by `availableModelIds`, which both
 * hides models the account cannot use and steers default-model selection
 * away from pi-ai catalog entries the server would reject.
 */
function withAvailableModelIds<T extends OAuthCredential>(credential: T): T {
	const ids = readCodexCliAvailableModelIds();
	if (!ids) return credential;
	return { ...credential, availableModelIds: ids };
}

/**
 * If the Codex CLI holds a fresher token than the one we stored (because the
 * CLI refreshed after we imported), adopt it — its refresh token is the
 * currently valid one, ours may already be rotated away.
 */
function fresherCliCredential(stored: CodexCliCredentialShape): CodexCliCredentialShape | undefined {
	const cli = readCodexCliCredential();
	if (!cli) return undefined;
	if (cli.access === stored.access) return undefined;
	if (cli.expires <= Date.now() + CLI_TOKEN_MIN_REMAINING_MS) return undefined;
	// Adopt when it is newer than what we hold, or when ours is already
	// expired (any live token beats a dead one, even a slightly older token).
	if (cli.expires >= stored.expires || stored.expires <= Date.now()) {
		return cli;
	}
	return undefined;
}

export function wrapCodexOAuthWithCliReuse(inner: OAuthAuth): OAuthAuth {
	return {
		name: inner.name,
		isSubscription: inner.isSubscription,
		loginLabel: inner.loginLabel,

		async login(interaction, options) {
			const cliCredential = readCodexCliCredential();
			if (cliCredential) {
				const valid = cliCredential.expires > Date.now();
				interaction.notify({
					type: "info",
					message: valid
						? "Found an existing Codex CLI login (~/.codex/auth.json) — reusing it, no browser login needed."
						: "Found a Codex CLI login (~/.codex/auth.json); its token is expired but will refresh automatically — reusing it.",
				});
				return withAvailableModelIds(cliCredential);
			}
			interaction.notify({
				type: "info",
				message: "No Codex CLI login found (~/.codex/auth.json) — falling back to interactive login.",
			});
			return inner.login(interaction, options);
		},

		async refresh(credential, signal) {
			const stored = credential as CodexCliCredentialShape;

			// 1. Adopt a fresher token the Codex CLI may have refreshed on its own.
			const adopted = fresherCliCredential(stored);
			if (adopted) return withAvailableModelIds(adopted);

			// 2. Refresh through pi-ai's flow, then write the rotated tokens
			//    back to the CLI file so both clients keep a valid refresh token.
			const refreshed = await inner.refresh(credential, signal);
			if (stored.codexCliImport || readCodexCliAuth()?.tokens?.refresh_token === stored.refresh) {
				writeBackCodexCliAuth({
					access: refreshed.access,
					refresh: refreshed.refresh,
					accountId: (refreshed as { accountId?: string }).accountId,
				});
			}
			return withAvailableModelIds(refreshed);
		},

		toAuth: (credential) => inner.toAuth(credential),
	};
}

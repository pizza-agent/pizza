import { PIZZA_OAUTH_LOGO } from "../../builtin-extensions/mcp/oauth-logo.js";
import { createHash, randomBytes } from "node:crypto";
import { OAuthCallbackServer } from "../mcp/oauth/callback.js";

export class AccountError extends Error {}

export interface ClerkProof {
	code: string;
	redirectUri: string;
	verifier: string;
}

// Keep the loopback page self-contained. Never echo callback parameters,
// account details, or provider errors into the browser.
function authorizationPage(ok: boolean, deleting: boolean, language = ""): string {
	const zh = /^zh\b/i.test(language);
	const title = !ok ? (zh ? "授权未完成" : "Authorization incomplete")
		: deleting ? (zh ? "Pizza 账号已注销" : "Pizza account deleted")
		: (zh ? "已登录 Pizza" : "Signed in to Pizza");
	const message = !ok ? (zh ? "请回到 Pizza 桌面端查看提示，再发起一次授权。" : "Check the message in the Pizza desktop app, then try again.")
		: deleting ? (zh ? "已删除云端个人资料和用量记录。你可以关闭此标签页。" : "Your cloud profile and usage history have been deleted. You can close this tab.")
		: (zh ? "现在可以关闭此标签页，回到桌面端查看「账号与用量」。" : "Close this tab and open Account & usage in the Pizza desktop app.");
	return `<!doctype html>
<html lang="${zh ? "zh-CN" : "en"}"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>${title}</title>
<link rel="icon" href="${PIZZA_OAUTH_LOGO}">
<style>
	:root{color-scheme:light dark;--bg:#f8f7f4;--ink:#24231f;--muted:#66635d;--status:${ok ? "#247345" : "#b94324"}}
	@media(prefers-color-scheme:dark){:root{--bg:#1d1d1b;--ink:#f4f0e8;--muted:#b5b2aa;--status:${ok ? "#377856" : "#b94324"}}}
	body{margin:0;display:grid;min-height:100vh;min-height:100dvh;place-items:center;text-align:center;font:16px/1.8 system-ui,sans-serif;background:var(--bg);color:var(--ink)}
	main{padding:32px 24px 10vh;max-width:24rem}
	figure{width:88px;position:relative;margin:auto}
	img{display:block;border-radius:22px;box-shadow:0 8px 24px #50301012}
	svg{position:absolute;right:-7px;bottom:-5px;border-radius:50%;padding:6px;border:4px solid var(--bg);color:white;background:var(--status)}
	h1{font-size:clamp(1.55rem,5vw,2rem);line-height:1.3;letter-spacing:-.03em;margin:28px 0 12px}
	p{margin:0;color:var(--muted);text-wrap:balance}
</style></head><body><main>
<figure aria-hidden="true"><img src="${PIZZA_OAUTH_LOGO}" alt="" width="88" height="88">
<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
	<path d="${ok ? "M5 12l4 4L19 6" : "M12 5v9m0 5h.01"}"/>
</svg></figure>
<h1>${title}</h1><p>${message}</p>
</main></body></html>`;
}

// Only the authorization URL leaves the local sidecar. The verifier, callback
// and subsequent exchange stay here even if the active project uses SSH.
export async function startAuthorization(issuer: string, clientId: string, deleteToken?: string) {
	if (!/^https:\/\/[a-z0-9.-]+$/.test(issuer) || !/^[a-zA-Z0-9_-]+$/.test(clientId)) {
		throw new AccountError("unconfigured");
	}
	const server = await OAuthCallbackServer.listen({
		deferSuccess: true,
		renderPage: (page, language) => authorizationPage(page.ok, !!deleteToken, language),
	});
	const verifier = randomBytes(32).toString("base64url");
	const state = randomBytes(32).toString("base64url");
	const url = new URL("/oauth/authorize", issuer);
	url.search = new URLSearchParams({
		response_type: "code", client_id: clientId, scope: "openid profile",
		redirect_uri: server.redirectUrl, state, code_challenge_method: "S256",
		code_challenge: createHash("sha256").update(verifier).digest("base64url"),
	}).toString();
	const authorization = { id: crypto.randomUUID(), url: url.href };
	let proof: ClerkProof | undefined;
	let error: AccountError | undefined;
	let closed = false;
	function close(success = false) {
		if (closed) return;
		closed = true;
		clearTimeout(timeout);
		proof = undefined;
		if (success) server.complete({ ok: true });
		void server.close().catch(() => {});
	}
	const timeout = setTimeout(() => {
		error = new AccountError("timeout");
		close();
	}, 5 * 60_000);
	void server.waitForCallback(state, "/callback", { expected: issuer, required: false }).then(({ code }) => {
		if (!closed) proof = { code, verifier, redirectUri: server.redirectUrl };
	}, () => {
		if (!closed) error = new AccountError("authorization");
		close();
	});
	return {
		authorization, deleteToken, close,
		ready() {
			if (error) throw error;
			return !!proof;
		},
		take() {
			if (error) throw error;
			if (!proof) throw new AccountError("authorization");
			clearTimeout(timeout);
			return proof;
		},
	};
}

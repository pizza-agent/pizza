import { createHash } from "node:crypto";

// Each sign-in has its own object. Neither an account ID nor the state visible
// in the browser can be used to read a result. The PKCE verifier stays separate.
function mailbox(env, state) {
	const ns = env.PIZZA_ACCOUNTS;
	return ns.get(ns.idFromName("ios-return:" + state));
}

const headers = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
const reply = (body, status = 200) => Response.json(body, { status, headers });

export function waitForIOSCallback(env, key) {
	if (typeof key !== "string" || !/^[\w-]{43}$/.test(key)) return reply({ error: "invalid" }, 400);
	const state = "i1-" + createHash("sha256").update(key).digest("base64url");
	return mailbox(env, state).fetch("https://ios.internal/wait");
}

export async function deliverIOSCallback(env, request, state, redirect) {
	const ip = request.headers.get("CF-Connecting-IP") ?? "local";
	const target = redirect.headers.get("Location");
	try {
		if (!(await env.ACCOUNT_RATE_LIMITER.limit({ key: "ios-return:" + ip })).success) return redirect;
		const delivered = await mailbox(env, state).fetch("https://ios.internal/return", {
			method: "POST", body: target, signal: AbortSignal.timeout(3000),
		});
		if (!delivered.ok) return redirect;
	} catch {
		// Preserve the original ASWebAuthenticationSession path if the relay is down.
		return redirect;
	}

	// End the HTTPS navigation here. No scripts, remote assets, cookies, or
	// automatic cross-scheme redirect. The only link is the validated, fixed
	// callback produced by iosCallback, for a phone whose long poll was interrupted.
	const zh = /^zh\b/i.test(request.headers.get("Accept-Language") ?? "");
	const title = zh ? "正在返回 Pizza…" : "Returning to Pizza…";
	const hint = zh ? "如果没有自动返回，请点下方按钮。" : "If Pizza doesn’t reopen automatically, tap below.";
	const link = zh ? "返回 Pizza" : "Return to Pizza";
	const html = `<!doctype html><html lang="${zh ? "zh-Hans" : "en"}"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Pizza</title>
<style>:root{color-scheme:light dark}body{font:16px system-ui;text-align:center;margin:22vh 20px 0}h1{font-size:25px}p{opacity:.74}a{display:inline-block;margin-top:14px;padding:14px 32px;border-radius:28px;background:#c43f14;color:#fff;font-weight:600;text-decoration:none}</style>
<h1>${title}</h1><p>${hint}</p><a rel="noreferrer" href="${target.replaceAll("&", "&amp;")}">${link}</a></html>`;
	return new Response(html, { headers: {
		...headers, "Content-Type": "text/html; charset=utf-8", "Referrer-Policy": "no-referrer",
		"X-Robots-Tag": "noindex, nofollow", "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
	} });
}

// A volatile, single-reader rendezvous. Never put codes in SQLite, logs or
// account profiles. If this object is evicted, the browser link still works.
export class IOSHandoff {
	async fetch(request) {
		if (request.method === "POST") {
			const callback = await request.text();
			if (this.delivered) return reply({}, 409);
			this.delivered = true;
			if (this.wake) this.wake(callback);
			else {
				this.callback = callback;
				this.expires = Date.now() + 30000;
				setTimeout(() => { this.callback = null; }, 30000);
			}
			return reply({ ok: true });
		}
		if (this.callback && this.expires > Date.now()) {
			const callback = this.callback;
			this.callback = null;
			return reply({ callback });
		}
		if (this.wake || this.delivered) return reply({});
		const callback = await new Promise(resolve => {
			const timer = setTimeout(() => this.wake?.(null), 8000);
			this.wake = value => {
				clearTimeout(timer);
				this.wake = null;
				resolve(value);
			};
		});
		return reply(callback ? { callback } : {});
	}
}

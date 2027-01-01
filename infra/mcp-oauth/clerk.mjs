// This instance is dedicated to Pizza accounts. It is unrelated to the
// Workspace connector and never requests its permissions or refresh tokens.
export const iosRedirect = "https://pizza.hertzbeat.com/api/account/ios/callback";
export const iosHandoffState = /^i1-[\w-]{43}$/;

export function clerkConfig(env, ios = false) {
	const issuer = env?.CLERK_FRONTEND_API_URL;
	const clientId = ios ? env?.CLERK_IOS_OAUTH_CLIENT_ID : env?.CLERK_OAUTH_CLIENT_ID;
	if (!env?.CLERK_SECRET_KEY || typeof issuer !== "string" || !/^https:\/\/[a-z0-9.-]+$/.test(issuer)
		|| typeof clientId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(clientId)) return null;
	return ios ? { issuer, clientId, redirectUri: iosRedirect } : { issuer, clientId };
}

// The system authentication session intercepts this one fixed scheme. Do not
// send cookies, tokens, error descriptions or caller-selected destinations.
export function iosCallback(url, issuer) {
	const params = url.searchParams;
	const headers = { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Robots-Tag": "noindex" };
	const state = params.get("state");
	const code = params.get("code");
	const error = params.get("error");
	if (!state || !(iosHandoffState.test(state) || /^[\w-]{43}$/.test(state))
		|| ["state", "iss", "code", "error"].some(name => params.getAll(name).length > 1)
		|| (params.has("iss") && params.get("iss") !== issuer)
		|| params.has("code") === params.has("error")
		|| (params.has("code") ? !code || code.length > 4096 : !error)) {
		return new Response("This sign-in link is invalid. Close this window and sign in again in Pizza.\n登录链接无效，请关闭窗口后在 Pizza 重新登录。",
			{ status: 400, headers });
	}
	const target = new URL("ai.pizza.ios://oauth/callback");
	target.searchParams.set("state", state);
	if (code) target.searchParams.set("code", code);
	else target.searchParams.set("error", error === "access_denied" ? error : "authorization");
	return new Response(null, { status: 302, headers: { ...headers, Location: target.href } });
}

function clerkFetch(url, init) {
	return fetch(url, { ...init, redirect: "manual", signal: AbortSignal.timeout(5000) });
}

export function clerkUser(env, subject, method) {
	return clerkFetch(`https://api.clerk.com/v1/users/${encodeURIComponent(subject)}`, {
		method, headers: { Authorization: `Bearer ${env.CLERK_SECRET_KEY}` },
	});
}

// Only take the photo from Clerk's authenticated responses, never the client.
// Prefer the Pizza profile, then a verified social account if Clerk generated initials.
function profilePhoto(user, social, picture) {
	const profile = user.has_image === false ? [] : [user.image_url, picture];
	for (const value of [...profile, social.image_url, social.avatar_url]) {
		if (typeof value !== "string" || value.length > 2048 || !URL.canParse(value)) continue;
		const url = new URL(value);
		if (url.protocol !== "https:" || url.username || url.password || url.port) continue;
		if (["img.clerk.com", "avatars.githubusercontent.com", "lh3.googleusercontent.com"].includes(url.hostname)) {
			return url.href;
		}
	}
}

// The Worker redeems the one-time code itself against its own client, always
// with PKCE. Never accept a caller-supplied user id, email or provider name.
export async function identify(env, { code, verifier, redirectUri }) {
	const ios = redirectUri === iosRedirect;
	const config = clerkConfig(env, ios);
	if (typeof code !== "string" || !code || code.length > 4096
		|| typeof verifier !== "string" || !/^[\w-]{43}$/.test(verifier)
		|| !config || typeof redirectUri !== "string" || (!ios && !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/callback$/.test(redirectUri))
		|| !URL.canParse(redirectUri)) return null;
	const { issuer, clientId } = config;
	const token = await clerkFetch(`${issuer}/oauth/token`, {
		method: "POST",
		headers: { "Content-Type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams({
			client_id: clientId, grant_type: "authorization_code", code,
			code_verifier: verifier, redirect_uri: redirectUri,
		}).toString(),
	});
	if (token.status === 400 || token.status === 401) return null;
	if (!token.ok) throw new Error("Clerk token exchange failed");
	const { access_token } = await token.json();
	if (!access_token) return null;
	const info = await clerkFetch(`${issuer}/oauth/userinfo`, {
		headers: { Authorization: `Bearer ${access_token}` },
	});
	if (!info.ok) throw new Error("Clerk userinfo failed");
	const { sub, user_id, picture } = await info.json();
	if (typeof sub !== "string" || !/^user_[a-zA-Z0-9_-]{1,128}$/.test(sub) || (user_id && user_id !== sub)) return null;
	const result = await clerkUser(env, sub, "GET");
	if (result.status === 404) return null;
	if (!result.ok) throw new Error("Clerk user lookup failed");
	const user = await result.json();
	if (user.id !== sub || user.banned || user.locked || user.password_enabled) return null;
	const providers = new Set(["oauth_apple", "oauth_google", "oauth_github"]);
	const accounts = user.external_accounts ?? [];
	if (!accounts.length || !accounts.every(a => providers.has(a.provider))) return null;
	const social = accounts.find(a => a.verification?.status === "verified");
	if (!social) return null;
	const fullName = [user.first_name, user.last_name].filter(Boolean).join(" ");
	const name = (fullName || social.username || "Pizza").replace(/[\x00-\x1f\x7f]/g, "").trim().slice(0, 48);
	return { subject: sub, displayName: name || "Pizza", avatarUrl: profilePhoto(user, social, picture) };
}

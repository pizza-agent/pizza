// Keep Clerk's runtime permissions off the marketing pages. The browser keeps
// its authorization URL, while the asset binding only sees a static document.
const clerk = "https://clerk.pizza.hertzbeat.com";
const protect = "https://*.protect.clerk.com";
const challenge = "https://challenges.cloudflare.com";
const policy = [
	"default-src 'self'",
	"base-uri 'none'",
	"object-src 'none'",
	"frame-ancestors 'none'",
	`script-src 'self' ${clerk} ${challenge} ${protect}`,
	`connect-src 'self' ${clerk} ${protect}:*`,
	`frame-src 'self' ${challenge} ${protect}`,
	"worker-src 'self' blob:",
	"style-src 'self' 'unsafe-inline'",
	"img-src 'self' data: blob: https://img.clerk.com https://avatars.githubusercontent.com https://lh3.googleusercontent.com",
	// Clerk submits consent to the Frontend API, then redirects to Pizza's loopback listener.
	`form-action 'self' ${clerk} http://127.0.0.1:*/callback`,
].join("; ");

export async function portalResponse(request, assets) {
	const url = new URL(request.url);
	if (!/^\/account(?:\/?|\/(?:sign-in|sign-up|user)(?:\/.*)?|\/oauth-consent\/?)$/.test(url.pathname)) {
		return new Response(null, { status: 404 });
	}
	const shell = await assets.fetch(new Request(new URL("/account/", url), { method: request.method }));
	const headers = new Headers(shell.headers);
	headers.set("Content-Security-Policy", policy);
	headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
	headers.set("X-Frame-Options", "DENY");
	headers.set("Cache-Control", "private, no-store");
	headers.set("X-Robots-Tag", "noindex, nofollow");
	return new Response(shell.body, { status: shell.status, headers });
}

// Match the signed-out Clerk flow. Return to Pizza's consent screen, never
// directly to a callback or a redirect_url supplied in the query string.
export function consentSignInUrl({ origin, search }) {
	const query = new URLSearchParams(search);
	const consent = new URL('/account/oauth-consent', origin);
	for (const name of ['client_id', 'code_challenge', 'code_challenge_method', 'redirect_uri', 'response_type', 'scope', 'state']) {
		const values = query.getAll(name);
		if (values.length !== 1 || !values[0]) return null;
		consent.searchParams.set(name, values[0]);
	}
	const login = new URL('/account/sign-in', origin);
	login.searchParams.set('redirect_url', consent.href);
	return login.href;
}

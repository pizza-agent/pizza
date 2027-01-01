import { describe, expect, it } from "vitest";
import { consentSignInUrl } from "../infra/website/src/account/consent.js";

const origin = "https://pizza.hertzbeat.com";
const request = {
	client_id: "pizza",
	code_challenge: "c".repeat(43),
	code_challenge_method: "S256",
	redirect_uri: "http://127.0.0.1:50931/callback",
	response_type: "code",
	scope: "openid profile",
	state: "a-_".repeat(14) + "b",
};

describe("switching accounts during Pizza consent", () => {
	it.each([
		request,
		{ ...request, client_id: "pizza-ios", redirect_uri: origin + "/api/account/ios/callback" },
	])("returns to the same $client_id consent request without forwarding other URL parameters", (params) => {
		const search = new URLSearchParams({
			...params, redirect_url: "https://other.example", code: "unrelated", __clerk_ticket: "unrelated",
		}).toString();
		const signIn = new URL(consentSignInUrl({ origin, search })!);
		expect(signIn.origin + signIn.pathname).toBe(origin + "/account/sign-in");
		expect([...signIn.searchParams.keys()]).toEqual(["redirect_url"]);
		const consent = new URL(signIn.searchParams.get("redirect_url")!);
		expect(consent.origin + consent.pathname).toBe(origin + "/account/oauth-consent");
		expect(Object.fromEntries(consent.searchParams)).toEqual(params);
	});

	it.each(Object.keys(request))("rejects missing or ambiguous %s before signing out", name => {
		const query = new URLSearchParams(request);
		query.append(name, "duplicate");
		expect(consentSignInUrl({ origin, search: query.toString() })).toBeNull();
		query.delete(name);
		expect(consentSignInUrl({ origin, search: query.toString() })).toBeNull();
	});
});

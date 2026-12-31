import { portalResponse } from "./portal.mjs";
import { accountResponse } from "./account.mjs";
import { metadataResponse } from "./metadata.mjs";
import { googleBrokerResponse } from "./google-broker.mjs";
import { mediaResponse } from "./media.mjs";
export { GoogleOAuthSession } from "./google-broker.mjs";

export default {
	fetch(request, env) {
		const path = new URL(request.url).pathname;
		if (path === "/api/account" || path.startsWith("/api/account/")) return accountResponse(request, env);
		if (path.startsWith("/oauth/google/")) return googleBrokerResponse(request, env);
		// Reserve every OAuth path before website assets, including unknown paths.
		if (path === "/oauth" || path.startsWith("/oauth/")) return metadataResponse(request);
		if (path === "/media/demos" || path.startsWith("/media/demos/")) return mediaResponse(request, env);
		if (env?.ASSETS) {
			if (!["GET", "HEAD"].includes(request.method)) return new Response(null, { status: 405, headers: { Allow: "GET, HEAD" } });
			if (path === "/account" || path.startsWith("/account/")) return portalResponse(request, env.ASSETS);
			return env.ASSETS.fetch(request);
		}
		return metadataResponse(request);
	},
};

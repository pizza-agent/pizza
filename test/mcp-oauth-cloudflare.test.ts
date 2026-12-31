import { describe, expect, it, vi } from "vitest";
import worker from "../infra/mcp-oauth/worker.mjs";
import { createNativeClientMetadata, oauthCallbackId } from "../src/core/mcp/oauth/client-metadata.js";

const base = "https://pizza.hertzbeat.com/oauth/client.json";

describe("Cloudflare OAuth metadata Worker", () => {
	it.each([undefined, oauthCallbackId("https://mcp.notion.com/mcp")])("publishes a canonical client identity with its allowed callbacks: %s", async (id) => {
		const document = createNativeClientMetadata(base, id);
		const response = worker.fetch(new Request(document.client_id));
		expect(response.status).toBe(200);
		expect(response.headers.get("content-type")).toBe("application/json; charset=utf-8");
		expect(response.headers.get("cache-control")).toBe("public, max-age=3600");
		expect(await response.json()).toEqual(document);
	});

	it("returns headers without a response body for HEAD requests", async () => {
		const response = worker.fetch(new Request(base, { method: "HEAD" }));
		expect(response.status).toBe(200);
		expect(response.headers.get("content-type")).toContain("application/json");
		expect(await response.text()).toBe("");
	});

	it.each(["/", "/callback", "/oauth/wrong/client.json", "/oauth/client.json?token=unexpected", "/other/abcdefghijkl/client.json"])("does not serve user input or unrelated paths: %s", (path) => {
		expect(worker.fetch(new Request(new URL(path, base))).status).toBe(404);
	});

	it.each(["POST", "PUT", "DELETE"])("rejects %s rather than accepting account data", async (method) => {
		const response = worker.fetch(new Request(base, { method }));
		expect(response.status).toBe(405);
		expect(response.headers.get("allow")).toBe("GET, HEAD");
		expect(await response.text()).toBe("");
	});

	it("does not construct the client ID from an untrusted request host", async () => {
		const response = worker.fetch(new Request("https://other.example/oauth/client.json"));
		expect(await response.json()).toEqual(createNativeClientMetadata(base));
	});
	it.each(["/", "/zh/", "/media/pizza-studio.webp"])("serves website assets for %s", async path => {
		const fetch = vi.fn(async () => new Response("website asset", { headers: { "Content-Type": "text/html" } }));
		const request = new Request(new URL(path, base));
		const response = await worker.fetch(request, { ASSETS: { fetch } });
		expect(response.status).toBe(200);
		expect(await response.text()).toBe("website asset");
		expect(fetch).toHaveBeenCalledWith(request);
	});
	it.each(["/oauth/client.json", "/oauth/unknown", "/oauth/google/health", "/oauth/google/resources/drive"])("reserves %s ahead of every website fallback", async path => {
		const fetch = vi.fn(async () => new Response("must not override OAuth"));
		const response = await worker.fetch(new Request(new URL(path, base)), { ASSETS: { fetch } });
		expect(fetch).not.toHaveBeenCalled();
		expect(await response.text()).not.toContain("must not override OAuth");
	});
	it("does not accept account data at a website route", async () => {
		const fetch = vi.fn();
		const response = await worker.fetch(new Request(new URL("/", base), { method: "POST", body: "private input" }), { ASSETS: { fetch } });
		expect(response.status).toBe(405);
		expect(fetch).not.toHaveBeenCalled();
	});

	it.each(["sign-in", "sign-up/sso-callback", "user/security", "oauth-consent"])("isolates the %s portal from static assets", async path => {
		const fetch = vi.fn(async (_request: Request) => new Response("account", { headers: {
			"Content-Security-Policy": "form-action 'none'", "Content-Type": "text/html", "Cache-Control": "public",
		} }));
		const request = new Request(new URL(`/account/${path}?state=private`, base), { headers: { Cookie: "test=private" } });
		const response = await worker.fetch(request, { ASSETS: { fetch } });
		const [asset] = fetch.mock.calls[0];
		expect(asset.url).toBe("https://pizza.hertzbeat.com/account/");
		expect(asset.headers.has("cookie")).toBe(false);
		expect(response.headers.get("cache-control")).toContain("no-store");
		expect(response.headers.get("referrer-policy")).toBe("strict-origin-when-cross-origin");
		const policy = response.headers.get("content-security-policy");
		expect(policy).toContain("frame-ancestors 'none'");
		expect(policy).toContain("form-action 'self' https://clerk.pizza.hertzbeat.com http://127.0.0.1:*/callback");
		expect(policy).not.toMatch(/script-src[^;]*'unsafe-/);
		expect(await response.text()).toBe("account");
	});

	it("keeps unknown account pages and form submissions off the asset binding", async () => {
		const fetch = vi.fn();
		for (const [path, method, status] of [["other", "GET", 404], ["oauth-consent", "POST", 405]] as const) {
			const request = new Request(new URL(`/account/${path}`, base), { method });
			expect((await worker.fetch(request, { ASSETS: { fetch } })).status).toBe(status);
		}
		expect(fetch).not.toHaveBeenCalled();
	});
});

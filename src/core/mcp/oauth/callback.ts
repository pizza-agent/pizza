import { createServer, type Server, type ServerResponse } from "node:http";
import { validateOAuthResponseIssuer } from "./errors.js";

export interface OAuthCallbackIssuer {
	expected: string;
	required: boolean;
}

export interface OAuthCallback {
	code: string;
	state: string;
	iss?: string;
}

/** Outcome shown on the browser page after the redirect. */
export type OAuthCallbackPage = { ok: true } | { ok: false; message: string; details?: string };

export interface OAuthCallbackServerOptions {
	/** Address to listen on. Default: `127.0.0.1`. */
	host?: string;
	/**
	 * Host name in `redirectUrl`, for example `localhost` for a client registered with it while
	 * listening on `127.0.0.1`. Default: `host`.
	 */
	redirectHost?: string;
	port?: number;
	path?: string;
	/** More paths that receive the callback, for example a server-specific path of a redirect URI. */
	extraPaths?: string[];
	timeoutMs?: number;
	/** Render the browser page as HTML. Default: a plain-text message. */
	renderPage?: (page: OAuthCallbackPage, acceptLanguage?: string) => string;
	/** Hold the successful callback response until the client exchanges and saves tokens. */
	deferSuccess?: boolean;
}

function plainText(page: OAuthCallbackPage): string {
	if (page.ok) return "Authorization complete. You may close this window.";
	return page.details ? `${page.message}\n\n${page.details}` : page.message;
}

export class OAuthCallbackServer {
	readonly redirectUrl: string;
	private server: Server;
	private paths: string[];
	private timeoutMs: number;
	private renderPage: OAuthCallbackServerOptions["renderPage"];
	private deferSuccess = false;
	private responses = new Set<ServerResponse>();
	private deferredUrls = new Set<string>();
	private pending = new Map<
		string,
		{
			resolve: (callback: OAuthCallback) => void;
			reject: (error: Error) => void;
			timer: ReturnType<typeof setTimeout>;
			path: string | undefined;
			issuer: OAuthCallbackIssuer | undefined;
		}
	>();

	private constructor(
		server: Server,
		redirectUrl: string,
		paths: string[],
		timeoutMs: number,
		renderPage: OAuthCallbackServerOptions["renderPage"],
	) {
		this.server = server;
		this.redirectUrl = redirectUrl;
		this.paths = paths;
		this.timeoutMs = timeoutMs;
		this.renderPage = renderPage;
	}

	static async listen(options: OAuthCallbackServerOptions = {}): Promise<OAuthCallbackServer> {
		const host = options.host ?? "127.0.0.1";
		const redirectHost = options.redirectHost ?? host;
		const path = options.path ?? "/callback";
		let instance: OAuthCallbackServer | undefined;
		const server = createServer((request, response) => instance?.handle(request.url ?? "/", response));
		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			server.listen(options.port ?? 0, host, () => {
				server.off("error", reject);
				resolve();
			});
		});
		const address = server.address();
		if (!address || typeof address === "string") throw new Error("OAuth callback server did not bind to TCP");
		instance = new OAuthCallbackServer(
			server,
			`http://${redirectHost.includes(":") ? `[${redirectHost}]` : redirectHost}:${address.port}${path}`,
			[path, ...(options.extraPaths ?? [])],
			options.timeoutMs ?? 5 * 60_000,
			options.renderPage,
		);
		instance.deferSuccess = options.deferSuccess ?? false;
		return instance;
	}

	waitForCallback(state: string, path?: string, issuer?: OAuthCallbackIssuer): Promise<OAuthCallback> {
		if (this.pending.has(state)) throw new Error("OAuth state is already pending");
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(state);
				reject(new Error("OAuth callback timed out"));
			}, this.timeoutMs);
			this.pending.set(state, { resolve, reject, timer, path, issuer });
		});
	}

	complete(page: OAuthCallbackPage): void {
		this.deferredUrls.clear();
		for (const response of this.responses) this.reply(response, page.ok ? 200 : 400, page);
		this.responses.clear();
	}

	async close(): Promise<void> {
		this.complete({ ok: false, message: "Sign-in cancelled. Return to Pizza to try again." });
		for (const pending of this.pending.values()) {
			clearTimeout(pending.timer);
			pending.reject(new Error("OAuth callback server closed"));
		}
		this.pending.clear();
		await new Promise<void>((resolve, reject) => {
			this.server.close((error) => (error ? reject(error) : resolve()));
		});
	}

	private reply(response: ServerResponse, status: number, page: OAuthCallbackPage): void {
		if (this.renderPage) {
			response.writeHead(status, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
			response.end(this.renderPage(page, response.req.headers["accept-language"]));
		} else {
			response.writeHead(status, { "content-type": "text/plain; charset=utf-8" }).end(plainText(page));
		}
	}

	private defer(response: ServerResponse): void {
		this.responses.add(response);
		response.once("close", () => this.responses.delete(response));
	}

	private handle(rawUrl: string, response: ServerResponse): void {
		// A browser can retry the redirect while the code exchange is in flight.
		// Share only the final page for an identical, already validated URL.
		if (this.deferredUrls.has(rawUrl)) {
			this.defer(response);
			return;
		}
		const url = new URL(rawUrl, this.redirectUrl);
		if (!this.paths.includes(url.pathname)) {
			this.reply(response, 404, { ok: false, message: "Not found" });
			return;
		}
		const state = url.searchParams.get("state");
		const pending = state ? this.pending.get(state) : undefined;
		if (!state || !pending) {
			this.reply(response, 400, { ok: false, message: "Invalid or expired OAuth state" });
			return;
		}
		clearTimeout(pending.timer);
		this.pending.delete(state);
		if (pending.path !== undefined && url.pathname !== pending.path) {
			pending.reject(new Error("The authorization response arrived on another redirect URI"));
			this.reply(response, 400, { ok: false, message: "Unexpected redirect URI" });
			return;
		}
		const iss = url.searchParams.get("iss") ?? undefined;
		try {
			if (pending.issuer) validateOAuthResponseIssuer(pending.issuer.expected, iss, pending.issuer.required);
		} catch (error) {
			pending.reject(error as Error);
			this.reply(response, 400, { ok: false, message: "Invalid authorization response issuer" });
			return;
		}
		const error = url.searchParams.get("error");
		if (error) {
			const description = url.searchParams.get("error_description") ?? error;
			pending.reject(new Error(description));
			this.reply(response, 200, {
				ok: false,
				message: "Authorization failed. You may close this window.",
				details: description,
			});
			return;
		}
		const code = url.searchParams.get("code");
		if (!code) {
			pending.reject(new Error("OAuth callback did not include an authorization code"));
			this.reply(response, 400, { ok: false, message: "Missing authorization code" });
			return;
		}
		if (this.deferSuccess) {
			this.deferredUrls.add(rawUrl);
			this.defer(response);
		}
		pending.resolve({ code, state, ...(iss ? { iss } : {}) });
		if (!this.deferSuccess) this.reply(response, 200, { ok: true });
	}
}

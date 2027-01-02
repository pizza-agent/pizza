import { createHmac, randomBytes } from "node:crypto";
import { getModels, streamSimple, type Api, type Model } from "@earendil-works/pi-ai/compat";
import type { ModelOffer, NativeCapabilities } from "../../../packages/protocol/inference.js";
import { NativeMeter } from "../../../packages/protocol/inference-wire.js";
import { resolveConfigValue } from "../config/resolve-config-value.js";
import type { ModelRegistry } from "../models/model-registry.js";

const salt = randomBytes(32);
const paths = {
	"openai-completions": "/chat/completions",
	"openai-responses": "/responses",
	"anthropic-messages": "/v1/messages",
};

// The Codex subscription catalog and the API catalog can have different
// availability. Join on the exact ID and keep approvals bound to the API key.
const codexIds = new Set<string>(getModels("openai-codex").map(m => m.id));
export const codexModels = new Map<string, string>(getModels("openai")
	.filter(m => m.api === "openai-responses" && (codexIds.has(m.id) || m.id.includes("-codex")))
	.map(m => [m.id, m.name]));

export class CredentialRejected extends Error {}
export class ProviderPaymentRequired extends Error {}

export interface Source {
	api: keyof typeof paths;
	url: string;
	key: string;
	revision: string;
	credentialId: string;
	model: string;
	deepseek: boolean;
	maxTokens: number;
}

/** A running node needs a bound transport, never the credential itself. */
export interface NodeSource {
	revision: string;
	credentialId: string;
	keySuffix?: string;
	checkAccess?: () => Promise<"modelAccess" | "upstream" | undefined>;
	run: (messages: unknown, signal: AbortSignal, emit: (event: object) => void) => Promise<void>;
	/** Local Codex verification only. Never exposed as public capability metadata. */
	profile?: string;
	native: NativeCapabilities;
	runNative: (payload: Record<string, unknown>, signal: AbortSignal, emit: (event: object) => void, cacheKey?: string) => Promise<void>;
}

export function resolveNodeSource(registry: ModelRegistry, model: Model<Api>, profile?: string): {
	disabled?: ModelOffer["disabled"]; source?: NodeSource;
} {
	if (model.provider === "openai-codex" && profile) return codexSource(registry, model, profile);
	const { disabled, source } = sourceFor(registry, model);
	if (!source) return { disabled };
	const native = { protocol: source.api, reasoning: model.reasoning, tools: true,
		contextWindow: Math.min(model.contextWindow || 65536, 65536), maxOutput: source.maxTokens };
	return { source: {
		revision: source.revision, credentialId: source.credentialId,
		native, runNative: (payload, signal, emit) => relayNative(source, native, payload, signal, emit),
		keySuffix: source.key.length >= 12 ? source.key.slice(-4) : undefined,
		checkAccess: model.provider === "openai" && codexModels.has(model.id) ? () => checkCodexAccess(source) : undefined,
		run: (messages, signal, emit) => infer(source, messages, signal, emit),
	} };
}

/** Self-test with a second login on this desktop. Only the built-in Codex
 * transport gets the credential. Never accept a custom URL or an API-key fallback. */
function codexSource(registry: ModelRegistry, candidate: Model<Api>, profile: string): {
	disabled?: ModelOffer["disabled"]; source?: NodeSource;
} {
	const model = getModels("openai-codex").find(m => m.id === candidate.id);
	if (!model || model.api !== "openai-codex-responses" || candidate.api !== model.api ||
		model.baseUrl !== "https://chatgpt.com/backend-api" || candidate.baseUrl !== model.baseUrl ||
		!/^[0-9a-f]{64}$/.test(profile)) return { disabled: "unsupported" };
	const auth = registry.authStorage.get("openai-codex");
	if (auth?.type !== "oauth" || !auth.access || !(auth.expires > Date.now())) return { disabled: "credential" };
	const credentialId = createHmac("sha256", salt).update(JSON.stringify([model.provider, auth.access])).digest("hex");
	const revision = createHmac("sha256", salt).update(JSON.stringify([credentialId, model.id, profile])).digest("hex");
	const native: NativeCapabilities = { protocol: "openai-codex-responses", tools: true, reasoning: model.reasoning,
		contextWindow: Math.min(model.contextWindow, 65536), maxOutput: Math.min(model.maxTokens, 4096) };
	return { source: {
		revision, credentialId, profile, native,
		run: async () => { throw Error("Codex requires a paired native request"); },
		runNative: async (payload, signal, emit, cacheKey) => {
			const meter = new NativeMeter(native, model.id);
			let terminal = false, rejected = false;
			const stream = streamSimple(model, { messages: [] }, {
				apiKey: auth.access, signal, transport: "sse", cacheRetention: "short", sessionId: cacheKey, maxRetries: 0, timeoutMs: 120000,
				onPayload: () => payload,
				fetch: async (url, init) => {
					if (url !== "https://chatgpt.com/backend-api/codex/responses" || init?.method !== "POST") throw Error("Invalid Codex target");
					const res = await fetch(url, { ...init, redirect: "error" });
					rejected = res.status === 401;
					return res;
				},
				onProviderStreamEvent: event => {
					if (terminal) return;
					if (event && typeof event === "object" && "type" in event && event.type === "response.done")
						event = { ...event, type: "response.completed" };
					terminal = !!meter.accept(event);
					emit({ type: "native", event });
				},
			});
			for await (const event of stream) {
				if (event.type === "error") {
					if (rejected) throw new CredentialRejected();
					throw Error("Codex stream failed");
				}
			}
			if (!terminal) throw Error("Incomplete Codex stream");
		},
	} };
}

async function relayNative(source: Source, caps: NativeCapabilities, payload: Record<string, unknown>,
	signal: AbortSignal, emit: (event: object) => void) {
	const headers: Record<string, string> = { "Content-Type": "application/json", Accept: "text/event-stream" };
	if (source.api === "anthropic-messages") {
		headers["x-api-key"] = source.key;
		headers["anthropic-version"] = "2023-06-01";
	} else headers.Authorization = "Bearer " + source.key;
	const response = await fetch(source.url, { method: "POST", redirect: "error", signal, headers, body: JSON.stringify(payload) });
	if (response.status === 401) throw new CredentialRejected();
	if (response.status === 402) throw new ProviderPaymentRequired();
	if (!response.ok || !response.body || !response.headers.get("content-type")?.includes("text/event-stream")) throw Error();
	const meter = new NativeMeter(caps, source.model);
	const decoder = new TextDecoder();
	let buffer = "", size = 0;
	for await (const bytes of response.body) {
		if ((size += bytes.length) > 4 * 1024 * 1024) throw Error();
		buffer += decoder.decode(bytes, { stream: true });
		let boundary;
		while ((boundary = /\r?\n\r?\n/.exec(buffer))) {
			const data = buffer.slice(0, boundary.index).split(/\r?\n/).filter(line => line.startsWith("data:"))
				.map(line => line.slice(5).trimStart()).join("\n");
			buffer = buffer.slice(boundary.index + boundary[0].length);
			if (!data) continue;
			const event = data === "[DONE]" ? data : JSON.parse(data);
			const usage = meter.accept(event);
			emit({ type: "native", event });
			if (usage) return;
		}
		if (buffer.length > 512 * 1024) throw Error();
	}
	throw Error("Incomplete provider stream");
}

// Only explicit desktop API-key connections. In particular, no OAuth refresh,
// config commands, environment fallback, extension code or implicit route.
export function sourceFor(registry: ModelRegistry, model: Model<Api>): {
	disabled?: ModelOffer["disabled"]; source?: Source;
} {
	const credential = registry.authStorage.get(model.provider);
	if (credential?.type === "oauth") return { disabled: "subscription" };
	if (credential?.type !== "api_key" || !credential.key || credential.key.startsWith("!")) return { disabled: "credential" };
	const key = resolveConfigValue(credential.key);
	if (!key || /[\r\n]/.test(key)) return { disabled: "credential" };
	const api = model.api;
	if (model.provider === "openai-codex" || (codexModels.has(model.id) && api !== "openai-responses")) {
		return { disabled: "unsupported" };
	}
	if (model.provider === "pizza-api" || !Object.hasOwn(paths, api) || !model.input.includes("text")
		|| !/^[a-zA-Z0-9~][a-zA-Z0-9_.:/@~+-]{0,127}$/.test(model.id)) return { disabled: "unsupported" };
	let base: URL;
	try { base = new URL(model.baseUrl); } catch { return { disabled: "unsupported" }; }
	if (base.username || base.password || base.search || base.hash ||
		(base.protocol !== "https:" && !(base.protocol === "http:" && ["127.0.0.1", "[::1]", "localhost"].includes(base.hostname)))) {
		return { disabled: "unsupported" };
	}
	const protocol = api as keyof typeof paths;
	const endpoint = base.href.replace(/\/+$/, "");
	const url = endpoint + (protocol === "anthropic-messages" && endpoint.endsWith("/v1") ? "/messages" : paths[protocol]);
	// Bind approval to this exact local credential and endpoint, without a
	// reusable key fingerprint in storage, the renderer, or the Worker.
	const credentialId = createHmac("sha256", salt).update(JSON.stringify([model.provider, key])).digest("hex");
	const revision = createHmac("sha256", salt).update(JSON.stringify([credentialId, model.id, api, url])).digest("hex");
	return { source: { api: protocol, url, key, revision, credentialId, model: model.id, deepseek: model.provider === "deepseek",
		maxTokens: Math.min(model.maxTokens || 4096, 4096) } };
}

function matchesModel(id: string, actual: unknown): boolean {
	return actual === id || (typeof actual === "string" && actual.startsWith(id) &&
		/^-\d{4}-\d{2}-\d{2}$/.test(actual.slice(id.length)));
}

// Check the exact project/model pair only on explicit publication. Never
// probe a custom provider with a different origin or generate a paid test turn.
export async function checkCodexAccess(source: Source): Promise<"modelAccess" | "upstream" | undefined> {
	if (!codexModels.has(source.model) || source.url !== "https://api.openai.com/v1/responses") return;
	try {
		const response = await fetch("https://api.openai.com/v1/models/" + encodeURIComponent(source.model), {
			headers: { Authorization: "Bearer " + source.key }, redirect: "error", signal: AbortSignal.timeout(4000),
		});
		if ([401, 403, 404, 410].includes(response.status)) return "modelAccess";
		if (!response.ok) return "upstream";
		const model = await response.json() as { id?: string; shutdown_date?: string | null };
		if (!matchesModel(source.model, model?.id) ||
			(model.shutdown_date && Date.parse(model.shutdown_date) <= Date.now())) return "modelAccess";
	} catch { return "upstream"; }
}

// Only the selected registry entry can choose the upstream and credentials.
// The pool supplies plain text. Do not run the agent, relay arbitrary options,
// expose upstream errors or persist other people's messages in EventStore.
export async function infer(source: Source, messages: unknown, signal: AbortSignal, emit: (event: object) => void) {
	if (!Array.isArray(messages) || !messages.length || messages.length > 512) throw Error();
	const text = messages.map(m => {
		if (!["user", "assistant"].includes(m?.role) || typeof m.content !== "string") throw Error();
		return { role: m.role, content: m.content };
	});
	const { model, api, url, key, maxTokens, deepseek } = source;
	const headers: Record<string, string> = { "Content-Type": "application/json" };
	if (api === "anthropic-messages") {
		headers["x-api-key"] = key;
		headers["anthropic-version"] = "2023-06-01";
	} else headers.Authorization = "Bearer " + key;
	const params = api === "openai-responses" ? { input: text, max_output_tokens: maxTokens, store: false,
		...(codexModels.has(model) ? { tools: [] } : {}) }
		: api === "anthropic-messages" ? { messages: text, max_tokens: maxTokens }
		: { messages: text, max_tokens: maxTokens, stream_options: { include_usage: true },
			...(deepseek ? { thinking: { type: "disabled" } } : {}) };
	const response = await fetch(url, {
		method: "POST", redirect: "error", signal, headers, body: JSON.stringify({ model, stream: true, ...params }),
	});
	if (response.status === 401) throw new CredentialRejected();
	if (response.status === 402) throw new ProviderPaymentRequired();
	if (!response.ok || !response.body || !response.headers.get("content-type")?.includes("text/event-stream")) throw Error();
	let buffer = "", finish = "", input = 0, output = 0, reasoning = 0, cacheRead = 0, cacheWrite = 0, size = 0;
	const delta = (value: unknown) => {
		if (typeof value === "string" && value) emit({ type: "text", text: value });
	};
	const complete = () => {
		if (!["length", "stop"].includes(finish) || !Number.isSafeInteger(input) || input < 1 ||
			!Number.isSafeInteger(output) || output < 1 || output > maxTokens ||
			![cacheRead, cacheWrite].every(n => Number.isSafeInteger(n) && n >= 0) || cacheRead + cacheWrite > input ||
			!Number.isSafeInteger(reasoning) || reasoning < 0 || reasoning > output) throw Error();
		emit({ type: "done", input, output, ...(reasoning ? { reasoning } : {}),
			...(cacheRead || cacheWrite ? { cacheRead, cacheWrite } : {}), length: finish === "length" });
	};
	const decoder = new TextDecoder();
	for await (const bytes of response.body) {
		if ((size += bytes.length) > 8 * 1024 * 1024) throw Error();
		buffer += decoder.decode(bytes, { stream: true });
		let index;
		while ((index = buffer.indexOf("\n")) !== -1) {
			const line = buffer.slice(0, index).trim();
			buffer = buffer.slice(index + 1);
			if (!line.startsWith("data:")) continue;
			const data = line.slice(5).trim();
			if (data === "[DONE]" && api === "openai-completions") return complete();
			const chunk = JSON.parse(data);
			if (chunk.error || chunk.type === "error") throw Error();
			if (api === "openai-responses") {
				// Responses reports a resolved snapshot for some model aliases.
				// Never settle a different Codex model under the approved ID.
				const actual = chunk.response?.model;
				if (codexModels.has(model) && actual !== undefined && !matchesModel(model, actual)) throw Error();
				if (chunk.type === "response.failed" || chunk.response?.error) throw Error();
				// Only user-visible text crosses the node boundary. Exclude reasoning,
				// tool arguments, encrypted items, and the full response envelope.
				if (chunk.type === "response.output_text.delta" || chunk.type === "response.refusal.delta") delta(chunk.delta);
				if (chunk.type === "response.completed" || chunk.type === "response.incomplete") {
					const r = chunk.response;
					if (chunk.type !== "response." + r.status) throw Error();
					if (codexModels.has(model) && !actual) throw Error();
					input = r.usage.input_tokens;
					cacheRead = r.usage.input_tokens_details?.cached_tokens ?? 0;
					cacheWrite = r.usage.input_tokens_details?.cache_write_tokens ?? 0;
					output = r.usage.output_tokens;
					reasoning = r.usage.output_tokens_details?.reasoning_tokens ?? 0;
					if (r.status === "completed") finish = "stop";
					else if (r.incomplete_details?.reason === "max_output_tokens") finish = "length";
					return complete();
				}
			} else if (api === "anthropic-messages") {
				if (chunk.type === "message_start") {
					const usage = chunk.message.usage;
					cacheRead = usage.cache_read_input_tokens ?? 0;
					cacheWrite = usage.cache_creation_input_tokens ?? 0;
					input = usage.input_tokens + cacheRead + cacheWrite;
				}
				if (chunk.type === "content_block_delta" && chunk.delta?.type === "text_delta") delta(chunk.delta.text);
				if (chunk.type === "message_delta") {
					output = chunk.usage.output_tokens;
					if (chunk.delta.stop_reason === "end_turn") finish = "stop";
					if (chunk.delta.stop_reason === "max_tokens") finish = "length";
				}
				if (chunk.type === "message_stop") return complete();
			} else {
				if (chunk.model && chunk.model !== model) throw Error();
				const choice = chunk.choices?.[0];
				delta(choice?.delta?.content);
				if (choice?.finish_reason) finish = choice.finish_reason;
				if (chunk.usage) {
					input = chunk.usage.prompt_tokens;
					output = chunk.usage.completion_tokens;
					cacheRead = chunk.usage.prompt_tokens_details?.cached_tokens ?? chunk.usage.prompt_cache_hit_tokens ?? 0;
					reasoning = chunk.usage.completion_tokens_details?.reasoning_tokens ?? 0;
				}
			}
		}
		if (buffer.length > 131072) throw Error();
	}
	throw Error();
}

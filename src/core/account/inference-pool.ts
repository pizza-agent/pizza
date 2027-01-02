import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CacheRates, InferenceRequest, InferenceState, ModelOffer, NodeConfig, PoolCatalog, PoolSummary } from "../../../packages/protocol/inference.js";
import type { ModelRegistry } from "../models/model-registry.js";
import { InferenceNode, type PoolSession, validNode } from "./inference-node.js";
import { validRoute } from "../../../packages/protocol/inference-wire.js";
import { AffinityBook } from "./inference-affinity.js";
import { PizzaAgent, type PizzaTurn } from "./inference-agent.js";
import { codexModels, resolveNodeSource } from "./inference-source.js";

export const PIZZA_PROVIDER = "pizza-api";

// An unreachable origin can also return a proxy page or an incomplete payload.
// Do not let a malformed cloud response break the local settings tree.
function validRates(rates: CacheRates | undefined) {
	return rates === undefined || [rates?.read, rates?.write].every(n => Number.isFinite(n) && n >= 0);
}

function validCatalog(value: PoolCatalog) {
	return typeof value?.enabled === "boolean" && Array.isArray(value.models) &&
		value.models.every(m => typeof m?.id === "string" && (m.native === undefined || validRoute(m.native)) &&
			validRates(m.rates) && ["ready", "noCapacity", "lowBalance"].includes(m.availability));
}

function validSummary(value: PoolSummary) {
	return [value.balance, value.today?.calls, value.today?.earned, value.week?.orders, value.week?.earned,
		value.week?.fees, value.week?.purchases, value.week?.spent].every(Number.isSafeInteger) &&
		[value.spending, value.earnings].every(rows => Array.isArray(rows) && rows.every(r =>
			typeof r?.id === "string" && typeof r.model === "string" &&
			validRates(r.rates) && [r.at, r.input, r.output, r.units, r.cacheRead ?? 0, r.cacheWrite ?? 0,
				r.firstTokenMs ?? 0, r.waitMs ?? 0, r.fee ?? 0, r.charged ?? 0].every(n => Number.isSafeInteger(n) && n >= 0) &&
			(r.cacheRead ?? 0) + (r.cacheWrite ?? 0) <= r.input &&
			(r.reasoning === undefined || (Number.isSafeInteger(r.reasoning) && r.reasoning >= 0 && r.reasoning <= r.output))));
}

export class InferencePool {
	private readonly nodes = new Map<string, InferenceNode>();
	private selectedToken?: string;
	private book?: AffinityBook;
	private prepare?: (chat: string) => Promise<void>;
	private readonly chat = new AsyncLocalStorage<PizzaTurn>();
	private readonly rejected = new Set<string>();
	private readonly starting = new Set<string>();
	private generation = 0;
	constructor(private readonly dir: string, private readonly session: () => PoolSession | undefined,
		private readonly registry?: ModelRegistry, private readonly resolveSource = resolveNodeSource,
		private readonly pairedProfile?: (seller: string) => string | undefined) {}

	private current(token: string) {
		return process.env.PIZZA_OFFLINE !== "1" && this.session()?.token === token;
	}

	get selectionActive() {
		return !!this.selectedToken && this.current(this.selectedToken);
	}

	async prepareChat(chat: string) {
		if (!this.selectionActive) throw Error("Pizza account changed");
		await this.prepare?.(chat);
	}

	deselect(chat?: string) {
		if (chat) this.book?.forget(chat);
		this.prepare = undefined;
		this.selectedToken = undefined;
		this.book = undefined;
	}

	// The workspace can also run greetings, scheduled tasks and helper prompts.
	// Only a foreground send may start a turn. Agent continuations require matching tool results.
	withChat<T>(text: string, run: () => T, sessionId: string): T {
		return this.chat.run({ text, calls: 0, sessionId }, run);
	}

	private defaults(owner: string): NodeConfig[] {
		try {
			const saved = JSON.parse(readFileSync(join(this.dir, "offers-" + encodeURIComponent(owner) + ".json"), "utf8"));
			// Retain concurrency from older settings and discard obsolete fields on the next save.
			if (Array.isArray(saved)) return saved.filter(validNode).map(({ provider, model, limit }) => ({ provider, model, limit }));
		} catch { /* First run. Legacy port approvals are never imported. */ }
		return [];
	}

	private save(owner: string, config: NodeConfig) {
		if (config.provider === "openai-codex") return; // Self-test grants are session-only.
		const saved = this.defaults(owner).filter(c => c.model !== config.model || c.provider !== config.provider);
		saved.push({ provider: config.provider, model: config.model, limit: config.limit });
		writeFileSync(join(this.dir, "offers-" + encodeURIComponent(owner) + ".json"), JSON.stringify(saved), { mode: 0o600 });
	}

	stop(target?: Pick<NodeConfig, "model" | "provider">) {
		this.generation++;
		for (const [model, node] of this.nodes) {
			if (target && (model !== target.model || node.config.provider !== target.provider)) continue;
			node.stop();
			this.nodes.delete(model);
		}
	}

	checkSources() {
		for (const node of this.nodes.values()) if (node.active) node.checkSource();
	}

	private resolve(c: NodeConfig) {
		const registry = this.registry;
		if (!registry?.authStorage.reload()) return;
		const model = registry.find(c.provider, c.model);
		if (!model || registry.getError()) return;
		const seller = c.provider === "openai-codex" && this.pairedProfile ? this.session()?.owner : undefined;
		const profile = seller && this.pairedProfile?.(seller);
		const { source } = this.resolveSource(registry, model, profile);
		return source && !this.rejected.has(source.credentialId) ? source : undefined;
	}

	private offers(owner?: string, pool?: PoolSummary): ModelOffer[] {
		const registry = this.registry;
		if (!registry || !registry.authStorage.reload()) return [];
		const saved = owner ? this.defaults(owner) : [];
		const result: ModelOffer[] = [];
		const allowed = new Set(pool?.models.map(m => m.id));
		const profile = owner && this.pairedProfile?.(owner);
		for (const model of registry.getAll()) {
			const { provider, id } = model;
			if (provider === PIZZA_PROVIDER || !registry.authStorage.get(provider)) continue;
			const { source, disabled } = this.resolveSource(registry, model, profile);
			const other = this.nodes.get(id);
			const node = other?.config.provider === provider ? other : undefined;
			const config = node?.config ?? saved.find(c => c.provider === provider && c.model === id);
			const reason = disabled ?? (registry.getError() || (source && this.rejected.has(source.credentialId)) ? "credential"
				: pool && !pool.dynamic && !allowed.has(id) ? "unlisted"
				: !node && other?.active ? "duplicate" : undefined);
			result.push({
				model: id, provider, providerName: registry.getProviderName(provider), name: model.name || id, limit: config?.limit ?? 1,
				codex: ((provider === "openai" && model.api === "openai-responses") || provider === "openai-codex") && codexModels.has(id),
				serving: !!node?.active, busy: node?.busy ?? 0, disabled: reason,
				revision: reason ? undefined : source?.revision,
				keySuffix: source?.keySuffix, native: source?.native,
				error: reason ? undefined : node?.error,
			});
		}
		return result.sort((a, b) => Number(!!a.disabled) - Number(!!b.disabled) || a.provider.localeCompare(b.provider));
	}

	private nodeState(): InferenceState {
		const nodes = [...this.nodes.values()];
		return { serving: nodes.some(n => n.active), busy: nodes.reduce((sum, n) => sum + n.busy, 0),
			activity: nodes.reduce((sum, n) => sum + n.activity, 0),
			activeCount: nodes.filter(n => n.active).length };
	}

	private localOffers(owner?: string, pool?: PoolSummary) {
		const offers = this.offers(owner, pool);
		const registry = this.registry;
		const apiModels = registry?.getAll().filter(m => m.provider === "openai") ?? [];
		const canConnectCodex = !!registry && !registry.getError() && !registry.authStorage.get("openai") &&
			offers.some(o => o.codex && o.provider === "openai-codex") &&
			apiModels.some(m => codexModels.has(m.id)) && apiModels.every(m =>
				m.api === "openai-responses" && m.baseUrl.replace(/\/+$/, "") === "https://api.openai.com/v1");
		return { offers, canConnectCodex };
	}

	async request(request: InferenceRequest, preferred?: string): Promise<InferenceState> {
		if (request.op === "pause") this.stop(request.target);
		const generation = this.generation;
		const inactive = { serving: false, busy: 0 };
		for (const node of this.nodes.values()) node.renew();
		if (request.op === "heartbeat") return this.nodeState();
		const session = this.session();
		if (!session || process.env.PIZZA_OFFLINE === "1") {
			this.stop();
			const withOffers = request.op === "status" || request.op === "local" || request.op === "pause";
			return { ...inactive, ...(withOffers ? this.localOffers() : {}), error: session ? "offline" : "signedOut" };
		}
		const { owner, token, url } = session;
		if ("owner" in request && request.owner !== owner) return { ...inactive, error: "changed" };
		const state = (pool?: PoolSummary, error?: InferenceState["error"]): InferenceState => ({
			owner, pool, error, ...this.nodeState(), ...(request.op === "catalog" ? {} : this.localOffers(owner, pool)),
		});
		if (request.op !== "catalog") this.checkSources();
		// Provider management and the emergency stop must work even if the
		// account endpoint is unreachable. Neither needs prices or receipts.
		if (request.op === "local" || (request.op === "pause" && request.local)) return state();
		try {
			const endpoint = request.op === "catalog" ? "/catalog" : request.op === "enable" ? "/enable" : "/status";
			const res = await fetch(url + endpoint, {
				method: "POST", headers: { Authorization: "Bearer " + token },
				body: request.op === "catalog" && preferred ? JSON.stringify({ preferred }) : undefined,
				signal: AbortSignal.timeout(request.op === "catalog" || request.op === "status" ? 4500 : 8000), redirect: "error",
			});
			if (!this.current(token)) return { ...inactive, error: "changed" };
			if (!res.ok) {
				if (res.status === 401 || res.status === 403) this.stop();
				return state(undefined, res.status === 403 ? "denied" : res.status === 401 ? "signedOut" : "unavailable");
			}
			const data = await res.json() as PoolCatalog | PoolSummary;
			if (!this.current(token)) return { ...inactive, error: "changed" };
			if (!validCatalog(data)) return state(undefined, "unavailable");
			const names = new Map(this.registry?.getAll().filter(m => m.provider !== PIZZA_PROVIDER).map(m => [m.id, m.name]));
			// The buyer doesn't need to have OpenAI configured to discover Codex.
			const displayName = (id: string) => {
				const name = codexModels.get(id);
				return name ? (/codex/i.test(name) ? name : "Codex · " + name) : names.get(id) || id;
			};
			for (const entry of data.models) {
				entry.name = displayName(entry.id);
				// Older sellers may have text-only slots. Never silently downgrade a task.
				if (entry.availability === "ready" && !entry.native?.tools) entry.availability = "noCapacity";
			}
			if (request.op === "catalog") return { owner, catalog: data, ...this.nodeState() };
			const pool = data as PoolSummary;
			if (!validSummary(pool)) return state(undefined, "unavailable");
			for (const row of [...pool.spending, ...pool.earnings]) row.name = displayName(row.model);
			if (request.op !== "start" && request.op !== "update") return state(pool);
			if (generation !== this.generation) return state(pool, "changed");
			if (!validNode(request.config) || (request.op === "start" && request.authorized !== true)) return state(pool, "invalid");
			const { model, provider, limit } = request.config;
			const config = { model, provider, limit };
			if (!pool.dynamic && !pool.models.some(m => m.id === model)) return state(pool, "invalid");
			const source = this.resolve(config);
			if (!source || source.revision !== request.revision) return state(pool, "changed");
			if (!source.native.tools) return state(pool, "invalid");
			const existing = this.nodes.get(model);
			if (request.op === "update") {
				if (!existing?.serving || existing.revision !== source.revision) return state(pool, "changed");
				if (!await existing.update(config)) return state(pool, "invalid");
				if (!this.current(token)) return { ...inactive, error: "changed" };
				this.save(owner, config);
				return state(pool);
			}
			if (existing?.active || this.starting.has(model)) return state(pool, "invalid");
			this.starting.add(model);
			try {
				if (source.checkAccess) {
					const accessError = await source.checkAccess();
					if (!this.current(token)) return { ...inactive, error: "changed" };
					if (generation !== this.generation || this.resolve(config)?.revision !== source.revision) return state(pool, "changed");
					if (accessError) return state(pool, accessError);
				}
				this.save(owner, config);
				existing?.stop();
				const node = new InferenceNode(session, config, source.revision, () => this.current(token), () => this.resolve(config),
					credentialId => {
						this.rejected.add(credentialId);
						this.checkSources();
					});
				this.nodes.set(model, node);
				if (!await node.start()) {
					node.stop();
					if (!this.current(token)) return { ...inactive, error: "changed" };
					return state(pool, node.error ?? "connection");
				}
				if (!this.current(token) || !node.checkSource()) {
					node.stop();
					return { ...inactive, error: "changed" };
				}
			} finally { this.starting.delete(model); }
			return state(pool);
		} catch { return this.current(token) ? state(undefined, "unavailable") : { ...inactive, error: "changed" }; }
	}

	/** Register only on explicit selection. No account secret in auth.json,
	 * models.json, model metadata or the OpenAI library. Pin the live login. */
	async select(registry: ModelRegistry, owner: string, modelId: string, stillRequested = () => true, expectedRoute?: string, chatId?: string) {
		const session = this.session();
		if (!session || owner !== session.owner) throw Error("Pizza account changed");
		const book = this.selectedToken === session.token && this.book ? this.book : new AffinityBook(this.dir, session.token);
		const saved = chatId ? book.read(chatId) : undefined;
		const prior = saved?.model === modelId ? saved.route : undefined;
		const { catalog } = await this.request({ op: "catalog" }, prior?.route ?? expectedRoute);
		if (!stillRequested()) throw Error("Model selection superseded");
		const choice = catalog?.models.find(m => m.id === modelId);
		if (!catalog?.enabled || choice?.availability !== "ready" || !this.current(session.token)) throw Error("Pizza API unavailable");
		const route = choice.native;
		if (!route?.tools || (expectedRoute !== undefined && route.route !== expectedRoute && route.route !== prior?.route)) throw Error("Pizza API node changed");
		let activeChat = chatId;
		let agent = new PizzaAgent(route, modelId, book);
		// Only new sessions need another routing decision. Existing sessions
		// keep their exact authorization, even when another seller is idle.
		const prepare = async (id: string) => {
			if (activeChat === id) return;
			const binding = book.read(id);
			let next = binding?.model === modelId ? binding.route : undefined;
			if (!next) {
				const { catalog } = await this.request({ op: "catalog" });
				const fresh = catalog?.models.find(m => m.id === modelId && m.availability === "ready");
				next = fresh?.native;
			}
			if (!next?.tools || next.protocol !== route.protocol || next.contextWindow !== route.contextWindow ||
				next.maxOutput !== route.maxOutput || next.reasoning !== route.reasoning)
				throw Error("Pizza model changed or unavailable. Select the model again.");
			if (!this.current(session.token) || this.prepare !== prepare) throw Error("Model selection superseded");
			agent = new PizzaAgent(next, modelId, book);
			activeChat = id;
		};
		const existing = registry.getAll().find(m => m.provider === PIZZA_PROVIDER);
		if (existing && existing.api !== "pizza-inference") throw Error("Provider ID pizza-api is already in use");
		registry.registerProvider(PIZZA_PROVIDER, {
			api: "pizza-inference", apiKey: "pizza-session", baseUrl: session.url,
			models: [{ id: modelId, name: choice.name || modelId, reasoning: route.reasoning, input: ["text"], contextWindow: route.contextWindow,
				maxTokens: route.maxOutput, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
			streamSimple: (model, context, options) => {
				const turn = this.chat.getStore();
				if (!turn || (chatId && turn.sessionId !== activeChat)) throw Error("Pizza API requires an explicit desktop send");
				const key = randomUUID();
				const send = async (body: string, requestSignal: AbortSignal) => {
					if (!this.current(session.token)) throw Error("Pizza API session unavailable");
					const headers = { Authorization: "Bearer " + session.token, "Content-Type": "application/json", "Idempotency-Key": key };
					// A disconnect is not reliably propagated through a Worker and a
					// Durable Object. Explicit cancellation can also overtake dispatch.
					const cancel = () => void fetch(session.url + "/cancel", {
						method: "POST", redirect: "error", headers, signal: AbortSignal.timeout(5000),
					}).catch(() => {});
					// Bound a silent connection separately from generation. A healthy
					// stream can last for the full 120s upstream request timeout.
					const connection = new AbortController();
					const signals = [requestSignal, connection.signal, AbortSignal.timeout(130000)];
					if (options?.signal) signals.push(options.signal);
					const signal = AbortSignal.any(signals);
					signal.throwIfAborted();
					signal.addEventListener("abort", cancel, { once: true });
					const cleanup = () => signal.removeEventListener("abort", cancel);
					const timeout = setTimeout(() => connection.abort(), 23000);
					try {
						const res = await fetch(session.url + "/native", {
							method: "POST", redirect: "error", signal, body, headers,
						});
						if (!res.ok || !res.body) { cleanup(); return res; }
						return new Response(res.body.pipeThrough(new TransformStream({ flush: cleanup })), { headers: res.headers });
					} catch (error) { cleanup(); throw error; }
					finally { clearTimeout(timeout); }
				};
				return agent.stream(turn, model, context, options, send);
			},
		});
		if (chatId && saved && (saved.model !== modelId || saved.route.route !== route.route)) book.forget(chatId);
		this.selectedToken = session.token;
		this.book = book;
		this.prepare = prepare;
		return registry.find(PIZZA_PROVIDER, modelId)!;
	}
}

import type { InferenceRequest, InferenceState, ModelInfo, NativeRoute, PoolCatalog } from "@tomsun28/pizza-protocol";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import i18n from "@/i18n";
import { confirmDialog } from "./confirm";
import { sendCommandAwait } from "./transport";
import { isTauri } from "./utils";

let heartbeat: number | undefined;
const listeners = new Set<() => void>();
const subscribe = (notify: () => void) => {
	listeners.add(notify);
	return () => { listeners.delete(notify); };
};
const serving = () => heartbeat !== undefined;

export function useServingModels() {
	return useSyncExternalStore(subscribe, serving);
}

function stopHeartbeat() {
	if (!serving()) return;
	clearInterval(heartbeat);
	heartbeat = undefined;
	for (const notify of listeners) notify();
}

// The desktop window, not the persistent gateway process, renews the lease.
// Main refuses new jobs after 45 seconds without a desktop heartbeat.
export async function inferenceRequest(request: InferenceRequest): Promise<InferenceState> {
	if (!isTauri()) throw Error("Desktop only");
	const timeout = ["heartbeat", "local", "catalog", "status"].includes(request.op) ? 6500 : 25000;
	const { data } = await sendCommandAwait<InferenceState>({ type: "inference_pool", request }, timeout, true);
	if (!data) throw Error("Missing inference response");
	if (request.op === "catalog") return data;
	if (data.serving && heartbeat === undefined) {
		const timer = heartbeat = window.setInterval(() => {
			void inferenceRequest({ op: "heartbeat" }).catch(() => {
				if (timer === heartbeat) stopHeartbeat();
			});
		}, 15000);
		for (const notify of listeners) notify();
	} else if (!data.serving) stopHeartbeat();
	return data;
}

type PoolModel = PoolCatalog["models"][number];

export function isReadyModel(model: PoolModel): model is PoolModel & { native: NativeRoute } {
	return model.availability === "ready" && !!model.native?.tools;
}

function readyModels(state?: InferenceState) {
	const pool = state?.catalog ?? state?.pool;
	return pool?.enabled && state?.owner ? pool.models.filter(isReadyModel) : [];
}

export function pizzaModels(state?: InferenceState): ModelInfo[] {
	return readyModels(state).map(m => ({
		provider: "pizza-api", api: "pizza-inference", id: m.id, name: m.name || m.id,
		reasoning: m.native.reasoning, hasAuth: true, contextWindow: m.native.contextWindow,
	}));
}

export async function choosePizza(state: InferenceState, id: string) {
	const model = readyModels(state).find(m => m.id === id);
	if (!model || !isTauri()) return false;
	const agreed = await confirmDialog({
		title: i18n.t("pool.switchTitle", { model: model.name || id }),
		message: i18n.t("pool.consent") + (model.rates ? "\n" + i18n.t("pool.cachePrices", { ...model.rates }) : ""),
		confirmLabel: i18n.t("pool.switch"),
	});
	if (!agreed) return false;
	await sendCommandAwait({ type: "set_model", provider: "pizza-api", modelId: id, pizzaAccount: state.owner, pizzaRoute: model.native.route });
	return true;
}

export function usePool(providing = false, usingPizza = false) {
	const [state, setState] = useState<InferenceState>();
	const [pending, setPending] = useState(false);
	const seq = useRef(0);
	const request = useCallback(async (action: InferenceRequest = { op: "status" }) => {
		const revision = ++seq.current;
		setPending(true);
		try {
			const result = await inferenceRequest(action.op === "pause" ? { ...action, local: true } : action);
			if (seq.current === revision) setState(previous => {
				if ((action.op === "local" || action.op === "pause") && result.owner && result.owner === previous?.owner) {
					// Local reads and emergency pauses deliberately skip the network.
					// Keep the last catalog restrictions until status is refreshed.
					const pool = previous.pool;
					const allowed = pool && !pool.dynamic ? new Set(pool.models.map(m => m.id)) : undefined;
					const offers = result.offers?.map(o => allowed && !allowed.has(o.model) && !o.disabled
						? { ...o, disabled: "unlisted" as const, revision: undefined } : o);
					return { ...result, offers, pool, error: result.error ?? previous.error };
				}
				return result;
			});
			return result;
		} catch {
			if (seq.current === revision) setState(previous => ({
				serving: previous?.serving ?? false, busy: previous?.busy ?? 0, offers: previous?.offers, error: "unavailable",
			}));
		} finally {
			if (seq.current === revision) setPending(false);
		}
	}, []);
	useEffect(() => {
		if (!isTauri()) return;
		// Read configured credentials and serving state from Main first. Opening
		// or editing a direct provider must not trigger any pool traffic.
		const local = request({ op: "local" });
		const revision = seq.current;
		void local.then(snapshot => {
			if ((providing || usingPizza) && snapshot?.owner && seq.current === revision) void request();
		});
		return () => { seq.current++; };
	}, [request, providing, usingPizza]);
	useEffect(() => {
		if (!providing || !state?.serving || pending) return;
		const revision = seq.current;
		const timer = window.setInterval(() => {
			void inferenceRequest({ op: "heartbeat" }).then(next => {
				if (revision !== seq.current) return;
				// A whole job can start and finish between polls.
				if (!next.serving || next.activeCount !== state.activeCount || next.activity !== state.activity || next.busy !== state.busy) void request();
			}).catch(() => { if (revision === seq.current) void request(); });
		}, 3000);
		return () => window.clearInterval(timer);
	}, [state?.serving, state?.activeCount, state?.activity, state?.busy, pending, request, providing]);
	return { state, pending, request, providing };
}

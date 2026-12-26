/**
 * Shared reactive store for the gateway's delegation (`_tell`) ledger.
 *
 * Hydrates once via `listGatewayTells()` and updates in real time whenever the
 * gateway broadcasts `TELL_LEDGER_UPDATED` over the event stream. Keeps a slow
 * safety-net poll while visible so older gateways without push events still
 * stay fresh.
 */

import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import {
	cancelGatewayTell,
	listGatewayTells,
	subscribeEvents,
	type GatewayTell,
	type GatewayTellStateName,
} from "./transport";

export const ACTIVE_TELL_STATES: ReadonlySet<GatewayTellStateName> = new Set([
	"delivering",
	"delivered",
	"queued",
]);

export function isTellActive(state: GatewayTellStateName): boolean {
	return ACTIVE_TELL_STATES.has(state);
}

interface StoreSnapshot {
	tells: GatewayTell[];
	loaded: boolean;
}

const EMPTY_SNAPSHOT: StoreSnapshot = { tells: [], loaded: false };
let snapshot: StoreSnapshot = EMPTY_SNAPSHOT;
const listeners = new Set<() => void>();
let activeConsumers = 0;
let unsubscribeRpc: (() => void) | null = null;
let pollTimer: ReturnType<typeof setInterval> | null = null;
let visibilityBound = false;
let receivedPush = false;
let inFlightFetch: Promise<void> | null = null;

function emit(): void {
	for (const listener of listeners) listener();
}

function setTells(next: GatewayTell[]): void {
	snapshot = { tells: next, loaded: true };
	emit();
}

function upsertTell(tell: GatewayTell): void {
	const existingIdx = snapshot.tells.findIndex((t) => t.messageId === tell.messageId);
	const next = existingIdx >= 0
		? snapshot.tells.map((t, i) => (i === existingIdx ? tell : t))
		: [tell, ...snapshot.tells];
	next.sort((a, b) => b.updatedAt - a.updatedAt);
	setTells(next.slice(0, 50));
}

export async function refreshGatewayTells(): Promise<void> {
	if (inFlightFetch) return inFlightFetch;
	inFlightFetch = listGatewayTells()
		.then((result) => {
			setTells(result);
		})
		.catch(() => {
			if (!snapshot.loaded) setTells([]);
		})
		.finally(() => {
			inFlightFetch = null;
		});
	return inFlightFetch;
}

function onVisibilityChange(): void {
	if (typeof document !== "undefined" && !document.hidden) {
		void refreshGatewayTells();
	}
}

function startStore(): void {
	void refreshGatewayTells();
	if (!unsubscribeRpc) {
		let disposed = false;
		let realUnsub: (() => void) | null = null;
		unsubscribeRpc = () => {
			disposed = true;
			realUnsub?.();
		};
		void subscribeEvents((event) => {
			const typed = event as {
				type?: string;
				payload?: { tell?: GatewayTell; tells?: GatewayTell[] };
			};
			if (typed.type !== "TELL_LEDGER_UPDATED") return;
			receivedPush = true;
			const payload = typed.payload;
			if (Array.isArray(payload?.tells)) {
				setTells(payload.tells);
			} else if (payload?.tell) {
				upsertTell(payload.tell);
			}
		}).then((fn) => {
			if (disposed) fn();
			else realUnsub = fn;
		}).catch(() => {});
	}
	if (!pollTimer) {
		// Slow fallback poll: 15s when push is working or idle, 5s if we have
		// active tells and haven't received a push event (older gateway compat).
		pollTimer = setInterval(() => {
			if (typeof document !== "undefined" && document.hidden) return;
			const hasActive = snapshot.tells.some((t) => isTellActive(t.state));
			if (!receivedPush || hasActive) {
				void refreshGatewayTells();
			}
		}, 12_000);
	}
	if (!visibilityBound && typeof document !== "undefined") {
		document.addEventListener("visibilitychange", onVisibilityChange);
		visibilityBound = true;
	}
}

function stopStore(): void {
	if (unsubscribeRpc) {
		unsubscribeRpc();
		unsubscribeRpc = null;
	}
	if (pollTimer) {
		clearInterval(pollTimer);
		pollTimer = null;
	}
	if (visibilityBound && typeof document !== "undefined") {
		document.removeEventListener("visibilitychange", onVisibilityChange);
		visibilityBound = false;
	}
}

function subscribe(listener: () => void): () => void {
	listeners.add(listener);
	if (activeConsumers === 0) startStore();
	activeConsumers += 1;
	return () => {
		listeners.delete(listener);
		activeConsumers = Math.max(0, activeConsumers - 1);
		if (activeConsumers === 0) stopStore();
	};
}

function getSnapshot(): StoreSnapshot {
	return snapshot;
}

export function useGatewayTells(): {
	tells: GatewayTell[];
	loaded: boolean;
	activeTells: GatewayTell[];
	byMessageId: Map<string, GatewayTell>;
	refresh: () => Promise<void>;
	cancel: (messageId: string) => Promise<void>;
} {
	const current = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

	const activeTells = useMemo(
		() => current.tells.filter((t) => isTellActive(t.state)),
		[current.tells],
	);

	const byMessageId = useMemo(() => {
		const map = new Map<string, GatewayTell>();
		for (const tell of current.tells) {
			map.set(tell.messageId, tell);
		}
		return map;
	}, [current.tells]);

	const cancel = useCallback(async (messageId: string) => {
		const updated = await cancelGatewayTell(messageId);
		if (updated) {
			upsertTell(updated);
		} else {
			await refreshGatewayTells();
		}
	}, []);

	// Keep the store warm if mounted in SSR/test environments.
	useEffect(() => {
		/* subscription handled by useSyncExternalStore */
	}, []);

	return {
		tells: current.tells,
		loaded: current.loaded,
		activeTells,
		byMessageId,
		refresh: refreshGatewayTells,
		cancel,
	};
}

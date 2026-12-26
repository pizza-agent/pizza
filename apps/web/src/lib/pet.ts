/**
 * The app pet on the client: one hook every surface (in-app pet, floating
 * window, agent profile, settings) uses. State comes from the core pet
 * service over RPC (`pet_get` / `pet_action`) and live `pet_state` frames.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import type {
	RpcPetAction,
	RpcPetCatalog,
	RpcPetMood,
	RpcPetOperation,
	RpcPetSnapshot,
	RpcPetSpecies,
	RpcPetStatus,
} from "@tomsun28/pizza-protocol";
import { isTauri } from "./platform";
import { levelForXp, mergePetFrames, type Frame } from "./pet-frames";
import { sendCommandAwait, subscribePetState } from "./transport";

export type PetMood = RpcPetMood;
export type PetStatus = RpcPetStatus;
export type PetSpecies = RpcPetSpecies;
export type PetAction = RpcPetAction;
export type PetCatalog = RpcPetCatalog;
export type PetOperation = RpcPetOperation;
export type PetSnapshot = RpcPetSnapshot;
export { levelForXp, mergePetFrames } from "./pet-frames";

/** The pet's first-class settings page. */
export const PET_SETTINGS_PATH = "/settings?page=pet";

export const PET_SCALE_MIN = 0.7;
export const PET_SCALE_MAX = 1.5;

/** The pet lives with the local main agent, whatever workspace is open. */
const targetMain = () => isTauri();

type SourcedCatalog = PetCatalog & { sourceCwd?: string };

let inflightPetCatalog: Promise<SourcedCatalog> | null = null;
let lastPetCatalog: { data: SourcedCatalog; at: number } | null = null;
const PET_CATALOG_FRESH_MS = 1500;

export async function getPetCatalog(force = false): Promise<SourcedCatalog> {
	if (!force && lastPetCatalog && Date.now() - lastPetCatalog.at < PET_CATALOG_FRESH_MS) {
		return lastPetCatalog.data;
	}
	if (!inflightPetCatalog) {
		inflightPetCatalog = sendCommandAwait<PetCatalog>({ type: "pet_get" }, 8000, targetMain())
			.then((r) => {
				if (!r.data) throw new Error("Missing pet response");
				const result: SourcedCatalog = { ...r.data, sourceCwd: (r as typeof r & { _cwd?: string })._cwd };
				lastPetCatalog = { data: result, at: Date.now() };
				return result;
			})
			.finally(() => {
				inflightPetCatalog = null;
			});
	}
	return inflightPetCatalog;
}

export async function runPetAction(op: PetOperation): Promise<SourcedCatalog> {
	const r = await sendCommandAwait<PetCatalog>({ type: "pet_action", op }, 8000, targetMain());
	if (!r.data) throw new Error("Missing pet response");
	const result: SourcedCatalog = { ...r.data, sourceCwd: (r as typeof r & { _cwd?: string })._cwd };
	lastPetCatalog = { data: result, at: Date.now() };
	return result;
}

/** Plugin pet actions are slash commands steered into the main session. */
export async function runPetPluginAction(action: PetAction): Promise<void> {
	await sendCommandAwait({ type: "steer", message: action.command }, 8000, targetMain());
}

/** Desktop first paint: read the shared save before any sidecar answers. */
async function readSave(): Promise<PetStatus | null | undefined> {
	if (!isTauri()) return undefined;
	const { invoke } = await import("@tauri-apps/api/core");
	const save = await invoke<Record<string, unknown> | null>("get_pet_state");
	if (!save || save.speciesId !== "pizza") return null;
	const xp = typeof save.xp === "number" ? save.xp : 0;
	return {
		speciesId: save.speciesId,
		xp,
		level: levelForXp(xp),
		mood: "idle",
		busy: false,
		scale: typeof save.scale === "number" ? save.scale : 1,
		adoptedAt: typeof save.adoptedAt === "number" ? save.adoptedAt : Date.now(),
		floating: typeof save.floating === "boolean" ? save.floating : null,
	};
}

/** `enabled: false` skips the subscription and RPCs (non-main workspaces). */
export function usePet(enabled = true) {
	const [snapshot, setSnapshot] = useState<PetSnapshot | undefined>();
	const [catalog, setCatalog] = useState<PetSpecies[]>([]);
	const [actions, setActions] = useState<PetAction[]>([]);
	const [floating, setFloating] = useState(false);
	const [error, setError] = useState("");
	const frames = useRef(new Map<string, Frame>());

	const apply = useCallback((source: string, next: PetSnapshot) => {
		if ((frames.current.get(source)?.snapshot.revision ?? 0) > (next.revision ?? 0)) return;
		frames.current.set(source, { snapshot: next, at: Date.now() });
		setSnapshot(mergePetFrames(frames.current));
	}, []);
	const applyCatalog = useCallback((next: SourcedCatalog) => {
		apply(next.sourceCwd ?? "local", { pet: next.pet, activity: next.activity, revision: next.revision });
		setCatalog(next.catalog);
		setActions(next.actions);
		setError("");
	}, [apply]);

	const refresh = useCallback(async () => {
		try {
			applyCatalog(await getPetCatalog());
		} catch (e) {
			setError(e instanceof Error ? e.message : String(e));
		}
	}, [applyCatalog]);

	const act = useCallback(async (op: PetOperation) => {
		const next = await runPetAction(op);
		applyCatalog(next);
		return next;
	}, [applyCatalog]);

	useEffect(() => {
		if (!enabled) return;
		let disposed = false;
		const cleanups: Array<() => void> = [];
		const add = (fn: () => void) => { if (disposed) fn(); else cleanups.push(fn); };
		void readSave()
			.then((pet) => { if (!disposed && pet !== undefined && frames.current.size === 0) setSnapshot((s) => s ?? { pet, activity: { mood: "idle", busy: false } }); })
			.catch(() => {});
		void subscribePetState((frame) => {
			// A remote workspace reports another machine's save.
			if (disposed || frame._cwd?.startsWith("remote://")) return;
			apply(frame._cwd ?? "local", { pet: (frame.pet as PetStatus | null) ?? null, activity: frame.activity as PetSnapshot["activity"], revision: typeof frame.revision === "number" && Number.isFinite(frame.revision) ? frame.revision : undefined });
		}).then(add).catch(() => {});
		void refresh();
		const staleTimer = setInterval(() => {
			if (disposed || !frames.current.size) return;
			setSnapshot((previous) => {
				const next = mergePetFrames(frames.current);
				return JSON.stringify(previous) === JSON.stringify(next) ? previous : next;
			});
		}, 2000);
		cleanups.push(() => clearInterval(staleTimer));
		const onFocus = () => { void refresh(); };
		window.addEventListener("focus", onFocus);
		cleanups.push(() => window.removeEventListener("focus", onFocus));
		if (isTauri()) {
			void import("@tauri-apps/api/event")
				.then(({ listen }) => listen<{ open: boolean }>("pet_window_state", (e) => { if (!disposed) setFloating(e.payload.open); }))
				.then(add).catch(() => {});
			void import("@tauri-apps/api/core")
				.then(({ invoke }) => invoke<boolean>("get_pet_window_state"))
				.then((open) => { if (!disposed) setFloating(open); }).catch(() => {});
		}
		return () => { disposed = true; cleanups.forEach((fn) => fn()); };
	}, [apply, refresh, enabled]);

	return {
		pet: snapshot?.pet ?? null,
		activity: snapshot?.activity,
		loaded: snapshot !== undefined,
		floating,
		catalog,
		actions,
		error,
		refresh,
		act,
	};
}

export type PetState = ReturnType<typeof usePet>;

/** Desktop window commands for the floating pet. */
export async function invokePetWindow(command: "toggle_pet_window" | "dock_pet_window" | "close_pet_window" | "open_pet_settings"): Promise<void> {
	if (!isTauri()) return;
	const { invoke } = await import("@tauri-apps/api/core");
	await invoke(command);
}

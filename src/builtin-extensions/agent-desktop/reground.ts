/**
 * Local target re-grounding and deferred target resolution for `_desktop`.
 *
 * Allows a planned sequence of low-risk actions from a snapshot (e.g. type +
 * click Search, or clicking multiple independent controls) to execute without
 * an extra LLM round-trip between each step, while strictly verifying target
 * identity, window/surface continuity, overlay absence, and non-destructiveness.
 *
 * Also resolves event-driven `--target <role:name>` actions against a live
 * snapshot once an asynchronous UI element (such as a menu item) appears.
 */

import { isDestructiveAction, isDestructiveName, isWebRole, type TargetSpec } from "./policy.js";

export interface DesktopElementBounds {
	x: number;
	y: number;
	width: number;
	height: number;
}

export interface DesktopElementIdentity {
	refId: string;
	localRef: string;
	role: string;
	name?: string;
	description?: string;
	identifier?: string;
	states: string[];
	/** Structural ancestor chain (e.g. ["window:Notes", "group:Toolbar"]). */
	path: string[];
	bounds?: DesktopElementBounds;
	web?: boolean;
}

export interface DesktopSnapshotRecord {
	snapshotId: string;
	app?: string;
	surface?: string;
	windowKey?: string;
	/** A partial index cannot prove that a match is unique. */
	incomplete?: boolean;
	/** A previous mutation failed. This plan cannot continue automatically. */
	stopped?: boolean;
	surfaces: string[];
	/** Elements indexed by full ref_id (`@s1:e2`). */
	elements: Record<string, DesktopElementIdentity>;
	/** Refs from this snapshot that were already mutated. */
	actedRefs: string[];
	/** Subcommands already executed per ref in this snapshot (allows e.g. focus/clear -> type). */
	actedOps?: Record<string, string[]>;
	/** Number of consecutive re-grounded mutations anchored to this snapshot. */
	regroundCount: number;
}

export type RegroundResult =
	| {
			ok: true;
			resolvedRef: string;
			tier: "identifier" | "path" | "unique_window";
			candidate: DesktopElementIdentity;
	  }
	| {
			ok: false;
			code: "STALE_REF" | "AMBIGUOUS_TARGET";
			reason: string;
			message: string;
	  };

export type ResolveTargetResult =
	| {
			ok: true;
			resolvedRef: string;
			candidate: DesktopElementIdentity;
	  }
	| {
			ok: false;
			code: "ELEMENT_NOT_FOUND" | "AMBIGUOUS_TARGET" | "ACTION_FAILED";
			retryable: boolean;
			reason: string;
			message: string;
	  };

/** Maximum number of consecutive re-grounded mutations from one base snapshot. */
export const MAX_REGROUND_CHAIN = 6;

/** Maximum number of recent snapshots retained per thread for re-grounding lineage. */
export const MAX_RECENT_SNAPSHOTS = 8;

const PREP_ACTIONS_BEFORE_TEXT = new Set(["click", "focus", "clear"]);
const TEXT_INPUT_ACTIONS = new Set(["type", "set-value"]);

/**
 * Whether `subcommand` is blocked because `oldRef` was already acted on in
 * `snapshot`. Repeating the same action (e.g. click -> click) requires a fresh
 * snapshot or explicit `--reground`, while natural prep -> input pairs
 * (click/focus/clear -> type/set-value) on the same field are permitted once.
 */
export function isRefAlreadyActedFor(
	snapshot: DesktopSnapshotRecord,
	oldRef: string,
	subcommand: string,
): boolean {
	if (!snapshot.actedRefs.includes(oldRef)) return false;
	const ops = snapshot.actedOps?.[oldRef];
	if (!ops || ops.length === 0) return true;
	const sub = subcommand.toLowerCase();
	if (TEXT_INPUT_ACTIONS.has(sub) && ops.every((op) => PREP_ACTIONS_BEFORE_TEXT.has(op))) {
		return false;
	}
	return true;
}

const BLOCKING_OVERLAY_SURFACES = new Set(["alert", "sheet", "popover", "dialog", "modal"]);
const REF_PATTERN = /^@([A-Za-z0-9]+):(e\d+)$/;

function norm(value: string | undefined): string {
	return (value ?? "").trim().toLowerCase();
}

function cleanOptionalString(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : undefined;
}

function extractBounds(value: unknown): DesktopElementBounds | undefined {
	if (!value || typeof value !== "object") return undefined;
	const rec = value as Record<string, unknown>;
	const x = Number(rec.x);
	const y = Number(rec.y);
	const width = Number(rec.width);
	const height = Number(rec.height);
	if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(width) && Number.isFinite(height)) {
		return { x, y, width, height };
	}
	return undefined;
}

function extractStates(record: Record<string, unknown>): string[] {
	const states: string[] = [];
	if (Array.isArray(record.states)) {
		for (const item of record.states) {
			if (typeof item === "string" && item.trim()) {
				states.push(item.trim().toLowerCase());
			}
		}
	}
	if (record.enabled === false && !states.includes("disabled")) {
		states.push("disabled");
	}
	return states;
}

function extractIdentifier(record: Record<string, unknown>): string | undefined {
	const native = record.native_id;
	if (native && typeof native === "object") {
		const { kind, value } = native as Record<string, unknown>;
		const id = cleanOptionalString(value) ?? (typeof value === "number" ? String(value) : undefined);
		if (id) return JSON.stringify([cleanOptionalString(kind) ?? "native", id]);
	}
	for (const key of ["identifier", "native_id", "ax_identifier", "automation_id", "dom_id"]) {
		const candidate = cleanOptionalString(record[key]);
		if (candidate) return candidate;
	}
	return undefined;
}

function pathSegment(record: Record<string, unknown>): string {
	const role = norm(typeof record.role === "string" ? record.role : "node") || "node";
	const name = cleanOptionalString(record.name);
	return name ? `${role}:${norm(name)}` : role;
}

function isDisabled(element: DesktopElementIdentity): boolean {
	return element.states.includes("disabled") || element.states.includes("unavailable");
}

function hasReliableIdentity(element: DesktopElementIdentity): boolean {
	return Boolean(element.identifier || element.name || element.description);
}

/**
 * Extract rich element identities (including ancestor structural paths) from
 * an agent-desktop snapshot tree or find matches payload.
 */
export function extractElementIdentities(
	rawTree: unknown,
	limit = 400,
): { elements: Record<string, DesktopElementIdentity>; windowKey?: string; incomplete: boolean } {
	const elements: Record<string, DesktopElementIdentity> = {};
	let count = 0;
	let incomplete = false;
	let windowKey: string | undefined;

	const visit = (node: unknown, ancestors: string[]): void => {
		if (!node || incomplete) return;
		if (Array.isArray(node)) {
			for (const item of node) {
				if (incomplete) break;
				visit(item, ancestors);
			}
			return;
		}
		if (typeof node !== "object") return;
		const record = node as Record<string, unknown>;
		const role = cleanOptionalString(record.role) ?? "node";
		const name = cleanOptionalString(record.name);

		if (windowKey === undefined && ancestors.length === 0 && (norm(role) === "window" || norm(role) === "axwindow")) {
			const id = cleanOptionalString(record.window_id);
			windowKey = id ? `wid:${id}` : name ? `window:${norm(name)}` : undefined;
		}

		if (typeof record.ref_id === "string") {
			const match = REF_PATTERN.exec(record.ref_id);
			if (!match || count >= limit || elements[record.ref_id]) {
				incomplete = true;
				return;
			}
			const explicitPath = Array.isArray(record.path)
				? record.path.filter((item): item is string => typeof item === "string" && item.trim().length > 0).map(norm)
				: ancestors;
			elements[record.ref_id] = {
				refId: record.ref_id,
				localRef: match[2]!,
				role,
				name,
				description: cleanOptionalString(record.description),
				identifier: extractIdentifier(record),
				states: extractStates(record),
				path: explicitPath,
				bounds: extractBounds(record.bounds),
				web: isWebRole(role),
			};
			count += 1;
		}

		const nextAncestors = [...ancestors, pathSegment(record)];
		if (Array.isArray(record.children)) {
			for (const child of record.children) {
				if (incomplete) break;
				visit(child, nextAncestors);
			}
		}
		if (Array.isArray(record.matches)) {
			for (const matchItem of record.matches) {
				if (incomplete) break;
				visit(matchItem, nextAncestors);
			}
		}
	};

	visit(rawTree, []);
	return { elements, windowKey, incomplete };
}

/**
 * Normalize `data.surfaces` from agent-desktop envelopes.
 * Real agent-desktop v1.3+ returns objects like `{ id, type: "sheet", title: "alert" }`,
 * while older/simulated envelopes may return plain strings like `"sheet"`.
 */
export function extractSurfaceTokens(raw: unknown): string[] {
	if (!Array.isArray(raw)) return [];
	const tokens: string[] = [];
	const push = (value: unknown) => {
		if (typeof value !== "string") return;
		const cleaned = norm(value);
		if (cleaned && !tokens.includes(cleaned)) tokens.push(cleaned);
	};
	for (const item of raw) {
		if (typeof item === "string") {
			push(item);
		} else if (item && typeof item === "object") {
			const rec = item as Record<string, unknown>;
			push(rec.type);
			push(rec.surface);
			push(rec.kind);
			push(rec.title);
		}
	}
	return tokens;
}

/**
 * Build a DesktopSnapshotRecord from a parsed agent-desktop snapshot/find envelope data object.
 */
export function buildSnapshotRecord(
	data: Record<string, unknown>,
	surface: string | undefined,
	fallbackApp?: string,
	extraSurfaces?: readonly string[],
): DesktopSnapshotRecord | undefined {
	const snapshotId = cleanOptionalString(data.snapshot_id);
	if (!snapshotId) return undefined;
	const rawTree = data.tree ?? data.matches ?? data.match;
	const { elements, windowKey: treeWindowKey, incomplete } = extractElementIdentities(rawTree);
	const window = data.window as { id?: unknown } | undefined;
	const windowId = window?.id ?? data.window_id;
	const explicitWindowId = cleanOptionalString(windowId) ?? (typeof windowId === "number" ? String(windowId) : undefined);
	const reportedCount = data.ref_count ?? data.total_matches;
	const surfaces = extractSurfaceTokens(data.surfaces);
	if (extraSurfaces) {
		for (const item of extraSurfaces) {
			const cleaned = norm(item);
			if (cleaned && !surfaces.includes(cleaned)) surfaces.push(cleaned);
		}
	}
	return {
		snapshotId,
		app: cleanOptionalString(data.app) ?? fallbackApp,
		surface: surface ? norm(surface) : undefined,
		windowKey: explicitWindowId ? `wid:${explicitWindowId}` : treeWindowKey,
		incomplete: incomplete || data.complete === false || data.truncated === true ||
			(typeof reportedCount === "number" && reportedCount > Object.keys(elements).length),
		surfaces,
		elements,
		actedRefs: [],
		regroundCount: 0,
	};
}

function samePath(a: readonly string[], b: readonly string[]): boolean {
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) {
		if (a[i] !== b[i]) return false;
	}
	return true;
}

function matchesRoleNameDesc(candidate: DesktopElementIdentity, original: DesktopElementIdentity): boolean {
	if (norm(candidate.role) !== norm(original.role)) return false;
	if (norm(candidate.name) !== norm(original.name)) return false;
	if (original.description !== undefined && norm(candidate.description) !== norm(original.description)) {
		return false;
	}
	return true;
}

/**
 * Re-ground a ref from an earlier snapshot in the same thread onto the latest
 * snapshot, enforcing strict identity, window/surface continuity, overlay
 * absence, and non-destructive policy checks.
 */
export function regroundRef(options: {
	subcommand: string;
	args: readonly string[];
	oldRef: string;
	originalSnapshot: DesktopSnapshotRecord;
	freshSnapshot: DesktopSnapshotRecord;
	explicitReground?: boolean;
}): RegroundResult {
	const { subcommand, args, oldRef, originalSnapshot, freshSnapshot, explicitReground } = options;
	const original = originalSnapshot.elements[oldRef];
	if (!original) {
		return {
			ok: false,
			code: "STALE_REF",
			reason: "missing_original_element",
			message: `Ref ${oldRef} is not indexed in snapshot ${originalSnapshot.snapshotId}. Run _desktop snapshot again.`,
		};
	}

	if (!explicitReground && isRefAlreadyActedFor(originalSnapshot, oldRef, subcommand)) {
		return {
			ok: false,
			code: "STALE_REF",
			reason: "already_acted",
			message: `Ref ${oldRef} was already used for an action. Run _desktop snapshot again before repeating it (or pass --reground if intentional).`,
		};
	}

	if (originalSnapshot.regroundCount >= MAX_REGROUND_CHAIN) {
		return {
			ok: false,
			code: "STALE_REF",
			reason: "reground_limit",
			message: `Exceeded the maximum of ${MAX_REGROUND_CHAIN} consecutive re-grounded actions from snapshot ${originalSnapshot.snapshotId}. Run _desktop snapshot to refresh.`,
		};
	}

	// Never automatically re-ground destructive actions — they require a fresh snapshot and explicit ref.
	if (isDestructiveAction(subcommand, { args: [...args], targetNames: original.name ? [original.name] : [] })) {
		return {
			ok: false,
			code: "STALE_REF",
			reason: "destructive_requires_fresh_snapshot",
			message: `Destructive action on "${original.name ?? oldRef}" cannot be automatically re-grounded. Run _desktop snapshot and use the fresh ref.`,
		};
	}

	if (!hasReliableIdentity(original)) {
		return {
			ok: false,
			code: "STALE_REF",
			reason: "insufficient_identity",
			message: `Ref ${oldRef} (${original.role}) has no accessible name, description, or native identifier and cannot be safely re-grounded.`,
		};
	}

	// App, surface, and window continuity checks.
	if (originalSnapshot.app && freshSnapshot.app && norm(originalSnapshot.app) !== norm(freshSnapshot.app)) {
		return {
			ok: false,
			code: "STALE_REF",
			reason: "app_changed",
			message: `Active app changed from ${originalSnapshot.app} to ${freshSnapshot.app}. Run _desktop snapshot before continuing.`,
		};
	}
	if ((originalSnapshot.surface ?? "window") !== (freshSnapshot.surface ?? "window")) {
		return {
			ok: false,
			code: "STALE_REF",
			reason: "surface_changed",
			message: `Active surface changed from ${originalSnapshot.surface ?? "window"} to ${freshSnapshot.surface ?? "window"}. Run _desktop snapshot before continuing.`,
		};
	}
	if (originalSnapshot.windowKey !== freshSnapshot.windowKey) {
		return {
			ok: false,
			code: "STALE_REF",
			reason: "window_changed",
			message: `Target window changed (${originalSnapshot.windowKey} -> ${freshSnapshot.windowKey}). Run _desktop snapshot before continuing.`,
		};
	}

	// Stop if a new blocking overlay (alert/sheet/popover/dialog) appeared.
	const origSurfaces = new Set(originalSnapshot.surfaces);
	const newBlockingOverlay = freshSnapshot.surfaces.find(
		(surface) => BLOCKING_OVERLAY_SURFACES.has(surface) && !origSurfaces.has(surface),
	);
	if (newBlockingOverlay) {
		return {
			ok: false,
			code: "STALE_REF",
			reason: "unexpected_overlay",
			message: `An unexpected overlay (${newBlockingOverlay}) appeared since snapshot ${originalSnapshot.snapshotId}. Run _desktop snapshot to inspect it before acting.`,
		};
	}

	if (originalSnapshot.incomplete || freshSnapshot.incomplete) {
		return {
			ok: false, code: "AMBIGUOUS_TARGET", reason: "incomplete_index",
			message: "Cannot confirm a unique control in a partial snapshot. Take a narrower snapshot and use its fresh ref.",
		};
	}

	const freshList = Object.values(freshSnapshot.elements);
	const origList = Object.values(originalSnapshot.elements);

	let matched: DesktopElementIdentity | undefined;
	let tier: "identifier" | "path" | "unique_window" | undefined;

	// Tier 1: Native identifier + role (+ name if present).
	if (original.identifier) {
		const idMatches = freshList.filter(
			(candidate) =>
				candidate.identifier === original.identifier &&
				norm(candidate.role) === norm(original.role) &&
				(!original.name || norm(candidate.name) === norm(original.name)),
		);
		if (idMatches.length > 1) {
			return {
				ok: false,
				code: "AMBIGUOUS_TARGET",
				reason: "ambiguous_identifier",
				message: `Multiple controls matched identifier "${original.identifier}" in snapshot ${freshSnapshot.snapshotId}. Run _desktop snapshot to disambiguate.`,
			};
		}
		if (idMatches.length === 0) {
			// A name or path can be reused by a replacement control.
			return {
				ok: false, code: "STALE_REF", reason: "identifier_changed",
				message: `Native identifier for ${oldRef} changed or disappeared. Take a fresh snapshot before continuing.`,
			};
		}
		matched = idMatches[0];
		tier = "identifier";
	}

	// Tier 2: Role + name (+ description) + exact structural ancestor path.
	if (!matched && (original.name || original.description)) {
		const origAtPath = origList.filter(
			(item) => matchesRoleNameDesc(item, original) && samePath(item.path, original.path),
		);
		const freshAtPath = freshList.filter(
			(candidate) => matchesRoleNameDesc(candidate, original) && samePath(candidate.path, original.path),
		);
		if (freshAtPath.length > 1 || origAtPath.length > 1) {
			return {
				ok: false,
				code: "AMBIGUOUS_TARGET",
				reason: "ambiguous_path",
				message: `Multiple matching controls (${original.role} "${original.name ?? original.description}") exist at the same path. Run _desktop snapshot to disambiguate.`,
			};
		}
		if (freshAtPath.length === 1 && origAtPath.length === 1) {
			matched = freshAtPath[0];
			tier = "path";
		}
	}

	// Tier 3: Globally unique role + name (+ description) in both original and fresh snapshots.
	if (!matched && (original.name || original.description)) {
		const origGlobal = origList.filter((item) => matchesRoleNameDesc(item, original));
		const freshGlobal = freshList.filter((candidate) => matchesRoleNameDesc(candidate, original));
		if (freshGlobal.length > 1 || origGlobal.length > 1) {
			return {
				ok: false,
				code: "AMBIGUOUS_TARGET",
				reason: "ambiguous_target",
				message: `Control ${original.role} "${original.name ?? original.description}" is not unique in the window. Run _desktop snapshot to disambiguate.`,
			};
		}
		if (freshGlobal.length === 1 && origGlobal.length === 1) {
			matched = freshGlobal[0];
			tier = "unique_window";
		}
	}

	if (!matched || !tier) {
		return {
			ok: false,
			code: "STALE_REF",
			reason: "target_not_found",
			message: `Target ${oldRef} (${original.role}${original.name ? ` "${original.name}"` : ""}) could not be re-grounded in snapshot ${freshSnapshot.snapshotId}. Run _desktop snapshot.`,
		};
	}

	if (isDisabled(matched)) {
		return {
			ok: false,
			code: "STALE_REF",
			reason: "target_disabled",
			message: `Target ${matched.refId} (${matched.role}${matched.name ? ` "${matched.name}"` : ""}) is currently disabled.`,
		};
	}

	if (originalSnapshot.stopped && !explicitReground) {
		return {
			ok: false, code: "STALE_REF", reason: "sequence_stopped",
			message: "A prior desktop action failed. Take a fresh snapshot before continuing.",
		};
	}

	// Defense-in-depth: never act if the matched live target has a destructive accessible name.
	if (isDestructiveName(matched.name)) {
		return {
			ok: false,
			code: "STALE_REF",
			reason: "destructive_target",
			message: `Matched target "${matched.name}" is destructive and cannot be automatically re-grounded. Run _desktop snapshot and confirm explicitly.`,
		};
	}

	return {
		ok: true,
		resolvedRef: matched.refId,
		tier,
		candidate: matched,
	};
}

/**
 * Resolve a deferred `--target <role:name>` selector against a live snapshot.
 * Requires an exact, unambiguous match on an enabled element.
 */
export function resolveTargetInSnapshot(
	spec: TargetSpec,
	snapshot: DesktopSnapshotRecord,
): ResolveTargetResult {
	const wantedName = norm(spec.name);
	if (snapshot.incomplete) {
		return {
			ok: false, code: "AMBIGUOUS_TARGET", retryable: false, reason: "incomplete_index",
			message: "Cannot confirm a unique target in a partial snapshot. Take a narrower snapshot and use an explicit ref.",
		};
	}
	if (!wantedName) {
		return {
			ok: false,
			code: "ELEMENT_NOT_FOUND",
			retryable: false,
			reason: "empty_target",
			message: "Target selector must include a non-empty accessible name.",
		};
	}

	const matches = Object.values(snapshot.elements).filter((element) => {
		if (spec.role && norm(element.role) !== spec.role) return false;
		return norm(element.name) === wantedName;
	});

	if (matches.length === 0) {
		return {
			ok: false,
			code: "ELEMENT_NOT_FOUND",
			retryable: true,
			reason: "not_yet_present",
			message: `Target "${spec.raw}" was not found in snapshot ${snapshot.snapshotId}.`,
		};
	}

	if (matches.length > 1) {
		return {
			ok: false,
			code: "AMBIGUOUS_TARGET",
			retryable: false,
			reason: "ambiguous_target",
			message: `Multiple elements (${matches.length}) matched target "${spec.raw}" in snapshot ${snapshot.snapshotId}. Run _desktop snapshot to disambiguate.`,
		};
	}

	const candidate = matches[0]!;
	if (isDisabled(candidate)) {
		return {
			ok: false,
			code: "ACTION_FAILED",
			retryable: true,
			reason: "target_disabled",
			message: `Target "${spec.raw}" (${candidate.refId}) is currently disabled.`,
		};
	}

	return {
		ok: true,
		resolvedRef: candidate.refId,
		candidate,
	};
}

/** Replace every occurrence of `oldRef` in an argv array with `newRef`. */
export function replaceRefInArgs(args: readonly string[], oldRef: string, newRef: string): string[] {
	return args.map((token) => (token === oldRef ? newRef : token.includes(oldRef) ? token.split(oldRef).join(newRef) : token));
}

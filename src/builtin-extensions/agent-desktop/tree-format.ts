/**
 * Compact hierarchical tree formatter, query filter, incremental tree diff,
 * and post-action verification for `_desktop` snapshots.
 *
 * Replaces 40KB pretty-printed flat JSON arrays with indented accessibility
 * tree text (~4-6x fewer tokens) while preserving hierarchy, states, skeleton
 * children_count, and explicit truncation markers.
 */

import { isWebRole, SECRET_NAME_KEY } from "./policy.js";

export interface FormattedDesktopTree {
	text: string;
	shownCount: number;
	totalObserved: number;
	truncated: boolean;
	/** Ordered local ref keys (`e1`, `e2`, ...) for structural diffing. */
	orderedKeys: string[];
	/** Map from local ref key (`e1`) to normalized single-line node signature (without snapshot prefix). */
	linesByLocalRef: Record<string, string>;
}

export interface FormatDesktopTreeOptions {
	maxNodes?: number;
	maxDepth?: number;
	query?: string;
}

export interface DesktopTreeSnapshotState {
	orderedKeys: string[];
	linesByLocalRef: Record<string, string>;
}

export interface DesktopTreeDiffResult {
	kind: "unchanged" | "diff" | "full";
	text: string;
	changedCount: number;
}

const DEFAULT_MAX_NODES = 400;
const DEFAULT_MAX_DEPTH = 12;

function localRefOf(refId: string): string | undefined {
	const idx = refId.lastIndexOf(":");
	return idx >= 0 ? refId.slice(idx + 1) : undefined;
}

function cleanText(raw: string, maxLen: number): string {
	const collapsed = raw.replace(/\s+/g, " ").trim();
	return collapsed.length > maxLen ? `${collapsed.slice(0, maxLen)}…` : collapsed;
}

function formatNodeSignature(record: Record<string, unknown>, includeSnapshotRef: boolean): { line: string; localRef?: string } {
	const role = typeof record.role === "string" ? record.role : "node";
	const refId = typeof record.ref_id === "string" ? record.ref_id : undefined;
	const localRef = refId ? localRefOf(refId) : undefined;
	const name = typeof record.name === "string" ? cleanText(record.name, 120) : "";
	const description = typeof record.description === "string" ? cleanText(record.description, 100) : "";

	const bits: string[] = [];
	if (Array.isArray(record.states)) {
		for (const state of record.states) {
			if (typeof state === "string" && state) bits.push(state);
		}
	}
	if (typeof record.value === "string" && record.value.length > 0 && !isWebRole(role)) {
		const isSecret = SECRET_NAME_KEY.test(name) || SECRET_NAME_KEY.test(role);
		bits.push(`value=${isSecret ? "[redacted]" : cleanText(record.value, 120)}`);
	}
	if (typeof record.children_count === "number" && record.children_count > 0) {
		bits.push(`children=${record.children_count}`);
	}
	if (record.subtree_truncated === true) {
		bits.push("truncated");
	}

	const refPart = refId ? (includeSnapshotRef ? ` [${refId}]` : ` [${localRef ?? refId}]`) : "";
	const label = name || (description ? `(${description})` : "");
	const descPart = name && description && description.toLowerCase() !== name.toLowerCase() ? ` (${description})` : "";
	const labelPart = label ? ` ${label}${descPart}` : "";
	const statePart = bits.length > 0 ? ` [${bits.join(" ")}]` : "";

	return {
		line: `${role}${refPart}${labelPart}${statePart}`,
		localRef,
	};
}

function countSubtreeNodes(node: unknown): number {
	if (!node || typeof node !== "object") return 0;
	if (Array.isArray(node)) {
		let total = 0;
		for (const item of node) total += countSubtreeNodes(item);
		return total;
	}
	const record = node as Record<string, unknown>;
	let total = 1;
	if (Array.isArray(record.children)) {
		for (const child of record.children) total += countSubtreeNodes(child);
	}
	return total;
}

function nodeMatchesQuery(record: Record<string, unknown>, needle: string): boolean {
	const fields = [record.role, record.name, record.description, record.value, record.ref_id];
	for (const field of fields) {
		if (typeof field === "string" && field.toLowerCase().includes(needle)) return true;
	}
	return false;
}

function filterTreeByQuery(node: unknown, needle: string): unknown | null {
	if (!node || typeof node !== "object") return null;
	if (Array.isArray(node)) {
		const kept = node.map((item) => filterTreeByQuery(item, needle)).filter((item) => item !== null);
		return kept.length > 0 ? kept : null;
	}
	const record = node as Record<string, unknown>;
	const selfMatch = nodeMatchesQuery(record, needle);
	const rawChildren = Array.isArray(record.children) ? record.children : undefined;
	if (selfMatch) return record;
	if (!rawChildren) return null;
	const keptChildren = rawChildren.map((child) => filterTreeByQuery(child, needle)).filter((child) => child !== null);
	if (keptChildren.length === 0) return null;
	return { ...record, children: keptChildren };
}

function isUnnamedWrapper(record: Record<string, unknown>): boolean {
	if (typeof record.ref_id === "string") return false;
	if (typeof record.name === "string" && record.name.trim()) return false;
	if (typeof record.value === "string" && record.value.trim()) return false;
	if (typeof record.children_count === "number" && record.children_count > 0) return false;
	const role = typeof record.role === "string" ? record.role.toLowerCase() : "";
	return role === "group" || role === "generic" || role === "unknown" || role === "";
}

/**
 * Render an agent-desktop tree or matches array into compact indented text.
 */
export function formatDesktopTree(root: unknown, options: FormatDesktopTreeOptions = {}): FormattedDesktopTree {
	const maxNodes = options.maxNodes ?? DEFAULT_MAX_NODES;
	const maxDepth = options.maxDepth ?? DEFAULT_MAX_DEPTH;
	const query = options.query?.trim().toLowerCase();

	const source = query ? filterTreeByQuery(root, query) : root;
	const lines: string[] = [];
	const orderedKeys: string[] = [];
	const linesByLocalRef: Record<string, string> = {};
	let shownCount = 0;
	let totalObserved = 0;
	let truncated = false;

	const recordRef = (record: Record<string, unknown>) => {
		if (typeof record.ref_id !== "string") return;
		const sig = formatNodeSignature(record, false);
		if (sig.localRef) {
			orderedKeys.push(sig.localRef);
			linesByLocalRef[sig.localRef] = sig.line;
		}
	};

	const visit = (node: unknown, depth: number, nearestParentRef?: string) => {
		if (!node || typeof node !== "object") return;
		if (Array.isArray(node)) {
			for (let i = 0; i < node.length; i++) {
				if (shownCount >= maxNodes) {
					truncated = true;
					const remaining = node.slice(i).reduce((sum, item) => sum + countSubtreeNodes(item), 0);
					totalObserved += remaining;
					const hint = nearestParentRef ? ` (use --root ${nearestParentRef} or --query <text>)` : " (use --skeleton or --query <text>)";
					lines.push(`${"  ".repeat(Math.min(depth, maxDepth))}... ${remaining} more not shown${hint}`);
					return;
				}
				visit(node[i], depth, nearestParentRef);
			}
			return;
		}

		const record = node as Record<string, unknown>;
		const children = Array.isArray(record.children) ? record.children : [];

		// Collapse noisy unnamed wrapper groups without refs so indentation stays shallow.
		if (isUnnamedWrapper(record) && children.length > 0) {
			visit(children, depth, nearestParentRef);
			return;
		}

		totalObserved += 1;
		recordRef(record);

		if (shownCount >= maxNodes) {
			truncated = true;
			return;
		}

		const indent = "  ".repeat(Math.min(depth, maxDepth));
		const { line } = formatNodeSignature(record, true);
		lines.push(`${indent}${line}`);
		shownCount += 1;

		const refForChildren = typeof record.ref_id === "string" ? record.ref_id : nearestParentRef;
		if (children.length > 0) {
			if (depth >= maxDepth) {
				truncated = true;
				const remaining = children.reduce((sum, child) => sum + countSubtreeNodes(child), 0);
				totalObserved += remaining;
				const hint = refForChildren ? ` (use --root ${refForChildren})` : "";
				lines.push(`${indent}  ... ${remaining} deeper nodes not shown${hint}`);
				return;
			}
			for (let i = 0; i < children.length; i++) {
				if (shownCount >= maxNodes) {
					truncated = true;
					const remaining = children.slice(i).reduce((sum, child) => sum + countSubtreeNodes(child), 0);
					totalObserved += remaining;
					const hint = refForChildren ? ` (use --root ${refForChildren} or --query <text>)` : " (use --query <text>)";
					lines.push(`${indent}  ... ${remaining} more not shown${hint}`);
					return;
				}
				visit(children[i], depth + 1, refForChildren);
			}
		}
	};

	if (source !== null && source !== undefined) {
		visit(source, 0, undefined);
	}

	return {
		text: lines.length > 0 ? lines.join("\n") : query ? `(no elements matching "${options.query}")` : "(empty tree)",
		shownCount,
		totalObserved,
		truncated,
		orderedKeys,
		linesByLocalRef,
	};
}

/**
 * Orca-inspired incremental diff between consecutive desktop snapshots.
 *
 * When the set of element refs keeps the same local keys (only values/states/names
 * changed, with no structural additions or removals), emits only `~` changed lines
 * (or "No change in the accessibility tree") and notes that unchanged refs retain
 * their `eN` index under the new snapshot id. When elements are added, removed, or
 * reordered, returns the full compact tree so locations stay unambiguous.
 */
export function diffDesktopSnapshots(
	prev: DesktopTreeSnapshotState | undefined,
	next: FormattedDesktopTree,
	nextSnapshotId: string,
): DesktopTreeDiffResult {
	if (!prev || prev.orderedKeys.length === 0) {
		return { kind: "full", text: next.text, changedCount: next.orderedKeys.length };
	}

	const sameStructure =
		prev.orderedKeys.length === next.orderedKeys.length &&
		prev.orderedKeys.every((key, i) => key === next.orderedKeys[i]);

	if (!sameStructure) {
		return { kind: "full", text: next.text, changedCount: next.orderedKeys.length };
	}

	const changed: string[] = [];
	for (const key of next.orderedKeys) {
		const before = prev.linesByLocalRef[key];
		const after = next.linesByLocalRef[key];
		if (before !== after && after !== undefined) {
			// Rewrite local `[eN]` to full `[@<snapshotId>:eN]` so the model can act directly.
			const qualified = after.replace(`[${key}]`, `[@${nextSnapshotId}:${key}]`);
			changed.push(`~ ${qualified}`);
		}
	}

	if (changed.length === 0) {
		return {
			kind: "unchanged",
			text: `No change in the accessibility tree (unchanged refs keep their eN index under @${nextSnapshotId}:eN)`,
			changedCount: 0,
		};
	}

	// If more than half of the tree changed, sending the full tree is clearer.
	if (changed.length > Math.max(10, Math.floor(next.orderedKeys.length * 0.5))) {
		return { kind: "full", text: next.text, changedCount: changed.length };
	}

	return {
		kind: "diff",
		text: [
			`Tree diff (unchanged refs keep their eN index under @${nextSnapshotId}:eN):`,
			...changed,
		].join("\n"),
		changedCount: changed.length,
	};
}

export type ActionVerification =
	| "verified"
	| "verified (tree_changed)"
	| "unverified (suspected_noop)"
	| "unverified (text_mismatch)"
	| "unverified";

const UI_CHANGING_ACTIONS = new Set([
	"click",
	"double-click",
	"triple-click",
	"toggle",
	"check",
	"uncheck",
	"expand",
	"collapse",
	"select",
	"scroll",
	"clear",
]);

/**
 * Separate provider call success from post-action effect verification.
 */
export function verifyDesktopAction(
	command: string,
	delivery: string | undefined,
	postStateValue: string | undefined,
	diffKind: DesktopTreeDiffResult["kind"] | undefined,
	expectedText?: string,
): ActionVerification {
	if (expectedText !== undefined && postStateValue !== undefined) {
		if (postStateValue === expectedText || postStateValue.includes(expectedText)) {
			return "verified";
		}
		return "unverified (text_mismatch)";
	}
	if (delivery === "delivered_verified") {
		return "verified";
	}
	if (diffKind === "diff" || diffKind === "full") {
		return "verified (tree_changed)";
	}
	if (diffKind === "unchanged" && UI_CHANGING_ACTIONS.has(command)) {
		return "unverified (suspected_noop)";
	}
	return "unverified";
}

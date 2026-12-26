/** Format a CDP Accessibility.getFullAXTree payload into compact snapshot lines + refs. */

import { stripPizzaTitlePrefix } from "./indicator.js";

export interface AxValue {
	type?: string;
	value?: unknown;
}

export interface AxProperty {
	name: string;
	value?: AxValue;
}

export interface AxNode {
	nodeId: string;
	ignored?: boolean;
	role?: AxValue;
	name?: AxValue;
	value?: AxValue;
	properties?: AxProperty[];
	childIds?: string[];
	backendDOMNodeId?: number;
	frameId?: string;
}

export interface AxRef {
	backendDOMNodeId: number;
	sessionId: string;
	frameId?: string;
	role?: string;
	name?: string;
}

export interface FormatAxOptions {
	/** Keep only interactive controls + headings/dialogs/iframes/landmarks. */
	interactiveOnly?: boolean;
	/** Filter output to nodes matching this substring (case-insensitive) plus ancestors. */
	query?: string;
	/** Optional frameId to attach onto emitted refs for OOPIF coordinate mapping. */
	frameId?: string;
}

const INTERACTIVE = new Set([
	"button", "link", "textbox", "searchbox", "checkbox", "radio", "combobox",
	"listbox", "option", "menuitem", "menuitemcheckbox", "menuitemradio", "tab",
	"switch", "slider", "spinbutton", "treeitem", "menubar", "menu", "tablist",
	"scrollbar", "gridcell",
]);

const INTERACTIVE_CONTEXT = new Set([
	"heading", "dialog", "alertdialog", "alert", "form", "iframe", "Iframe",
	"WebArea", "RootWebArea", "navigation", "main", "region",
]);

const SKIP_ROLE = new Set(["none", "generic", "InlineTextBox", "LineBreak", "presentation"]);

const KEEP_ROLE = new Set([
	...INTERACTIVE,
	"heading", "img", "image", "StaticText", "paragraph", "listitem", "row",
	"cell", "columnheader", "rowheader", "navigation", "main", "form", "dialog",
	"alertdialog", "alert", "status", "tooltip", "banner", "contentinfo",
	"complementary", "article", "region", "figure", "blockquote", "code",
	"iframe", "Iframe", "WebArea", "RootWebArea",
]);

/** Roles whose accessible name usually duplicates their child StaticText verbatim. */
const DEDUPE_TEXT_ROLES = new Set([
	"button", "link", "heading", "menuitem", "menuitemcheckbox", "menuitemradio",
	"tab", "option", "checkbox", "radio", "switch", "treeitem", "columnheader", "rowheader",
]);

function str(value: AxValue | undefined): string {
	if (!value || value.value === undefined || value.value === null) return "";
	return String(value.value);
}

function flag(node: AxNode, name: string): boolean {
	const prop = node.properties?.find(p => p.name === name);
	return prop?.value?.value === true || prop?.value?.value === "true";
}

function isPasswordField(node: AxNode, name: string): boolean {
	if (/password|passcode|pin\b/i.test(name)) return true;
	const inputType = node.properties?.find(p => p.name === "inputType")?.value?.value;
	return inputType === "password";
}

function stateBits(node: AxNode, name: string): string {
	const bits: string[] = [];
	if (flag(node, "disabled")) bits.push("disabled");
	if (flag(node, "checked")) bits.push("checked");
	if (flag(node, "selected")) bits.push("selected");
	if (flag(node, "expanded")) bits.push("expanded");
	if (flag(node, "focused")) bits.push("focused");
	if (flag(node, "required")) bits.push("required");
	if (flag(node, "readonly")) bits.push("readonly");
	const value = str(node.value);
	if (value) {
		bits.push(`value=${isPasswordField(node, name) ? "[redacted]" : value.slice(0, 80)}`);
	}
	return bits.length ? ` [${bits.join(" ")}]` : "";
}

export function formatAxTree(
	nodes: AxNode[],
	sessionId: string,
	refs: Map<string, AxRef>,
	nextId: { n: number },
	indent: string,
	maxRefs: number,
	maxLines: number,
	lines: string[],
	options?: FormatAxOptions,
): { truncated: boolean } {
	if (!nodes.length) return { truncated: false };
	const byId = new Map(nodes.map(n => [n.nodeId, n]));
	const childIds = new Set(nodes.flatMap(n => n.childIds ?? []));
	const roots = nodes.filter(n => !childIds.has(n.nodeId));
	const start = roots.length ? roots : [nodes[0]!];

	const interactiveOnly = options?.interactiveOnly === true;
	const query = options?.query?.trim().toLowerCase() || undefined;
	let truncated = false;

	// When `--query` is active, precompute which nodeIds match or have matching descendants
	// so we emit only matching nodes + their ancestor chain while keeping exact refs.
	let allowedByQuery: Set<string> | undefined;
	if (query) {
		allowedByQuery = new Set<string>();
		const memo = new Map<string, boolean>();
		const check = (id: string): boolean => {
			if (memo.has(id)) return memo.get(id)!;
			const node = byId.get(id);
			if (!node) {
				memo.set(id, false);
				return false;
			}
			const role = str(node.role).toLowerCase();
			const name = str(node.name).replace(/\s+/g, " ").trim().toLowerCase();
			const val = str(node.value).toLowerCase();
			let match = role.includes(query) || name.includes(query) || val.includes(query);
			for (const child of node.childIds ?? []) {
				if (check(child)) match = true;
			}
			memo.set(id, match);
			if (match) allowedByQuery!.add(id);
			return match;
		};
		for (const root of start) check(root.nodeId);
	}

	const visit = (id: string, depth: number, ancestorName?: string) => {
		if (lines.length >= maxLines) {
			truncated = true;
			return;
		}
		if (allowedByQuery && !allowedByQuery.has(id)) return;
		const node = byId.get(id);
		if (!node) return;
		const role = str(node.role);
		const rawName = str(node.name).replace(/\s+/g, " ").trim();
		const name = (role === "RootWebArea" || role === "WebArea") ? stripPizzaTitlePrefix(rawName) : rawName;

		// Skip redundant StaticText when an enclosing button/link/heading already displays the same text.
		if (role === "StaticText" && ancestorName && name && name === ancestorName) {
			return;
		}

		const isInteractive = INTERACTIVE.has(role);
		let interesting = !node.ignored && role && !SKIP_ROLE.has(role) && (KEEP_ROLE.has(role) || isInteractive || Boolean(name));
		if (interesting && interactiveOnly) {
			interesting = isInteractive || (INTERACTIVE_CONTEXT.has(role) && (Boolean(name) || role === "dialog" || role === "alertdialog" || role === "iframe" || role === "Iframe"));
		}

		let nextAncestorName = ancestorName;
		if (interesting) {
			let ref = "";
			if (node.backendDOMNodeId && isInteractive && refs.size < maxRefs) {
				const key = `e${++nextId.n}`;
				refs.set(key, {
					backendDOMNodeId: node.backendDOMNodeId,
					sessionId,
					frameId: node.frameId ?? options?.frameId,
					role,
					name,
				});
				ref = ` [ref=${key}]`;
			}
			const label = name ? ` ${name.slice(0, 120)}` : "";
			lines.push(`${indent}${"  ".repeat(Math.min(depth, 8))}${role}${ref}${label}${stateBits(node, name)}`);
			if (DEDUPE_TEXT_ROLES.has(role) && name) {
				nextAncestorName = name;
			}
		}
		for (const child of node.childIds ?? []) {
			visit(child, interesting ? depth + 1 : depth, nextAncestorName);
		}
	};

	for (const root of start) visit(root.nodeId, 0, undefined);
	return { truncated };
}

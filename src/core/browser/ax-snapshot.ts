/** Format a CDP Accessibility.getFullAXTree payload into snapshot lines + refs. */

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
}

const INTERACTIVE = new Set([
	"button", "link", "textbox", "searchbox", "checkbox", "radio", "combobox",
	"listbox", "option", "menuitem", "menuitemcheckbox", "menuitemradio", "tab",
	"switch", "slider", "spinbutton", "treeitem", "menubar", "menu", "tablist",
	"scrollbar", "gridcell",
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

function str(value: AxValue | undefined): string {
	if (!value || value.value === undefined || value.value === null) return "";
	return String(value.value);
}

function flag(node: AxNode, name: string): boolean {
	const prop = node.properties?.find(p => p.name === name);
	return prop?.value?.value === true || prop?.value?.value === "true";
}

function stateBits(node: AxNode): string {
	const bits: string[] = [];
	if (flag(node, "disabled")) bits.push("disabled");
	if (flag(node, "checked")) bits.push("checked");
	if (flag(node, "selected")) bits.push("selected");
	if (flag(node, "expanded")) bits.push("expanded");
	if (flag(node, "focused")) bits.push("focused");
	if (flag(node, "required")) bits.push("required");
	const value = str(node.value);
	if (value) bits.push(`value=${value.slice(0, 80)}`);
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
): void {
	if (!nodes.length) return;
	const byId = new Map(nodes.map(n => [n.nodeId, n]));
	const childIds = new Set(nodes.flatMap(n => n.childIds ?? []));
	const roots = nodes.filter(n => !childIds.has(n.nodeId));
	const start = roots.length ? roots : [nodes[0]!];

	const visit = (id: string, depth: number) => {
		if (lines.length >= maxLines) return;
		const node = byId.get(id);
		if (!node) return;
		const role = str(node.role);
		const name = str(node.name).replace(/\s+/g, " ").trim();
		const interesting = !node.ignored && role && !SKIP_ROLE.has(role) && (KEEP_ROLE.has(role) || INTERACTIVE.has(role) || Boolean(name));
		if (interesting) {
			let ref = "";
			if (node.backendDOMNodeId && INTERACTIVE.has(role) && refs.size < maxRefs) {
				const key = `e${++nextId.n}`;
				refs.set(key, { backendDOMNodeId: node.backendDOMNodeId, sessionId });
				ref = ` [ref=${key}]`;
			}
			const label = name ? ` ${name.slice(0, 120)}` : "";
			lines.push(`${indent}${"  ".repeat(Math.min(depth, 8))}${role}${ref}${label}${stateBits(node)}`);
		}
		for (const child of node.childIds ?? []) visit(child, interesting ? depth + 1 : depth);
	};

	for (const root of start) visit(root.nodeId, 0);
}

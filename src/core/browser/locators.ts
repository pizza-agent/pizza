/**
 * Hybrid element locator parser and in-page resolver for `_browser`.
 *
 * Supports:
 *   - `@eN` / `eN`                 Snapshot accessibility ref
 *   - `css=<selector>`             CSS selector (pierces open shadow roots)
 *   - `text=<substring>`           Case-insensitive substring match on visible elements
 *   - `text="<exact>"`             Case-sensitive exact text match
 *   - `role=<role>`                Implicit/explicit ARIA role (e.g. `role=button`)
 *   - `role=<role>[name="..."]`    Role + exact accessible name (or `name*="..."` substring)
 */

export type ParsedLocator =
	| { kind: "ref"; ref: string }
	| { kind: "css"; selector: string }
	| { kind: "text"; text: string; exact: boolean }
	| { kind: "role"; role: string; name?: string; nameExact?: boolean };

const REF_RE = /^@?e\d+$/;
const ROLE_RE = /^role=([a-zA-Z0-9_-]+)(?:\[name(\*)?=(?:"([^"]*)"|'([^']*)'|([^\]]*))\])?$/i;

export function parseBrowserTarget(raw: string | undefined): ParsedLocator | undefined {
	if (!raw) return undefined;
	const trimmed = raw.trim();
	if (!trimmed) return undefined;
	if (REF_RE.test(trimmed)) {
		return { kind: "ref", ref: trimmed.replace(/^@/, "") };
	}
	if (/^css=/i.test(trimmed)) {
		const selector = trimmed.slice(4).trim();
		return selector ? { kind: "css", selector } : undefined;
	}
	if (/^text=/i.test(trimmed)) {
		const body = trimmed.slice(5);
		if (!body) return undefined;
		if ((body.startsWith('"') && body.endsWith('"')) || (body.startsWith("'") && body.endsWith("'"))) {
			const inner = body.slice(1, -1);
			return inner ? { kind: "text", text: inner, exact: true } : undefined;
		}
		return { kind: "text", text: body.trim(), exact: false };
	}
	const roleMatch = ROLE_RE.exec(trimmed);
	if (roleMatch) {
		const role = roleMatch[1]!.toLowerCase();
		const isSubstring = roleMatch[2] === "*";
		const name = roleMatch[3] ?? roleMatch[4] ?? roleMatch[5];
		return {
			kind: "role",
			role,
			...(name !== undefined ? { name, nameExact: !isSubstring } : {}),
		};
	}
	return undefined;
}

export function isBrowserTarget(raw: string | undefined): boolean {
	return parseBrowserTarget(raw) !== undefined;
}

/**
 * In-page function expression that resolves a non-ref ParsedLocator into a live
 * DOM Element (or null if not found). Pierces open shadow roots and skips
 * hidden/zero-box elements and Pizza's own HUD overlay.
 */
export const RESOLVE_LOCATOR_FN = `((loc) => {
	function isVisible(el) {
		if (!el || !el.isConnected) return false;
		if (el.closest && el.closest("[data-pizza-overlay]")) return false;
		const style = getComputedStyle(el);
		if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) return false;
		const rects = el.getClientRects();
		return rects.length > 0;
	}

	function allElements(root) {
		const out = [];
		const stack = [root];
		while (stack.length) {
			const cur = stack.pop();
			if (!cur) continue;
			const nodes = cur.querySelectorAll ? cur.querySelectorAll("*") : [];
			for (const el of nodes) {
				if (el.getAttribute && el.getAttribute("data-pizza-overlay")) continue;
				out.push(el);
				if (el.shadowRoot) stack.push(el.shadowRoot);
			}
		}
		return out;
	}

	function implicitRole(el) {
		const explicit = el.getAttribute("role");
		if (explicit) return explicit.toLowerCase();
		const tag = el.tagName.toLowerCase();
		if (tag === "button") return "button";
		if (tag === "a" && el.hasAttribute("href")) return "link";
		if (tag === "textarea") return "textbox";
		if (tag === "select") return "combobox";
		if (tag === "option") return "option";
		if (/^h[1-6]$/.test(tag)) return "heading";
		if (tag === "input") {
			const type = (el.type || "text").toLowerCase();
			if (type === "button" || type === "submit" || type === "reset") return "button";
			if (type === "checkbox") return "checkbox";
			if (type === "radio") return "radio";
			if (type === "search") return "searchbox";
			if (type === "range") return "slider";
			if (type === "number") return "spinbutton";
			return "textbox";
		}
		return "";
	}

	function accessibleName(el) {
		const raw = el.getAttribute("aria-label")
			|| (el.labels && el.labels[0] ? el.labels[0].innerText : "")
			|| el.getAttribute("placeholder")
			|| el.getAttribute("title")
			|| el.getAttribute("alt")
			|| (el.tagName === "INPUT" && ["button","submit","reset"].includes((el.type || "").toLowerCase()) ? el.value : "")
			|| el.innerText
			|| el.textContent
			|| "";
		return String(raw).replace(/\\s+/g, " ").trim();
	}

	if (loc.kind === "css") {
		try {
			const direct = document.querySelector(loc.selector);
			if (direct && !direct.closest("[data-pizza-overlay]")) return direct;
		} catch (e) {
			throw new Error("Invalid CSS selector: " + loc.selector);
		}
		// Fallback: pierce open shadow roots.
		for (const el of allElements(document)) {
			if (el.shadowRoot) {
				try {
					const found = el.shadowRoot.querySelector(loc.selector);
					if (found) return found;
				} catch {}
			}
		}
		return null;
	}

	if (loc.kind === "role") {
		const wantRole = String(loc.role || "").toLowerCase();
		const wantName = loc.name;
		const wantLower = wantName !== undefined ? wantName.toLowerCase() : undefined;
		for (const el of allElements(document)) {
			if (!isVisible(el)) continue;
			if (implicitRole(el) !== wantRole) continue;
			if (wantName !== undefined) {
				const name = accessibleName(el);
				if (loc.nameExact) {
					if (name !== wantName && name.toLowerCase() !== wantLower) continue;
				} else {
					if (!name.toLowerCase().includes(wantLower)) continue;
				}
			}
			return el;
		}
		return null;
	}

	if (loc.kind === "text") {
		const want = loc.exact ? loc.text : loc.text.toLowerCase();
		const interactiveTags = new Set(["BUTTON", "A", "INPUT", "TEXTAREA", "SELECT", "LABEL", "OPTION"]);
		let bestFallback = null;
		for (const el of allElements(document)) {
			if (!isVisible(el)) continue;
			const own = (el.innerText || el.textContent || "").replace(/\\s+/g, " ").trim();
			if (!own) continue;
			const matches = loc.exact ? own === want : own.toLowerCase().includes(want);
			if (!matches) continue;
			// Prefer interactive or leaf-like elements over huge wrapper divs.
			const isLeaf = el.children.length === 0 || interactiveTags.has(el.tagName) || Boolean(el.getAttribute("role"));
			if (isLeaf) return el;
			if (!bestFallback || own.length < (bestFallback.innerText || "").length) {
				bestFallback = el;
			}
		}
		return bestFallback;
	}

	return null;
})`;

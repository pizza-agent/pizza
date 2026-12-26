// Self-contained function bodies injected into the shared tab via
// Runtime.evaluate. They run in the page's main world; never eval user input
// through them — arguments are JSON-serialized by the caller.

export const SNAPSHOT_FN = `(() => {
	const refs = globalThis.pizzaRefs = new Map();
	globalThis.pizzaRefId = 0;
	const lines = [document.title + " | " + location.href];
	const visit = (doc, indent) => {
		if (!doc) return;
		for (const el of doc.querySelectorAll("a[href],button,input,textarea,select,[role],[contenteditable=true]")) {
			if (!el.getClientRects().length || getComputedStyle(el).visibility === "hidden") continue;
			const ref = "e" + (++globalThis.pizzaRefId);
			refs.set(ref, el);
			const label = (el.ariaLabel || el.labels?.[0]?.innerText || el.placeholder || el.innerText || el.title || "").replace(/\\s+/g, " ").trim();
			lines.push(indent + (el.getAttribute("role") || el.localName) + " [ref=" + ref + "] " + label.slice(0, 120));
			if (refs.size >= 400) return;
		}
		for (const frame of doc.querySelectorAll("iframe")) {
			try {
				const child = frame.contentDocument;
				if (!child) continue;
				lines.push(indent + "iframe " + (frame.getAttribute("src") || child.title || ""));
				visit(child, indent + "  ");
			} catch { /* cross-origin frame */ }
		}
	};
	visit(document, "");
	return lines.join("\\n");
})()`;

export const CLICK_FN = `((ref) => {
	const el = globalThis.pizzaRefs?.get(ref.replace(/^@/, ""));
	if (!el || !el.isConnected || !el.getClientRects().length) return "Invalid ref; snapshot again";
	el.scrollIntoView({ block: "center", inline: "center" });
	el.click();
	return null;
})`;

export const CLICK_CENTER_FN = `((ref) => {
	const el = globalThis.pizzaRefs?.get(ref.replace(/^@/, ""));
	if (!el || !el.isConnected) return null;
	if (el.ownerDocument !== document) return null;
	el.scrollIntoView({ block: "center", inline: "center" });
	const box = el.getBoundingClientRect();
	return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
})`;

export const TYPE_FN = `((ref, text, append) => {
	const el = globalThis.pizzaRefs?.get(ref.replace(/^@/, ""));
	if (!el || !el.isConnected || !el.getClientRects().length) return "Invalid ref; snapshot again";
	const editable = el.matches("textarea") || (el.matches("input") && ["text","search","tel","url","email","number","password"].includes(el.type)) || el.isContentEditable;
	if (!editable || el.disabled || el.readOnly) return "Expected an editable text field";
	el.focus();
	if (el.isContentEditable) {
		el.textContent = append ? (el.textContent || "") + text : text;
	} else {
		const next = append ? (el.value || "") + text : text;
		const proto = el.matches("textarea") ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
		const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
		if (setter) setter.call(el, next);
		else el.value = next;
	}
	el.dispatchEvent(new Event("input", { bubbles: true }));
	el.dispatchEvent(new Event("change", { bubbles: true }));
	return null;
})`;

export const SCROLL_FN = `((direction, amount) => {
	const dx = direction === "left" ? -(amount || 600) : direction === "right" ? (amount || 600) : 0;
	const dy = direction === "up" ? -(amount || 600) : direction === "down" ? (amount || 600) : 0;
	const root = document.scrollingElement || document.documentElement;
	const canScrollRoot = dy !== 0
		? root.scrollHeight > window.innerHeight + 4
		: root.scrollWidth > window.innerWidth + 4;
	if (canScrollRoot) {
		window.scrollBy(dx, dy);
		return { target: "window", x: Math.round(window.scrollX), y: Math.round(window.scrollY) };
	}
	// SPA fallback: find the scrollable container under viewport center.
	let node = document.elementFromPoint(window.innerWidth / 2, window.innerHeight / 2);
	while (node && node !== document.body && node !== document.documentElement) {
		const style = getComputedStyle(node);
		const overflowY = style.overflowY;
		const overflowX = style.overflowX;
		const verticalOk = dy !== 0 && (overflowY === "auto" || overflowY === "scroll") && node.scrollHeight > node.clientHeight + 4;
		const horizontalOk = dx !== 0 && (overflowX === "auto" || overflowX === "scroll") && node.scrollWidth > node.clientWidth + 4;
		if (verticalOk || horizontalOk) {
			node.scrollBy(dx, dy);
			return { target: node.tagName.toLowerCase(), x: Math.round(node.scrollLeft), y: Math.round(node.scrollTop) };
		}
		node = node.parentElement;
	}
	window.scrollBy(dx, dy);
	return { target: "window", x: Math.round(window.scrollX), y: Math.round(window.scrollY) };
})`;

export const KEY_ENTER_FN = `(() => {
	const focused = document.activeElement;
	if (focused?.form) {
		focused.form.requestSubmit();
		return null;
	}
	return "Nothing focusable to submit";
})`;

export const PAGE_META_FN = `(() => {
	const root = document.scrollingElement || document.documentElement;
	const maxScroll = Math.max(0, (root?.scrollHeight || 0) - window.innerHeight);
	const y = Math.round(window.scrollY || 0);
	const pct = maxScroll > 0 ? Math.min(100, Math.round((y / maxScroll) * 100)) : 0;
	return {
		title: document.title || "",
		url: location.href || "",
		scrollY: y,
		maxScroll: Math.round(maxScroll),
		scrollPct: pct,
		readyState: document.readyState || "",
	};
})()`;

export const URL_FN = `(() => location.href)()`;

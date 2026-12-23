// Self-contained function bodies injected into the shared tab via
// Runtime.evaluate. They run in the page's main world; never eval user input
// through them — arguments are JSON-serialized by the caller.

export const SNAPSHOT_FN = `(() => {
	const refs = globalThis.pizzaRefs = new Map();
	globalThis.pizzaRefId = 0;
	const lines = [document.title, location.href, (document.body?.innerText || "").slice(0, 24000)];
	const visit = (doc, indent) => {
		if (!doc) return;
		for (const el of doc.querySelectorAll("a[href],button,input,textarea,select,[role],[contenteditable=true]")) {
			if (!el.getClientRects().length || getComputedStyle(el).visibility === "hidden") continue;
			const ref = "e" + (++globalThis.pizzaRefId);
			refs.set(ref, el);
			const label = el.ariaLabel || el.labels?.[0]?.innerText || el.placeholder || el.innerText || el.title || "";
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
	el.click();
	return null;
})`;

export const CLICK_CENTER_FN = `((ref) => {
	const el = globalThis.pizzaRefs?.get(ref.replace(/^@/, ""));
	if (!el || !el.isConnected) return null;
	if (el.ownerDocument !== document) return null;
	const box = el.getBoundingClientRect();
	return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
})`;

export const TYPE_FN = `((ref, text) => {
	const el = globalThis.pizzaRefs?.get(ref.replace(/^@/, ""));
	if (!el || !el.isConnected || !el.getClientRects().length) return "Invalid ref; snapshot again";
	const editable = el.matches("textarea") || (el.matches("input") && ["text","search","tel","url","email","number"].includes(el.type)) || el.isContentEditable;
	if (!editable || el.disabled || el.readOnly) return "Expected an editable text field";
	el.focus();
	if (el.isContentEditable) el.textContent = text;
	else el.value = text;
	el.dispatchEvent(new Event("input", { bubbles: true }));
	el.dispatchEvent(new Event("change", { bubbles: true }));
	return null;
})`;

export const SCROLL_FN = `((direction, amount) => {
	window.scrollBy(0, (direction === "up" ? -1 : 1) * (amount || 600));
	return null;
})`;

export const KEY_ENTER_FN = `(() => {
	const focused = document.activeElement;
	if (focused?.form) {
		focused.form.requestSubmit();
		return null;
	}
	return "Nothing focusable to submit";
})`;

export const URL_FN = `(() => location.href)()`;

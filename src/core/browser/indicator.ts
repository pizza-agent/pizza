/**
 * In-page visual indicator & tab-title branding for Pizza Browser Use.
 *
 * Renders a non-intrusive closed-Shadow-DOM HUD (subtle glowing viewport border,
 * compact top status pill with custom task title + live action label, and an
 * animated AI cursor/ripple) plus a reversible `document.title` prefix so the
 * user always sees in Chrome which tab Pizza is driving and what it is doing.
 *
 * Mounted on `document.documentElement` with `aria-hidden="true"`,
 * `pointer-events: none`, and a closed shadow root so it never interferes with
 * page CSS, pointer events, `document.body.innerText`, or AX snapshots.
 */

export interface BrowserIndicatorConfig {
	enabled: boolean;
	/** Custom brand/task title shown in the HUD pill and Chrome tab title. */
	title?: string;
	/** Short live action status (e.g. `Clicking "Sign in"`, `Typing query`). */
	action?: string;
	/** `"active"` while Pizza drives the tab; `"handoff"` when paused for user input. */
	mode?: "active" | "handoff";
	/** Prefix Chrome's tab `document.title` with `🍕 [Pizza]` / `🍕 [Pizza: <title>]`. */
	prefixTabTitle?: boolean;
}

const TITLE_PREFIX_RE = /^🍕\s*\[Pizza(?::[^\]]*)?\]\s*/;

/** Strip Pizza's tab title prefix so snapshots/tabs report the page's real title. */
export function stripPizzaTitlePrefix(title: string): string {
	return title.replace(TITLE_PREFIX_RE, "");
}

/**
 * Self-contained script injected via `Page.addScriptToEvaluateOnNewDocument`
 * and `Runtime.evaluate` to install/update the Pizza HUD in a Chrome tab.
 */
export function buildIndicatorInstallScript(config: BrowserIndicatorConfig): string {
	const cfg = JSON.stringify({
		enabled: config.enabled,
		title: config.title ?? "",
		action: config.action ?? "",
		mode: config.mode ?? "active",
		prefixTabTitle: config.prefixTabTitle !== false,
	});
	return `(() => {
	// Only render the Pizza HUD and tab title prefix in the top-level document, never inside iframes.
	if (window.top !== window.self) return;
	const CFG = ${cfg};
	const PREFIX_RE = /^🍕\\s*\\[Pizza(?::[^\\]]*)?\\]\\s*/;
	const HOST_ID = "__pizza_browser_hud__";

	const state = globalThis.__pizzaHudState || (globalThis.__pizzaHudState = {
		config: CFG,
		observer: null,
		cursorTimer: null,
		originalTitle: null,
		shadow: null,
		els: null,
	});
	state.config = CFG;

	function cleanTitle(t) {
		return String(t || "").replace(PREFIX_RE, "");
	}

	function prefixString(c) {
		const t = (c.title || "").trim();
		return t ? ("🍕 [Pizza: " + t.slice(0, 32) + "] ") : "🍕 [Pizza] ";
	}

	function applyTitle() {
		try {
			const c = state.config;
			if (!c.enabled || !c.prefixTabTitle) {
				if (state.observer) { state.observer.disconnect(); state.observer = null; }
				const current = document.title || "";
				if (PREFIX_RE.test(current)) {
					document.title = cleanTitle(current);
				}
				return;
			}
			const raw = cleanTitle(document.title);
			state.originalTitle = raw;
			const desired = prefixString(c) + (raw || location.hostname || "Tab");
			if (document.title !== desired) {
				document.title = desired;
			}
			if (!state.observer && document.head) {
				const titleEl = document.querySelector("title");
				const target = titleEl || document.head;
				const obs = new MutationObserver(() => {
					if (!state.config.enabled || !state.config.prefixTabTitle) return;
					const cur = document.title || "";
					const wantPrefix = prefixString(state.config);
					if (!cur.startsWith(wantPrefix)) {
						const clean = cleanTitle(cur);
						state.originalTitle = clean;
						const next = wantPrefix + (clean || location.hostname || "Tab");
						if (document.title !== next) document.title = next;
					}
				});
				obs.observe(target, { childList: true, subtree: true, characterData: true });
				state.observer = obs;
			}
		} catch {}
	}

	function ensureHud() {
		if (!state.config.enabled) {
			removeHud();
			return;
		}
		if (!document.documentElement) return;
		let host = document.getElementById(HOST_ID);
		if (!host || !state.shadow) {
			if (host) host.remove();
			host = document.createElement("div");
			host.id = HOST_ID;
			host.setAttribute("data-pizza-overlay", "1");
			host.setAttribute("aria-hidden", "true");
			host.setAttribute("role", "presentation");
			try { host.inert = true; } catch {}
			host.style.cssText = "all:initial!important;position:fixed!important;inset:0!important;pointer-events:none!important;z-index:2147483647!important;display:block!important;";
			const shadow = host.attachShadow({ mode: "closed" });
			shadow.innerHTML = \`
				<style>
					:host { all: initial; }
					.frame {
						position: fixed;
						inset: 0;
						box-sizing: border-box;
						border: 2.5px solid rgba(249, 115, 22, 0.58);
						box-shadow: inset 0 0 14px rgba(249, 115, 22, 0.16);
						pointer-events: none;
						transition: border-color 180ms ease, box-shadow 180ms ease;
					}
					.frame.handoff {
						border-color: rgba(234, 179, 8, 0.85);
						box-shadow: inset 0 0 18px rgba(234, 179, 8, 0.24);
					}
					.pill {
						position: fixed;
						top: 10px;
						left: 50%;
						transform: translateX(-50%);
						display: inline-flex;
						align-items: center;
						gap: 8px;
						max-width: min(86vw, 560px);
						padding: 5px 12px;
						border-radius: 999px;
						background: rgba(18, 18, 22, 0.88);
						color: #f8fafc;
						border: 1px solid rgba(249, 115, 22, 0.5);
						box-shadow: 0 4px 16px rgba(0, 0, 0, 0.26);
						backdrop-filter: blur(10px);
						-webkit-backdrop-filter: blur(10px);
						font: 500 12px/1.3 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
						letter-spacing: 0.01em;
						white-space: nowrap;
						overflow: hidden;
						text-overflow: ellipsis;
						pointer-events: none;
					}
					.pill.handoff {
						background: rgba(42, 30, 8, 0.94);
						border-color: rgba(250, 204, 21, 0.8);
						color: #fef9c3;
					}
					.dot {
						width: 7px;
						height: 7px;
						border-radius: 50%;
						background: #f97316;
						flex-shrink: 0;
						animation: pizzaPulse 1.8s ease-in-out infinite;
					}
					.pill.handoff .dot {
						background: #facc15;
					}
					.brand {
						font-weight: 600;
						color: #fdba74;
						flex-shrink: 0;
					}
					.pill.handoff .brand {
						color: #fde047;
					}
					.sep {
						opacity: 0.4;
						flex-shrink: 0;
					}
					.title {
						overflow: hidden;
						text-overflow: ellipsis;
					}
					.action {
						color: #cbd5e1;
						font-size: 11px;
						overflow: hidden;
						text-overflow: ellipsis;
					}
					.cursor {
						position: fixed;
						top: 0;
						left: 0;
						opacity: 0;
						pointer-events: none;
						transform: translate3d(-100px, -100px, 0);
						transition: transform 160ms cubic-bezier(0.22, 1, 0.36, 1), opacity 220ms ease;
					}
					.cursor.visible {
						opacity: 1;
					}
					.cursor-tag {
						position: absolute;
						top: 16px;
						left: 14px;
						padding: 2px 7px;
						border-radius: 6px;
						background: rgba(249, 115, 22, 0.94);
						color: #ffffff;
						font: 600 11px/1.25 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
						white-space: nowrap;
						box-shadow: 0 2px 8px rgba(0,0,0,0.28);
					}
					.ripple {
						position: fixed;
						width: 24px;
						height: 24px;
						margin: -12px 0 0 -12px;
						border-radius: 50%;
						border: 2px solid #f97316;
						background: rgba(249, 115, 22, 0.22);
						pointer-events: none;
						animation: pizzaRipple 420ms ease-out forwards;
					}
					@keyframes pizzaPulse {
						0%, 100% { opacity: 1; transform: scale(1); }
						50% { opacity: 0.45; transform: scale(0.85); }
					}
					@keyframes pizzaRipple {
						from { opacity: 0.95; transform: scale(0.35); }
						to { opacity: 0; transform: scale(2.1); }
					}
				</style>
				<div class="frame" id="frame"></div>
				<div class="pill" id="pill">
					<span class="dot"></span>
					<span class="brand" id="brand">🍕 Pizza</span>
					<span class="sep" id="sep1" style="display:none">·</span>
					<span class="title" id="title"></span>
					<span class="sep" id="sep2" style="display:none">—</span>
					<span class="action" id="action"></span>
				</div>
				<div class="cursor" id="cursor">
					<svg width="20" height="20" viewBox="0 0 24 24" fill="none">
						<path d="M5 3L19 12L12 13.5L9 20.5L5 3Z" fill="#f97316" stroke="#ffffff" stroke-width="1.8" stroke-linejoin="round"/>
					</svg>
					<div class="cursor-tag" id="cursorTag" style="display:none"></div>
				</div>
			\`;
			document.documentElement.appendChild(host);
			state.shadow = shadow;
			state.els = {
				host,
				frame: shadow.getElementById("frame"),
				pill: shadow.getElementById("pill"),
				brand: shadow.getElementById("brand"),
				sep1: shadow.getElementById("sep1"),
				title: shadow.getElementById("title"),
				sep2: shadow.getElementById("sep2"),
				action: shadow.getElementById("action"),
				cursor: shadow.getElementById("cursor"),
				cursorTag: shadow.getElementById("cursorTag"),
			};
		}
		updateHud();
	}

	function updateHud() {
		const els = state.els;
		const c = state.config;
		if (!els) return;
		const isHandoff = c.mode === "handoff";
		els.frame.classList.toggle("handoff", isHandoff);
		els.pill.classList.toggle("handoff", isHandoff);
		if (isHandoff && els.cursor) els.cursor.classList.remove("visible");
		els.brand.textContent = isHandoff ? "🍕 Pizza · Your turn" : "🍕 Pizza";
		const titleText = (c.title || "").trim();
		const actionText = (c.action || "").trim();
		els.title.textContent = titleText;
		els.sep1.style.display = titleText ? "inline" : "none";
		els.action.textContent = actionText;
		els.sep2.style.display = actionText ? "inline" : "none";
	}

	function removeHud() {
		if (state.observer) { state.observer.disconnect(); state.observer = null; }
		if (state.cursorTimer) { clearTimeout(state.cursorTimer); state.cursorTimer = null; }
		const host = document.getElementById(HOST_ID);
		if (host) host.remove();
		state.shadow = null;
		state.els = null;
		try {
			if (PREFIX_RE.test(document.title || "")) {
				document.title = cleanTitle(document.title);
			}
		} catch {}
	}

	globalThis.__pizzaHudUpdate = (next) => {
		state.config = Object.assign({}, state.config, next);
		if (!state.config.enabled) {
			removeHud();
			return;
		}
		ensureHud();
		applyTitle();
	};

	globalThis.__pizzaHudCursor = (x, y, label, ripple) => {
		if (!state.config.enabled) return;
		ensureHud();
		const els = state.els;
		if (!els) return;
		els.cursor.style.transform = "translate3d(" + Math.round(x) + "px," + Math.round(y) + "px,0)";
		els.cursor.classList.add("visible");
		if (label) {
			els.cursorTag.textContent = String(label).slice(0, 42);
			els.cursorTag.style.display = "block";
		} else {
			els.cursorTag.style.display = "none";
		}
		if (ripple && state.shadow) {
			const dot = document.createElement("div");
			dot.className = "ripple";
			dot.style.left = Math.round(x) + "px";
			dot.style.top = Math.round(y) + "px";
			state.shadow.appendChild(dot);
			setTimeout(() => dot.remove(), 450);
		}
		if (state.cursorTimer) clearTimeout(state.cursorTimer);
		state.cursorTimer = setTimeout(() => {
			if (state.els?.cursor) state.els.cursor.classList.remove("visible");
		}, 2600);
	};

	globalThis.__pizzaHudSetVisible = (visible) => {
		const host = document.getElementById(HOST_ID);
		if (host) host.style.visibility = visible ? "visible" : "hidden";
	};

	globalThis.__pizzaHudRemove = removeHud;

	const boot = () => {
		if (!state.config.enabled) {
			removeHud();
			return;
		}
		ensureHud();
		applyTitle();
	};

	if (document.readyState === "loading") {
		document.addEventListener("DOMContentLoaded", boot, { once: true });
		if (document.documentElement) boot();
	} else {
		boot();
	}
})()`;
}

export function buildIndicatorUpdateScript(patch: Partial<BrowserIndicatorConfig>): string {
	return `(() => { if (typeof globalThis.__pizzaHudUpdate === "function") globalThis.__pizzaHudUpdate(${JSON.stringify(patch)}); })()`;
}

export function buildIndicatorCursorScript(x: number, y: number, label: string, ripple = true): string {
	return `(() => { if (typeof globalThis.__pizzaHudCursor === "function") globalThis.__pizzaHudCursor(${JSON.stringify(x)}, ${JSON.stringify(y)}, ${JSON.stringify(label)}, ${JSON.stringify(ripple)}); })()`;
}

export function buildIndicatorVisibilityScript(visible: boolean): string {
	return `(() => { if (typeof globalThis.__pizzaHudSetVisible === "function") globalThis.__pizzaHudSetVisible(${JSON.stringify(visible)}); })()`;
}

export function buildIndicatorRemoveScript(): string {
	return `(() => { if (typeof globalThis.__pizzaHudRemove === "function") globalThis.__pizzaHudRemove(); })()`;
}

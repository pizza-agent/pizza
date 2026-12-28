import type { Theme } from "@/lib/theme";
import type { Terminal } from "@xterm/xterm";

// xterm 5 schedules a viewport measurement on open that dispose doesn't cancel.
// Detach immediately, then release the renderer after that pending callback.
export function disposeTerminal(term: Terminal) {
	term.element?.remove();
	window.setTimeout(() => term.dispose(), 0);
}

/** Probe element used to resolve var()/color-mix() to concrete colors for xterm. */
let colorProbe: HTMLSpanElement | null = null;
function cssColor(expr: string): string | null {
	if (!colorProbe) {
		colorProbe = document.createElement("span");
		colorProbe.style.display = "none";
		document.documentElement.appendChild(colorProbe);
	}
	colorProbe.style.color = "";
	colorProbe.style.color = expr;
	const c = getComputedStyle(colorProbe).color;
	// Unresolvable expressions compute to the inherited/default color or "";
	// treat transparent as unresolved too.
	return c && c !== "rgba(0, 0, 0, 0)" ? c : null;
}
const cssVar = (name: string, fallback: string): string => cssColor(`var(--${name})`) ?? fallback;

/** xterm.js theme derived live from the app's CSS tokens — follows built-in and custom themes. */
export function xtermTheme(theme: Theme): Record<string, string> {
	const dark = theme === "dark";
	// Bright ANSI shades nudge the base color toward white (dark) or black (light).
	const bright = (base: string, fallback: string) =>
		cssColor(`color-mix(in srgb, ${base} 82%, ${dark ? "#ffffff" : "#000000"})`) ?? fallback;
	const bg = cssVar("bg", dark ? "#181818" : "#ffffff");
	const fg = cssVar("fg", dark ? "#ececec" : "#0d0d0d");
	const muted = cssVar("muted", dark ? "#8e8e93" : "#8f8f92");
	// Light mode: wash the chromatic ANSI colors 20% toward white so prompt
	// segments read as soft tints instead of saturated blocks; the contrast
	// floor keeps fg text legible on both roles.
	const chroma = (token: string, fallback: string): string =>
		dark
			? cssVar(token, fallback)
			: (cssColor(`color-mix(in srgb, var(--${token}) 80%, #ffffff)`) ?? cssVar(token, fallback));
	const danger = chroma("danger", dark ? "#ff6363" : "#e03131");
	const success = chroma("success", dark ? "#30d158" : "#34c759");
	const warning = chroma("warning", dark ? "#fbbf24" : "#d97706");
	const accent = chroma("accent", dark ? "#30d158" : "#1a7f37");
	const link = chroma("link", dark ? "#56d364" : "#1a7f37");
	const purple = chroma("retro-purple", dark ? "#9775fa" : "#7048e8");
	return {
		background: bg,
		foreground: fg,
		cursor: fg,
		cursorAccent: bg,
		selectionBackground: cssVar("surface-2", dark ? "#2a2a2a" : "#ececed"),
		// ANSI "black" doubles as fg and bg; soften it off the pure extremes so
		// prompt segments (bg=color + fg=black) stay readable in both modes.
		black: cssColor(`color-mix(in srgb, var(--fg) ${dark ? 38 : 65}%, var(--bg))`) ?? muted,
		red: danger,
		green: success,
		yellow: warning,
		blue: accent,
		magenta: purple,
		cyan: link,
		white: dark ? fg : muted,
		brightBlack: muted,
		brightRed: bright(danger, danger),
		brightGreen: bright(success, success),
		brightYellow: bright(warning, warning),
		brightBlue: bright(accent, accent),
		brightMagenta: bright(purple, purple),
		brightCyan: bright(link, link),
		// brightWhite is the conventional "text on colored segment" color —
		// keep it near-white even in light mode so powerline-style prompts work.
		brightWhite: cssColor(`color-mix(in srgb, #ffffff ${dark ? 15 : 92}%, var(--fg))`) ?? fg,
	};
}

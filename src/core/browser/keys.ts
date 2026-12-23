/** Map a `_browser key` chord onto CDP Input.dispatchKeyEvent fields. */

export interface KeyChord {
	key: string;
	code: string;
	windowsVirtualKeyCode: number;
	text?: string;
	modifiers: number;
}

const NAMED: Record<string, { key: string; code: string; vk: number; text?: string }> = {
	enter: { key: "Enter", code: "Enter", vk: 13, text: "\r" },
	return: { key: "Enter", code: "Enter", vk: 13, text: "\r" },
	tab: { key: "Tab", code: "Tab", vk: 9 },
	escape: { key: "Escape", code: "Escape", vk: 27 },
	esc: { key: "Escape", code: "Escape", vk: 27 },
	backspace: { key: "Backspace", code: "Backspace", vk: 8 },
	delete: { key: "Delete", code: "Delete", vk: 46 },
	space: { key: " ", code: "Space", vk: 32, text: " " },
	" ": { key: " ", code: "Space", vk: 32, text: " " },
	arrowup: { key: "ArrowUp", code: "ArrowUp", vk: 38 },
	arrowdown: { key: "ArrowDown", code: "ArrowDown", vk: 40 },
	arrowleft: { key: "ArrowLeft", code: "ArrowLeft", vk: 37 },
	arrowright: { key: "ArrowRight", code: "ArrowRight", vk: 39 },
	up: { key: "ArrowUp", code: "ArrowUp", vk: 38 },
	down: { key: "ArrowDown", code: "ArrowDown", vk: 40 },
	left: { key: "ArrowLeft", code: "ArrowLeft", vk: 37 },
	right: { key: "ArrowRight", code: "ArrowRight", vk: 39 },
	home: { key: "Home", code: "Home", vk: 36 },
	end: { key: "End", code: "End", vk: 35 },
	pageup: { key: "PageUp", code: "PageUp", vk: 33 },
	pagedown: { key: "PageDown", code: "PageDown", vk: 34 },
	insert: { key: "Insert", code: "Insert", vk: 45 },
};

const MOD: Record<string, number> = {
	alt: 1,
	option: 1,
	control: 2,
	ctrl: 2,
	meta: 4,
	cmd: 4,
	command: 4,
	"meta left": 4,
	shift: 8,
};

function letter(ch: string): { key: string; code: string; vk: number; text: string } {
	const upper = ch.toUpperCase();
	const vk = upper.charCodeAt(0);
	return { key: ch.length === 1 ? ch : upper, code: `Key${upper}`, vk, text: ch };
}

function digit(ch: string): { key: string; code: string; vk: number; text: string } {
	return { key: ch, code: `Digit${ch}`, vk: ch.charCodeAt(0), text: ch };
}

/** Parse `Enter`, `Tab`, `a`, or `Control+A` / `Shift+Tab`. */
export function parseKeyChord(spec: string): KeyChord {
	const raw = spec.trim();
	if (!raw) throw new Error("key requires a key name, e.g. Enter, Tab, Escape, or Control+A");
	const parts = raw.split("+").map(p => p.trim()).filter(Boolean);
	if (!parts.length) throw new Error(`Unknown key: ${spec}`);
	let modifiers = 0;
	const keyPart = parts[parts.length - 1]!;
	for (const part of parts.slice(0, -1)) {
		const bit = MOD[part.toLowerCase()];
		if (!bit) throw new Error(`Unknown modifier: ${part}`);
		modifiers |= bit;
	}
	const named = NAMED[keyPart.toLowerCase()];
	if (named) {
		const text = modifiers & ~8 ? undefined : named.text;
		return { key: named.key, code: named.code, windowsVirtualKeyCode: named.vk, text, modifiers };
	}
	if (/^f([1-9]|1[0-2])$/i.test(keyPart)) {
		const n = Number(keyPart.slice(1));
		return { key: `F${n}`, code: `F${n}`, windowsVirtualKeyCode: 111 + n, modifiers };
	}
	if (keyPart.length === 1) {
		const base = /[0-9]/.test(keyPart) ? digit(keyPart) : /[a-zA-Z]/.test(keyPart)
			? letter(modifiers & 8 ? keyPart.toUpperCase() : keyPart.toLowerCase())
			: { key: keyPart, code: keyPart, vk: keyPart.toUpperCase().charCodeAt(0), text: keyPart };
		const text = modifiers & ~8 ? undefined : (modifiers & 8 && /[a-zA-Z]/.test(keyPart) ? keyPart.toUpperCase() : base.text);
		return { key: modifiers & 8 && /[a-zA-Z]/.test(keyPart) ? keyPart.toUpperCase() : base.key, code: base.code, windowsVirtualKeyCode: base.vk, text, modifiers };
	}
	throw new Error(`Unknown key: ${spec}`);
}

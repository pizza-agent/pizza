/** Map a `_browser key` chord onto CDP Input.dispatchKeyEvent fields. */

export interface KeyChord {
	key: string;
	code: string;
	windowsVirtualKeyCode: number;
	text?: string;
	modifiers: number;
	/** Optional macOS / Chromium editing commands (e.g. `selectAll` for Meta+A). */
	commands?: string[];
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

function modifierBit(name: string, platform = process.platform): number | undefined {
	switch (name.toLowerCase()) {
		case "alt":
		case "option":
			return 1;
		case "control":
		case "ctrl":
			return 2;
		case "meta":
		case "cmd":
		case "command":
		case "meta left":
			return 4;
		case "shift":
			return 8;
		case "controlormeta":
		case "cmdorctrl":
			return platform === "darwin" ? 4 : 2;
		default:
			return undefined;
	}
}

const EDIT_COMMANDS: Record<string, string> = {
	a: "selectAll",
	c: "copy",
	v: "paste",
	x: "cut",
	z: "undo",
};

function commandsFor(key: string, modifiers: number, platform = process.platform): string[] | undefined {
	const primaryMod = platform === "darwin" ? 4 : 2;
	if (modifiers === primaryMod) {
		const cmd = EDIT_COMMANDS[key.toLowerCase()];
		if (cmd) return [cmd];
	}
	if (modifiers === (primaryMod | 8) && key.toLowerCase() === "z") {
		return ["redo"];
	}
	return undefined;
}

function letter(ch: string): { key: string; code: string; vk: number; text: string } {
	const upper = ch.toUpperCase();
	const vk = upper.charCodeAt(0);
	return { key: ch.length === 1 ? ch : upper, code: `Key${upper}`, vk, text: ch };
}

function digit(ch: string): { key: string; code: string; vk: number; text: string } {
	return { key: ch, code: `Digit${ch}`, vk: ch.charCodeAt(0), text: ch };
}

/** Parse `Enter`, `Tab`, `a`, `Control+A`, `Shift+Tab`, or `ControlOrMeta+A`. */
export function parseKeyChord(spec: string, platform = process.platform): KeyChord {
	const raw = spec.trim();
	if (!raw) throw new Error("key requires a key name, e.g. Enter, Tab, Escape, or ControlOrMeta+A");
	const parts = raw.split("+").map(p => p.trim()).filter(Boolean);
	if (!parts.length) throw new Error(`Unknown key: ${spec}`);
	let modifiers = 0;
	const keyPart = parts[parts.length - 1]!;
	for (const part of parts.slice(0, -1)) {
		const bit = modifierBit(part, platform);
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
		const key = modifiers & 8 && /[a-zA-Z]/.test(keyPart) ? keyPart.toUpperCase() : base.key;
		const commands = commandsFor(key, modifiers, platform);
		return { key, code: base.code, windowsVirtualKeyCode: base.vk, text, modifiers, ...(commands ? { commands } : {}) };
	}
	throw new Error(`Unknown key: ${spec}`);
}

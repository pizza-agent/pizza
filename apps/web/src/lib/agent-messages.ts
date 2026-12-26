/**
 * Cross-workspace agent messages — parsing helpers for the conversation UI.
 *
 * When one workspace's agent messages another (the `_tell` gateway command),
 * the receiving agent sees the delivery as a user turn containing a raw
 * envelope block rendered by the gateway (see packages/gateway/gateway-server.ts
 * `renderInboundMessage`):
 *
 *   <message from="agent:/Users/tom/code/web" id="m_abc_1" relay="auto">
 *   the message body
 *   </message>
 *   [gateway: this message crossed a workspace boundary — ...]
 *
 * Outbound tells appear in the timeline as `cli` tool calls whose command
 * starts with `_tell send --to <target> ...`.
 *
 * These helpers turn that raw text into structured data so the conversation
 * can render a proper "workspace message" card (sender, relay mode, body)
 * instead of the markup, while keeping the raw text around for copy/search.
 */

export interface AgentMessageInfo {
	/** Serialized sender source, e.g. "agent:/Users/tom/code/web". */
	from: string;
	/** Source kind — "agent" for workspace-to-workspace, a channel type
	 *  ("telegram"/"lark"/…) for an outside party reaching in. */
	kind: string;
	/** Originator id after `kind:` (e.g. "/Users/tom/code/web"). */
	fromId: string;
	/** Human-readable sender name (envelope `sender` attr), when the
	 *  channel provided one — prefer this over the opaque id. */
	senderName?: string;
	/** Short workspace label (last path segment of the sender id). */
	fromName: string;
	/** Gateway-generated message id, for reply threading. */
	id?: string;
	/** Originating delegation messageId when this message is an auto-relayed reply. */
	inReplyTo?: string;
	/** Outcome status of an auto-relayed reply, when provided by the gateway. */
	replyStatus?: "ok" | "error" | "timeout";
	/** True when the gateway relays this agent's reply back automatically. */
	autoRelay: boolean;
	/** Message body with the envelope stripped and HTML entities unescaped. */
	body: string;
}

/**
 * Source kinds produced inside the gateway's own trust domain — mirrors
 * INTERNAL_SOURCE_KINDS in packages/gateway/gateway-server.ts. Any other
 * kind arrived through an external channel and the card should say so
 * rather than labelling it cross-workspace traffic.
 */
export const INTERNAL_MESSAGE_KINDS = new Set(["agent", "cron", "watcher", "user"]);

export interface TellCommandInfo {
	/** "send" delivers a message; "list" shows known workspaces; "status" shows the delegation ledger. */
	action: "send" | "list" | "status";
	/** Destination workspace (name or path), when present. */
	to?: string;
}

/** Unescape the entities `renderInboundMessage` applies to the body/attrs. */
function unescapeEntities(text: string): string {
	return text
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&quot;/g, '"')
		.replace(/&amp;/g, "&");
}

/** Last path segment of a sender id — "/a/b/web" -> "web", "web" -> "web". */
export function workspaceNameFrom(fromId: string): string {
	const trimmed = fromId.replace(/\/+$/, "");
	const name = trimmed.split(/[\\/]/).pop() ?? trimmed;
	return name || fromId;
}

/**
 * Parse a user-turn that carries a gateway `<message from="...">` envelope.
 * Returns null for ordinary user messages.
 */
export function parseAgentMessage(text: string): AgentMessageInfo | null {
	if (!text) return null;
	const open = /^<message\s+([^>]*)>\n?/.exec(text.trimStart());
	if (!open) return null;
	// Attributes are quoted key="value" pairs; parse generically so attribute
	// order (from/id/relay) doesn't matter.
	const attrs = new Map<string, string>();
	const attrRe = /([a-zA-Z_][\w.-]*)\s*=\s*"([^"]*)"/g;
	for (let m = attrRe.exec(open[1]); m !== null; m = attrRe.exec(open[1])) {
		attrs.set(m[1].toLowerCase(), m[2]);
	}
	const from = attrs.get("from");
	if (from === undefined) return null;
	const start = open.index + open[0].length;
	const close = text.indexOf("</message>", start);
	if (close === -1) return null;
	const body = unescapeEntities(text.slice(start, close).trim());
	if (!body) return null;
	// "agent:/a/b/web" -> kind "agent", id "/a/b/web".
	const colon = from.indexOf(":");
	const kind = colon === -1 ? from : from.slice(0, colon);
	const fromId = colon === -1 ? from : from.slice(colon + 1);
	const id = attrs.get("id");
	const sender = attrs.get("sender");
	const inReplyTo = attrs.get("inreplyto");
	const rawReplyStatus = attrs.get("replystatus");
	const replyStatus =
		rawReplyStatus === "ok" || rawReplyStatus === "error" || rawReplyStatus === "timeout"
			? rawReplyStatus
			: undefined;
	return {
		from,
		kind,
		fromId: unescapeEntities(fromId),
		senderName: sender ? unescapeEntities(sender) : undefined,
		fromName: workspaceNameFrom(fromId),
		id: id || undefined,
		inReplyTo: inReplyTo ? unescapeEntities(inReplyTo) : undefined,
		replyStatus,
		autoRelay: attrs.get("relay") === "auto",
		body,
	};
}

/**
 * Parse a `cli` tool command that routes to the `_tell` built-in, so the
 * tool card can be titled "tell → <target>" instead of the raw command.
 */
export function parseTellCommand(command: string): TellCommandInfo | null {
	const m = /^\s*_tell\s+(send|list|status)\b/.exec(command);
	if (!m) return null;
	const action = m[1] as "send" | "list" | "status";
	if (action !== "send") return { action };
	// Flag form first: --to "x" / --to x / -t x.
	const flag = /(?:--to|-t)\s+(?:"([^"]*)"|'([^']*)'|(\S+))/.exec(command);
	if (flag) return { action, to: flag[1] ?? flag[2] ?? flag[3] };
	// Positional form: _tell send <to> <message...>.
	const rest = command.slice(m[0].length).trimStart();
	const pos = /^(?:"([^"]*)"|'([^']*)'|(\S+))/.exec(rest);
	if (pos) return { action, to: pos[1] ?? pos[2] ?? pos[3] };
	return { action };
}

function unescapeShellDoubleQuoted(value: string): string {
	return value.replace(/\\(["\\nrt])/g, (_m, ch: string) => {
		if (ch === "n") return "\n";
		if (ch === "r") return "\r";
		if (ch === "t") return "\t";
		return ch;
	});
}

/**
 * Extract the clean delegated message body from a `_tell send ...` CLI command,
 * supporting heredocs (`<<EOF`), `--message` / `-m`, and positional forms.
 */
export function parseTellSendBody(command: string): string {
	if (!command) return "";
	// 1. Heredoc form: `_tell send ... <<'EOF'\n...\nEOF`
	const heredoc = /<<-?\s*(['"]?)([A-Za-z_][\w-]*)\1[^\n]*\n([\s\S]*?)(?:\n[ \t]*\2[ \t]*(?:\n|$)|$)/.exec(command);
	if (heredoc && heredoc[3] !== undefined) {
		return heredoc[3].trim();
	}
	// 2. Flag form: `--message "..."` / `-m '...'` / `--message=...`
	const msgFlag = /(?:^|\s)(?:--message|-m)(?:=|\s+)(?:"((?:[^"\\]|\\.)*)"|'([^']*)'|(\S+))/.exec(command);
	if (msgFlag) {
		if (msgFlag[1] !== undefined) return unescapeShellDoubleQuoted(msgFlag[1]).trim();
		if (msgFlag[2] !== undefined) return msgFlag[2].trim();
		if (msgFlag[3] !== undefined) return msgFlag[3].trim();
	}
	// 3. Positional form: `_tell send [flags] <to> <message...>`
	const head = /^\s*_tell\s+send\b/.exec(command);
	if (!head) return "";
	let rest = command.slice(head[0].length).trim();
	// Strip known leading/trailing flags.
	rest = rest.replace(/(?:^|\s)--async\b/g, " ").replace(/(?:^|\s)--timeout(?:=|\s+)\S+/g, " ").trim();
	// Strip `--to <val>` if present, otherwise strip the first positional `<to>`.
	if (/(?:^|\s)(?:--to|-t)(?:=|\s+)/.test(rest)) {
		rest = rest.replace(/(?:^|\s)(?:--to|-t)(?:=|\s+)(?:"(?:[^"\\]|\\.)*"|'[^']*'|\S+)/, "").trim();
	} else {
		rest = rest.replace(/^(?:"(?:[^"\\]|\\.)*"|'[^']*'|\S+)\s*/, "").trim();
	}
	if (!rest) return "";
	if (rest.startsWith('"') && rest.endsWith('"') && rest.length >= 2) {
		return unescapeShellDoubleQuoted(rest.slice(1, -1)).trim();
	}
	if (rest.startsWith("'") && rest.endsWith("'") && rest.length >= 2) {
		return rest.slice(1, -1).trim();
	}
	return rest;
}

/**
 * Extract the gateway `messageId` from a `_tell send` tool result string, e.g.:
 * `Delivered to web. messageId=m_abc_1. The gateway will relay...`
 */
export function extractTellDeliveryMessageId(toolResult?: string): string | undefined {
	if (!toolResult) return undefined;
	const m = /\bmessageId=([A-Za-z0-9_-]+)/.exec(toolResult);
	return m?.[1];
}
// ── Voice clips ───────────────────────────────────────────────────────────

/** One voice clip embedded in a message body — parsed from the adapter's
 *  `<voice key="…" duration="Ns" file="voice-cache/…">transcript</voice>`
 *  (or untranscribed `<audio …/>`) tag. */
export interface VoiceClip {
	/** Platform resource key (lark file_key / telegram file_id / discord id). */
	key?: string;
	/** Duration in seconds, when the platform reported it. */
	durationS?: number;
	/** voice-cache-relative path of the downloaded clip; absent when the
	 *  adapter couldn't download it — playback button hidden then. */
	file?: string;
	/** Transcript text; absent on the untranscribed <audio/> fallback. */
	transcript?: string;
}

export type VoiceSegment = { type: "text"; text: string } | { type: "voice"; clip: VoiceClip };

const VOICE_RE = /<voice\s+([^>]*)>([\s\S]*?)<\/voice>|<audio\s+([^>]*?)\/>/g;
const ATTR_RE = /([a-zA-Z_][\w.-]*)\s*=\s*"([^"]*)"/g;

/**
 * Split a message body into text runs and voice clips. Returns a single text
 * segment when nothing voice-related is present.
 */
export function splitVoiceSegments(body: string): VoiceSegment[] {
	const segments: VoiceSegment[] = [];
	let last = 0;
	for (const m of body.matchAll(VOICE_RE)) {
		const idx = m.index ?? 0;
		if (idx > last) segments.push({ type: "text", text: body.slice(last, idx) });
		const attrs = new Map<string, string>();
		const attrSrc = m[1] ?? m[3] ?? "";
		for (const a of attrSrc.matchAll(ATTR_RE)) attrs.set(a[1], a[2]);
		const duration = attrs.get("duration");
		const clip: VoiceClip = {
			key: attrs.get("key"),
			durationS: duration ? Number.parseFloat(duration) : undefined,
			file: attrs.get("file"),
			transcript: m[2]?.trim() || undefined,
		};
		segments.push({ type: "voice", clip });
		last = idx + m[0].length;
	}
	if (last < body.length) segments.push({ type: "text", text: body.slice(last) });
	if (segments.length === 0) segments.push({ type: "text", text: body });
	return segments;
}

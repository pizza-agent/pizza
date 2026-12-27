import type { UserMessageEvent } from "../event-store/events.js";

// Skip the whole message before truncation. Never include tool payloads,
// attachments, reasoning, raw exception messages or background prompts.
const sensitive = /-----BEGIN [^-\n]*PRIVATE KEY-----|\b(?:sk-[\w-]{12,}|gh[pousr]_\w{12,}|github_pat_\w+|AKIA[A-Z0-9]{16}|Bearer\s+\S+)|(?:password|passwd|api[ _-]?key|secret|token|密码|密钥|令牌)\s*["']?\s*(?:[=:：]|is\b|是)|:\/\/[^/\s]+:[^/\s]+@/i;

const privateRequest = /(?:do(?: not|n't)|never) (?:save|store|remember|record|retain|log)\b|off the record|(?:不要|请勿|别|禁止)(?:把这.{0,12})?(?:保存|记录|记住|写入|记下来)/i;

export function excerpt(content: UserMessageEvent["payload"]["content"], max: number): string | undefined {
	const text = typeof content === "string" ? content : content.filter(c => c.type === "text").map(c => c.text).join(" ");
	if (!text.trim() || sensitive.test(text) || privateRequest.test(text)) return;
	const flat = text.trim().replace(/\s+/g, " ");
	if (flat.length <= max) return flat;
	// A cut-off tail is context only. It cannot serve as verbatim evidence.
	return flat.slice(0, max - 1) + "…";
}

// A substring could invert the user's meaning ("not a fan" → "a fan").
// Accept complete statements, allowing the final punctuation to be omitted.
export function statedByUser(text: string | undefined, quote: string): boolean {
	if (!text || quote.endsWith("…") || /[?？]/.test(quote)) return false;
	return text.split(/(?<=[。！？])|(?<=[.!?])\s+/u).some(sentence => {
		const full = sentence.trim();
		return full === quote || full.replace(/[。！.!]$/, "") === quote;
	});
}

export function context(text: string | undefined, size: number): string {
	if (!text || sensitive.test(text) || privateRequest.test(text)) return "";
	return text.slice(-size);
}

export function safeLine(text: string): boolean {
	return !/[<>\u0000-\u001f]|\]\(|https?:\/\//i.test(text) && !sensitive.test(text) && !privateRequest.test(text);
}

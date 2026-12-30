import { interactionProjection } from "./projection.js";
import type { EventStore } from "../event-store/store.js";
import type { InputSource } from "../extensions/types.js";
import type { InteractionOrigin } from "../event-store/events.js";

const mainStores = new WeakSet<EventStore>();

/** Classify the original input before extension, template or skill expansion.
 * Only a direct request for a form can exempt a normal show command. */
export function interactionOrigin(text: string, source: InputSource = "interactive", requested = false): InteractionOrigin {
	if (source === "interaction") {
		try {
			const response = JSON.parse(text.slice("[interaction_response]\n".length));
			return response.answer?.kind === "skip" ? "background" : "requested";
		} catch {
			return "background";
		}
	}
	if (source !== "interactive" && source !== "rpc") return "background";
	if (requested) return "requested";
	const start = text.trimStart().split("\n", 1)[0].slice(0, 160);
	if (/^(?:<message\b|\[|\/)/i.test(start)) return "background";
	// Keep the match close to an imperative. A mention ("my credit card",
	// "why did you show a form?") or a programming task is not permission.
	const ask = /^(?:(?:can|could|would) you )?(?:please )?(?:show|give|make|create|present|ask|use|generate|send) (?:me )?(?:(?:an?|the|another|one|new|short|interactive|quick|choice|multiple[- ]choice|selection|simple|skippable) ){0,4}(?:forms?|cards?|questionnaires?|surveys?|polls?)\b/i;
	const askZh = /^(?:可以|能否|能不能|麻烦|请你?|帮我|给我|再|为我){0,3}(?:给我|来|用|做|生成|创建|展示|显示|发|出|制作|提供|弹出|打开)(?:给我|我|一个|一张|个|张|一份|份|简单的|可选的|交互式|交互|选择|多选|单选|调查){0,4}(?:卡片|表单|选择卡|问卷|交互卡|选项卡|选择题)/u;
	const unrelated = /(?:不要|不想|不用|别给|不需要|组件|代码|页面|为什么|怎么|如何|\b(?:not|no|never|component|html|react|css|code)\b)/i;
	if (!unrelated.test(start) && (ask.test(start) || askZh.test(start))) {
		return "requested";
	}
	return "direct";
}

export function isProactiveCard(store: EventStore, sessionId: string, clarification: boolean): boolean {
	if (!mainStores.has(store)) return false;
	const origin = interactionProjection(store).origins.get(sessionId);
	if (clarification && origin !== "direct" && origin !== "requested") {
		throw Error("Clarifications require an active user request");
	}
	return !clarification && origin !== "requested";
}

export function enableMainInitiative(store: EventStore): void {
	mainStores.add(store);
}

export function initiativeState(store: EventStore, now = Date.now()) {
	const enabled = mainStores.has(store);
	const lastSuggestionAt = interactionProjection(store).lastSuggestionAt;
	return { enabled, lastSuggestionAt, canSuggest: enabled && (lastSuggestionAt === undefined || now - lastSuggestionAt >= 86400000) };
}

export function assertInitiativeAllowed(store: EventStore) {
	if (!initiativeState(store).canSuggest) {
		throw Error("Proactive suggestions are unavailable or already shown in the last 24 hours. Continue the user's task without another suggestion.");
	}
}

export function initiativePrompt(store: EventStore): string {
	return `\n[Main agent initiative — this workspace only]\n${JSON.stringify(initiativeState(store))}
Use _interact clarify for one missing task input, show for requested forms. Only when canSuggest, after helping, offer at most one relevant unsolicited suggestion per 24h (including chat). Check memories and _interact list first. Mark suggestions initiative:true, allow skipping, respect declines and never repeat pending questions.
For follow-ups offer time/later/decline. Only after explicit consent create one pinned _cron task (--max-runs 1) with subject, time, origin, authorized sources and stop condition. Confirm success before promising it. Offer pause/delete. Never create workspace tasks or use _tell proactively. Discover capabilities before offering connections. Never connect automatically. Connections do not authorize background checks, email or posts. Report only changes, blockers or decisions. No automatic retries.\n`;
}

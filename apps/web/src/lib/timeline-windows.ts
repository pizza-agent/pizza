import type { TimelineItem } from "@/components/Conversation";

/**
 * Merge a freshly loaded earlier window in front of the existing timeline,
 * repairing tool pairs the window boundary split. sanitizeToolPairing keeps
 * every toolResult adjacent to its call in the projection array, so a split
 * pair can only straddle the exact boundary: dangling cards at the tail of
 * the prepended window, orphan results (`orphan-<toolCallId>`) at the head
 * of the existing items. Orphans whose call sits in a still-unloaded earlier
 * window are left as-is — a later prepend repairs them.
 */
export function mergeWindowBoundary(prepend: TimelineItem[], existing: TimelineItem[]): TimelineItem[] {
	if (prepend.length === 0 || existing.length === 0) return [...prepend, ...existing];
	const out = [...prepend];
	let consumed = 0;
	while (consumed < existing.length) {
		const orphan = existing[consumed];
		if (!orphan.id.startsWith("orphan-") || orphan.role !== "tool") break;
		const callId = orphan.id.slice("orphan-".length);
		const idx = out.findIndex((item) => item.role === "tool" && item.id === callId && item.toolResult === undefined);
		if (idx < 0) break;
		const startedAt = out[idx].toolStartedAt;
		out[idx] = {
			...out[idx],
			toolResult: orphan.toolResult,
			...(orphan.toolImages ? { toolImages: orphan.toolImages } : {}),
			...(typeof orphan.timestamp === "number" && typeof startedAt === "number"
				? { toolDurationMs: Math.max(0, orphan.timestamp - startedAt) }
				: {}),
			isError: orphan.isError,
			status: orphan.isError ? "ERROR" : "DONE",
		};
		consumed++;
	}
	return [...out, ...existing.slice(consumed)];
}

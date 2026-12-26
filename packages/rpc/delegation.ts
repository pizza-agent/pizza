import type { DelegationOrigin } from "../protocol/index.js";
import type { SessionFacade } from "../../src/core/session/session-facade.js";

/** A reply belongs to the caller, even if the user moved to another conversation.
 * Closed sources use the same writable continuation as the history view. */
export async function deliverDelegationReply(
	facade: SessionFacade,
	origin: DelegationOrigin,
	message: string,
	inReplyTo: string,
): Promise<void> {
	const manager = facade.runtime.sessionManager;
	const source = manager?.getSession(origin.sessionId);
	if (!manager || !source || source.workspace_id !== origin.workspaceId || source.thread_id !== origin.threadId) {
		throw new Error("Delegation origin does not match an existing conversation");
	}
	if (!inReplyTo || !message.startsWith('<message from="agent:') ||
		!message.split("\n", 1)[0].includes(` inReplyTo="${inReplyTo}"`)) {
		throw new Error("Invalid delegation reply envelope");
	}

	const previous = manager.getActiveSessionId();
	const target = manager.resolveSwitchTargetSession(origin.sessionId);
	const background = { closePrevious: "never", background: true } as const;
	try {
		manager.switchToExistingSession(target.session_id, "delegation reply", background);
		const writable = manager.ensureActiveSessionWritable("delegation reply");
		if (!writable) throw new Error("Delegation conversation unavailable");
		await facade.prompt(message, undefined, undefined, { source: "agent", threadId: writable.thread_id });
	} finally {
		if (previous && previous !== target.session_id && manager.getActiveSessionId() !== previous) {
			manager.switchToExistingSession(previous, "delegation complete", background);
			facade.runtime.refreshSystemPromptForCurrentSession();
		}
	}
}

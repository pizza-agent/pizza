import type { DelegationOrigin } from "../protocol/index.js";
import type { SessionFacade } from "../../src/core/session/session-facade.js";

/** A reply belongs to the caller, even if the user moved to another conversation. */
export async function deliverDelegationReply(
	facade: SessionFacade,
	origin: DelegationOrigin,
	message: string,
	inReplyTo: string,
): Promise<void> {
	const manager = facade.runtime.sessionManager;
	const source = manager?.getSession(origin.sessionId);
	if (!manager || !source || source.workspace_id !== origin.workspaceId) {
		throw new Error("Delegation origin does not match an existing conversation");
	}
	if (!inReplyTo || !message.startsWith('<message from="agent:') ||
		!message.split("\n", 1)[0].includes(` inReplyTo="${inReplyTo}"`)) {
		throw new Error("Invalid delegation reply envelope");
	}

	const previous = manager.getActiveSessionId();
	const background = { background: true } as const;
	try {
		manager.switchToExistingSession(source.session_id, "delegation reply", background);
		await facade.prompt(message, undefined, undefined, { source: "agent", sessionId: source.session_id });
	} finally {
		if (previous && previous !== source.session_id && manager.getActiveSessionId() !== previous) {
			manager.switchToExistingSession(previous, "delegation complete", background);
			facade.runtime.refreshSystemPromptForCurrentSession();
		}
	}
}

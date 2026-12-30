export interface ChatSessionIdentity {
	sessionId?: string;
}

interface SessionEvent {
	type: string;
	session_id?: string;
	payload?: unknown;
}

export function chatEventMatchesSession(event: SessionEvent, current: ChatSessionIdentity): boolean {
	if (event.type === "RADAR_CHANGED") return false;
	if (event.type === "PROCESS_CHANGED") return false;
	const p = event.payload as Record<string, unknown> | undefined;
	const payloadSessionId = typeof p?.sessionId === "string" ? p.sessionId : undefined;
	return Boolean(
		(event.session_id && event.session_id === current.sessionId) ||
		(payloadSessionId && payloadSessionId === current.sessionId) ||
		(!event.session_id && event.type !== "SCHEDULED_TASK_FIRED"),
	);
}

/** Resolve navigation before the next get_state response (or React render). */
export function chatSessionTransition(event: SessionEvent, current: ChatSessionIdentity) {
	const p = event.payload as Record<string, unknown> | undefined;
	if (!p) return undefined;
	const string = (key: string) => typeof p[key] === "string" ? p[key] as string : undefined;
	let sessionId: string | undefined;
	let preserveHistory = false;
	switch (event.type) {
		case "SESSION_CREATED":
			if (p.created_by === "schedule") return undefined;
			sessionId = string("session_id");
			break;
		case "SESSION_FORKED":
			sessionId = string("new_session_id");
			break;
		case "SESSION_BOUNDARY_INFERRED":
			if (event.session_id && current.sessionId && event.session_id !== current.sessionId) return undefined;
			sessionId = string("new_session_id");
			preserveHistory = true;
			break;
		case "SESSION_JUMPED":
			if (p.background === true) return undefined;
			sessionId = string("target_session_id");
			break;
		default:
			return undefined;
	}
	if (!sessionId) return undefined;
	return { sessionId, preserveHistory };
}

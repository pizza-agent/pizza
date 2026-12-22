/**
 * Account-login prompt helpers for the Settings GUI.
 *
 * GitHub Copilot's first OAuth prompt is a text field whose blank value means
 * github.com. Secret / select / manual-code prompts still require a non-empty
 * answer so an accidental Continue click cannot cancel those flows.
 */

export function authLoginAnswerAllowsEmpty(promptType: string): boolean {
	return promptType === "text";
}

/** Trimmed answer, or `null` when the prompt still needs a non-empty value. */
export function normalizeAuthLoginAnswer(promptType: string, raw: string): string | null {
	const value = raw.trim();
	if (!value && !authLoginAnswerAllowsEmpty(promptType)) return null;
	return value;
}

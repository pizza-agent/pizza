/**
 * Shared account-login prompt helpers.
 *
 * Select prompts (OpenAI Codex / Anthropic / Radius / Copilot host) list the
 * default method first. An empty confirm should take that default instead of
 * cancelling the login.
 */

export function resolveAuthSelectAnswer(
	options: readonly { id: string; label?: string }[] | undefined,
	raw: string,
): string | undefined {
	const value = raw.trim();
	if (!options?.length) return value || undefined;
	if (!value) return options[0]?.id;
	return options.find((option) => option.id === value || option.label === value)?.id;
}

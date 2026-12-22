/**
 * GitHub Copilot OAuth wrapper.
 *
 * pi-ai asks for an optional GitHub Enterprise domain before the device-code
 * flow (`blank for github.com`). Pizza defaults that prompt to github.com so
 * personal accounts never have to fill a domain. Enterprise stays available
 * as an explicit second choice.
 */

import type { OAuthAuth } from "@earendil-works/pi-ai/compat";

export const GITHUB_COPILOT_GITHUB_COM = "github.com";
export const GITHUB_COPILOT_ENTERPRISE = "enterprise";

export function isGitHubCopilotEnterprisePrompt(prompt: { type: string; message?: string }): boolean {
	return prompt.type === "text" && /github enterprise/i.test(prompt.message ?? "");
}

export function wrapGitHubCopilotOAuthWithDefaultDomain(inner: OAuthAuth): OAuthAuth {
	return {
		name: inner.name,
		isSubscription: inner.isSubscription,
		loginLabel: inner.loginLabel,
		signedInLabel: inner.signedInLabel,

		async login(interaction, options) {
			return inner.login(
				{
					...interaction,
					async prompt(prompt) {
						if (!isGitHubCopilotEnterprisePrompt(prompt)) {
							return interaction.prompt(prompt);
						}
						const choice = await interaction.prompt({
							type: "select",
							message: "Sign in to GitHub Copilot",
							options: [
								{ id: GITHUB_COPILOT_GITHUB_COM, label: "github.com (default)" },
								{ id: GITHUB_COPILOT_ENTERPRISE, label: "GitHub Enterprise…" },
							],
						});
						if (choice !== GITHUB_COPILOT_ENTERPRISE) return "";
						const domain = await interaction.prompt({
							type: "text",
							message: "GitHub Enterprise URL/domain",
							placeholder: "company.ghe.com",
						});
						if (!domain.trim()) throw new Error("GitHub Enterprise URL/domain is required");
						return domain;
					},
				},
				options,
			);
		},

		refresh: (credential, signal) => inner.refresh(credential, signal),
		toAuth: (credential) => inner.toAuth(credential),
	};
}

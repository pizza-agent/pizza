import { describe, expect, test } from "vitest";
import type { OAuthAuth } from "@earendil-works/pi-ai/compat";
import {
	GITHUB_COPILOT_ENTERPRISE,
	GITHUB_COPILOT_GITHUB_COM,
	isGitHubCopilotEnterprisePrompt,
	wrapGitHubCopilotOAuthWithDefaultDomain,
} from "../src/core/auth/github-copilot-oauth.js";
import { resolveAuthSelectAnswer } from "../src/core/auth/login-prompts.js";

function stubOAuth(onPrompt: (prompt: { type: string; message?: string }) => Promise<string>): OAuthAuth {
	return {
		name: "GitHub Copilot",
		async login(interaction) {
			const domain = await interaction.prompt({
				type: "text",
				message: "GitHub Enterprise URL/domain (blank for github.com)",
				placeholder: "company.ghe.com",
			});
			onPrompt({ type: "answered", message: domain });
			return { type: "oauth", access: "a", refresh: "r", expires: 1 };
		},
		async refresh(credential) {
			return credential;
		},
		async toAuth() {
			return { apiKey: "a" };
		},
	};
}

describe("GitHub Copilot default domain", () => {
	test("recognizes the optional enterprise prompt", () => {
		expect(
			isGitHubCopilotEnterprisePrompt({
				type: "text",
				message: "GitHub Enterprise URL/domain (blank for github.com)",
			}),
		).toBe(true);
		expect(isGitHubCopilotEnterprisePrompt({ type: "text", message: "Enter API key" })).toBe(false);
	});

	test("defaults github.com without asking for a domain", async () => {
		const seen: { type: string; message?: string }[] = [];
		const wrapped = wrapGitHubCopilotOAuthWithDefaultDomain(
			stubOAuth(async (prompt) => {
				seen.push(prompt);
				return "";
			}),
		);
		await wrapped.login({
			signal: new AbortController().signal,
			prompt: async (prompt) => {
				seen.push(prompt);
				if (prompt.type === "select") return GITHUB_COPILOT_GITHUB_COM;
				throw new Error(`unexpected prompt ${prompt.type}`);
			},
			notify() {},
		});
		expect(seen[0]).toMatchObject({ type: "select" });
		expect(seen.at(-1)).toEqual({ type: "answered", message: "" });
	});

	test("asks for a domain only after choosing GitHub Enterprise", async () => {
		const wrapped = wrapGitHubCopilotOAuthWithDefaultDomain(
			stubOAuth(async (prompt) => {
				expect(prompt).toEqual({ type: "answered", message: "company.ghe.com" });
				return "";
			}),
		);
		await wrapped.login({
			signal: new AbortController().signal,
			prompt: async (prompt) => {
				if (prompt.type === "select") return GITHUB_COPILOT_ENTERPRISE;
				if (prompt.type === "text") return "company.ghe.com";
				throw new Error(`unexpected prompt ${prompt.type}`);
			},
			notify() {},
		});
	});
});

describe("resolveAuthSelectAnswer", () => {
	const options = [
		{ id: "browser", label: "Browser login (default)" },
		{ id: "device_code", label: "Device code login (headless)" },
	];

	test("uses the first option when the answer is empty", () => {
		expect(resolveAuthSelectAnswer(options, "")).toBe("browser");
		expect(resolveAuthSelectAnswer(options, "  ")).toBe("browser");
	});

	test("accepts either the option id or label", () => {
		expect(resolveAuthSelectAnswer(options, "device_code")).toBe("device_code");
		expect(resolveAuthSelectAnswer(options, "Browser login (default)")).toBe("browser");
		expect(resolveAuthSelectAnswer(options, "nope")).toBeUndefined();
	});
});

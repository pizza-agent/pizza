import { describe, expect, it } from "vitest";
import { providerChoices } from "../apps/web/src/lib/provider-picker.js";
import type { AuthLoginOption, ProviderInfo } from "../apps/web/src/lib/transport.js";

const provider = (id: string, name: string, connected = false): ProviderInfo => ({
	id, name, has_api_key: connected, auth_type: connected ? "api_key" : null,
});
const providers = [
	provider("anthropic", "Anthropic"),
	provider("openai-codex", "OpenAI Codex"),
	provider("openai", "OpenAI"),
	provider("deepseek", "DeepSeek", true),
	provider("pizza-api", "Pizza API"),
];
const options: AuthLoginOption[] = [
	{ kind: "account", id: "anthropic", name: "Claude Pro" },
	{ kind: "apiKey", id: "anthropic", name: "Anthropic API key" },
	{ kind: "account", id: "openai-codex", name: "ChatGPT Plus" },
	{ kind: "apiKey", id: "openai", name: "OpenAI API key" },
	{ kind: "apiKey", id: "deepseek", name: "DeepSeek API key" },
	{ kind: "apiKey", id: "pizza-api", name: "Pizza API" },
];
const models = [
	{ provider: "openai", id: "gpt-5", name: "GPT-5" },
	{ provider: "deepseek", id: "deepseek-flash", name: "DeepSeek V4.1 Flash" },
];

describe("provider picker", () => {
	it("combines sign-in and key actions only for the same id", () => {
		const entries = providerChoices(providers, options, models, "all", "");
		expect(entries).toMatchObject([
			{ id: "openai", apiKey: true, account: undefined },
			{ id: "anthropic", apiKey: true, account: "Claude Pro" },
			{ id: "openai-codex", apiKey: false, account: "ChatGPT Plus" },
		]);
		expect(providerChoices(providers, options, models, "account", "openai").map(p => p.id)).toEqual(["openai-codex"]);
		expect(providerChoices(providers, options, models, "apiKey", "openai").map(p => p.id)).toEqual(["openai"]);
	});

	it("matches login aliases, model ids and display names without suggesting Pizza as a direct provider", () => {
		expect(providerChoices(providers, options, models, "all", "claude")[0].id).toBe("anthropic");
		expect(providerChoices(providers, options, models, "all", "gpt5")[0].match).toBe("GPT-5");
		expect(providerChoices(providers, options, models, "all", "v4.1 FLASH")[0]).toMatchObject({ id: "deepseek", connected: true });
		expect(providerChoices(providers, options, models, "all", "Pizza")).toEqual([]);
	});

	it("allows local key entry on catalog failure and includes login-only providers from the CLI", () => {
		expect(providerChoices(providers, [], [], "apiKey", "Anthropic")[0].apiKey).toBe(true);
		expect(providerChoices([], options, [], "account", "chatgpt")).toMatchObject([{ id: "openai-codex", apiKey: false }]);
	});
});

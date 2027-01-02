import type { AuthLoginOption, ProviderInfo } from "./transport";
import type { ModelInfo } from "./types";

export type ProviderFilter = "all" | AuthLoginOption["kind"];

const common = ["openai", "anthropic", "deepseek", "google", "openrouter", "openai-codex", "github-copilot"];
const normalize = (value: string) => value.toLowerCase().replace(/[\s._/-]+/g, "");

// Auth methods belong to a registry id, not a display name. In particular
// OpenAI and OpenAI Codex may have different credentials and capabilities.
export function providerChoices(
	providers: ProviderInfo[],
	options: AuthLoginOption[] | undefined,
	models: Pick<ModelInfo, "provider" | "id" | "name">[],
	filter: ProviderFilter,
	search: string,
) {
	const directory = new Map(providers.map(p => [p.id, p]));
	const accounts = new Map<string, string>();
	const keys = new Set<string>();
	for (const option of options ?? []) {
		if (option.kind === "account") accounts.set(option.id, option.name);
		else keys.add(option.id);
		if (!directory.has(option.id)) directory.set(option.id, { id: option.id, name: option.name, has_api_key: false, auth_type: null });
	}
	const families = new Map<string, typeof models>();
	for (const model of models) {
		if (!families.has(model.provider)) families.set(model.provider, []);
		families.get(model.provider)!.push(model);
	}
	const query = normalize(search);
	return Array.from(directory.values()).flatMap(p => {
		if (p.id === "pizza-api" || (p.has_api_key && !query)) return [];
		const name = p.name || p.id;
		const account = accounts.get(p.id);
		// The local registry still supports key entry if the CLI catalog is unavailable.
		const apiKey = !!p.is_custom || keys.has(p.id) || (keys.size === 0 && !account);
		if ((filter === "account" && !account) || (filter === "apiKey" && !apiKey)) return [];
		if (!p.has_api_key && !account && !apiKey) return [];
		const entries = families.get(p.id) ?? [];
		const named = [name, p.id].some(s => normalize(s).includes(query));
		const direct = named || (account && normalize(account).includes(query));
		const model = !named && entries.find(m => [m.name, m.id].some(s => normalize(s).includes(query)));
		if (!direct && !model) return [];
		const index = common.indexOf(p.id);
		return [{
			id: p.id, name, connected: p.has_api_key, account, apiKey, count: entries.length,
			match: model ? model.name || model.id : undefined,
			rank: (direct ? 0 : common.length + 1) + (index < 0 ? common.length : index),
		}];
	}).sort((a, b) => a.rank - b.rank || a.name.localeCompare(b.name));
}

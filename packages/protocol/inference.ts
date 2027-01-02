export type InferenceProtocol = "openai-responses" | "openai-codex-responses" | "openai-completions" | "anthropic-messages";

export interface NativeCapabilities {
	protocol: InferenceProtocol;
	tools: boolean;
	reasoning: boolean;
	contextWindow: number;
	maxOutput: number;
}

/** An opaque route lasts for one supply authorization, including transient reconnects. */
export interface NativeRoute extends NativeCapabilities { route: string }

/** Test points per thousand tokens. Snapshot rates on the receipt. */
export interface CacheRates { read: number; write: number }

/** Closed desktop preview. All balances are thousandths of a test point. */
export interface InferenceReceipt {
	id: string;
	at: number;
	model: string;
	name?: string;
	input: number;
	output: number;
	/** Included in output, never added to it when calculating charges. */
	reasoning?: number;
	/** Both are included in input. */
	cacheRead?: number;
	cacheWrite?: number;
	protocol?: InferenceProtocol;
	units: number;
	charged?: number;
	fee?: number;
	rates?: CacheRates;
	firstTokenMs?: number;
	waitMs?: number;
}

export interface NodeConfig {
	provider: string;
	model: string;
	/** Maximum concurrent requests for this model (1–4). */
	limit: number;
}

/** Local Main → desktop only. No upstream URL or key is sent to the pool. */
export interface ModelOffer extends NodeConfig {
	name: string;
	providerName: string;
	/** This ID is available for Codex through the OpenAI Responses API. */
	codex?: boolean;
	native?: NativeCapabilities;
	revision?: string;
	keySuffix?: string;
	disabled?: "subscription" | "unsupported" | "unlisted" | "duplicate" | "credential";
	serving: boolean;
	busy: number;
	error?: "interrupted" | "upstream" | "providerBalance" | "changed";
}

export type InferenceRequest =
	| { op: "local" | "status" | "catalog" | "heartbeat" }
	| { op: "pause"; target?: Pick<NodeConfig, "provider" | "model">; local?: boolean }
	| { op: "enable"; owner: string }
	| { op: "start"; owner: string; config: NodeConfig; revision: string; authorized: true }
	| { op: "update"; owner: string; config: NodeConfig; revision: string };

export interface PoolCatalog {
	enabled: boolean;
	models: { id: string; name?: string; availability: "ready" | "noCapacity" | "lowBalance"; native?: NativeRoute; rates?: CacheRates }[];
}

export interface PoolSummary extends PoolCatalog {
	dynamic: boolean;
	balance: number;
	spending: InferenceReceipt[];
	earnings: InferenceReceipt[];
	today: { calls: number; earned: number };
	week: { spent: number; purchases: number; earned: number; orders: number; fees: number };
}

export interface InferenceState {
	owner?: string;
	catalog?: PoolCatalog;
	pool?: PoolSummary;
	offers?: ModelOffer[];
	/** Safe to offer the standard OpenAI key form alongside a Codex login. */
	canConnectCodex?: boolean;
	serving: boolean;
	busy: number;
	activity?: number;
	activeCount?: number;
	error?: "offline" | "signedOut" | "unavailable" | "denied" | "connection" | "invalid" | "modelAccess" | ModelOffer["error"];
}

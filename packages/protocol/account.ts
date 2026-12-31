/** Public account data only. Credentials and device tokens stay in the sidecar. */
export interface AccountUser {
	id: string;
	displayName: string;
	createdAt: number;
	/** Cached provider photo as a raster image data URI, never a remote URL. */
	avatar?: string;
}

export interface UsageCounts {
	calls: number;
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
}

export interface AccountUsage {
	/** Device-local date of the final bucket, YYYY-MM-DD. */
	today: string;
	/** Some older cloud reports have only a UTC date and cannot be rebucketed. */
	legacyDates?: boolean;
	rows: Array<UsageCounts & { day: string; provider: string; model: string }>;
}

export interface AccountSnapshot {
	user: AccountUser | null;
	usage?: AccountUsage;
	/** Saved calls on this device across all logins. Never sent to the account service. */
	localUsage?: AccountUsage & { partial?: boolean };
	syncedAt?: number;
	pending?: number;
	offline?: boolean;
	mobile?: { enabled: boolean; connected: boolean };
	authorization?: { id: string; url: string; ready?: boolean };
}

export type AccountRequest =
	| { op: "status" }
	| { op: "refresh"; local?: boolean }
	| { op: "login" }
	| { op: "mobile"; userId: string; enabled: boolean }
	| { op: "poll" | "finish" | "cancel"; attempt: string }
	| { op: "rename"; userId: string; displayName: string }
	| { op: "delete"; userId: string }
	| { op: "logout"; userId: string };

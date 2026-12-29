export type {
	WatchAction,
	WatchDispatchRecord,
	WatchIncident,
	WatchPreview,
	WatchProbeResult,
	WatchRule,
	WatchSessionTarget,
	WatchSource,
	WatchSpec,
} from "../../../packages/protocol/radar.js";

export type WatchSnapshotHealth = {
	checked?: number;
	next?: number;
	failures?: number;
	error?: string;
	last?: import("../../../packages/protocol/radar.js").WatchProbeResult;
};

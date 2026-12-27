import { radarErrorKey } from "@/lib/radar";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { ArrowUpRight, GitBranch, GitCommitHorizontal } from "lucide-react";
import type { RadarSpec } from "@tomsun28/pizza-protocol";
import { openExternal } from "@/lib/transport";

export function Timestamp({ at, full = false }: { at: number; full?: boolean }) {
	const { i18n } = useTranslation();
	const value = new Date(at);
	const today = new Date().toDateString() === value.toDateString();
	return <time className="tabular-nums" dateTime={value.toISOString()} title={value.toLocaleString(i18n.language)}>
		{value.toLocaleString(i18n.language, {
			month: full || !today ? "short" : undefined,
			day: full || !today ? "numeric" : undefined,
			year: value.getFullYear() !== new Date().getFullYear() ? "numeric" : undefined,
			hour: "2-digit", minute: "2-digit", hour12: false,
		})}
	</time>;
}

export function SourceLine({ spec, sha }: { spec: RadarSpec; sha?: string }) {
	return <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-fg/70">
		<span className="break-all">{spec.repo}</span>
		<span className="inline-flex min-w-0 items-center gap-1 break-all"><GitBranch size={13} className="shrink-0" />{spec.branch}</span>
		{sha && <span title={sha} className="inline-flex items-center gap-1"><GitCommitHorizontal size={14} />{sha.slice(0, 8)}</span>}
	</div>;
}

export function External({ url, children }: { url: string; children: ReactNode }) {
	return <button type="button" className="inline-flex items-center gap-0.5 text-xs text-accent hover:underline"
		onClick={() => void openExternal(url)}>{children}<ArrowUpRight size={13} /></button>;
}

export function ErrorText({ error }: { error: string }) {
	const { t } = useTranslation(undefined, { keyPrefix: "radar" });
	const key = radarErrorKey(error);
	return <>{key ? t(key) : error}</>;
}

import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { AlertTriangle, Folder } from "lucide-react";
import {
	deleteWorkspace,
	type ManagedSpaceFileSummary,
} from "@/lib/transport";
import type { WorkspaceMeta } from "@/lib/types";
import { Button, ErrorBanner, Modal } from "@/components/ui";
import { pathBasename } from "@/lib/utils";

export function DeleteManagedSpaceDialog({
	target,
	onClose,
	onDeleted,
}: {
	target: { workspace: WorkspaceMeta; summary: ManagedSpaceFileSummary } | null;
	onClose: () => void;
	onDeleted: (workspace: WorkspaceMeta, phase?: "before" | "after" | "failed") => void;
}) {
	const { t } = useTranslation();
	const [deleteDir, setDeleteDir] = useState(true);
	const [submitting, setSubmitting] = useState(false);
	const [error, setError] = useState<string | null>(null);

	useEffect(() => {
		if (!target) return;
		setDeleteDir(true);
		setSubmitting(false);
		setError(null);
	}, [target]);

	if (!target) return null;

	const { workspace, summary } = target;
	const label = workspace.display_name?.trim() || pathBasename(workspace.cwd);
	const countText = summary.truncated ? `${summary.fileCount}+` : String(summary.fileCount);

	const handleConfirm = async () => {
		if (submitting) return;
		setSubmitting(true);
		setError(null);
		try {
			onDeleted(workspace, "before");
			await deleteWorkspace(workspace.workspace_id, { deleteManagedDir: deleteDir });
			onDeleted(workspace, "after");
			onClose();
		} catch (e) {
			onDeleted(workspace, "failed");
			setError(e instanceof Error ? e.message : String(e));
		} finally {
			setSubmitting(false);
		}
	};

	const footer = (
		<div className="flex w-full items-center justify-end gap-2">
			<Button tone="neutral" variant="ghost" size="sm" disabled={submitting} onClick={onClose}>
				{t("common.cancel")}
			</Button>
			<Button
				tone="danger"
				variant="solid"
				size="sm"
				loading={submitting}
				onClick={() => void handleConfirm()}
			>
				{t("common.delete")}
			</Button>
		</div>
	);

	return (
		<Modal
			open={Boolean(target)}
			onClose={() => { if (!submitting) onClose(); }}
			size="md"
			title={t("layout.deleteManagedSpaceTitle", { name: label })}
			footer={footer}
		>
			<div className="space-y-3 text-xs">
				{error && <ErrorBanner message={error} />}

				<div className="rounded-lg border border-border/80 bg-surface-2/40 px-3 py-2 font-mono text-[11px] text-muted">
					<div className="flex items-center gap-1.5 text-fg">
						<Folder className="h-3.5 w-3.5 shrink-0 text-accent" />
						<span className="truncate font-medium">{label}</span>
					</div>
					<div className="mt-1 truncate" title={workspace.cwd}>{workspace.cwd}</div>
				</div>

				<div className="flex items-start gap-2 rounded-lg border border-warning/35 bg-warning/10 px-3 py-2 text-warning">
					<AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
					<span>{t("layout.deleteManagedSpaceNonEmptyWarning", { count: countText })}</span>
				</div>

				<label className="flex cursor-pointer select-none items-start gap-2 pt-1 text-fg/90">
					<input
						type="checkbox"
						checked={deleteDir}
						disabled={submitting}
						onChange={(e) => setDeleteDir(e.target.checked)}
						className="mt-0.5 accent-accent"
					/>
					<span>{t("layout.deleteManagedSpaceFilesOption")}</span>
				</label>

				<p className="text-[11px] leading-relaxed text-muted">
					{t("layout.deleteManagedSpaceHint")}
				</p>
			</div>
		</Modal>
	);
}

import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { AlertTriangle, CheckCircle2, GitBranch, Loader2 } from "lucide-react";
import {
	gitWorktreeRemove,
	gitWorktreeStatus,
	type GitWorktreeStatus,
} from "@/lib/transport";
import type { WorkspaceMeta } from "@/lib/types";
import { Button, ErrorBanner, Modal } from "@/components/ui";
import { pathBasename } from "@/lib/utils";

export function RemoveWorktreeDialog({
	workspace,
	onClose,
	onRemoved,
}: {
	workspace: WorkspaceMeta | null;
	onClose: () => void;
	onRemoved: (workspace: WorkspaceMeta) => void;
}) {
	const { t } = useTranslation();
	const [status, setStatus] = useState<GitWorktreeStatus | null>(null);
	const [loading, setLoading] = useState(false);
	const [submitting, setSubmitting] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [removeFiles, setRemoveFiles] = useState(true);
	const [deleteBranch, setDeleteBranch] = useState(false);
	const [force, setForce] = useState(false);

	useEffect(() => {
		if (!workspace) return;
		let cancelled = false;
		setStatus(null);
		setError(null);
		setSubmitting(false);
		setForce(false);
		const defaultManaged = Boolean(workspace.worktree?.managed);
		setRemoveFiles(defaultManaged);
		setDeleteBranch(false);

		if (workspace.dir_exists === false) {
			setLoading(false);
			return;
		}
		setLoading(true);
		void gitWorktreeStatus(workspace.cwd, workspace.worktree?.base_ref)
			.then((st) => {
				if (cancelled) return;
				setStatus(st);
				setRemoveFiles(st.managed || defaultManaged);
				setDeleteBranch(Boolean((st.managed || defaultManaged) && st.branch && st.mergedIntoBase === true));
			})
			.catch((e) => {
				if (!cancelled) setError(e instanceof Error ? e.message : String(e));
			})
			.finally(() => {
				if (!cancelled) setLoading(false);
			});
		return () => { cancelled = true; };
	}, [workspace]);

	if (!workspace) return null;

	const label = workspace.display_name?.trim() || workspace.git_branch || pathBasename(workspace.cwd);
	const needsForce = Boolean(
		status &&
			removeFiles &&
			(status.dirtyCount > 0 ||
				status.unpushedCount > 0 ||
				(deleteBranch && status.mergedIntoBase === false && status.aheadOfBase > 0)),
	);
	const canSubmit = !loading && !submitting && (!needsForce || force);

	const handleConfirm = async () => {
		if (!canSubmit) return;
		setSubmitting(true);
		setError(null);
		try {
			await gitWorktreeRemove({
				worktreeCwd: workspace.cwd,
				baseRef: workspace.worktree?.base_ref ?? status?.baseRef ?? null,
				removeFiles: workspace.dir_exists !== false && removeFiles,
				deleteBranch: workspace.dir_exists !== false && deleteBranch,
				force,
			});
			onRemoved(workspace);
			onClose();
		} catch (e) {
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
				disabled={!canSubmit}
				onClick={() => void handleConfirm()}
			>
				{t("worktree.removeConfirmAction")}
			</Button>
		</div>
	);

	return (
		<Modal
			open={Boolean(workspace)}
			onClose={() => { if (!submitting) onClose(); }}
			size="md"
			title={t("worktree.removeTitle", { name: label })}
			footer={footer}
		>
			<div className="space-y-3 text-xs">
				{error && <ErrorBanner message={error} />}

				<div className="rounded-lg border border-border/80 bg-surface-2/40 px-3 py-2 font-mono text-[11px] text-muted">
					<div className="flex items-center gap-1.5 text-fg">
						<GitBranch className="h-3.5 w-3.5 shrink-0 text-accent" />
						<span className="truncate font-medium">
							{status?.branch || workspace.git_branch || t("git.detached")}
						</span>
					</div>
					<div className="mt-1 truncate" title={workspace.cwd}>{workspace.cwd}</div>
				</div>

				{loading ? (
					<div className="flex items-center gap-2 py-2 text-muted">
						<Loader2 className="h-3.5 w-3.5 animate-spin" />
						<span>{t("worktree.checkingStatus")}</span>
					</div>
				) : status ? (
					<div
						className={
							status.safeToRemove
								? "flex items-start gap-2 rounded-lg border border-success/30 bg-success/5 px-3 py-2 text-success"
								: "flex items-start gap-2 rounded-lg border border-warning/35 bg-warning/10 px-3 py-2 text-warning"
						}
					>
						{status.safeToRemove ? (
							<>
								<CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0" />
								<span>{t("worktree.safeToRemoveHint")}</span>
							</>
						) : (
							<>
								<AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
								<div className="space-y-0.5">
									<div className="font-medium">{t("worktree.unsavedWorkWarning")}</div>
									<ul className="list-disc pl-4 text-[11px] opacity-90">
										{status.reasons.map((r, i) => <li key={i}>{r}</li>)}
									</ul>
								</div>
							</>
						)}
					</div>
				) : null}

				{workspace.dir_exists !== false && (
					<div className="space-y-2 pt-1">
						<label className="flex cursor-pointer select-none items-start gap-2 text-fg/90">
							<input
								type="checkbox"
								checked={removeFiles}
								disabled={submitting}
								onChange={(e) => setRemoveFiles(e.target.checked)}
								className="mt-0.5 accent-accent"
							/>
							<span>{t("worktree.removeFilesOption")}</span>
						</label>

						{(status?.branch || workspace.git_branch) && (
							<label className="flex cursor-pointer select-none items-start gap-2 text-fg/90">
								<input
									type="checkbox"
									checked={deleteBranch}
									disabled={submitting}
									onChange={(e) => setDeleteBranch(e.target.checked)}
									className="mt-0.5 accent-accent"
								/>
								<span>
									{t("worktree.deleteBranchOption", {
										branch: status?.branch || workspace.git_branch,
									})}
								</span>
							</label>
						)}

						{needsForce && (
							<label className="flex cursor-pointer select-none items-start gap-2 rounded-lg border border-danger/30 bg-danger/5 px-2.5 py-2 text-danger">
								<input
									type="checkbox"
									checked={force}
									disabled={submitting}
									onChange={(e) => setForce(e.target.checked)}
									className="mt-0.5 accent-danger"
								/>
								<span>{t("worktree.forceRemoveOption")}</span>
							</label>
						)}
					</div>
				)}

				<p className="text-[11px] text-muted">{t("worktree.historyRemovedNote")}</p>
			</div>
		</Modal>
	);
}

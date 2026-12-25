/**
 * Unified workspace addition dialog.
 *
 * Puts the high-frequency flow (open an existing local folder) front-and-center
 * on the initial screen, with compact secondary entries for creating a new local
 * directory, cloning a Git repository, or connecting a remote SSH server.
 *
 * All modes support an optional workspace name that defaults to the selected
 * folder or repository name when left blank.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
	AlertTriangle,
	ArrowLeft,
	FolderPlus,
	FolderSearch,
	GitBranch,
	Info,
	Loader2,
	Server,
	X,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import {
	cancelGitClone,
	cloneGitWorkspace,
	createLocalWorkspaceDir,
	inspectWorkspaceDir,
	type WorkspaceDirInspection,
} from "@/lib/transport";
import type { WorkspaceMeta } from "@/lib/types";
import { Button, ErrorBanner, Modal } from "@/components/ui";
import { RemoteWorkspaceForm } from "@/components/RemoteWorkspaceDialog";
import { cn, pathBasename } from "@/lib/utils";

export type CreateWorkspaceMode = "choose" | "open" | "create" | "clone" | "remote";
type ActiveWorkspaceMode = Exclude<CreateWorkspaceMode, "choose">;

const LAST_PARENT_DIR_KEY = "pizza:last-workspace-parent-dir";

function normalizeMode(mode?: CreateWorkspaceMode): ActiveWorkspaceMode {
	if (!mode || mode === "choose") return "open";
	return mode;
}

function readLastParentDir(): string {
	try {
		return localStorage.getItem(LAST_PARENT_DIR_KEY) ?? "";
	} catch {
		return "";
	}
}

function saveLastParentDir(dir: string): void {
	try {
		const trimmed = dir.trim();
		if (trimmed) localStorage.setItem(LAST_PARENT_DIR_KEY, trimmed);
	} catch {
		/* ignore */
	}
}

function joinPreviewPath(parent: string, name: string): string {
	const p = parent.trim().replace(/[\\/]+$/, "");
	const n = name.trim();
	if (!p && !n) return "";
	if (!p) return n;
	if (!n) return `${p}/`;
	const sep = p.includes("\\") && !p.includes("/") ? "\\" : "/";
	return `${p}${sep}${n}`;
}

function validateProjectName(name: string): "empty" | "invalid" | null {
	const trimmed = name.trim();
	if (!trimmed) return "empty";
	if (trimmed === "." || trimmed === ".." || trimmed.includes("/") || trimmed.includes("\\")) {
		return "invalid";
	}
	return null;
}

function inferRepoDirName(rawUrl: string): string {
	const withoutSuffix = rawUrl.trim().replace(/[?#].*$/, "").replace(/[\\/]+$/, "");
	if (!withoutSuffix) return "";
	const afterColon = withoutSuffix.includes("://") ? withoutSuffix : withoutSuffix.split(":").pop() ?? withoutSuffix;
	const lastSegment = afterColon.split(/[\\/]/).pop() ?? "";
	return lastSegment.replace(/\.git$/i, "").trim();
}

function OptionalWorkspaceNameField({
	id,
	value,
	onChange,
	defaultName,
	fallbackPlaceholder,
	disabled,
	onSubmit,
}: {
	id: string;
	value: string;
	onChange: (next: string) => void;
	defaultName: string;
	fallbackPlaceholder: string;
	disabled?: boolean;
	onSubmit?: () => void;
}) {
	const { t } = useTranslation();
	const placeholder = defaultName
		? t("createWorkspace.workspaceNameDefault", { name: defaultName })
		: fallbackPlaceholder;

	return (
		<div className="space-y-1.5">
			<div className="flex items-center justify-between gap-2">
				<label htmlFor={id} className="text-xs font-medium text-muted">
					{t("createWorkspace.workspaceNameLabel")}
				</label>
				<span className="text-[11px] leading-4 text-muted">
					{t("createWorkspace.optional")}
				</span>
			</div>
			<div className="relative">
				<input
					id={id}
					type="text"
					value={value}
					disabled={disabled}
					onChange={(event) => onChange(event.target.value)}
					onKeyDown={(event) => {
						if (event.key === "Enter" && onSubmit) {
							event.preventDefault();
							onSubmit();
						}
					}}
					placeholder={placeholder}
					className={cn(
						"h-9 w-full rounded-lg border border-border bg-surface px-3 text-sm text-fg placeholder:text-muted focus:border-accent focus:outline-none disabled:opacity-60",
						value && "pr-8",
					)}
				/>
				{value && !disabled && (
					<button
						type="button"
						onClick={() => onChange("")}
						title={t("createWorkspace.resetWorkspaceName")}
						aria-label={t("createWorkspace.resetWorkspaceName")}
						className="absolute right-2 top-1/2 flex h-5 w-5 -translate-y-1/2 items-center justify-center rounded text-muted transition-colors hover:bg-surface-2 hover:text-fg"
					>
						<X className="h-3.5 w-3.5" />
					</button>
				)}
			</div>
		</div>
	);
}

interface CreateWorkspaceDialogProps {
	open: boolean;
	initialMode?: CreateWorkspaceMode;
	onClose: () => void;
	onOpenLocalWorkspace: (cwd: string, displayName?: string | null) => Promise<void>;
	onRemoteWorkspaceCreated: (workspace: WorkspaceMeta) => Promise<void>;
}

export function CreateWorkspaceDialog({
	open,
	initialMode = "open",
	onClose,
	onOpenLocalWorkspace,
	onRemoteWorkspaceCreated,
}: CreateWorkspaceDialogProps) {
	const { t } = useTranslation();
	const [mode, setMode] = useState<ActiveWorkspaceMode>(() => normalizeMode(initialMode));
	const [error, setError] = useState<string | null>(null);
	const [submitting, setSubmitting] = useState(false);
	const [remoteBusy, setRemoteBusy] = useState(false);
	const [statusMessage, setStatusMessage] = useState<string | null>(null);

	// Open local folder state (primary high-frequency view)
	const [selectedPath, setSelectedPath] = useState("");
	const [displayName, setDisplayName] = useState("");
	const [inspection, setInspection] = useState<WorkspaceDirInspection | null>(null);
	const [inspecting, setInspecting] = useState(false);
	const displayNameEditedRef = useRef(false);
	const prefilledExistingRef = useRef("");
	const lastInspectedInputRef = useRef("");
	const inspectSeqRef = useRef(0);

	// Create new folder state
	const [projectName, setProjectName] = useState("");
	const [parentDir, setParentDir] = useState("");
	const [newDisplayName, setNewDisplayName] = useState("");
	const [initGit, setInitGit] = useState(true);

	// Git clone state
	const [repoUrl, setRepoUrl] = useState("");
	const [cloneParentDir, setCloneParentDir] = useState("");
	const [cloneDirName, setCloneDirName] = useState("");
	const [cloneBranch, setCloneBranch] = useState("");
	const [cloneDisplayName, setCloneDisplayName] = useState("");
	const [cloning, setCloning] = useState(false);
	const activeCloneIdRef = useRef<string | null>(null);

	useEffect(() => {
		if (!open) return;
		setMode(normalizeMode(initialMode));
		setError(null);
		setSubmitting(false);
		setRemoteBusy(false);
		setStatusMessage(null);

		setSelectedPath("");
		setDisplayName("");
		setInspection(null);
		setInspecting(false);
		displayNameEditedRef.current = false;
		prefilledExistingRef.current = "";
		lastInspectedInputRef.current = "";
		inspectSeqRef.current += 1;

		const lastParent = readLastParentDir();
		setProjectName("");
		setParentDir(lastParent);
		setNewDisplayName("");
		setInitGit(true);

		setRepoUrl("");
		setCloneParentDir(lastParent);
		setCloneDirName("");
		setCloneBranch("");
		setCloneDisplayName("");
		setCloning(false);
		activeCloneIdRef.current = null;
	}, [open, initialMode]);

	const syncExistingDisplayName = useCallback((existingName?: string | null) => {
		const nextExisting = existingName?.trim() ?? "";
		if (!displayNameEditedRef.current) {
			prefilledExistingRef.current = nextExisting;
			setDisplayName(nextExisting);
		}
	}, []);

	const runInspection = useCallback(async (rawPath: string) => {
		const trimmed = rawPath.trim();
		const seq = ++inspectSeqRef.current;
		if (!trimmed) {
			lastInspectedInputRef.current = "";
			setInspection(null);
			setInspecting(false);
			syncExistingDisplayName(null);
			return;
		}
		lastInspectedInputRef.current = trimmed;
		setInspecting(true);
		setError(null);
		try {
			const result = await inspectWorkspaceDir(trimmed);
			if (seq !== inspectSeqRef.current) return;
			setInspection(result);
			syncExistingDisplayName(result.existingDisplayName);
		} catch (cause) {
			if (seq !== inspectSeqRef.current) return;
			setInspection(null);
			setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			if (seq === inspectSeqRef.current) {
				setInspecting(false);
			}
		}
	}, [syncExistingDisplayName]);

	const pickFolderForOpen = useCallback(async () => {
		try {
			const dialog = await import("@tauri-apps/plugin-dialog");
			const selected = await dialog.open({
				directory: true,
				multiple: false,
				title: t("layout.selectProjectDirectory"),
			});
			if (typeof selected === "string") {
				setSelectedPath(selected);
				if (!displayNameEditedRef.current && prefilledExistingRef.current) {
					prefilledExistingRef.current = "";
					setDisplayName("");
				}
				await runInspection(selected);
			}
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
		}
	}, [runInspection, t]);

	const pickParentDir = useCallback(async (target: "create" | "clone") => {
		const currentDefault = (target === "clone" ? cloneParentDir : parentDir).trim() || undefined;
		try {
			const dialog = await import("@tauri-apps/plugin-dialog");
			const selected = await dialog.open({
				directory: true,
				multiple: false,
				defaultPath: currentDefault,
				title: t("createWorkspace.selectParentDirectory"),
			});
			if (typeof selected === "string") {
				if (target === "clone") {
					setCloneParentDir(selected);
				} else {
					setParentDir(selected);
				}
				saveLastParentDir(selected);
				setError(null);
			}
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
		}
	}, [cloneParentDir, parentDir, t]);

	// Cmd+O / Ctrl+O opens the native folder picker directly on the primary Open screen.
	useEffect(() => {
		if (!open || mode !== "open" || submitting) return;
		const onKeyDown = (event: KeyboardEvent) => {
			if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "o") {
				event.preventDefault();
				void pickFolderForOpen();
			}
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [open, mode, submitting, pickFolderForOpen]);

	const defaultOpenName = useMemo(
		() => (inspection?.suggestedName || pathBasename(selectedPath.trim())).trim(),
		[inspection?.suggestedName, selectedPath],
	);

	const nameValidation = useMemo(() => validateProjectName(projectName), [projectName]);
	const previewPath = useMemo(() => joinPreviewPath(parentDir, projectName), [parentDir, projectName]);

	const inferredRepoName = useMemo(() => inferRepoDirName(repoUrl), [repoUrl]);
	const effectiveCloneDirName = cloneDirName.trim() || inferredRepoName;
	const cloneDirValidation = useMemo(
		() => validateProjectName(effectiveCloneDirName),
		[effectiveCloneDirName],
	);
	const clonePreviewPath = useMemo(
		() => (effectiveCloneDirName ? joinPreviewPath(cloneParentDir, effectiveCloneDirName) : ""),
		[cloneParentDir, effectiveCloneDirName],
	);

	const handleDisplayNameChange = (next: string) => {
		displayNameEditedRef.current = next.trim().length > 0 || prefilledExistingRef.current.length > 0;
		setDisplayName(next);
	};

	const handleCancelClone = async () => {
		const id = activeCloneIdRef.current;
		if (!id) return;
		setStatusMessage(t("createWorkspace.cancellingClone"));
		try {
			await cancelGitClone(id);
		} catch {
			/* ignore */
		}
	};

	const busy = submitting || remoteBusy || cloning;

	const handleClose = () => {
		if (!busy) onClose();
	};

	const handleBackToOpen = () => {
		if (busy) return;
		setError(null);
		setStatusMessage(null);
		setMode("open");
	};

	const submitOpenLocal = async () => {
		if (submitting || inspecting) return;
		const trimmed = selectedPath.trim();
		if (!trimmed) {
			setError(t("createWorkspace.pathRequired"));
			return;
		}
		setError(null);
		let current = inspection;
		if (!current || (current.path !== trimmed && lastInspectedInputRef.current !== trimmed)) {
			setInspecting(true);
			try {
				current = await inspectWorkspaceDir(trimmed);
				lastInspectedInputRef.current = trimmed;
				setInspection(current);
			} catch (cause) {
				setError(cause instanceof Error ? cause.message : String(cause));
				setInspecting(false);
				return;
			} finally {
				setInspecting(false);
			}
		}
		if (!current.exists) {
			setError(t("createWorkspace.dirMissing"));
			return;
		}
		if (!current.isDir) {
			setError(t("createWorkspace.notADirectory"));
			return;
		}
		if (!current.readable) {
			setError(t("createWorkspace.dirUnreadable"));
			return;
		}

		const trimmedLabel = displayName.trim();
		const fallbackName = current.suggestedName || pathBasename(current.path);
		const existingCustom = current.existingDisplayName?.trim() || null;
		let customLabel: string | null | undefined;
		if (trimmedLabel && trimmedLabel !== fallbackName) {
			customLabel = trimmedLabel === existingCustom ? undefined : trimmedLabel;
		} else if (existingCustom) {
			// If the user explicitly cleared an existing custom name (or typed the folder basename),
			// clear display_name back to default; if inspection was just fetched inline and the user
			// never touched an empty input, preserve the existing custom name.
			customLabel = displayNameEditedRef.current ? null : undefined;
		} else {
			customLabel = undefined;
		}

		setSubmitting(true);
		setStatusMessage(t("createWorkspace.startingLocal"));
		try {
			await onOpenLocalWorkspace(current.path, customLabel);
			onClose();
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setSubmitting(false);
			setStatusMessage(null);
		}
	};

	const submitCreateLocal = async () => {
		if (submitting) return;
		if (!parentDir.trim()) {
			setError(t("createWorkspace.parentDirRequired"));
			return;
		}
		if (nameValidation === "empty") {
			setError(t("createWorkspace.projectNameRequired"));
			return;
		}
		if (nameValidation === "invalid") {
			setError(t("createWorkspace.projectNameInvalid"));
			return;
		}

		const folderName = projectName.trim();
		const trimmedLabel = newDisplayName.trim();
		const customLabel = trimmedLabel && trimmedLabel !== folderName ? trimmedLabel : undefined;

		setError(null);
		setSubmitting(true);
		setStatusMessage(t("createWorkspace.creatingDir"));
		let createdPath: string;
		try {
			createdPath = await createLocalWorkspaceDir({
				parentDir: parentDir.trim(),
				name: folderName,
				initGit,
				createAgentsMd: false,
			});
			saveLastParentDir(parentDir.trim());
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
			setSubmitting(false);
			setStatusMessage(null);
			return;
		}

		setStatusMessage(t("createWorkspace.startingLocal"));
		try {
			await onOpenLocalWorkspace(createdPath, customLabel);
			onClose();
		} catch (cause) {
			// Directory exists now; switch to Open mode so retry opens it instead of hitting "already exists".
			setSelectedPath(createdPath);
			displayNameEditedRef.current = Boolean(customLabel);
			prefilledExistingRef.current = "";
			setDisplayName(customLabel ?? "");
			setMode("open");
			setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setSubmitting(false);
			setStatusMessage(null);
		}
	};

	const submitCloneGit = async () => {
		if (submitting || cloning) return;
		const trimmedUrl = repoUrl.trim();
		if (!trimmedUrl) {
			setError(t("createWorkspace.repoUrlRequired"));
			return;
		}
		if (!cloneParentDir.trim()) {
			setError(t("createWorkspace.parentDirRequired"));
			return;
		}
		if (cloneDirValidation === "empty") {
			setError(t("createWorkspace.cloneDirRequired"));
			return;
		}
		if (cloneDirValidation === "invalid") {
			setError(t("createWorkspace.projectNameInvalid"));
			return;
		}

		const targetDirName = effectiveCloneDirName;
		const trimmedLabel = cloneDisplayName.trim();
		const cloneId = `clone_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
		activeCloneIdRef.current = cloneId;
		setError(null);
		setCloning(true);
		setStatusMessage(t("createWorkspace.cloningRepo", { url: trimmedUrl }));
		let clonedPath: string;
		try {
			clonedPath = await cloneGitWorkspace({
				cloneId,
				url: trimmedUrl,
				parentDir: cloneParentDir.trim(),
				dirName: targetDirName,
				branch: cloneBranch.trim() || undefined,
			});
			saveLastParentDir(cloneParentDir.trim());
		} catch (cause) {
			const msg = cause instanceof Error ? cause.message : String(cause);
			setError(msg === "Clone cancelled" ? t("createWorkspace.cloneCancelled") : msg);
			setCloning(false);
			setStatusMessage(null);
			activeCloneIdRef.current = null;
			return;
		} finally {
			activeCloneIdRef.current = null;
		}

		const fallbackName = pathBasename(clonedPath);
		const customLabel = trimmedLabel && trimmedLabel !== fallbackName ? trimmedLabel : undefined;

		setCloning(false);
		setSubmitting(true);
		setStatusMessage(t("createWorkspace.startingLocal"));
		try {
			await onOpenLocalWorkspace(clonedPath, customLabel);
			onClose();
		} catch (cause) {
			// Clone succeeded; switch to Open mode so retry opens the cloned folder directly.
			setSelectedPath(clonedPath);
			displayNameEditedRef.current = Boolean(customLabel);
			prefilledExistingRef.current = "";
			setDisplayName(customLabel ?? "");
			setMode("open");
			setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setSubmitting(false);
			setStatusMessage(null);
		}
	};

	const title =
		mode === "create"
			? t("createWorkspace.createTitle")
			: mode === "clone"
				? t("createWorkspace.cloneTitle")
				: mode === "remote"
					? t("remoteWorkspace.title")
					: t("createWorkspace.title");

	const canOpenLocal =
		!submitting &&
		!inspecting &&
		Boolean(selectedPath.trim()) &&
		!(inspection !== null && (!inspection.exists || !inspection.isDir || !inspection.readable));

	const canCreateLocal = !submitting && Boolean(parentDir.trim()) && nameValidation === null;
	const canCloneGit =
		!submitting &&
		!cloning &&
		Boolean(repoUrl.trim()) &&
		Boolean(cloneParentDir.trim()) &&
		cloneDirValidation === null;

	const footer =
		mode === "remote" ? undefined : (
			<div className="flex w-full flex-col gap-2.5">
				{statusMessage && (
					<div
						role="status"
						aria-live="polite"
						className="flex items-center justify-between gap-2.5 rounded-lg border border-accent/25 bg-accent/5 px-3 py-2 text-xs text-fg"
					>
						<div className="flex min-w-0 items-center gap-2">
							<Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-accent" />
							<span className="truncate">{statusMessage}</span>
						</div>
						{cloning && (
							<button
								type="button"
								onClick={() => void handleCancelClone()}
								className="shrink-0 rounded-md px-2 py-0.5 text-[11px] font-medium text-muted transition-colors hover:bg-surface-2 hover:text-fg"
							>
								{t("common.cancel")}
							</button>
						)}
					</div>
				)}
				<div className="flex w-full items-center justify-between gap-2">
					<div>
						{mode !== "open" && (
							<Button
								tone="neutral"
								variant="ghost"
								size="sm"
								iconLeft={<ArrowLeft className="h-3.5 w-3.5" />}
								disabled={submitting || cloning}
								onClick={handleBackToOpen}
							>
								{t("createWorkspace.back")}
							</Button>
						)}
					</div>
					<div className="flex items-center gap-2">
						{!cloning && (
							<Button tone="neutral" variant="ghost" size="sm" disabled={submitting} onClick={handleClose}>
								{t("common.cancel")}
							</Button>
						)}
						{mode === "open" ? (
							<Button
								tone="accent"
								variant="solid"
								size="sm"
								loading={submitting}
								disabled={!canOpenLocal}
								onClick={() => void submitOpenLocal()}
							>
								{inspection?.alreadyAdded
									? t("createWorkspace.openExistingAction")
									: t("createWorkspace.openAction")}
							</Button>
						) : mode === "clone" ? (
							<Button
								tone="accent"
								variant="solid"
								size="sm"
								loading={submitting || cloning}
								disabled={!canCloneGit}
								onClick={() => void submitCloneGit()}
							>
								{cloning ? t("createWorkspace.cloningAction") : t("createWorkspace.cloneAction")}
							</Button>
						) : (
							<Button
								tone="accent"
								variant="solid"
								size="sm"
								loading={submitting}
								disabled={!canCreateLocal}
								onClick={() => void submitCreateLocal()}
							>
								{t("createWorkspace.createAction")}
							</Button>
						)}
					</div>
				</div>
			</div>
		);

	const secondaryModes: Array<{
		id: Exclude<ActiveWorkspaceMode, "open">;
		icon: typeof FolderPlus;
		label: string;
	}> = [
		{ id: "create", icon: FolderPlus, label: t("createWorkspace.modeCreateShort") },
		{ id: "clone", icon: GitBranch, label: t("createWorkspace.modeCloneShort") },
		{ id: "remote", icon: Server, label: t("createWorkspace.modeRemoteShort") },
	];

	const showInspectionNotice =
		inspecting ||
		(inspection !== null &&
			(!inspection.exists ||
				!inspection.isDir ||
				!inspection.readable ||
				inspection.isGitRepo ||
				!inspection.writable ||
				inspection.alreadyAdded));

	return (
		<Modal open={open} onClose={handleClose} size="md" backdrop={false} title={title} footer={footer}>
			{mode === "remote" ? (
				<RemoteWorkspaceForm
					open={open}
					onClose={onClose}
					onBack={handleBackToOpen}
					onCreated={onRemoteWorkspaceCreated}
					onBusyChange={setRemoteBusy}
				/>
			) : mode === "open" ? (
				<div className="space-y-3.5">
					{error && <ErrorBanner message={error} />}

					<div className="space-y-1.5">
						<label htmlFor="ws-open-path" className="block text-xs font-medium text-muted">
							{t("createWorkspace.directoryLabel")}
						</label>
						<div className="flex gap-2">
							<input
								id="ws-open-path"
								type="text"
								value={selectedPath}
								autoFocus
								onChange={(event) => {
									setSelectedPath(event.target.value);
									lastInspectedInputRef.current = "";
									setInspection(null);
									if (!displayNameEditedRef.current && prefilledExistingRef.current) {
										prefilledExistingRef.current = "";
										setDisplayName("");
									}
								}}
								onBlur={() => {
									const trimmed = selectedPath.trim();
									if (trimmed && trimmed !== lastInspectedInputRef.current) {
										void runInspection(trimmed);
									}
								}}
								onKeyDown={(event) => {
									if (event.key !== "Enter") return;
									event.preventDefault();
									const trimmed = selectedPath.trim();
									if (!trimmed) return;
									if (
										inspection &&
										lastInspectedInputRef.current === trimmed &&
										inspection.exists &&
										inspection.isDir &&
										inspection.readable
									) {
										void submitOpenLocal();
									} else {
										void runInspection(trimmed);
									}
								}}
								placeholder={t("createWorkspace.directoryPlaceholder")}
								className="h-9 min-w-0 flex-1 rounded-lg border border-border bg-surface px-3 font-mono text-sm text-fg placeholder:text-muted focus:border-accent focus:outline-none"
							/>
							<Button
								tone="accent"
								variant="soft"
								size="sm"
								iconLeft={<FolderSearch className="h-3.5 w-3.5" />}
								disabled={submitting}
								onClick={() => void pickFolderForOpen()}
								className="h-9 shrink-0"
							>
								{t("createWorkspace.browse")}
							</Button>
						</div>

						{showInspectionNotice && (
							<div className="pt-0.5 text-[11px]">
								{inspecting ? (
									<div className="flex items-center gap-1.5 text-muted">
										<Loader2 className="h-3 w-3 animate-spin" />
										<span>{t("createWorkspace.inspecting")}</span>
									</div>
								) : inspection && !inspection.exists ? (
									<div className="flex items-center gap-1.5 text-danger">
										<AlertTriangle className="h-3.5 w-3.5 shrink-0" />
										<span>{t("createWorkspace.dirMissing")}</span>
									</div>
								) : inspection && !inspection.isDir ? (
									<div className="flex items-center gap-1.5 text-danger">
										<AlertTriangle className="h-3.5 w-3.5 shrink-0" />
										<span>{t("createWorkspace.notADirectory")}</span>
									</div>
								) : inspection && !inspection.readable ? (
									<div className="flex items-center gap-1.5 text-danger">
										<AlertTriangle className="h-3.5 w-3.5 shrink-0" />
										<span>{t("createWorkspace.dirUnreadable")}</span>
									</div>
								) : inspection ? (
									<div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-muted">
										{inspection.isGitRepo && (
											<span className="inline-flex items-center gap-1 text-fg/80">
												<GitBranch className="h-3 w-3 text-accent" />
												<span>
													{inspection.gitBranch
														? t("createWorkspace.badgeGitBranch", { branch: inspection.gitBranch })
														: t("createWorkspace.badgeGit")}
												</span>
											</span>
										)}
										{!inspection.writable && (
											<span className="text-warning">{t("createWorkspace.badgeReadOnly")}</span>
										)}
										{inspection.alreadyAdded && (
											<span className="inline-flex items-center gap-1 text-accent">
												<Info className="h-3 w-3 shrink-0" />
												<span>{t("createWorkspace.alreadyAddedShort")}</span>
											</span>
										)}
									</div>
								) : null}
							</div>
						)}
					</div>

					<OptionalWorkspaceNameField
						id="ws-open-name"
						value={displayName}
						onChange={handleDisplayNameChange}
						defaultName={defaultOpenName}
						fallbackPlaceholder={t("createWorkspace.workspaceNameFolderFallback")}
						disabled={submitting}
						onSubmit={canOpenLocal ? () => void submitOpenLocal() : undefined}
					/>

					<div className="border-t border-border/70 pt-3">
						<div className="mb-1.5 text-[11px] text-muted">
							{t("createWorkspace.otherWays")}
						</div>
						<div className="grid grid-cols-3 gap-1.5">
							{secondaryModes.map((item) => {
								const Icon = item.icon;
								return (
									<button
										key={item.id}
										type="button"
										disabled={submitting}
										onClick={() => {
											setError(null);
											setMode(item.id);
										}}
										className="inline-flex items-center justify-center gap-1.5 rounded-lg border border-border/80 bg-surface-2/35 px-2 py-1.5 text-xs text-fg/85 transition-colors hover:border-accent/40 hover:bg-surface-2 hover:text-fg disabled:opacity-50"
									>
										<Icon className="h-3.5 w-3.5 shrink-0 text-muted" />
										<span className="truncate">{item.label}</span>
									</button>
								);
							})}
						</div>
					</div>
				</div>
			) : mode === "create" ? (
				<div className="max-h-[56vh] space-y-3 overflow-y-auto pb-1 pr-1">
					{error && <ErrorBanner message={error} />}

					<div className="space-y-1.5">
						<label htmlFor="ws-create-parent" className="block text-xs font-medium text-muted">
							{t("createWorkspace.parentDirLabel")}
						</label>
						<div className="flex gap-2">
							<input
								id="ws-create-parent"
								type="text"
								value={parentDir}
								onChange={(event) => setParentDir(event.target.value)}
								placeholder={t("createWorkspace.parentDirPlaceholder")}
								disabled={submitting}
								className="h-9 min-w-0 flex-1 rounded-lg border border-border bg-surface px-3 font-mono text-sm text-fg placeholder:text-muted focus:border-accent focus:outline-none disabled:opacity-60"
							/>
							<Button
								tone="neutral"
								size="sm"
								iconLeft={<FolderSearch className="h-3.5 w-3.5" />}
								disabled={submitting}
								onClick={() => void pickParentDir("create")}
								className="h-9 shrink-0"
							>
								{t("createWorkspace.browse")}
							</Button>
						</div>
					</div>

					<div className="space-y-1.5">
						<label htmlFor="ws-create-folder" className="block text-xs font-medium text-muted">
							{t("createWorkspace.folderNameLabel")}
						</label>
						<input
							id="ws-create-folder"
							type="text"
							value={projectName}
							onChange={(event) => setProjectName(event.target.value)}
							onKeyDown={(event) => {
								if (event.key === "Enter" && canCreateLocal) {
									event.preventDefault();
									void submitCreateLocal();
								}
							}}
							placeholder={t("createWorkspace.projectNamePlaceholder")}
							disabled={submitting}
							autoFocus
							className={cn(
								"h-9 w-full rounded-lg border bg-surface px-3 font-mono text-sm text-fg placeholder:text-muted focus:outline-none disabled:opacity-60",
								nameValidation === "invalid"
									? "border-danger focus:border-danger"
									: "border-border focus:border-accent",
							)}
						/>
						{nameValidation === "invalid" ? (
							<p className="text-[11px] text-danger">{t("createWorkspace.projectNameInvalid")}</p>
						) : parentDir.trim() && projectName.trim() ? (
							<p className="truncate font-mono text-[11px] text-muted" title={previewPath}>
								{previewPath}
							</p>
						) : null}
					</div>

					<OptionalWorkspaceNameField
						id="ws-create-name"
						value={newDisplayName}
						onChange={setNewDisplayName}
						defaultName={projectName.trim()}
						fallbackPlaceholder={t("createWorkspace.workspaceNameFolderFallback")}
						disabled={submitting}
						onSubmit={canCreateLocal ? () => void submitCreateLocal() : undefined}
					/>

					<label className="inline-flex cursor-pointer select-none items-center gap-2 pt-0.5 text-xs text-fg/90">
						<input
							type="checkbox"
							checked={initGit}
							disabled={submitting}
							onChange={(event) => setInitGit(event.target.checked)}
							className="accent-accent"
						/>
						<span>{t("createWorkspace.initGitLabel")}</span>
					</label>
				</div>
			) : (
				<div className="max-h-[56vh] space-y-3 overflow-y-auto pb-1 pr-1">
					{error && <ErrorBanner message={error} />}

					<div className="space-y-1.5">
						<label htmlFor="ws-clone-url" className="block text-xs font-medium text-muted">
							{t("createWorkspace.repoUrlLabel")}
						</label>
						<input
							id="ws-clone-url"
							type="text"
							value={repoUrl}
							onChange={(event) => setRepoUrl(event.target.value)}
							onKeyDown={(event) => {
								if (event.key === "Enter" && canCloneGit) {
									event.preventDefault();
									void submitCloneGit();
								}
							}}
							placeholder={t("createWorkspace.repoUrlPlaceholder")}
							disabled={cloning || submitting}
							autoFocus
							className="h-9 w-full rounded-lg border border-border bg-surface px-3 font-mono text-sm text-fg placeholder:text-muted focus:border-accent focus:outline-none disabled:opacity-60"
						/>
					</div>

					<div className="space-y-1.5">
						<label htmlFor="ws-clone-parent" className="block text-xs font-medium text-muted">
							{t("createWorkspace.parentDirLabel")}
						</label>
						<div className="flex gap-2">
							<input
								id="ws-clone-parent"
								type="text"
								value={cloneParentDir}
								onChange={(event) => setCloneParentDir(event.target.value)}
								placeholder={t("createWorkspace.parentDirPlaceholder")}
								disabled={cloning || submitting}
								className="h-9 min-w-0 flex-1 rounded-lg border border-border bg-surface px-3 font-mono text-sm text-fg placeholder:text-muted focus:border-accent focus:outline-none disabled:opacity-60"
							/>
							<Button
								tone="neutral"
								size="sm"
								iconLeft={<FolderSearch className="h-3.5 w-3.5" />}
								disabled={cloning || submitting}
								onClick={() => void pickParentDir("clone")}
								className="h-9 shrink-0"
							>
								{t("createWorkspace.browse")}
							</Button>
						</div>
					</div>

					<div className="space-y-1.5">
						<div className="grid grid-cols-[minmax(0,1fr)_124px] gap-2">
							<div className="space-y-1.5">
								<label htmlFor="ws-clone-dir" className="block text-xs font-medium text-muted">
									{t("createWorkspace.cloneDirLabel")}
								</label>
								<input
									id="ws-clone-dir"
									type="text"
									value={cloneDirName}
									onChange={(event) => setCloneDirName(event.target.value)}
									onKeyDown={(event) => {
										if (event.key === "Enter" && canCloneGit) {
											event.preventDefault();
											void submitCloneGit();
										}
									}}
									placeholder={inferredRepoName || t("createWorkspace.cloneDirPlaceholder")}
									disabled={cloning || submitting}
									className={cn(
										"h-9 w-full rounded-lg border bg-surface px-3 font-mono text-sm text-fg placeholder:text-muted focus:outline-none disabled:opacity-60",
										cloneDirValidation === "invalid"
											? "border-danger focus:border-danger"
											: "border-border focus:border-accent",
									)}
								/>
							</div>
							<div className="space-y-1.5">
								<div className="flex items-center justify-between gap-1">
									<label htmlFor="ws-clone-branch" className="text-xs font-medium text-muted">
										{t("createWorkspace.branchShortLabel")}
									</label>
									<span className="text-[11px] leading-4 text-muted">{t("createWorkspace.optional")}</span>
								</div>
								<input
									id="ws-clone-branch"
									type="text"
									value={cloneBranch}
									onChange={(event) => setCloneBranch(event.target.value)}
									onKeyDown={(event) => {
										if (event.key === "Enter" && canCloneGit) {
											event.preventDefault();
											void submitCloneGit();
										}
									}}
									placeholder={t("createWorkspace.branchPlaceholder")}
									disabled={cloning || submitting}
									className="h-9 w-full rounded-lg border border-border bg-surface px-2.5 font-mono text-sm text-fg placeholder:text-muted focus:border-accent focus:outline-none disabled:opacity-60"
								/>
							</div>
						</div>
						{cloneDirValidation === "invalid" ? (
							<p className="text-[11px] text-danger">{t("createWorkspace.projectNameInvalid")}</p>
						) : cloneParentDir.trim() && clonePreviewPath ? (
							<p className="truncate font-mono text-[11px] text-muted" title={clonePreviewPath}>
								{clonePreviewPath}
							</p>
						) : null}
					</div>

					<OptionalWorkspaceNameField
						id="ws-clone-name"
						value={cloneDisplayName}
						onChange={setCloneDisplayName}
						defaultName={effectiveCloneDirName}
						fallbackPlaceholder={t("createWorkspace.workspaceNameRepoFallback")}
						disabled={cloning || submitting}
						onSubmit={canCloneGit ? () => void submitCloneGit() : undefined}
					/>
				</div>
			)}
		</Modal>
	);
}

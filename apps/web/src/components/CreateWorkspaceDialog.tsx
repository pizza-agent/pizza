/**
 * Unified workspace creation dialog with inline top tabs:
 *   1. Local directory — optional folder (blank auto-creates ~/.pizza/spaces/<slug>),
 *      inline "Create new folder" toggle, and inline "Git Worktree" toggle shown
 *      automatically when the selected folder is a Git repository.
 *   2. Git clone — clone a repository URL into a local folder.
 *   3. Remote host — connect to an SSH workspace via RemoteWorkspaceForm.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
	AlertTriangle,
	FolderOpen,
	FolderSearch,
	GitBranch,
	GitFork,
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
	createManagedSpace,
	gitBranches,
	gitWorktreeCreate,
	inspectWorkspaceDir,
	type GitBranchEntry,
	type WorkspaceDirInspection,
} from "@/lib/transport";
import type { WorkspaceMeta } from "@/lib/types";
import { Button, ErrorBanner, Modal } from "@/components/ui";
import { RemoteWorkspaceForm } from "@/components/RemoteWorkspaceDialog";
import { cn, pathBasename } from "@/lib/utils";

export type CreateWorkspaceMode = "choose" | "open" | "local" | "create" | "clone" | "worktree" | "remote";
type WorkspaceTab = "local" | "clone" | "remote";

function modeToTab(mode?: CreateWorkspaceMode): WorkspaceTab {
	if (mode === "clone") return "clone";
	if (mode === "remote") return "remote";
	return "local";
}

function slugifyBranchPreview(raw: string): string {
	const cleaned = raw
		.trim()
		.toLowerCase()
		.replace(/^refs\/heads\//, "")
		.replace(/[^a-z0-9._-]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.replace(/-{2,}/g, "-");
	return cleaned.slice(0, 64) || "task";
}

function slugifySpacePreview(raw: string): string {
	const cleaned = raw
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9._-]+/g, "-")
		.replace(/^[-.]+|[-.]+$/g, "")
		.replace(/-{2,}/g, "-");
	if (!cleaned || cleaned === "." || cleaned === "..") return "space-…";
	if (/^\d+$/.test(cleaned)) return `space-${cleaned}`;
	return cleaned.slice(0, 48);
}

function nextDefaultSpaceName(workspaces: WorkspaceMeta[], prefix: string): string {
	const used = new Set(
		workspaces.map((ws) => (ws.display_name?.trim() || pathBasename(ws.cwd)).toLowerCase()),
	);
	for (let i = 1; i <= 999; i++) {
		const candidate = `${prefix} ${i}`;
		if (!used.has(candidate.toLowerCase())) return candidate;
	}
	return `${prefix} ${Date.now().toString(36).slice(-4)}`;
}

const LAST_PARENT_DIR_KEY = "pizza:last-workspace-parent-dir";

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

function splitParentAndName(rawPath: string): { parent: string; name: string } | null {
	const cleaned = rawPath.trim().replace(/[\\/]+$/, "");
	const sepIdx = Math.max(cleaned.lastIndexOf("/"), cleaned.lastIndexOf("\\"));
	if (sepIdx <= 0) return null;
	const parent = cleaned.slice(0, sepIdx) || "/";
	const name = cleaned.slice(sepIdx + 1);
	if (!name || name === "." || name === "..") return null;
	return { parent, name };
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
	autoFocus,
	onSubmit,
}: {
	id: string;
	value: string;
	onChange: (next: string) => void;
	defaultName: string;
	fallbackPlaceholder: string;
	disabled?: boolean;
	autoFocus?: boolean;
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
					autoFocus={autoFocus}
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
	initialRepoCwd?: string | null;
	workspaces?: WorkspaceMeta[];
	onClose: () => void;
	onOpenLocalWorkspace: (cwd: string, displayName?: string | null) => Promise<void>;
	onRemoteWorkspaceCreated: (workspace: WorkspaceMeta) => Promise<void>;
}

export function CreateWorkspaceDialog({
	open,
	initialMode = "local",
	initialRepoCwd,
	workspaces = [],
	onClose,
	onOpenLocalWorkspace,
	onRemoteWorkspaceCreated,
}: CreateWorkspaceDialogProps) {
	const { t } = useTranslation();
	const [tab, setTab] = useState<WorkspaceTab>(() => modeToTab(initialMode));
	const [error, setError] = useState<string | null>(null);
	const [submitting, setSubmitting] = useState(false);
	const [remoteBusy, setRemoteBusy] = useState(false);
	const [statusMessage, setStatusMessage] = useState<string | null>(null);

	// Local tab state (unified: blank -> built-in space, existing dir -> open / new subfolder / worktree)
	const [selectedPath, setSelectedPath] = useState("");
	const [displayName, setDisplayName] = useState("");
	const [inspection, setInspection] = useState<WorkspaceDirInspection | null>(null);
	const [inspecting, setInspecting] = useState(false);
	const displayNameEditedRef = useRef(false);
	const prefilledExistingRef = useRef("");
	const lastInspectedInputRef = useRef("");
	const inspectSeqRef = useRef(0);

	// Inline "create new folder" option inside Local tab
	const [createNewDir, setCreateNewDir] = useState(false);
	const [newFolderName, setNewFolderName] = useState("");
	const [initGit, setInitGit] = useState(true);

	// Inline "Git Worktree" option inside Local tab (shown when selected dir is a Git repo)
	const [asWorktree, setAsWorktree] = useState(false);
	const [wtBranch, setWtBranch] = useState("");
	const [wtBaseRef, setWtBaseRef] = useState("");
	const [wtRunSetup, setWtRunSetup] = useState(true);
	const [wtBranches, setWtBranches] = useState<GitBranchEntry[]>([]);

	// Git clone tab state
	const [repoUrl, setRepoUrl] = useState("");
	const [cloneParentDir, setCloneParentDir] = useState("");
	const [cloneDirName, setCloneDirName] = useState("");
	const [cloneBranch, setCloneBranch] = useState("");
	const [cloning, setCloning] = useState(false);
	const activeCloneIdRef = useRef<string | null>(null);

	// Remote tab inferred default name for the shared top workspace-name input
	const [remoteDefaultName, setRemoteDefaultName] = useState("");

	const syncExistingDisplayName = useCallback((existingName?: string | null) => {
		const nextExisting = existingName?.trim() ?? "";
		if (!displayNameEditedRef.current) {
			prefilledExistingRef.current = nextExisting;
			setDisplayName(nextExisting);
		}
	}, []);

	const runInspection = useCallback(async (
		rawPath: string,
		options?: { preserveWorktree?: boolean; preserveDisplayName?: boolean },
	) => {
		const trimmed = rawPath.trim();
		const seq = ++inspectSeqRef.current;
		if (!trimmed) {
			lastInspectedInputRef.current = "";
			setInspection(null);
			setInspecting(false);
			setAsWorktree(false);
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
			if (!options?.preserveDisplayName) {
				syncExistingDisplayName(result.existingDisplayName);
			}
			if (!result.exists) {
				setAsWorktree(false);
				setCreateNewDir(true);
			} else if (!result.isGitRepo && !options?.preserveWorktree) {
				setAsWorktree(false);
			}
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

	useEffect(() => {
		if (!open) return;
		const nextTab = modeToTab(initialMode);
		const lastParent = readLastParentDir();
		setTab(nextTab);
		setError(null);
		setSubmitting(false);
		setRemoteBusy(false);
		setStatusMessage(null);

		setDisplayName("");
		setInspection(null);
		setInspecting(false);
		displayNameEditedRef.current = false;
		prefilledExistingRef.current = "";
		lastInspectedInputRef.current = "";
		inspectSeqRef.current += 1;

		setNewFolderName("");
		setInitGit(true);
		setWtBranch("");
		setWtBaseRef("");
		setWtRunSetup(true);
		setWtBranches([]);

		setRepoUrl("");
		setCloneParentDir(lastParent);
		setCloneDirName("");
		setCloneBranch("");
		setCloning(false);
		activeCloneIdRef.current = null;
		setRemoteDefaultName("");

		if (initialMode === "worktree" && initialRepoCwd?.trim()) {
			const repo = initialRepoCwd.trim();
			setSelectedPath(repo);
			setCreateNewDir(false);
			setAsWorktree(true);
			void runInspection(repo, { preserveWorktree: true, preserveDisplayName: true });
		} else if (initialMode === "create") {
			setSelectedPath(lastParent);
			setCreateNewDir(true);
			setAsWorktree(false);
			if (lastParent) void runInspection(lastParent, { preserveDisplayName: true });
		} else {
			setSelectedPath("");
			setCreateNewDir(false);
			setAsWorktree(false);
		}
	}, [open, initialMode, initialRepoCwd, runInspection]);

	// Auto-inspect typed/pasted local paths after a short pause so Git badges,
	// inline Worktree options, and subfolder prompts appear without needing blur.
	useEffect(() => {
		if (!open || tab !== "local") return;
		const trimmed = selectedPath.trim();
		if (!trimmed || trimmed === lastInspectedInputRef.current) return;
		const timer = window.setTimeout(() => {
			if (trimmed !== lastInspectedInputRef.current) {
				void runInspection(trimmed, { preserveDisplayName: createNewDir || asWorktree });
			}
		}, 280);
		return () => window.clearTimeout(timer);
	}, [open, tab, selectedPath, createNewDir, asWorktree, runInspection]);

	// Fetch repo branches whenever the inline Worktree section is active on a Git repo.
	const worktreeRepoPath = selectedPath.trim();
	const isGitRepoSelected = Boolean(inspection?.exists && inspection.isDir && inspection.isGitRepo);
	useEffect(() => {
		if (!open || tab !== "local" || !asWorktree || !worktreeRepoPath) return;
		let cancelled = false;
		void gitBranches(worktreeRepoPath)
			.then((list) => {
				if (cancelled) return;
				setWtBranches(list);
				const current = list.find((b) => b.is_current)?.name;
				if (current) setWtBaseRef((prev) => prev || current);
			})
			.catch(() => {
				if (!cancelled) setWtBranches([]);
			});
		return () => { cancelled = true; };
	}, [open, tab, asWorktree, worktreeRepoPath]);

	const pickFolderForLocal = useCallback(async () => {
		try {
			const dialog = await import("@tauri-apps/plugin-dialog");
			const selected = await dialog.open({
				directory: true,
				multiple: false,
				defaultPath: selectedPath.trim() || readLastParentDir() || undefined,
				title: createNewDir
					? t("createWorkspace.selectParentDirectory")
					: t("layout.selectProjectDirectory"),
			});
			if (typeof selected === "string") {
				setSelectedPath(selected);
				setWtBaseRef("");
				if (!displayNameEditedRef.current && prefilledExistingRef.current) {
					prefilledExistingRef.current = "";
					setDisplayName("");
				}
				await runInspection(selected, { preserveDisplayName: createNewDir || asWorktree });
			}
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
		}
	}, [selectedPath, createNewDir, asWorktree, runInspection, t]);

	const pickCloneParentDir = useCallback(async () => {
		try {
			const dialog = await import("@tauri-apps/plugin-dialog");
			const selected = await dialog.open({
				directory: true,
				multiple: false,
				defaultPath: cloneParentDir.trim() || undefined,
				title: t("createWorkspace.selectParentDirectory"),
			});
			if (typeof selected === "string") {
				setCloneParentDir(selected);
				saveLastParentDir(selected);
				setError(null);
			}
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
		}
	}, [cloneParentDir, t]);

	// Cmd+O / Ctrl+O opens the native folder picker directly on the Local tab.
	useEffect(() => {
		if (!open || tab !== "local" || submitting) return;
		const onKeyDown = (event: KeyboardEvent) => {
			if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "o") {
				event.preventDefault();
				void pickFolderForLocal();
			}
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [open, tab, submitting, pickFolderForLocal]);

	const hasSelectedPath = Boolean(selectedPath.trim());
	const isMissingPath = Boolean(hasSelectedPath && inspection && !inspection.exists);
	const isExistingDir = Boolean(hasSelectedPath && inspection && inspection.exists && inspection.isDir);
	// When the typed path doesn't exist yet, checking `createNewDir` creates that exact path.
	// When the path is an existing folder (or blank parent), checking `createNewDir` creates a named subfolder inside it.
	const isSubfolderCreateMode = createNewDir && !isMissingPath;
	const subfolderValidation = useMemo(() => validateProjectName(newFolderName), [newFolderName]);
	const subfolderPreviewPath = useMemo(
		() => joinPreviewPath(selectedPath, newFolderName),
		[selectedPath, newFolderName],
	);
	const missingPathParts = useMemo(
		() => (isMissingPath ? splitParentAndName(selectedPath) : null),
		[isMissingPath, selectedPath],
	);

	const effectiveWorktreeMode = Boolean(asWorktree && hasSelectedPath && !createNewDir && (isGitRepoSelected || initialMode === "worktree"));

	const defaultLocalName = useMemo(() => {
		if (effectiveWorktreeMode) {
			return wtBranch.trim() || "task";
		}
		if (isSubfolderCreateMode) {
			return newFolderName.trim();
		}
		if (isMissingPath && missingPathParts) {
			return missingPathParts.name;
		}
		if (!hasSelectedPath) return "";
		return (inspection?.suggestedName || pathBasename(selectedPath.trim())).trim();
	}, [
		effectiveWorktreeMode,
		wtBranch,
		isSubfolderCreateMode,
		newFolderName,
		isMissingPath,
		missingPathParts,
		hasSelectedPath,
		inspection?.suggestedName,
		selectedPath,
	]);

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

	const submitLocal = async () => {
		if (submitting || inspecting) return;
		const trimmed = selectedPath.trim();

		// 1) No directory chosen & not creating a custom local folder -> built-in managed space (~/.pizza/spaces/<slug>)
		if (!trimmed && !createNewDir) {
			setError(null);
			setSubmitting(true);
			setStatusMessage(t("createWorkspace.creatingManagedSpace"));
			const effectiveName =
				displayName.trim() || nextDefaultSpaceName(workspaces, t("createWorkspace.defaultSpaceNamePrefix"));
			let createdPath: string;
			let createdLabel: string | undefined = effectiveName;
			try {
				const created = await createManagedSpace(effectiveName);
				createdPath = created.path;
				createdLabel = created.displayName?.trim() || effectiveName;
			} catch (cause) {
				setError(cause instanceof Error ? cause.message : String(cause));
				setSubmitting(false);
				setStatusMessage(null);
				return;
			}

			setStatusMessage(t("createWorkspace.startingLocal"));
			try {
				await onOpenLocalWorkspace(createdPath, createdLabel);
				onClose();
			} catch (cause) {
				setSelectedPath(createdPath);
				setError(cause instanceof Error ? cause.message : String(cause));
			} finally {
				setSubmitting(false);
				setStatusMessage(null);
			}
			return;
		}

		// 2) Creating a new folder inside `selectedPath` (or creating `selectedPath` directly if it does not exist yet)
		if (createNewDir) {
			let parentToCreateIn: string;
			let folderToCreate: string;
			if (isMissingPath) {
				if (!missingPathParts) {
					setError(t("createWorkspace.projectNameInvalid"));
					return;
				}
				parentToCreateIn = missingPathParts.parent;
				folderToCreate = missingPathParts.name;
			} else {
				if (!trimmed) {
					setError(t("createWorkspace.parentDirRequired"));
					return;
				}
				if (subfolderValidation === "empty") {
					setError(t("createWorkspace.projectNameRequired"));
					return;
				}
				if (subfolderValidation === "invalid") {
					setError(t("createWorkspace.projectNameInvalid"));
					return;
				}
				parentToCreateIn = trimmed;
				folderToCreate = newFolderName.trim();
			}

			const trimmedLabel = displayName.trim();
			const customLabel = trimmedLabel && trimmedLabel !== folderToCreate ? trimmedLabel : undefined;

			setError(null);
			setSubmitting(true);
			setStatusMessage(t("createWorkspace.creatingDir"));
			let createdPath: string;
			try {
				createdPath = await createLocalWorkspaceDir({
					parentDir: parentToCreateIn,
					name: folderToCreate,
					initGit,
					createAgentsMd: false,
				});
				saveLastParentDir(parentToCreateIn);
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
				setSelectedPath(createdPath);
				setCreateNewDir(false);
				setNewFolderName("");
				setError(cause instanceof Error ? cause.message : String(cause));
			} finally {
				setSubmitting(false);
				setStatusMessage(null);
			}
			return;
		}

		// Ensure path inspection is up to date before opening or creating a worktree.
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
			setCreateNewDir(true);
			setError(t("createWorkspace.dirMissingCreateHint"));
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

		// 3) Inline Git Worktree mode on a detected Git repo
		if (asWorktree && current.isGitRepo) {
			setSubmitting(true);
			setStatusMessage(t("createWorkspace.worktreeCreating"));
			const trimmedLabel = displayName.trim();
			let createdPath: string;
			try {
				const created = await gitWorktreeCreate({
					repoCwd: current.path,
					branch: wtBranch.trim() || undefined,
					baseRef: wtBaseRef.trim() || undefined,
					displayName: trimmedLabel || undefined,
					runSetup: wtRunSetup,
				});
				createdPath = created.path;
			} catch (cause) {
				setError(cause instanceof Error ? cause.message : String(cause));
				setSubmitting(false);
				setStatusMessage(null);
				return;
			}

			setStatusMessage(t("createWorkspace.startingLocal"));
			try {
				await onOpenLocalWorkspace(createdPath, trimmedLabel || undefined);
				onClose();
			} catch (cause) {
				setSelectedPath(createdPath);
				setAsWorktree(false);
				setError(cause instanceof Error ? cause.message : String(cause));
			} finally {
				setSubmitting(false);
				setStatusMessage(null);
			}
			return;
		}

		// 4) Open existing local directory directly
		const trimmedLabel = displayName.trim();
		const fallbackName = current.suggestedName || pathBasename(current.path);
		const existingCustom = current.existingDisplayName?.trim() || null;
		let customLabel: string | null | undefined;
		if (trimmedLabel && trimmedLabel !== fallbackName) {
			customLabel = trimmedLabel === existingCustom ? undefined : trimmedLabel;
		} else if (existingCustom) {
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
		const trimmedLabel = displayName.trim();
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
			setSelectedPath(clonedPath);
			displayNameEditedRef.current = Boolean(customLabel);
			prefilledExistingRef.current = "";
			setDisplayName(customLabel ?? "");
			setTab("local");
			setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setSubmitting(false);
			setStatusMessage(null);
		}
	};

	const canSubmitLocal = useMemo(() => {
		if (submitting || inspecting) return false;
		if (!hasSelectedPath) {
			return !createNewDir;
		}
		if (createNewDir) {
			if (isMissingPath) return Boolean(missingPathParts);
			return subfolderValidation === null;
		}
		if (inspection && (!inspection.exists || !inspection.isDir || !inspection.readable)) {
			return false;
		}
		return true;
	}, [
		submitting,
		inspecting,
		hasSelectedPath,
		createNewDir,
		isMissingPath,
		missingPathParts,
		subfolderValidation,
		inspection,
	]);

	const canCloneGit =
		!submitting &&
		!cloning &&
		Boolean(repoUrl.trim()) &&
		Boolean(cloneParentDir.trim()) &&
		cloneDirValidation === null;

	const localSubmitLabel = effectiveWorktreeMode
		? t("createWorkspace.worktreeCreateAction")
		: !hasSelectedPath || createNewDir
			? t("createWorkspace.createAction")
			: inspection?.alreadyAdded
				? t("createWorkspace.openExistingAction")
				: t("createWorkspace.openAction");

	const footer =
		tab === "remote" ? undefined : (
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
				<div className="flex w-full items-center justify-end gap-2">
					{!cloning && (
						<Button tone="neutral" variant="ghost" size="sm" disabled={submitting} onClick={handleClose}>
							{t("common.cancel")}
						</Button>
					)}
					{tab === "local" ? (
						<Button
							tone="accent"
							variant="solid"
							size="sm"
							loading={submitting}
							disabled={!canSubmitLocal}
							onClick={() => void submitLocal()}
						>
							{localSubmitLabel}
						</Button>
					) : (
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
					)}
				</div>
			</div>
		);

	const tabs: Array<{ id: WorkspaceTab; icon: typeof FolderOpen; label: string }> = [
		{ id: "local", icon: FolderOpen, label: t("createWorkspace.tabLocal") },
		{ id: "clone", icon: GitBranch, label: t("createWorkspace.tabClone") },
		{ id: "remote", icon: Server, label: t("createWorkspace.tabRemote") },
	];

	const showInspectionNotice =
		inspecting ||
		(inspection !== null &&
			((!inspection.exists && !createNewDir) ||
				(inspection.exists && !inspection.isDir) ||
				(inspection.exists && !inspection.readable) ||
				inspection.isGitRepo ||
				(inspection.exists && !inspection.writable) ||
				(inspection.alreadyAdded && !createNewDir && !asWorktree)));

	const sharedDefaultName =
		tab === "clone"
			? effectiveCloneDirName
			: tab === "remote"
				? remoteDefaultName
				: defaultLocalName;
	const sharedFallbackPlaceholder =
		tab === "clone"
			? t("createWorkspace.workspaceNameRepoFallback")
			: tab === "remote"
				? t("createWorkspace.workspaceNameFolderFallback")
				: t("createWorkspace.workspaceNameStandalonePlaceholder");
	const sharedNameSubmit =
		tab === "local" && canSubmitLocal
			? () => void submitLocal()
			: tab === "clone" && canCloneGit
				? () => void submitCloneGit()
				: undefined;

	return (
		<Modal
			open={open}
			onClose={handleClose}
			size="md"
			backdrop={false}
			title={t("createWorkspace.title")}
			footer={footer}
		>
			<div className="mb-3.5">
				<OptionalWorkspaceNameField
					id="ws-shared-name"
					value={displayName}
					onChange={handleDisplayNameChange}
					defaultName={sharedDefaultName}
					fallbackPlaceholder={sharedFallbackPlaceholder}
					disabled={busy}
					autoFocus={initialMode !== "worktree"}
					onSubmit={sharedNameSubmit}
				/>
			</div>

			<div
				role="tablist"
				aria-label={t("createWorkspace.title")}
				className="mb-4 grid grid-cols-3 gap-1 rounded-lg bg-surface-2/80 p-1"
			>
				{tabs.map((item) => {
					const Icon = item.icon;
					const active = tab === item.id;
					return (
						<button
							key={item.id}
							type="button"
							role="tab"
							aria-selected={active}
							disabled={busy}
							onClick={() => {
								setError(null);
								setStatusMessage(null);
								setTab(item.id);
							}}
							className={cn(
								"inline-flex items-center justify-center gap-1.5 rounded-md px-2.5 py-1.5 text-xs transition-all disabled:opacity-50",
								active
									? "bg-surface font-medium text-fg shadow-xs"
									: "text-muted hover:text-fg",
							)}
						>
							<Icon className={cn("h-3.5 w-3.5 shrink-0", active ? "text-accent" : "text-muted")} />
							<span className="truncate">{item.label}</span>
						</button>
					);
				})}
			</div>

			{tab === "remote" ? (
				<RemoteWorkspaceForm
					open={open}
					onClose={onClose}
					onCreated={onRemoteWorkspaceCreated}
					onBusyChange={setRemoteBusy}
					externalLabel={displayName}
					hideLabelField
					onDefaultLabelChange={setRemoteDefaultName}
				/>
			) : tab === "local" ? (
				<div className="max-h-[54vh] space-y-3.5 overflow-y-auto pb-1 pr-0.5">
					{error && <ErrorBanner message={error} />}

					<div className="space-y-1.5">
						<div className="flex items-center justify-between gap-2">
							<label htmlFor="ws-open-path" className="text-xs font-medium text-muted">
								{isSubfolderCreateMode
									? t("createWorkspace.parentDirLabel")
									: t("createWorkspace.directoryLabel")}
							</label>
							<span className="text-[11px] leading-4 text-muted">
								{isSubfolderCreateMode ? "" : t("createWorkspace.optional")}
							</span>
						</div>
						<div className="flex gap-2">
							<div className="relative min-w-0 flex-1">
								<input
									id="ws-open-path"
									type="text"
									value={selectedPath}
									disabled={submitting}
									onChange={(event) => {
										const nextVal = event.target.value;
										setSelectedPath(nextVal);
										lastInspectedInputRef.current = "";
										setInspection(null);
										setWtBaseRef("");
										if (!nextVal.trim()) {
											setAsWorktree(false);
										}
										if (!displayNameEditedRef.current && prefilledExistingRef.current) {
											prefilledExistingRef.current = "";
											setDisplayName("");
										}
									}}
									onBlur={() => {
										const trimmed = selectedPath.trim();
										if (trimmed && trimmed !== lastInspectedInputRef.current) {
											void runInspection(trimmed, { preserveDisplayName: createNewDir || asWorktree });
										}
									}}
									onKeyDown={(event) => {
										if (event.key !== "Enter") return;
										event.preventDefault();
										const trimmed = selectedPath.trim();
										if (!trimmed) {
											if (canSubmitLocal) void submitLocal();
											return;
										}
										if (lastInspectedInputRef.current !== trimmed) {
											void runInspection(trimmed, { preserveDisplayName: createNewDir || asWorktree });
										} else if (canSubmitLocal) {
											void submitLocal();
										}
									}}
									placeholder={
										isSubfolderCreateMode
											? t("createWorkspace.parentDirPlaceholder")
											: t("createWorkspace.directoryOptionalPlaceholder")
									}
									className={cn(
										"h-9 w-full rounded-lg border border-border bg-surface px-3 font-mono text-sm text-fg placeholder:text-muted focus:border-accent focus:outline-none disabled:opacity-60",
										selectedPath && "pr-8",
									)}
								/>
								{selectedPath && !submitting && (
									<button
										type="button"
										onClick={() => {
											setSelectedPath("");
											lastInspectedInputRef.current = "";
											setInspection(null);
											setAsWorktree(false);
											if (isMissingPath) setCreateNewDir(false);
											setError(null);
										}}
										title={t("createWorkspace.clearDirectory")}
										aria-label={t("createWorkspace.clearDirectory")}
										className="absolute right-2 top-1/2 flex h-5 w-5 -translate-y-1/2 items-center justify-center rounded text-muted transition-colors hover:bg-surface-2 hover:text-fg"
									>
										<X className="h-3.5 w-3.5" />
									</button>
								)}
							</div>
							<Button
								tone="accent"
								variant="soft"
								size="sm"
								iconLeft={<FolderSearch className="h-3.5 w-3.5" />}
								disabled={submitting}
								onClick={() => void pickFolderForLocal()}
								className="h-9 shrink-0"
							>
								{t("createWorkspace.browse")}
							</Button>
						</div>

						{!hasSelectedPath && !createNewDir ? (
							<p className="truncate font-mono text-[11px] text-muted">
								{t("createWorkspace.managedSpacePathHint", {
									slug: slugifySpacePreview(displayName),
								})}
							</p>
						) : showInspectionNotice ? (
							<div className="pt-0.5 text-[11px]">
								{inspecting ? (
									<div className="flex items-center gap-1.5 text-muted">
										<Loader2 className="h-3 w-3 animate-spin" />
										<span>{t("createWorkspace.inspecting")}</span>
									</div>
								) : inspection && !inspection.exists && !createNewDir ? (
									<div className="flex items-center gap-1.5 text-danger">
										<AlertTriangle className="h-3.5 w-3.5 shrink-0" />
										<span>{t("createWorkspace.dirMissing")}</span>
									</div>
								) : inspection && inspection.exists && !inspection.isDir ? (
									<div className="flex items-center gap-1.5 text-danger">
										<AlertTriangle className="h-3.5 w-3.5 shrink-0" />
										<span>{t("createWorkspace.notADirectory")}</span>
									</div>
								) : inspection && inspection.exists && !inspection.readable ? (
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
										{inspection.exists && !inspection.writable && (
											<span className="text-warning">{t("createWorkspace.badgeReadOnly")}</span>
										)}
										{inspection.alreadyAdded && !createNewDir && !asWorktree && (
											<span className="inline-flex items-center gap-1 text-accent">
												<Info className="h-3 w-3 shrink-0" />
												<span>{t("createWorkspace.alreadyAddedShort")}</span>
											</span>
										)}
									</div>
								) : null}
							</div>
						) : null}
					</div>

					{/* Inline options inside Local tab: Create new directory & Git Worktree */}
					<div className="space-y-2.5 border-t border-border/60 pt-3">
						<label className="inline-flex cursor-pointer select-none items-center gap-2 text-xs text-fg/90">
							<input
								type="checkbox"
								checked={createNewDir}
								disabled={submitting}
								onChange={(event) => {
									const checked = event.target.checked;
									setCreateNewDir(checked);
									setError(null);
									if (checked) {
										setAsWorktree(false);
										if (!selectedPath.trim()) {
											const last = readLastParentDir();
											if (last) {
												setSelectedPath(last);
												void runInspection(last, { preserveDisplayName: true });
											}
										}
									}
								}}
								className="accent-accent"
							/>
							<span>
								{isMissingPath
									? t("createWorkspace.createMissingDirOption")
									: isExistingDir
										? t("createWorkspace.createSubfolderOption")
										: t("createWorkspace.createNewDirOption")}
							</span>
						</label>

						{createNewDir && (
							<div className="space-y-2.5 rounded-lg border border-border/70 bg-surface-2/30 p-3">
								{isSubfolderCreateMode && (
									<div className="space-y-1.5">
										<label htmlFor="ws-new-folder" className="block text-xs font-medium text-muted">
											{t("createWorkspace.folderNameLabel")}
										</label>
										<input
											id="ws-new-folder"
											type="text"
											value={newFolderName}
											onChange={(event) => setNewFolderName(event.target.value)}
											onKeyDown={(event) => {
												if (event.key === "Enter" && canSubmitLocal) {
													event.preventDefault();
													void submitLocal();
												}
											}}
											placeholder={t("createWorkspace.projectNamePlaceholder")}
											disabled={submitting}
											className={cn(
												"h-9 w-full rounded-lg border bg-surface px-3 font-mono text-sm text-fg placeholder:text-muted focus:outline-none disabled:opacity-60",
												subfolderValidation === "invalid"
													? "border-danger focus:border-danger"
													: "border-border focus:border-accent",
											)}
										/>
										{subfolderValidation === "invalid" ? (
											<p className="text-[11px] text-danger">{t("createWorkspace.projectNameInvalid")}</p>
										) : selectedPath.trim() && newFolderName.trim() ? (
											<p className="truncate font-mono text-[11px] text-muted" title={subfolderPreviewPath}>
												{subfolderPreviewPath}
											</p>
										) : null}
									</div>
								)}

								<label className="inline-flex cursor-pointer select-none items-center gap-2 text-xs text-fg/90">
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
						)}

						{/* Shown automatically when the selected directory is a Git repository */}
						{!createNewDir && (isGitRepoSelected || (asWorktree && hasSelectedPath)) && (
							<div className="space-y-2.5">
								<label className="inline-flex cursor-pointer select-none items-center gap-2 text-xs text-fg/90">
									<input
										type="checkbox"
										checked={asWorktree}
										disabled={submitting}
										onChange={(event) => {
											const checked = event.target.checked;
											setAsWorktree(checked);
											setError(null);
											if (checked) {
												setCreateNewDir(false);
												if (!displayNameEditedRef.current && prefilledExistingRef.current) {
													prefilledExistingRef.current = "";
													setDisplayName("");
												}
											}
										}}
										className="accent-accent"
									/>
									<GitFork className="h-3.5 w-3.5 text-accent" />
									<span>{t("createWorkspace.worktreeToggleOption")}</span>
								</label>

								{asWorktree && (
									<div className="space-y-2.5 rounded-lg border border-border/70 bg-surface-2/30 p-3">
										<div className="grid grid-cols-[minmax(0,1fr)_132px] gap-2">
											<div className="space-y-1.5">
												<label htmlFor="ws-wt-branch" className="block text-xs font-medium text-muted">
													{t("createWorkspace.worktreeBranchLabel")}
												</label>
												<input
													id="ws-wt-branch"
													type="text"
													value={wtBranch}
													autoFocus={initialMode === "worktree"}
													onChange={(event) => setWtBranch(event.target.value)}
													onKeyDown={(event) => {
														if (event.key === "Enter" && canSubmitLocal) {
															event.preventDefault();
															void submitLocal();
														}
													}}
													placeholder={t("createWorkspace.worktreeBranchPlaceholder")}
													disabled={submitting}
													className="h-9 w-full rounded-lg border border-border bg-surface px-3 font-mono text-[13px] text-fg placeholder:text-muted focus:border-accent focus:outline-none disabled:opacity-60"
												/>
											</div>
											<div className="space-y-1.5">
												<label htmlFor="ws-wt-base" className="block text-xs font-medium text-muted">
													{t("createWorkspace.worktreeBaseLabel")}
												</label>
												<input
													id="ws-wt-base"
													type="text"
													list="ws-wt-base-branches"
													value={wtBaseRef}
													onChange={(event) => setWtBaseRef(event.target.value)}
													placeholder={t("createWorkspace.worktreeBasePlaceholder")}
													disabled={submitting}
													className="h-9 w-full rounded-lg border border-border bg-surface px-2.5 font-mono text-[13px] text-fg placeholder:text-muted focus:border-accent focus:outline-none disabled:opacity-60"
												/>
												<datalist id="ws-wt-base-branches">
													{wtBranches.slice(0, 40).map((b) => (
														<option key={b.name} value={b.name} />
													))}
												</datalist>
											</div>
										</div>

										{worktreeRepoPath && (
											<p className="truncate font-mono text-[11px] text-muted">
												{t("createWorkspace.worktreeManagedPathHint", {
													repo: slugifyBranchPreview(pathBasename(worktreeRepoPath)),
													slug: slugifyBranchPreview(wtBranch || displayName || "task"),
												})}
											</p>
										)}

										<label className="inline-flex cursor-pointer select-none items-center gap-2 text-xs text-fg/90">
											<input
												type="checkbox"
												checked={wtRunSetup}
												disabled={submitting}
												onChange={(event) => setWtRunSetup(event.target.checked)}
												className="accent-accent"
											/>
											<span>{t("createWorkspace.worktreeRunSetupLabel")}</span>
										</label>
									</div>
								)}
							</div>
						)}
					</div>
				</div>
			) : (
				<div className="max-h-[58vh] space-y-3 overflow-y-auto pb-1 pr-0.5">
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
								onClick={() => void pickCloneParentDir()}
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
				</div>
			)}
		</Modal>
	);
}

/**
 * Cross-component drag-and-drop and click-to-reference channel for workspace
 * files (Explorer / Source Control -> middle chat window & Composer).
 *
 * Uses both HTML5 DataTransfer (custom MIME + text/plain fallback) and a
 * module-level active-drag snapshot so `dragenter`/`dragover` can inspect the
 * dragged filename reliably in WKWebView/Tauri where `getData()` is restricted
 * until `drop`.
 */

export const WORKSPACE_FILE_DRAG_MIME = "application/x-pizza-workspace-file";
export const COMPOSER_ATTACH_FILE_EVENT = "pizza:composer-attach-file";

export interface WorkspaceFileRef {
	workspace: string;
	relativePath: string;
	absolutePath: string;
	name: string;
	size: number;
	isDir?: boolean;
}

let activeDraggedFile: WorkspaceFileRef | null = null;

export function setWorkspaceFileDragData(
	dataTransfer: DataTransfer,
	ref: WorkspaceFileRef,
): void {
	activeDraggedFile = ref;
	try {
		dataTransfer.effectAllowed = "copy";
		dataTransfer.setData(WORKSPACE_FILE_DRAG_MIME, JSON.stringify(ref));
		dataTransfer.setData("text/plain", `@${ref.relativePath}`);
	} catch {
		// Some webviews restrict custom MIME writes; activeDraggedFile still carries the payload.
	}
}

export function clearWorkspaceFileDragData(): void {
	activeDraggedFile = null;
}

export function getActiveDraggedWorkspaceFile(): WorkspaceFileRef | null {
	return activeDraggedFile;
}

export function hasWorkspaceFileDrag(dataTransfer: DataTransfer | null | undefined): boolean {
	if (activeDraggedFile) return true;
	if (!dataTransfer) return false;
	return Array.from(dataTransfer.types).includes(WORKSPACE_FILE_DRAG_MIME);
}

export function readWorkspaceFileDragData(
	dataTransfer: DataTransfer | null | undefined,
): WorkspaceFileRef | null {
	if (dataTransfer) {
		try {
			const raw = dataTransfer.getData(WORKSPACE_FILE_DRAG_MIME);
			if (raw) {
				const parsed = JSON.parse(raw) as Partial<WorkspaceFileRef>;
				if (
					typeof parsed.relativePath === "string" &&
					typeof parsed.absolutePath === "string" &&
					typeof parsed.name === "string"
				) {
					return {
						workspace: typeof parsed.workspace === "string" ? parsed.workspace : "",
						relativePath: parsed.relativePath,
						absolutePath: parsed.absolutePath,
						name: parsed.name,
						size: typeof parsed.size === "number" ? parsed.size : 0,
						isDir: Boolean(parsed.isDir),
					};
				}
			}
		} catch {
			/* fall back to activeDraggedFile */
		}
	}
	return activeDraggedFile;
}

/**
 * Reference a workspace file in the active workspace's chat composer:
 * attaches it as a file chip and inserts `@relativePath` into the prompt.
 */
export function referenceWorkspaceFileInChat(ref: WorkspaceFileRef): void {
	if (typeof window === "undefined") return;
	window.dispatchEvent(
		new CustomEvent<WorkspaceFileRef>(COMPOSER_ATTACH_FILE_EVENT, {
			detail: ref,
		}),
	);
}

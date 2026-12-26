//! Git worktree inspection and lifecycle helpers for the desktop bridge.
//!
//! Managed worktrees live under `~/.pizza/worktrees/<repo-name>/<slug>/`
//! (overridable via `PIZZA_WORKTREES_DIR`). Fast `.git` inspection uses pure
//! filesystem reads (zero subprocess spawns) so `list_workspaces` stays instant
//! while automatically grouping both Pizza-managed and externally created
//! worktrees under their parent repository.

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use std::process::Command;

use crate::hidden_process;

#[derive(Debug, Clone)]
pub struct FastGitInfo {
	pub is_worktree: bool,
	pub repo_root: String,
	pub repo_id: String,
	pub branch: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitWorktreeItem {
	pub path: String,
	pub head: String,
	pub branch: Option<String>,
	pub detached: bool,
	pub bare: bool,
	pub prunable: bool,
	pub exists: bool,
	pub is_main: bool,
	pub managed: bool,
	pub dirty_count: u32,
	pub ahead: u32,
	pub behind: u32,
	pub in_sidebar: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitWorktreeStatus {
	pub path: String,
	pub repo_root: String,
	pub repo_id: String,
	pub is_main: bool,
	pub managed: bool,
	pub branch: Option<String>,
	pub base_ref: Option<String>,
	pub dirty_count: u32,
	pub staged: u32,
	pub unstaged: u32,
	pub untracked: u32,
	pub ahead_of_base: u32,
	pub unpushed_count: u32,
	pub merged_into_base: Option<bool>,
	pub safe_to_remove: bool,
	pub reasons: Vec<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateWorktreeRequest {
	pub repo_cwd: String,
	pub branch: Option<String>,
	pub base_ref: Option<String>,
	pub slug: Option<String>,
	pub target_dir: Option<String>,
	pub display_name: Option<String>,
	pub run_setup: Option<bool>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateWorktreeResponse {
	pub path: String,
	pub workspace_id: String,
	pub repo_root: String,
	pub repo_id: String,
	pub branch: String,
	pub base_ref: String,
	pub managed: bool,
	pub copied_files: Vec<String>,
	pub setup_ran: bool,
	pub setup_ok: bool,
	pub setup_output: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoveWorktreeRequest {
	pub worktree_cwd: String,
	pub base_ref: Option<String>,
	pub delete_branch: Option<bool>,
	pub force: Option<bool>,
	pub remove_files: Option<bool>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoveWorktreeResponse {
	pub path: String,
	pub repo_root: String,
	pub branch: Option<String>,
	pub branch_deleted: bool,
	pub worktree_removed: bool,
	pub workspace_data_removed: bool,
}

fn canonical_forward_slash(p: &Path) -> String {
	let resolved = std::fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
	let s = resolved.to_string_lossy().replace('\\', "/");
	s.strip_prefix("//?/").unwrap_or(&s).to_string()
}

pub fn derive_repo_id(common_git_dir: &Path) -> String {
	let canonical = canonical_forward_slash(common_git_dir);
	let mut hasher = Sha256::new();
	hasher.update(canonical.as_bytes());
	let hex = format!("{:x}", hasher.finalize());
	format!("repo_{}", &hex[..12])
}

pub fn derive_workspace_id(cwd: &Path) -> String {
	let canonical = cwd.to_string_lossy().replace('\\', "/");
	let mut hasher = Sha256::new();
	hasher.update(canonical.as_bytes());
	let hex = format!("{:x}", hasher.finalize());
	format!("ws_{}", &hex[..12])
}

pub fn managed_worktrees_root() -> Option<PathBuf> {
	if let Ok(override_dir) = std::env::var("PIZZA_WORKTREES_DIR") {
		let trimmed = override_dir.trim();
		if !trimmed.is_empty() {
			return Some(PathBuf::from(trimmed));
		}
	}
	let home = std::env::var("HOME")
		.or_else(|_| std::env::var("USERPROFILE"))
		.ok()?;
	Some(PathBuf::from(home).join(".pizza").join("worktrees"))
}

pub fn is_under_managed_root(path: &Path) -> bool {
	let Some(root) = managed_worktrees_root() else {
		return false;
	};
	let root_norm = canonical_forward_slash(&root)
		.trim_end_matches('/')
		.to_string();
	let target_norm = canonical_forward_slash(path);
	target_norm == root_norm || target_norm.starts_with(&format!("{root_norm}/"))
}

fn parse_head_branch(git_dir: &Path) -> Option<String> {
	let raw = std::fs::read_to_string(git_dir.join("HEAD")).ok()?;
	let trimmed = raw.trim();
	trimmed
		.strip_prefix("ref: refs/heads/")
		.map(|s| s.to_string())
}

/// Fast pure-filesystem inspection of `.git` (no subprocesses). Handles both
/// regular git repositories (`.git/` directory) and linked worktrees (`.git`
/// file pointing to `gitdir: ...` with a sibling `commondir`).
pub fn inspect_git_fast(dir: &Path) -> Option<FastGitInfo> {
	let git_entry = dir.join(".git");
	let meta = std::fs::metadata(&git_entry).ok()?;
	if meta.is_dir() {
		let repo_root = canonical_forward_slash(dir);
		let repo_id = derive_repo_id(&git_entry);
		let branch = parse_head_branch(&git_entry);
		return Some(FastGitInfo {
			is_worktree: false,
			repo_root,
			repo_id,
			branch,
		});
	}
	if meta.is_file() {
		let content = std::fs::read_to_string(&git_entry).ok()?;
		let gitdir_rel = content.trim().strip_prefix("gitdir:")?.trim();
		let git_dir = if Path::new(gitdir_rel).is_absolute() {
			PathBuf::from(gitdir_rel)
		} else {
			dir.join(gitdir_rel)
		};
		let common_dir = std::fs::read_to_string(git_dir.join("commondir"))
			.ok()
			.map(|raw| {
				let trimmed = raw.trim();
				if Path::new(trimmed).is_absolute() {
					PathBuf::from(trimmed)
				} else {
					git_dir.join(trimmed)
				}
			})
			.unwrap_or_else(|| git_dir.clone());
		let common_canon = std::fs::canonicalize(&common_dir).unwrap_or(common_dir);
		let repo_root = if common_canon.file_name().and_then(|n| n.to_str()) == Some(".git") {
			common_canon
				.parent()
				.map(canonical_forward_slash)
				.unwrap_or_else(|| canonical_forward_slash(dir))
		} else {
			canonical_forward_slash(dir)
		};
		let repo_id = derive_repo_id(&common_canon);
		let branch = parse_head_branch(&git_dir);
		return Some(FastGitInfo {
			is_worktree: true,
			repo_root,
			repo_id,
			branch,
		});
	}
	None
}

fn run_git(cwd: &Path, args: &[&str]) -> Result<String, String> {
	let mut cmd = Command::new("git");
	cmd.args(args)
		.current_dir(cwd)
		.env("GIT_TERMINAL_PROMPT", "0");
	hidden_process::hide_console(&mut cmd);
	let output = cmd.output().map_err(|e| format!("git failed: {e}"))?;
	if !output.status.success() {
		let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
		return Err(if stderr.is_empty() {
			format!("git {} failed", args.first().copied().unwrap_or(""))
		} else {
			stderr
		});
	}
	Ok(String::from_utf8_lossy(&output.stdout).to_string())
}

fn try_git(cwd: &Path, args: &[&str]) -> Option<String> {
	run_git(cwd, args).ok()
}

fn count_status(cwd: &Path) -> (u32, u32, u32, u32) {
	let Some(raw) = try_git(cwd, &["status", "--porcelain=v1", "-z"]) else {
		return (0, 0, 0, 0);
	};
	let mut staged = 0u32;
	let mut unstaged = 0u32;
	let mut untracked = 0u32;
	let mut total = 0u32;
	let parts: Vec<&str> = raw.split('\0').collect();
	let mut i = 0;
	while i < parts.len() {
		let rec = parts[i];
		if rec.len() >= 3 {
			let b = rec.as_bytes();
			total += 1;
			if &rec[..2] == "??" {
				untracked += 1;
			} else {
				if b[0] != b' ' && b[0] != b'?' {
					staged += 1;
				}
				if b[1] != b' ' && b[1] != b'?' {
					unstaged += 1;
				}
			}
			if b[0] == b'R' || b[0] == b'C' {
				i += 1;
			}
		}
		i += 1;
	}
	(staged, unstaged, untracked, total)
}

fn read_ahead_behind(cwd: &Path) -> (u32, u32) {
	let Some(raw) = try_git(
		cwd,
		&["rev-list", "--left-right", "--count", "HEAD...@{upstream}"],
	) else {
		return (0, 0);
	};
	let trimmed = raw.trim();
	let Some((a, b)) = trimmed.split_once('\t') else {
		return (0, 0);
	};
	(a.parse().unwrap_or(0), b.parse().unwrap_or(0))
}

fn detect_default_base_ref(repo_root: &Path) -> String {
	if let Some(sym) = try_git(
		repo_root,
		&[
			"symbolic-ref",
			"--quiet",
			"--short",
			"refs/remotes/origin/HEAD",
		],
	) {
		let t = sym.trim();
		if !t.is_empty() {
			return t.to_string();
		}
	}
	for candidate in ["main", "master"] {
		if try_git(
			repo_root,
			&[
				"rev-parse",
				"--verify",
				"--quiet",
				&format!("refs/heads/{candidate}"),
			],
		)
		.is_some()
		{
			return candidate.to_string();
		}
	}
	try_git(repo_root, &["symbolic-ref", "--quiet", "--short", "HEAD"])
		.map(|s| s.trim().to_string())
		.filter(|s| !s.is_empty())
		.unwrap_or_else(|| "HEAD".to_string())
}

fn slugify(raw: &str) -> String {
	let trimmed = raw.trim().trim_start_matches("refs/heads/");
	let mut out = String::new();
	let mut prev_dash = false;
	for ch in trimmed.chars() {
		let lower = ch.to_ascii_lowercase();
		if lower.is_ascii_alphanumeric() || lower == '.' || lower == '_' {
			out.push(lower);
			prev_dash = false;
		} else if !prev_dash && !out.is_empty() {
			out.push('-');
			prev_dash = true;
		}
	}
	let cleaned = out.trim_matches('-').to_string();
	if cleaned.is_empty() {
		format!(
			"wt-{}",
			std::time::SystemTime::now()
				.duration_since(std::time::UNIX_EPOCH)
				.map(|d| d.as_secs())
				.unwrap_or(0)
		)
	} else {
		cleaned.chars().take(64).collect()
	}
}

fn pick_unique_dir(base: PathBuf) -> PathBuf {
	if !base.exists() {
		return base;
	}
	let name = base
		.file_name()
		.and_then(|n| n.to_str())
		.unwrap_or("wt")
		.to_string();
	let parent = base.parent().unwrap_or_else(|| Path::new("."));
	for idx in 2..=99 {
		let candidate = parent.join(format!("{name}-{idx}"));
		if !candidate.exists() {
			return candidate;
		}
	}
	parent.join(format!(
		"{name}-{}",
		std::time::SystemTime::now()
			.duration_since(std::time::UNIX_EPOCH)
			.map(|d| d.as_secs())
			.unwrap_or(0)
	))
}

fn resolve_repo_root(cwd: &Path) -> Result<(PathBuf, PathBuf, bool), String> {
	let top = run_git(cwd, &["rev-parse", "--show-toplevel"])?;
	let top_path = PathBuf::from(top.trim());
	let common_raw = run_git(cwd, &["rev-parse", "--git-common-dir"])?;
	let common_path = {
		let p = PathBuf::from(common_raw.trim());
		let joined = if p.is_absolute() { p } else { cwd.join(p) };
		std::fs::canonicalize(&joined).unwrap_or(joined)
	};
	let git_dir_raw = run_git(cwd, &["rev-parse", "--git-dir"])?;
	let git_dir_path = {
		let p = PathBuf::from(git_dir_raw.trim());
		let joined = if p.is_absolute() { p } else { cwd.join(p) };
		std::fs::canonicalize(&joined).unwrap_or(joined)
	};
	let is_worktree =
		canonical_forward_slash(&git_dir_path) != canonical_forward_slash(&common_path);
	let repo_root = if common_path.file_name().and_then(|n| n.to_str()) == Some(".git") {
		common_path
			.parent()
			.map(|p| p.to_path_buf())
			.unwrap_or(top_path)
	} else {
		top_path
	};
	Ok((repo_root, common_path, is_worktree))
}

pub fn list_git_worktrees(
	cwd: &str,
	known_cwds: &[String],
) -> Result<Vec<GitWorktreeItem>, String> {
	let dir = Path::new(cwd);
	if !dir.is_dir() {
		return Ok(Vec::new());
	}
	let Ok((repo_root, _, _)) = resolve_repo_root(dir) else {
		return Ok(Vec::new());
	};
	let raw = run_git(&repo_root, &["worktree", "list", "--porcelain"])?;
	let main_norm = canonical_forward_slash(&repo_root);
	let known_norms: Vec<String> = known_cwds
		.iter()
		.map(|c| canonical_forward_slash(Path::new(c)))
		.collect();

	let mut items = Vec::new();
	for (idx, block) in raw.trim().split("\n\n").enumerate() {
		if block.trim().is_empty() {
			continue;
		}
		let mut wt_path = String::new();
		let mut head = String::new();
		let mut branch: Option<String> = None;
		let mut detached = false;
		let mut bare = false;
		let mut prunable = false;
		for line in block.lines() {
			let line = line.trim_end_matches('\r');
			if let Some(p) = line.strip_prefix("worktree ") {
				wt_path = p.trim().to_string();
			} else if let Some(h) = line.strip_prefix("HEAD ") {
				head = h.trim().chars().take(7).collect();
			} else if let Some(b) = line.strip_prefix("branch ") {
				branch = Some(b.trim().trim_start_matches("refs/heads/").to_string());
			} else if line == "detached" {
				detached = true;
			} else if line == "bare" {
				bare = true;
			} else if line == "prunable" || line.starts_with("prunable ") {
				prunable = true;
			}
		}
		if wt_path.is_empty() {
			continue;
		}
		let path_obj = Path::new(&wt_path);
		let norm = canonical_forward_slash(path_obj);
		let is_main = idx == 0 || norm == main_norm;
		let exists = path_obj.is_dir();
		let (_, _, _, dirty_count) = if exists && !bare {
			count_status(path_obj)
		} else {
			(0, 0, 0, 0)
		};
		let (ahead, behind) = if exists && !bare {
			read_ahead_behind(path_obj)
		} else {
			(0, 0)
		};
		let in_sidebar = known_norms.iter().any(|k| k == &norm);
		let managed = !is_main && is_under_managed_root(path_obj);
		items.push(GitWorktreeItem {
			path: wt_path,
			head,
			branch,
			detached,
			bare,
			prunable: prunable || !exists,
			exists,
			is_main,
			managed,
			dirty_count,
			ahead,
			behind,
			in_sidebar,
		});
	}
	Ok(items)
}

pub fn get_worktree_status(
	cwd: &str,
	explicit_base_ref: Option<&str>,
) -> Result<GitWorktreeStatus, String> {
	let dir = Path::new(cwd);
	let (repo_root, common_dir, is_worktree) = resolve_repo_root(dir)?;
	let repo_id = derive_repo_id(&common_dir);
	let branch = try_git(dir, &["symbolic-ref", "--quiet", "--short", "HEAD"])
		.map(|s| s.trim().to_string())
		.filter(|s| !s.is_empty());
	let base_ref = explicit_base_ref
		.map(|s| s.trim().to_string())
		.filter(|s| !s.is_empty())
		.unwrap_or_else(|| detect_default_base_ref(&repo_root));
	let (staged, unstaged, untracked, dirty_count) = count_status(dir);
	let (unpushed_count, _) = read_ahead_behind(dir);

	let (ahead_of_base, merged_into_base) =
		if let Some(raw) = try_git(dir, &["rev-list", "--count", &format!("{base_ref}..HEAD")]) {
			if let Ok(n) = raw.trim().parse::<u32>() {
				(n, Some(n == 0))
			} else {
				(0, None)
			}
		} else {
			(0, None)
		};

	let mut reasons = Vec::new();
	if !is_worktree {
		reasons.push("This is the repository's main working tree.".to_string());
	}
	if dirty_count > 0 {
		reasons.push(format!("{dirty_count} uncommitted file change(s)"));
	}
	if unpushed_count > 0 {
		reasons.push(format!("{unpushed_count} unpushed commit(s)"));
	}
	if merged_into_base == Some(false) && ahead_of_base > 0 {
		reasons.push(format!(
			"{ahead_of_base} commit(s) not merged into {base_ref}"
		));
	}

	Ok(GitWorktreeStatus {
		path: canonical_forward_slash(dir),
		repo_root: canonical_forward_slash(&repo_root),
		repo_id,
		is_main: !is_worktree,
		managed: is_worktree && is_under_managed_root(dir),
		branch,
		base_ref: Some(base_ref),
		dirty_count,
		staged,
		unstaged,
		untracked,
		ahead_of_base,
		unpushed_count,
		merged_into_base,
		safe_to_remove: is_worktree
			&& dirty_count == 0
			&& unpushed_count == 0
			&& merged_into_base != Some(false),
		reasons,
	})
}

fn read_project_worktree_config(repo_root: &Path) -> (Vec<String>, Option<String>) {
	let cfg_path = repo_root.join(".pizza").join("worktree.json");
	let Ok(raw) = std::fs::read_to_string(&cfg_path) else {
		return (Vec::new(), None);
	};
	let Ok(val) = serde_json::from_str::<serde_json::Value>(&raw) else {
		return (Vec::new(), None);
	};
	let copy_files = val
		.get("copyFiles")
		.and_then(|v| v.as_array())
		.map(|arr| {
			arr.iter()
				.filter_map(|x| x.as_str().map(|s| s.trim().to_string()))
				.filter(|s| !s.is_empty())
				.collect()
		})
		.unwrap_or_default();
	let setup_cmd = val
		.get("setupCommand")
		.and_then(|v| v.as_str())
		.map(|s| s.trim().to_string())
		.filter(|s| !s.is_empty());
	(copy_files, setup_cmd)
}

fn copy_project_files(repo_root: &Path, dest: &Path, files: &[String]) -> Vec<String> {
	let mut copied = Vec::new();
	let repo_canon = std::fs::canonicalize(repo_root).unwrap_or_else(|_| repo_root.to_path_buf());
	for rel in files {
		let rel_path = Path::new(rel);
		if rel_path.is_absolute() {
			continue;
		}
		let src = repo_canon.join(rel_path);
		let Ok(src_canon) = std::fs::canonicalize(&src) else {
			continue;
		};
		if !src_canon.starts_with(&repo_canon) || !src_canon.is_file() {
			continue;
		}
		let dst = dest.join(rel_path);
		if let Some(parent) = dst.parent() {
			let _ = std::fs::create_dir_all(parent);
		}
		if std::fs::copy(&src_canon, &dst).is_ok() {
			copied.push(rel.clone());
		}
	}
	copied
}

pub fn create_git_worktree(
	req: CreateWorktreeRequest,
	workspaces_root: &Path,
) -> Result<CreateWorktreeResponse, String> {
	let repo_dir = Path::new(req.repo_cwd.trim());
	if !repo_dir.is_dir() {
		return Err(format!(
			"Repository directory does not exist: {}",
			req.repo_cwd
		));
	}
	let (repo_root, common_dir, _) = resolve_repo_root(repo_dir)?;
	let repo_id = derive_repo_id(&common_dir);
	let repo_name = slugify(
		repo_root
			.file_name()
			.and_then(|n| n.to_str())
			.unwrap_or("repo"),
	);
	let current_branch = try_git(repo_dir, &["symbolic-ref", "--quiet", "--short", "HEAD"])
		.map(|s| s.trim().to_string())
		.filter(|s| !s.is_empty());
	let base_ref = req
		.base_ref
		.as_deref()
		.map(|s| s.trim())
		.filter(|s| !s.is_empty())
		.map(|s| s.to_string())
		.or(current_branch)
		.unwrap_or_else(|| detect_default_base_ref(&repo_root));

	let raw_branch = req
		.branch
		.as_deref()
		.map(|s| s.trim())
		.filter(|s| !s.is_empty());
	let slug_source = req
		.slug
		.as_deref()
		.map(|s| s.trim())
		.filter(|s| !s.is_empty())
		.or(raw_branch)
		.unwrap_or("task");
	let slug = slugify(slug_source);
	let branch = raw_branch
		.map(|s| s.to_string())
		.unwrap_or_else(|| format!("pizza/{slug}"));

	let managed = req
		.target_dir
		.as_deref()
		.map(|s| s.trim().is_empty())
		.unwrap_or(true);
	let target_path = if managed {
		let root = managed_worktrees_root()
			.ok_or_else(|| "Could not resolve ~/.pizza/worktrees directory".to_string())?;
		let parent = root.join(&repo_name);
		std::fs::create_dir_all(&parent)
			.map_err(|e| format!("Failed to create worktree parent dir: {e}"))?;
		pick_unique_dir(parent.join(&slug))
	} else {
		let p = PathBuf::from(req.target_dir.as_deref().unwrap_or("").trim());
		if p.exists() {
			return Err(format!("Target directory already exists: {}", p.display()));
		}
		if let Some(parent) = p.parent() {
			std::fs::create_dir_all(parent)
				.map_err(|e| format!("Failed to create target parent dir: {e}"))?;
		}
		p
	};

	let target_str = target_path.to_string_lossy().to_string();
	let branch_exists = try_git(
		&repo_root,
		&[
			"show-ref",
			"--verify",
			"--quiet",
			&format!("refs/heads/{branch}"),
		],
	)
	.is_some();
	if branch_exists {
		run_git(&repo_root, &["worktree", "add", &target_str, &branch])?;
	} else {
		run_git(
			&repo_root,
			&["worktree", "add", "-b", &branch, &target_str, &base_ref],
		)?;
	}

	let canonical_target = canonical_forward_slash(&target_path);
	let canonical_repo = canonical_forward_slash(&repo_root);
	let workspace_id = derive_workspace_id(Path::new(&canonical_target));
	let ws_dir = workspaces_root.join(&workspace_id);
	std::fs::create_dir_all(&ws_dir)
		.map_err(|e| format!("Failed to create workspace metadata dir: {e}"))?;
	let now = std::time::SystemTime::now()
		.duration_since(std::time::UNIX_EPOCH)
		.map(|d| d.as_millis() as i64)
		.unwrap_or(0);
	let mut meta = serde_json::json!({
		"workspace_id": workspace_id,
		"cwd": canonical_target,
		"created_at": now,
		"last_accessed_at": now,
		"worktree": {
			"repo_root": canonical_repo,
			"repo_id": repo_id,
			"branch": branch,
			"base_ref": base_ref,
			"managed": managed,
			"created_by": "user",
		}
	});
	if let Some(name) = req
		.display_name
		.as_deref()
		.map(|s| s.trim())
		.filter(|s| !s.is_empty())
	{
		if let Some(obj) = meta.as_object_mut() {
			obj.insert(
				"display_name".to_string(),
				serde_json::Value::String(name.to_string()),
			);
		}
	}
	let meta_path = ws_dir.join("meta.json");
	let meta_bytes =
		serde_json::to_vec_pretty(&meta).map_err(|e| format!("serialize meta.json: {e}"))?;
	std::fs::write(&meta_path, meta_bytes).map_err(|e| format!("write meta.json: {e}"))?;

	let (copy_files, setup_cmd) = read_project_worktree_config(&repo_root);
	let copied_files = copy_project_files(&repo_root, &target_path, &copy_files);

	let mut setup_ran = false;
	let mut setup_ok = true;
	let mut setup_output: Option<String> = None;
	if req.run_setup.unwrap_or(true) {
		if let Some(cmd_str) = setup_cmd {
			setup_ran = true;
			#[cfg(windows)]
			let mut cmd = {
				let mut c = Command::new("cmd");
				c.args(["/C", &cmd_str]);
				c
			};
			#[cfg(not(windows))]
			let mut cmd = {
				let mut c = Command::new("sh");
				c.args(["-lc", &cmd_str]);
				c
			};
			cmd.current_dir(&target_path);
			hidden_process::hide_console(&mut cmd);
			match cmd.output() {
				Ok(out) => {
					setup_ok = out.status.success();
					let combined = format!(
						"{}{}",
						String::from_utf8_lossy(&out.stdout),
						String::from_utf8_lossy(&out.stderr)
					);
					let trimmed = combined.trim();
					if !trimmed.is_empty() {
						let tail: String = trimmed
							.chars()
							.rev()
							.take(1500)
							.collect::<String>()
							.chars()
							.rev()
							.collect();
						setup_output = Some(tail);
					}
				}
				Err(e) => {
					setup_ok = false;
					setup_output = Some(format!("setup failed to start: {e}"));
				}
			}
		}
	}

	Ok(CreateWorktreeResponse {
		path: canonical_target,
		workspace_id,
		repo_root: canonical_repo,
		repo_id,
		branch,
		base_ref,
		managed,
		copied_files,
		setup_ran,
		setup_ok,
		setup_output,
	})
}

pub fn remove_git_worktree_disk(
	cwd: &str,
	base_ref: Option<&str>,
	delete_branch: bool,
	force: bool,
	remove_files: bool,
) -> Result<(String, Option<String>, bool, bool), String> {
	let dir = Path::new(cwd);
	if !dir.exists() {
		return Ok((String::new(), None, false, false));
	}
	let status = get_worktree_status(cwd, base_ref)?;
	if status.is_main {
		return Err("Refusing to remove the repository's main working tree.".to_string());
	}
	if remove_files && !force {
		let mut blockers = Vec::new();
		if status.dirty_count > 0 {
			blockers.push(format!("{} uncommitted change(s)", status.dirty_count));
		}
		if status.unpushed_count > 0 {
			blockers.push(format!("{} unpushed commit(s)", status.unpushed_count));
		}
		if delete_branch && status.merged_into_base == Some(false) && status.ahead_of_base > 0 {
			blockers.push(format!("{} unmerged commit(s)", status.ahead_of_base));
		}
		if !blockers.is_empty() {
			return Err(format!(
				"Worktree has unsaved work ({}). Enable force removal to proceed.",
				blockers.join("; ")
			));
		}
	}

	let repo_root = PathBuf::from(&status.repo_root);
	let mut worktree_removed = false;
	if remove_files {
		let args: Vec<&str> = if force {
			vec!["worktree", "remove", "--force", cwd]
		} else {
			vec!["worktree", "remove", cwd]
		};
		run_git(&repo_root, &args)?;
		let _ = try_git(&repo_root, &["worktree", "prune"]);
		worktree_removed = true;
	}

	let mut branch_deleted = false;
	if delete_branch {
		if let Some(ref b) = status.branch {
			let flag = if force || status.merged_into_base == Some(true) {
				"-D"
			} else {
				"-d"
			};
			branch_deleted = try_git(&repo_root, &["branch", flag, b]).is_some();
		}
	}

	Ok((
		status.repo_root,
		status.branch,
		branch_deleted,
		worktree_removed,
	))
}

//! Compile-time binary identity (`MEV_BINARY_GIT_SHA`, `C12.1`).
//!
//! Works strictly under `--offline --locked` and inside both regular clones (`.git/` directory)
//! and git worktrees (`.git` file pointing to a shared `gitdir`).

#![forbid(unsafe_code)]

use std::env;
use std::path::{Path, PathBuf};
use std::process::Command;

fn git_output(manifest_dir: &Path, args: &[&str]) -> Option<String> {
    let output = Command::new("git")
        .current_dir(manifest_dir)
        .args(args)
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let text = String::from_utf8(output.stdout).ok()?;
    let trimmed = text.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

fn emit_git_path_watch(manifest_dir: &Path, git_rel: &str) {
    if let Some(raw_path) = git_output(manifest_dir, &["rev-parse", "--git-path", git_rel]) {
        let candidate = PathBuf::from(&raw_path);
        let resolved = if candidate.is_absolute() {
            candidate
        } else {
            manifest_dir.join(candidate)
        };
        if resolved.is_file() {
            println!("cargo:rerun-if-changed={}", resolved.display());
        }
    }
}

fn main() {
    println!("cargo:rerun-if-env-changed=MEV_BINARY_GIT_SHA");

    let manifest_dir = env::var_os("CARGO_MANIFEST_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."));

    // Watch git HEAD & active branch ref via `--git-path` (safe in both clones and git worktrees).
    emit_git_path_watch(&manifest_dir, "HEAD");
    if let Some(sym_ref) = git_output(&manifest_dir, &["rev-parse", "--symbolic-full-name", "HEAD"]) {
        if sym_ref != "HEAD" {
            emit_git_path_watch(&manifest_dir, &sym_ref);
        }
    }
    emit_git_path_watch(&manifest_dir, "packed-refs");

    let sha = env::var("MEV_BINARY_GIT_SHA")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .or_else(|| git_output(&manifest_dir, &["rev-parse", "--short=12", "HEAD"]))
        .filter(|s| s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_'))
        .unwrap_or_else(|| "unknown".to_string());

    println!("cargo:rustc-env=MEV_BINARY_GIT_SHA={sha}");
}

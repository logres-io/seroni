//! `cargo seroni modules`: the module boundaries of an application
//! (`docs/contracts/module-boundaries.md`), the Rust form of Go's `seronimodules check|baseline`.
//!
//! A unit is a module's file without its extension, relative to the directory of `modules.yaml`:
//! `src/orders/domain` for `src/orders/domain.rs`. `mod.rs` stands for its directory
//! (`src/orders/mod.rs` is `src/orders`); `lib.rs` and `main.rs` keep their names (`src/lib`,
//! `src/main`), so a path into the crate root (`crate::Item`) is an import of `src/lib`. The units are
//! those the crate roots reach through `mod` declarations, test-only ones left out.
//!
//! Exit codes: 0 the boundaries hold, 1 findings, 2 the check could not run.

mod check;
mod config;
mod source;
mod sql;
#[cfg(test)]
mod tests;

use std::fmt::Write as _;
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::process::ExitCode;

use check::Finding;

const BASELINE_FILE: &str = "modules.baseline";

const BASELINE_HEADER: &str = "\
# Findings of the module boundary check that existed when it was introduced. This file only shrinks:
# fix one, then run \"cargo seroni modules baseline\". Do not add a line to get past the check.
";

/// What a run says and whether the boundaries hold.
struct Outcome {
    holds: bool,
    text: String,
}

struct Options {
    baseline: bool,
    accept_new: bool,
    dir: PathBuf,
}

fn options(args: &[String]) -> Option<Options> {
    let mut args = args.iter();
    let baseline = match args.next()?.as_str() {
        "check" => false,
        "baseline" => true,
        _ => return None,
    };
    let mut options = Options {
        baseline,
        accept_new: false,
        dir: PathBuf::from("."),
    };
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--accept-new" if baseline => options.accept_new = true,
            "--dir" => options.dir = PathBuf::from(args.next()?),
            other => options.dir = PathBuf::from(other.strip_prefix("--dir=")?),
        }
    }
    Some(options)
}

/// Runs `modules <args>`.
pub(crate) fn main(args: &[String], usage: &str) -> ExitCode {
    let Some(options) = options(args) else {
        eprintln!("{usage}");
        return ExitCode::from(2);
    };
    let result = if options.baseline {
        run_baseline(&options.dir, options.accept_new)
    } else {
        run_check(&options.dir)
    };
    match result {
        Ok(outcome) => {
            print!("{}", outcome.text);
            ExitCode::from(u8::from(!outcome.holds))
        }
        Err(e) => {
            eprintln!("cargo seroni modules: {e}");
            ExitCode::from(2)
        }
    }
}

fn findings(dir: &Path) -> Result<Vec<Finding>, String> {
    let config = config::load(dir)?;
    let source = source::read(dir)?;
    for file in &source.unreached {
        eprintln!("note: {file} is not checked: no `mod` declaration reaches it");
    }
    check::check(dir, &config, &source)
}

/// The findings the baseline does not excuse, and its lines that no longer match one.
fn compare<'a>(found: &'a [Finding], baseline: &[String]) -> (Vec<&'a Finding>, Vec<String>) {
    let fresh = found
        .iter()
        .filter(|f| !f.lasting || !baseline.contains(&f.key))
        .collect();
    let fixed = baseline
        .iter()
        .filter(|key| !found.iter().any(|f| &f.key == *key))
        .cloned()
        .collect();
    (fresh, fixed)
}

fn run_check(dir: &Path) -> Result<Outcome, String> {
    let found = findings(dir)?;
    let baseline = read_baseline(dir)?;
    let (fresh, fixed) = compare(&found, &baseline);
    let mut lines: Vec<String> = fresh.iter().map(|f| f.detail.clone()).collect();
    lines.extend(fixed.iter().map(|key| {
        format!("{BASELINE_FILE}: {key:?} is fixed; remove it (cargo seroni modules baseline)")
    }));
    let holds = lines.is_empty();
    lines.push(if holds {
        format!(
            "module boundaries hold ({} old findings in the baseline)",
            baseline.len()
        )
    } else {
        format!(
            "{} new, {} fixed but still in the baseline",
            fresh.len(),
            fixed.len()
        )
    });
    Ok(Outcome {
        holds,
        text: lines.join("\n") + "\n",
    })
}

fn run_baseline(dir: &Path, accept_new: bool) -> Result<Outcome, String> {
    let found = findings(dir)?;
    let mut keep = read_baseline(dir)?;
    let (fresh, fixed) = compare(&found, &keep);
    keep.retain(|key| !fixed.contains(key));
    let mut text = String::new();
    let mut refused = 0;
    for finding in fresh {
        if finding.lasting && accept_new {
            keep.push(finding.key.clone());
        } else {
            refused += 1;
            text.push_str(&finding.detail);
            text.push('\n');
        }
    }
    keep.sort();
    keep.dedup();
    write_baseline(dir, &keep)?;
    writeln!(
        text,
        "{BASELINE_FILE}: {} findings, {} removed, {refused} not added",
        keep.len(),
        fixed.len()
    )
    .map_err(|e| e.to_string())?;
    Ok(Outcome {
        holds: refused == 0,
        text,
    })
}

fn read_baseline(dir: &Path) -> Result<Vec<String>, String> {
    match fs::read_to_string(dir.join(BASELINE_FILE)) {
        Ok(text) => Ok(text
            .lines()
            .map(str::trim)
            .filter(|line| !line.is_empty() && !line.starts_with('#'))
            .map(str::to_owned)
            .collect()),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(Vec::new()),
        Err(e) => Err(format!("cannot read {BASELINE_FILE}: {e}")),
    }
}

/// Writes the keys, or removes the file when there are none left.
fn write_baseline(dir: &Path, keys: &[String]) -> Result<(), String> {
    let file = dir.join(BASELINE_FILE);
    let result = if keys.is_empty() {
        match fs::remove_file(file) {
            Err(e) if e.kind() == ErrorKind::NotFound => Ok(()),
            other => other,
        }
    } else {
        let mut text = BASELINE_HEADER.to_owned();
        for key in keys {
            text.push_str(key);
            text.push('\n');
        }
        fs::write(file, text)
    };
    result.map_err(|e| format!("cannot write {BASELINE_FILE}: {e}"))
}

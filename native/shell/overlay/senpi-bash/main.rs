//! senpi-bash: the pinned omp-shell engine as a plain process shell for Windows.
//! Utilities come ahead of PATH so POSIX tools never resolve to same-named Windows programs.
//! Its own directory and its tools directory go first on PATH, so a nested `bash`, `sh` or `timeout`
//! is the one shipped beside it.

use std::{env, ffi::OsString, path::PathBuf};

fn own_dirs_first(path: Option<OsString>) -> Option<OsString> {
	let dir: PathBuf = env::current_exe().ok()?.parent()?.to_path_buf();
	let own = [dir.clone(), dir.join("tools")];
	let rest = path.unwrap_or_default();
	let mut entries: Vec<PathBuf> = own.to_vec();
	entries.extend(env::split_paths(&rest).filter(|entry| !own.contains(entry)));
	env::join_paths(entries).ok()
}

fn main() {
	if let Some(path) = own_dirs_first(env::var_os("PATH")) {
		// SAFETY: single-threaded here; nothing else reads the environment before the shell starts.
		unsafe { env::set_var("PATH", path) };
	}
	let argv: Vec<String> = env::args_os().map(|a| a.to_string_lossy().into_owned()).collect();
	let opts = omp_shell::process::ProcessOptions {
		embedded: false,
		extras:   Some(omp_shell::process::ExtrasOrder::BeforePath),
	};
	std::process::exit(omp_shell::process::main(argv, opts));
}

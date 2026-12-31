//! senpi-bash: the pinned omp-shell engine as a plain process shell.
//! Utilities come ahead of PATH, as in omp's own shell, so on Windows POSIX tools never resolve to same-named programs.
//! Its own directory and its tools directory go first on PATH, so a nested `bash`, `sh` or `timeout`
//! is the one shipped beside it.
//! A script operand that is only on PATH is resolved here with the platform's PATH separator: the engine's own
//! lookup splits PATH on ':' (bash's find_path_file), which never matches a Windows PATH (';' and drive letters).

use std::{
	env,
	ffi::OsString,
	path::{Path, PathBuf},
};

use bstr::{BString, ByteSlice, ByteVec};
use omp_shell::bash::invocation::{Input, ShellArgs};

fn own_dirs_first(path: Option<OsString>) -> Option<OsString> {
	let dir: PathBuf = env::current_exe().ok()?.parent()?.to_path_buf();
	let own = [dir.clone(), dir.join("tools")];
	let rest = path.unwrap_or_default();
	let mut entries: Vec<PathBuf> = own.to_vec();
	entries.extend(env::split_paths(&rest).filter(|entry| !own.contains(entry)));
	env::join_paths(entries).ok()
}

/// Where the script operand sits in `argv` and the file PATH holds for it, when the operand is a bare name that
/// is not in the current directory. The command line is read by the engine's own parser, so options are never
/// guessed here; `-c` and stdin invocations have no script operand and are left alone.
fn script_on_path(argv: &[BString], path: Option<&OsString>) -> Option<(usize, PathBuf)> {
	let exe = env::current_exe().map(|p| p.into_os_string().into_encoded_bytes()).unwrap_or_default();
	let args = ShellArgs::parse_exe(argv, &exe).ok()?;
	let Input::Script(script) = &args.input else { return None };
	let script: &[u8] = script.as_ref();
	let name = std::str::from_utf8(script).ok()?;
	if name.is_empty() || name.contains('/') || name.contains('\\') || Path::new(name).exists() {
		return None;
	}
	let index = argv.len().checked_sub(args.args.len() + 1)?;
	let operand: &[u8] = argv.get(index)?.as_ref();
	if operand != script {
		return None;
	}
	let found = env::split_paths(path?)
		.map(|dir| if dir.as_os_str().is_empty() { PathBuf::from(".").join(name) } else { dir.join(name) })
		.find(|candidate| candidate.is_file())?;
	Some((index, found))
}

fn main() {
	let path = own_dirs_first(env::var_os("PATH"));
	if let Some(path) = &path {
		// SAFETY: single-threaded here; nothing else reads the environment before the shell starts.
		unsafe { env::set_var("PATH", path) };
	}
	let mut argv: Vec<BString> = env::args_os().map(|a| BString::from(Vec::from_os_str_lossy(&a).into_owned())).collect();
	if let Some((index, found)) = script_on_path(&argv, path.as_ref()) {
		let found = Vec::from_path_lossy(&found).into_owned();
		argv[index] = BString::from(if cfg!(windows) { found.replace("\\", "/") } else { found });
	}
	let opts = omp_shell::process::ProcessOptions {
		embedded: false,
		extras:   Some(omp_shell::process::ExtrasOrder::BeforePath),
	};
	std::process::exit(omp_shell::process::main(argv, opts));
}

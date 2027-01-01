//! senpi-sh: runs the bash next to it in POSIX mode, so `sh` exists where no other one does.

use std::{env, process::Command};

fn main() {
	let Some(bash) = env::current_exe().ok().and_then(|exe| {
		let name = if cfg!(windows) { "bash.exe" } else { "bash" };
		exe.parent().map(|dir| dir.join(name))
	}) else {
		eprintln!("sh: cannot locate the bash beside this program");
		std::process::exit(127);
	};
	match Command::new(&bash).arg("--posix").args(env::args_os().skip(1)).status() {
		Ok(status) => std::process::exit(status.code().unwrap_or(1)),
		Err(error) => {
			eprintln!("sh: cannot run {}: {error}", bash.display());
			std::process::exit(127);
		}
	}
}

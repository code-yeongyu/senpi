//! senpi-timeout: GNU-style `timeout` for the bundled Windows shell, shipped as `tools/timeout.exe`.
//! `tools` is on PATH for every descendant of the shell, so the two cmd shapes, `/`-options and a lone duration, go to
//! the Windows program: that is what a batch file means by them.
#![cfg_attr(not(windows), allow(dead_code, reason = "only the parsing tests use this elsewhere"))]

use std::time::Duration;

const TIMED_OUT: i32 = 124;
const FAILURE: i32 = 125;
const KILLED: i32 = 137;

#[derive(Debug, PartialEq)]
struct Options {
	/// Zero means no limit.
	duration:        Duration,
	kill_after:      Duration,
	preserve_status: bool,
	command:         Vec<String>,
}

#[derive(Debug, PartialEq)]
struct UsageError;

/// A non-negative decimal with an optional `s`, `m`, `h` or `d`.
fn parse_duration(value: &str) -> Result<Duration, UsageError> {
	let (number, unit) = match value.as_bytes().last() {
		Some(b's') => (&value[..value.len() - 1], 1.0),
		Some(b'm') => (&value[..value.len() - 1], 60.0),
		Some(b'h') => (&value[..value.len() - 1], 3_600.0),
		Some(b'd') => (&value[..value.len() - 1], 86_400.0),
		_ => (value, 1.0),
	};
	if !number.bytes().all(|byte| byte.is_ascii_digit() || byte == b'.') {
		return Err(UsageError);
	}
	let number: f64 = number.parse().map_err(|_| UsageError)?;
	Duration::try_from_secs_f64(number * unit).map_err(|_| UsageError)
}

fn is_cmd_syntax(args: &[String]) -> bool {
	match args {
		[only] => only.starts_with('/') || parse_duration(only).is_ok(),
		[first, ..] => first.starts_with('/'),
		[] => false,
	}
}

fn parse_options(args: &[String]) -> Result<Options, UsageError> {
	let mut kill_after = Duration::ZERO;
	let mut preserve_status = false;
	let mut rest = args.iter();
	let duration = loop {
		let arg = rest.next().ok_or(UsageError)?;
		match arg.as_str() {
			"--preserve-status" => preserve_status = true,
			"--foreground" => {},
			// Every signal means termination here.
			"-s" | "--signal" => {
				rest.next().ok_or(UsageError)?;
			},
			"-k" | "--kill-after" => kill_after = parse_duration(rest.next().ok_or(UsageError)?)?,
			option => {
				if let Some(value) = option.strip_prefix("--kill-after=") {
					kill_after = parse_duration(value)?;
				} else if !option.starts_with("--signal=") {
					break parse_duration(option)?;
				}
			},
		}
	};
	let command: Vec<String> = rest.cloned().collect();
	if command.is_empty() {
		return Err(UsageError);
	}
	Ok(Options { duration, kill_after, preserve_status, command })
}

#[cfg(windows)]
mod run {
	use std::{
		env, io,
		os::windows::{
			io::{AsRawHandle, FromRawHandle, OwnedHandle},
			process::CommandExt,
		},
		process::{Child, Command},
		ptr,
		sync::mpsc::{self, RecvTimeoutError},
		thread,
	};

	use windows_sys::Win32::{
		Foundation::{HANDLE, NTSTATUS},
		System::{
			JobObjects::{
				AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
				JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectExtendedLimitInformation,
				SetInformationJobObject, TerminateJobObject,
			},
			Threading::CREATE_SUSPENDED,
		},
	};

	use super::{FAILURE, KILLED, Options, TIMED_OUT};

	#[link(name = "ntdll.dll", kind = "raw-dylib", modifiers = "+verbatim")]
	unsafe extern "system" {
		/// Resumes every thread; std does not hand out the main thread that `ResumeThread` needs.
		fn NtResumeProcess(process: HANDLE) -> NTSTATUS;
	}

	fn check(ok: i32) -> io::Result<()> {
		if ok == 0 { Err(io::Error::last_os_error()) } else { Ok(()) }
	}

	/// Closing the last handle, also by dying, ends every process in the job.
	struct Job(OwnedHandle);

	impl Job {
		fn new() -> io::Result<Self> {
			// SAFETY: null attributes and name create an anonymous job.
			let handle = unsafe { CreateJobObjectW(ptr::null(), ptr::null()) };
			if handle.is_null() {
				return Err(io::Error::last_os_error());
			}
			// SAFETY: a fresh handle nothing else owns.
			let job = Self(unsafe { OwnedHandle::from_raw_handle(handle) });
			let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
			limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
			// SAFETY: an open job, and `limits` is the structure this class names, with its size.
			check(unsafe {
				SetInformationJobObject(
					job.0.as_raw_handle(),
					JobObjectExtendedLimitInformation,
					(&raw const limits).cast(),
					size_of_val(&limits) as u32,
				)
			})?;
			Ok(job)
		}

		/// Starts `command` inside the job. It is suspended until it is a member, so no descendant can start outside.
		fn spawn(&self, command: &mut Command) -> io::Result<Child> {
			let mut child = command.creation_flags(CREATE_SUSPENDED).spawn()?;
			if let Err(error) = self.admit(&child) {
				child.kill()?;
				return Err(error);
			}
			Ok(child)
		}

		fn admit(&self, child: &Child) -> io::Result<()> {
			// SAFETY: open job and process handles.
			check(unsafe { AssignProcessToJobObject(self.0.as_raw_handle(), child.as_raw_handle()) })?;
			// SAFETY: an open process handle with full access.
			match unsafe { NtResumeProcess(child.as_raw_handle()) } {
				status if status < 0 => Err(io::Error::other(format!("NtResumeProcess: NTSTATUS {status:#010x}"))),
				_ => Ok(()),
			}
		}

		fn terminate(&self) -> io::Result<()> {
			// SAFETY: an open job handle.
			check(unsafe { TerminateJobObject(self.0.as_raw_handle(), KILLED as u32) })
		}
	}

	/// The command runs through the shell beside `tools`, so its utilities (`sleep`) work too.
	pub fn with_deadline(options: Options) -> io::Result<i32> {
		let exe = env::current_exe()?;
		let shell_dir = exe.ancestors().nth(2).ok_or_else(|| io::Error::other("no shell directory"))?;
		let bash = shell_dir.join("bash.exe");
		let job = Job::new()?;
		let mut child =
			job.spawn(Command::new(bash).args(["-c", "\"$@\"", "timeout"]).args(&options.command))?;
		if options.duration.is_zero() {
			return Ok(child.wait()?.code().unwrap_or(FAILURE));
		}
		let (sender, exited) = mpsc::channel();
		// The send fails only after the deadline, when nobody waits for the status any more.
		thread::spawn(move || sender.send(child.wait()));
		match exited.recv_timeout(options.duration) {
			Ok(status) => Ok(status?.code().unwrap_or(FAILURE)),
			Err(RecvTimeoutError::Disconnected) => Err(io::Error::other("the wait ended early")),
			Err(RecvTimeoutError::Timeout) => {
				job.terminate()?;
				if let Ok(status) = exited.recv_timeout(options.kill_after) {
					status?;
				}
				Ok(if options.preserve_status { KILLED } else { TIMED_OUT })
			},
		}
	}

	pub fn windows_timeout(args: &[String]) -> io::Result<i32> {
		let root = env::var_os("SystemRoot").ok_or_else(|| io::Error::other("SystemRoot is not set"))?;
		let program = std::path::Path::new(&root).join("System32\\timeout.exe");
		Ok(Command::new(program).args(args).status()?.code().unwrap_or(FAILURE))
	}
}

#[cfg(windows)]
fn main() {
	let args: Vec<String> =
		std::env::args_os().skip(1).map(|arg| arg.to_string_lossy().into_owned()).collect();
	let outcome = if is_cmd_syntax(&args) {
		run::windows_timeout(&args)
	} else {
		match parse_options(&args) {
			Ok(options) => run::with_deadline(options),
			Err(UsageError) => {
				eprintln!("usage: timeout [-s SIGNAL] [-k DURATION] [--preserve-status] DURATION COMMAND [ARG]...");
				std::process::exit(FAILURE);
			},
		}
	};
	std::process::exit(outcome.unwrap_or_else(|error| {
		eprintln!("timeout: {error}");
		FAILURE
	}));
}

#[cfg(not(windows))]
fn main() {
	eprintln!("unsupported platform");
	std::process::exit(FAILURE);
}

#[cfg(test)]
mod tests {
	use super::*;

	fn args(line: &str) -> Vec<String> {
		line.split_whitespace().map(String::from).collect()
	}

	fn parsed(line: &str) -> Options {
		parse_options(&args(line)).unwrap()
	}

	#[test]
	fn durations_take_a_decimal_and_a_unit() {
		for (text, seconds) in [("0", 0.0), ("5", 5.0), ("0.5s", 0.5), ("2m", 120.0), ("1.5h", 5_400.0), ("1d", 86_400.0)] {
			assert_eq!(parse_duration(text), Ok(Duration::from_secs_f64(seconds)), "{text}");
		}
	}

	#[test]
	fn durations_reject_everything_else() {
		let huge = "9".repeat(40);
		for text in ["", "s", ".", "abc", "-1", "+1", "1e3", "inf", "nan", "1x", "1 s", huge.as_str()] {
			assert_eq!(parse_duration(text), Err(UsageError), "{text}");
		}
	}

	#[test]
	fn a_lone_duration_is_cmd_syntax() {
		assert!(is_cmd_syntax(&args("5")));
	}

	#[test]
	fn slash_options_are_cmd_syntax() {
		for line in ["/?", "/t 5", "/t 5 /nobreak"] {
			assert!(is_cmd_syntax(&args(line)), "{line}");
		}
	}

	#[test]
	fn gnu_forms_are_not_cmd_syntax() {
		for line in ["", "abc", "5 echo", "abc echo", "-s KILL 5", "5 /bin/true"] {
			assert!(!is_cmd_syntax(&args(line)), "{line}");
		}
	}

	#[test]
	fn the_command_keeps_its_own_options() {
		let options = parsed("5 cmd /c echo -k 9");
		assert_eq!(options.command, args("cmd /c echo -k 9"));
		assert_eq!(options.kill_after, Duration::ZERO);
	}

	#[test]
	fn options_come_before_the_duration() {
		for line in ["-s KILL -k 2s --preserve-status --foreground 1 x", "--signal=9 --kill-after=2 --preserve-status 1 x"] {
			let options = parsed(line);
			assert_eq!(options.duration, Duration::from_secs(1), "{line}");
			assert_eq!(options.kill_after, Duration::from_secs(2), "{line}");
			assert!(options.preserve_status, "{line}");
			assert_eq!(options.command, ["x"], "{line}");
		}
	}

	#[test]
	fn usage_errors() {
		for line in ["", "abc echo", "-s KILL 5", "-s", "-k", "-k abc 5 echo", "--unknown 5 echo"] {
			assert_eq!(parse_options(&args(line)), Err(UsageError), "{line}");
		}
	}
}

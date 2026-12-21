use std::{env, process::{Command, Stdio}, sync::mpsc, thread, time::Duration};

#[derive(Debug, PartialEq)]
struct Options { duration: Duration, command: Vec<String>, preserve: bool, kill_after: Option<Duration> }

fn parse_duration(value: &str) -> Result<Duration, ()> {
    let (number, multiplier) = match value.chars().last() {
        Some('s') => (&value[..value.len() - 1], 1.0),
        Some('m') => (&value[..value.len() - 1], 60.0),
        Some('h') => (&value[..value.len() - 1], 3600.0),
        Some('d') => (&value[..value.len() - 1], 86400.0),
        _ => (value, 1.0),
    };
    number.parse::<f64>().ok().filter(|v| v.is_finite() && *v >= 0.0)
        .map(|v| Duration::from_secs_f64(v * multiplier)).ok_or(())
}

fn parse_options(args: &[String]) -> Result<Options, i32> {
    let mut index = 0;
    let mut preserve = false;
    let mut kill_after = None;
    while index < args.len() {
        match args[index].as_str() {
            "--preserve-status" | "--foreground" => {}
            "-s" | "--signal" => { index += 1; if index >= args.len() { return Err(125); } }
            value if value.starts_with("--signal=") => {}
            "-k" | "--kill-after" => {
                index += 1;
                let Some(value) = args.get(index) else { return Err(125); };
                kill_after = Some(parse_duration(value).map_err(|_| 125)?);
            }
            value if value.starts_with("--kill-after=") => {
                kill_after = Some(parse_duration(&value[13..]).map_err(|_| 125)?);
            }
            value if value.starts_with('-') => return Err(125),
            _ => break,
        }
        if args[index] == "--preserve-status" { preserve = true; }
        index += 1;
    }
    let Some(first) = args.get(index) else { return Err(125); };
    if first.starts_with('/') {
        return Ok(Options { duration: Duration::ZERO, command: args[index..].to_vec(), preserve, kill_after });
    }
    let duration = parse_duration(first).map_err(|_| 125)?;
    index += 1;
    if index >= args.len() { return Err(125); }
    Ok(Options { duration, command: args[index..].to_vec(), preserve, kill_after })
}

fn is_cmd_syntax(value: &str) -> bool { value.starts_with('/') }

#[cfg(windows)]
fn run_with_deadline(options: Options) -> i32 {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::JobObjects::{AssignProcessToJobObject, CreateJobObjectW, SetInformationJobObject, TerminateJobObject, JobObjectExtendedLimitInformation, JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE};
    let exe = env::current_exe().ok();
    let Some(bash) = exe.and_then(|path| path.parent().and_then(|dir| dir.parent()).map(|dir| dir.join("bash.exe"))) else { return 127; };
    let mut child = match Command::new(bash).args(["-c", "\"$@\"", "timeout"]).args(&options.command)
        .stdin(Stdio::inherit()).stdout(Stdio::inherit()).stderr(Stdio::inherit()).spawn() { Ok(child) => child, Err(_) => return 127 };
    if options.duration.is_zero() { return child.wait().ok().and_then(|status| status.code()).unwrap_or(125); }
    unsafe {
        let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
        if job.is_null() { let _ = child.kill(); return 125; }
        let mut info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION { BasicLimitInformation: std::mem::zeroed(), IoInfo: std::mem::zeroed(), ProcessMemoryLimit: 0, JobMemoryLimit: 0, PeakProcessMemoryUsed: 0, PeakJobMemoryUsed: 0 };
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        let configured = SetInformationJobObject(job, JobObjectExtendedLimitInformation, (&info as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(), std::mem::size_of_val(&info) as u32);
        let assigned = AssignProcessToJobObject(job, child.as_raw_handle() as _);
        if configured == 0 || assigned == 0 { let _ = child.kill(); let _ = CloseHandle(job); return 125; }
        let (sender, receiver) = mpsc::channel();
        thread::spawn(move || { let _ = sender.send(child.wait()); });
        let result = match receiver.recv_timeout(options.duration) {
            Ok(Ok(status)) => status.code().unwrap_or(1),
            _ => {
                let _ = TerminateJobObject(job, 1);
                let after_kill = options.kill_after.unwrap_or(Duration::ZERO);
                let _ = receiver.recv_timeout(after_kill);
                if options.preserve { 137 } else { 124 }
            }
        };
        let _ = CloseHandle(job);
        result
    }
}

fn main() {
    #[cfg(not(windows))] { eprintln!("unsupported platform"); std::process::exit(125); }
    #[cfg(windows)] { let args: Vec<String> = env::args().skip(1).collect(); let options = match parse_options(&args) { Ok(value) => value, Err(code) => std::process::exit(code) }; if is_cmd_syntax(&options.command[0]) { let system_timeout = format!("{}\\System32\\timeout.exe", env::var("SystemRoot").unwrap_or_default()); let status = Command::new(system_timeout).args(&options.command).status(); std::process::exit(status.ok().and_then(|value| value.code()).unwrap_or(125)); } std::process::exit(run_with_deadline(options)); }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test] fn duration_parsing() { assert_eq!(parse_duration("1s").unwrap(), Duration::from_secs(1)); assert_eq!(parse_duration("2m").unwrap(), Duration::from_secs(120)); assert_eq!(parse_duration("0"), Ok(Duration::ZERO)); assert!(parse_duration("abc").is_err()); }
    #[test] fn option_parsing() { let args = vec!["--preserve-status".into(), "1s".into(), "echo".into()]; assert_eq!(parse_options(&args).unwrap().duration, Duration::from_secs(1)); assert_eq!(parse_options(&["-k".into(), "2s".into(), "1s".into(), "echo".into()]).unwrap().kill_after, Some(Duration::from_secs(2))); assert!(parse_options(&["1s".into()]).is_err()); assert!(parse_options(&["abc".into(), "echo".into()]).is_err()); }
    #[test] fn cmd_syntax_detection() { assert!(is_cmd_syntax("/t")); assert!(!is_cmd_syntax("1s")); }
}

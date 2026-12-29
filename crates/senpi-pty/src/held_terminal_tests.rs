use super::{PtyExit, PtySession, PtySessionOptions};
use std::sync::mpsc::{self, Receiver};
use std::sync::{Arc, Mutex};
use std::time::Duration;

/// Far above the drain of a held terminal, far below the life of the programs that hold it.
const SETTLE_LIMIT: Duration = Duration::from_secs(10);

type Output = Arc<Mutex<Vec<u8>>>;

fn shell(script: &str) -> PtySessionOptions {
    PtySessionOptions::new("sh").arg("-c").arg(script)
}

fn collect() -> (Output, impl FnMut(&[u8]) + Send + 'static) {
    let output = Output::default();
    let seen = Arc::clone(&output);
    (output, move |chunk: &[u8]| {
        seen.lock().unwrap().extend_from_slice(chunk)
    })
}

fn settle(session: &mut PtySession) -> Receiver<PtyExit> {
    let waiter = session.wait_in_background().unwrap();
    let (settled, exit) = mpsc::channel();
    std::thread::spawn(move || settled.send(waiter.join().unwrap().unwrap()));
    exit
}

/// A program the finished command left running, ended when the test ends.
struct LeftRunning(i32);

impl LeftRunning {
    fn announced_in(output: &Output) -> Self {
        let text = String::from_utf8_lossy(&output.lock().unwrap()).into_owned();
        let pid = text
            .split_once("LEFT=")
            .and_then(|(_, rest)| rest.split_once(';'))
            .and_then(|(pid, _)| pid.parse().ok());
        Self(pid.unwrap_or_else(|| panic!("the command did not name what it left running: {text:?}")))
    }

    fn is_alive(&self) -> bool {
        // SAFETY: signal 0 only checks that the process exists.
        unsafe { libc::kill(self.0, 0) == 0 }
    }
}

impl Drop for LeftRunning {
    fn drop(&mut self) {
        // SAFETY: the pid is the live `sleep` this test's own command started.
        unsafe { libc::kill(self.0, libc::SIGKILL) };
    }
}

// On Linux a program that outlives the shell keeps the terminal open, so the reader never saw its end: the command
// stayed running until its timeout, which then killed the program that was meant to stay.
#[test]
fn command_settles_while_a_program_it_left_running_holds_the_terminal() {
    let (output, on_chunk) = collect();
    let mut session = PtySession::start(
        shell("trap '' HUP; sleep 60 & printf 'LEFT=%s;' $!; exit 7"),
        on_chunk,
    )
    .unwrap();

    let exit = settle(&mut session).recv_timeout(SETTLE_LIMIT);

    let left = LeftRunning::announced_in(&output);
    let exit = exit.expect("the command did not settle after its shell exited");
    assert_eq!(exit.exit_code, Some(7));
    assert!(!exit.cancelled && !exit.timed_out);
    assert!(
        left.is_alive(),
        "settling the command ended the program it left running"
    );
}

// macOS takes the terminal away when the shell exits, and with it whatever the reader had not taken yet.
#[cfg(target_os = "linux")]
#[test]
fn output_printed_before_the_exit_is_complete_when_the_reader_is_behind() {
    const PRINTED: usize = 6000;
    let output = Output::default();
    let seen = Arc::clone(&output);
    let (shell_gone, reader_may_go_on) = mpsc::channel::<()>();
    let mut session = PtySession::start(
        shell(&format!(
            "trap '' HUP; sleep 60 & printf 'LEFT=%s;' $!; head -c {PRINTED} /dev/zero | tr '\\0' x"
        )),
        move |chunk| {
            seen.lock().unwrap().extend_from_slice(chunk);
            // The first chunk waits until the shell is gone. Each later one takes longer than the whole grace, so the
            // rest is read after it.
            if reader_may_go_on.recv().is_err() {
                std::thread::sleep(Duration::from_millis(300));
            }
        },
    )
    .unwrap();
    let pid = session.pid().unwrap();

    let settled = settle(&mut session);
    while std::path::Path::new(&format!("/proc/{pid}")).exists() {
        std::thread::yield_now();
    }
    drop(shell_gone);
    let exit = settled.recv_timeout(SETTLE_LIMIT);

    let _left = LeftRunning::announced_in(&output);
    assert_eq!(exit.unwrap().exit_code, Some(0));
    let printed = output
        .lock()
        .unwrap()
        .iter()
        .filter(|byte| **byte == b'x')
        .count();
    assert_eq!(printed, PRINTED);
}

#[test]
fn command_settles_while_a_program_it_left_running_keeps_printing() {
    let (_output, on_chunk) = collect();
    // `yes` ends by itself: its next print fails once the session has closed the terminal.
    let mut session = PtySession::start(shell("trap '' HUP; yes & exit 0"), on_chunk).unwrap();

    let exit = settle(&mut session)
        .recv_timeout(SETTLE_LIMIT)
        .expect("the command did not settle while the program kept printing");

    assert_eq!(exit.exit_code, Some(0));
}

// Threads and descriptors are counted for the whole process, so the scenario runs alone in a fresh copy of this
// test binary.
#[cfg(target_os = "linux")]
#[test]
fn held_terminals_leave_no_thread_or_descriptor_behind() {
    let output = std::process::Command::new(std::env::current_exe().unwrap())
        .args([
            "--exact",
            "held_terminal_tests::held_terminals_count_scenario",
            "--ignored",
            "--nocapture",
            "--test-threads=1",
        ])
        .output()
        .unwrap();
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        output.status.success() && stdout.contains("1 passed"),
        "the scenario did not run and pass: {stdout}{}",
        String::from_utf8_lossy(&output.stderr)
    );
}

#[cfg(target_os = "linux")]
#[test]
#[ignore = "run by held_terminals_leave_no_thread_or_descriptor_behind"]
fn held_terminals_count_scenario() {
    let count = |kind: &str| std::fs::read_dir(format!("/proc/self/{kind}")).unwrap().count();
    let before = (count("task"), count("fd"));
    let mut left = Vec::new();
    for _ in 0..5 {
        let (output, on_chunk) = collect();
        let mut session = PtySession::start(
            shell("trap '' HUP; sleep 60 & printf 'LEFT=%s;' $!; read line"),
            on_chunk,
        )
        .unwrap();
        // More lines than the terminal holds: the rest waits in the writer thread for a reader that never comes.
        session.write("line\n".repeat(40_000).as_bytes()).unwrap();
        settle(&mut session)
            .recv_timeout(SETTLE_LIMIT)
            .expect("the command did not settle");
        left.push(LeftRunning::announced_in(&output));
    }

    let deadline = std::time::Instant::now() + SETTLE_LIMIT;
    loop {
        let now = (count("task"), count("fd"));
        if now.0 <= before.0 && now.1 <= before.1 {
            break;
        }
        assert!(
            std::time::Instant::now() < deadline,
            "{now:?} threads and descriptors after 5 finished sessions, {before:?} before"
        );
        std::thread::yield_now();
    }
    assert!(left.iter().all(LeftRunning::is_alive));
}

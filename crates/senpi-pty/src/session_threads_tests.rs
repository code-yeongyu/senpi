use super::{PtySession, PtySessionOptions};
use std::sync::mpsc;
use std::time::{Duration, Instant};

// senpi#9525. Threads are counted for the whole process, so the scenario runs alone in a fresh copy of this
// test binary.
#[cfg(any(target_os = "linux", target_os = "macos"))]
#[test]
fn finished_sessions_leave_no_timeout_thread_behind() {
    let output = std::process::Command::new(std::env::current_exe().unwrap())
        .args([
            "--exact",
            "session_threads_tests::finished_sessions_thread_count_scenario",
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

#[cfg(any(target_os = "linux", target_os = "macos"))]
#[test]
#[ignore = "run by finished_sessions_leave_no_timeout_thread_behind"]
fn finished_sessions_thread_count_scenario() {
    let before = thread_count();
    let start = || {
        PtySession::start(
            PtySessionOptions::new("true").timeout(Duration::from_secs(3600)),
            |_| {},
        )
        .unwrap()
    };

    for _ in 0..10 {
        start().wait().unwrap();
    }
    assert_threads_return_to(before, "wait");

    for _ in 0..10 {
        start().wait_in_background().unwrap().join().unwrap().unwrap();
    }
    assert_threads_return_to(before, "wait_in_background");
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
fn assert_threads_return_to(before: usize, exit_path: &str) {
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        let now = thread_count();
        if now <= before {
            return;
        }
        assert!(
            Instant::now() < deadline,
            "{exit_path}: {now} threads after 10 finished sessions, {before} before"
        );
        std::thread::yield_now();
    }
}

#[cfg(target_os = "linux")]
fn thread_count() -> usize {
    std::fs::read_dir("/proc/self/task").unwrap().count()
}

#[cfg(target_os = "macos")]
fn thread_count() -> usize {
    let output = std::process::Command::new("/bin/ps")
        .args(["-M", "-p", &std::process::id().to_string()])
        .output()
        .unwrap();
    assert!(output.status.success(), "ps failed: {output:?}");
    // One header line, then one line per thread.
    String::from_utf8_lossy(&output.stdout).lines().count() - 1
}

/// Releasing a session without waiting for it is not an exit: the deadline still ends the command.
#[test]
fn dropped_session_is_still_killed_at_its_deadline() {
    let (output_open, output_closed) = mpsc::channel::<()>();
    let session = PtySession::start(
        PtySessionOptions::new("sleep")
            .arg("60")
            .timeout(Duration::from_millis(100)),
        move |_| {
            let _ = &output_open;
        },
    )
    .unwrap();

    drop(session);

    // The reader thread drops its callback at EOF, which arrives once the command is gone.
    assert_eq!(
        output_closed.recv_timeout(Duration::from_secs(20)),
        Err(mpsc::RecvTimeoutError::Disconnected)
    );
}

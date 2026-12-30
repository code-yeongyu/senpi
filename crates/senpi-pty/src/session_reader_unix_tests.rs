use crate::session_reader_unix::spawn_reader;
use portable_pty::{native_pty_system, ChildKiller, PtySize};
use std::io::{Read, Write};
use std::os::fd::BorrowedFd;
use std::sync::{Arc, Mutex};
use std::time::Duration;

const LATE: Duration = Duration::from_secs(1);

#[derive(Clone, Copy)]
enum Late {
    BeforeTheRead,
    AfterTheRead,
}

/// Reads as late as on a busy machine, once.
struct LateReader {
    reader: Box<dyn Read + Send>,
    late: Option<Late>,
}

impl Read for LateReader {
    fn read(&mut self, buffer: &mut [u8]) -> std::io::Result<usize> {
        let late = self.late.take();
        if matches!(late, Some(Late::BeforeTheRead)) {
            std::thread::sleep(LATE);
        }
        let count = self.reader.read(buffer);
        if matches!(late, Some(Late::AfterTheRead)) {
            std::thread::sleep(LATE);
        }
        count
    }
}

#[derive(Debug)]
struct NoPrograms;

impl ChildKiller for NoPrograms {
    fn kill(&mut self) -> std::io::Result<()> {
        panic!("the program that holds the terminal was ended")
    }

    fn clone_killer(&self) -> Box<dyn ChildKiller + Send + Sync> {
        Box::new(NoPrograms)
    }
}

/// The shell writes its last line and ends. `held` says whether another program keeps the terminal.
fn assert_the_text_arrives(late: Late, held: bool) {
    let pair = native_pty_system().openpty(PtySize::default()).unwrap();
    let reader = LateReader {
        reader: pair.master.try_clone_reader().unwrap(),
        late: Some(late),
    };
    // SAFETY: `pair.master` keeps the descriptor open for the duration of the statement.
    let terminal = unsafe { BorrowedFd::borrow_raw(pair.master.as_raw_fd().unwrap()) }
        .try_clone_to_owned()
        .unwrap();
    let device = std::fs::OpenOptions::new()
        .write(true)
        .open(pair.master.tty_name().unwrap())
        .unwrap();
    let mut program = Some(device);
    drop(pair.slave);

    let output = Arc::new(Mutex::new(Vec::new()));
    let seen = Arc::clone(&output);
    let thread = spawn_reader(Box::new(reader), terminal, move |chunk: &[u8]| {
        seen.lock().unwrap().extend_from_slice(chunk);
    })
    .unwrap();
    program.as_mut().unwrap().write_all(b"last line").unwrap();
    if !held {
        program = None;
    }
    drop(pair.master);
    thread.finish(&mut NoPrograms);

    let text = String::from_utf8_lossy(&output.lock().unwrap()).into_owned();
    drop(program);
    assert_eq!(text, "last line");
}

// Linux only: macOS itself drops what is unread 0.6 s after a plain descriptor is closed. A shell that ends waits there
// until its output is read.
#[cfg(target_os = "linux")]
#[test]
fn a_late_read_loses_nothing_when_the_shell_was_the_last_program() {
    assert_the_text_arrives(Late::BeforeTheRead, false);
    assert_the_text_arrives(Late::AfterTheRead, false);
}

#[test]
fn a_late_read_loses_nothing_beside_a_program_that_holds_the_terminal() {
    assert_the_text_arrives(Late::BeforeTheRead, true);
    assert_the_text_arrives(Late::AfterTheRead, true);
}

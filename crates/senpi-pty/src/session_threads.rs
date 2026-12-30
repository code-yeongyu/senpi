use crate::signals::{kill_signal, send_signal};
use portable_pty::ChildKiller;
use std::io::Read;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError};
use std::sync::{Arc, Mutex, TryLockError};
use std::thread::{JoinHandle, Thread};
use std::time::{Duration, Instant};

/// Once the shell has ended and its terminal is closed, how long the output may stand still, and how long another program
/// may go on writing, before the session stops waiting for it. The pipe session of `packages/pty` waits 250 ms too.
#[cfg(not(windows))]
const STILL: Duration = Duration::from_millis(250);
#[cfg(not(windows))]
const LONGEST: Duration = Duration::from_secs(1);
/// A closing console has to end its programs first.
#[cfg(windows)]
const STILL: Duration = Duration::from_secs(1);
#[cfg(windows)]
const LONGEST: Duration = Duration::from_secs(3);

struct Output {
    /// The session has not reported its exit yet. No chunk is delivered after that.
    open: bool,
    chunks: usize,
}

pub(crate) struct ReaderThread {
    thread: JoinHandle<()>,
    /// Held while a chunk is delivered.
    output: Arc<Mutex<Output>>,
    /// Disconnects when the thread ends.
    ended: Receiver<()>,
}

pub(crate) fn spawn_reader(
    mut reader: Box<dyn Read + Send>,
    mut on_chunk: impl FnMut(&[u8]) + Send + 'static,
) -> ReaderThread {
    let (running, ended) = mpsc::channel();
    let output = Arc::new(Mutex::new(Output {
        open: true,
        chunks: 0,
    }));
    let thread_output = Arc::clone(&output);
    let thread = std::thread::spawn(move || {
        let _running: mpsc::Sender<()> = running;
        let mut buffer = [0_u8; 8192];
        while let Ok(count) = reader.read(&mut buffer) {
            if count == 0 {
                break;
            }
            let Ok(mut output) = thread_output.lock() else {
                break;
            };
            // A program that let go of the terminal still writes. It keeps a reader, so that it does not fail.
            if output.open {
                on_chunk(&buffer[..count]);
                output.chunks += 1;
            }
        }
    });
    ReaderThread {
        thread,
        output,
        ended,
    }
}

impl ReaderThread {
    /// Waits until the output of the shell is delivered. The terminal must be closed already.
    ///
    /// Another program can hold the output for as long as it runs: on Windows one that ignores the closed console
    /// (senpi#9956), elsewhere one that left the shell's session or ignores the hangup. On Windows `programs` are ended
    /// then, because the console host stays with them. Elsewhere such a program keeps running, as it does in every
    /// terminal, and only the wait for it ends.
    pub(crate) fn finish(self, programs: &mut dyn ChildKiller) {
        let mut seen = self.output.try_lock().ok().map(|output| output.chunks);
        let mut since = Instant::now();
        let mut ended_programs = cfg!(not(windows));
        while self.ended.recv_timeout(STILL) == Err(RecvTimeoutError::Timeout) {
            let mut output = match self.output.try_lock() {
                Ok(output) => output,
                // The caller is still taking a chunk.
                Err(TryLockError::WouldBlock) => continue,
                Err(TryLockError::Poisoned(_)) => return,
            };
            if seen != Some(output.chunks) && since.elapsed() < LONGEST {
                seen = Some(output.chunks);
                continue;
            }
            if ended_programs {
                output.open = false;
                return;
            }
            let _ = programs.kill();
            ended_programs = true;
            since = Instant::now();
        }
        let _ = self.thread.join();
    }
}

/// Kills the command once `timeout` has passed, unless `finish` ends the returned thread first.
pub(crate) fn spawn_timeout(
    timeout: Duration,
    finished: Arc<AtomicBool>,
    cancelled: Arc<AtomicBool>,
    timed_out: Arc<AtomicBool>,
    process_group: Option<i32>,
    mut killer: Box<dyn ChildKiller + Send + Sync>,
) -> Thread {
    let started = Instant::now();
    let handle = std::thread::spawn(move || {
        // `park_timeout` may return early, so the flag and the deadline are checked after every wake.
        while !finished.load(Ordering::SeqCst) {
            if let Some(remaining) = timeout.checked_sub(started.elapsed()) {
                std::thread::park_timeout(remaining);
                continue;
            }
            timed_out.store(true, Ordering::SeqCst);
            cancelled.store(true, Ordering::SeqCst);
            let _ = send_signal(process_group, kill_signal(), &mut *killer);
            return;
        }
    });
    handle.thread().clone()
}

/// Marks the command as finished and ends its timeout thread. The flag is set before the wake-up, and a
/// wake-up that comes before the thread parks is kept, so the thread never sleeps through it.
pub(crate) fn finish(finished: &AtomicBool, timeout_thread: Option<&Thread>) {
    finished.store(true, Ordering::SeqCst);
    if let Some(timeout_thread) = timeout_thread {
        timeout_thread.unpark();
    }
}

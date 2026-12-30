use crate::signals::{kill_signal, send_signal};
use portable_pty::ChildKiller;
use std::io::Read;
#[cfg(windows)]
use std::sync::atomic::AtomicUsize;
use std::sync::atomic::{AtomicBool, Ordering};
#[cfg(windows)]
use std::sync::mpsc::{self, Receiver, RecvTimeoutError};
use std::sync::Arc;
use std::thread::{JoinHandle, Thread};
use std::time::{Duration, Instant};

/// How long the output of a closed console may stand still before its programs are ended.
#[cfg(windows)]
const CLOSED_CONSOLE_GRACE: Duration = Duration::from_secs(1);

pub(crate) struct ReaderThread {
    thread: JoinHandle<()>,
    #[cfg(windows)]
    chunks: Arc<AtomicUsize>,
    /// Disconnects when the thread ends.
    #[cfg(windows)]
    ended: Receiver<()>,
}

pub(crate) fn spawn_reader(
    mut reader: Box<dyn Read + Send>,
    mut on_chunk: impl FnMut(&[u8]) + Send + 'static,
) -> ReaderThread {
    #[cfg(windows)]
    let (running, ended) = mpsc::channel();
    #[cfg(windows)]
    let chunks = Arc::new(AtomicUsize::new(0));
    #[cfg(windows)]
    let thread_chunks = Arc::clone(&chunks);
    let thread = std::thread::spawn(move || {
        #[cfg(windows)]
        let _running: mpsc::Sender<()> = running;
        let mut buffer = [0_u8; 8192];
        while let Ok(count) = reader.read(&mut buffer) {
            if count == 0 {
                break;
            }
            on_chunk(&buffer[..count]);
            #[cfg(windows)]
            thread_chunks.fetch_add(1, Ordering::SeqCst);
        }
    });
    ReaderThread {
        thread,
        #[cfg(windows)]
        chunks,
        #[cfg(windows)]
        ended,
    }
}

impl ReaderThread {
    /// Waits until all output is delivered. The terminal must be closed already.
    #[cfg(not(windows))]
    pub(crate) fn finish(self, _programs: &mut dyn ChildKiller) {
        let _ = self.thread.join();
    }

    /// Waits until all output is delivered. The console must be closed already.
    ///
    /// A program that ignores the close keeps the console host, and with it the output, open for as long as it runs
    /// (senpi#9956). Once the output has stood still for the grace, `programs` are ended. A thread that even then sees
    /// no end is left behind, so the session still reports its exit.
    #[cfg(windows)]
    pub(crate) fn finish(self, programs: &mut dyn ChildKiller) {
        let mut ended_programs = false;
        let mut seen = self.chunks.load(Ordering::SeqCst);
        while self.ended.recv_timeout(CLOSED_CONSOLE_GRACE) == Err(RecvTimeoutError::Timeout) {
            let now = self.chunks.load(Ordering::SeqCst);
            if now != seen {
                seen = now;
                continue;
            }
            if ended_programs {
                return;
            }
            let _ = programs.kill();
            ended_programs = true;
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

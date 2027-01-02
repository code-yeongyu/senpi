use portable_pty::ChildKiller;
use std::io::Read;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError};
use std::sync::Arc;
use std::thread::JoinHandle;
use std::time::Duration;

/// How long the output of a closed console may stand still before its programs are ended.
const CLOSED_CONSOLE_GRACE: Duration = Duration::from_secs(1);

pub(crate) struct ReaderThread {
    thread: JoinHandle<()>,
    chunks: Arc<AtomicUsize>,
    /// Disconnects when the thread ends.
    ended: Receiver<()>,
}

pub(crate) fn spawn_reader(
    mut reader: Box<dyn Read + Send>,
    mut on_chunk: impl FnMut(&[u8]) + Send + 'static,
) -> ReaderThread {
    let (running, ended) = mpsc::channel();
    let chunks = Arc::new(AtomicUsize::new(0));
    let thread_chunks = Arc::clone(&chunks);
    let thread = std::thread::spawn(move || {
        let _running: mpsc::Sender<()> = running;
        let mut buffer = [0_u8; 8192];
        while let Ok(count) = reader.read(&mut buffer) {
            if count == 0 {
                break;
            }
            on_chunk(&buffer[..count]);
            thread_chunks.fetch_add(1, Ordering::SeqCst);
        }
    });
    ReaderThread {
        thread,
        chunks,
        ended,
    }
}

impl ReaderThread {
    /// Waits until all output is delivered. The console must be closed already.
    ///
    /// A program that ignores the close keeps the console host, and with it the output, open for as long as it runs
    /// (senpi#9956). Once the output has stood still for the grace, `programs` are ended. A thread that even then sees
    /// no end is left behind, so the session still reports its exit.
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

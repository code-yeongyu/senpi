use crate::signals::{kill_signal, send_signal};
use portable_pty::ChildKiller;
use std::io::Read;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread::{JoinHandle, Thread};
use std::time::{Duration, Instant};

pub(crate) fn spawn_reader(
    mut reader: Box<dyn Read + Send>,
    mut on_chunk: impl FnMut(&[u8]) + Send + 'static,
) -> JoinHandle<()> {
    std::thread::spawn(move || {
        let mut buffer = [0_u8; 8192];
        while let Ok(count) = reader.read(&mut buffer) {
            if count == 0 {
                break;
            }
            on_chunk(&buffer[..count]);
        }
    })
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

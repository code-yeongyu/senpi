//! The two ends of a PTY master, and how they stop once the command has exited.
//!
//! macOS takes the terminal away from every process when the shell exits, and Windows when the pseudo console
//! closes, so a blocked read or write ends by itself there. Linux keeps the terminal open for as long as any
//! process holds it: after `setsid server &` a plain read would last as long as the server. On Linux both ends
//! therefore also wait for the session's `ExitSignal`: the writer stops at it, the reader first takes what is left.

use crate::{PtyError, PtyResult};
use portable_pty::MasterPty;
use std::io::{Read, Write};

pub(crate) use platform::{open_reader, open_writer, ExitSignal};

fn take_writer(master: &dyn MasterPty) -> PtyResult<Box<dyn Write + Send>> {
    master
        .take_writer()
        .map_err(|error| PtyError::new(error.to_string()))
}

#[cfg(not(target_os = "linux"))]
mod platform {
    use super::*;

    #[derive(Clone)]
    pub(crate) struct ExitSignal;

    impl ExitSignal {
        pub(crate) fn new() -> PtyResult<Self> {
            Ok(Self)
        }

        pub(crate) fn raise(&self) {}
    }

    pub(crate) fn open_reader(master: &dyn MasterPty, _: &ExitSignal) -> PtyResult<Box<dyn Read + Send>> {
        master
            .try_clone_reader()
            .map_err(|error| PtyError::new(error.to_string()))
    }

    pub(crate) fn open_writer(master: &dyn MasterPty, _: &ExitSignal) -> PtyResult<Box<dyn Write + Send>> {
        take_writer(master)
    }
}

#[cfg(target_os = "linux")]
mod platform {
    use super::*;
    use std::fs::File;
    use std::io::{Error, ErrorKind};
    use std::os::fd::{AsRawFd, BorrowedFd, FromRawFd, OwnedFd, RawFd};
    use std::sync::Arc;
    use std::time::{Duration, Instant};

    /// How long a program that outlives the shell can still print into the session.
    const DRAIN_GRACE: Duration = Duration::from_millis(250);

    /// What is still read after the grace. The kernel holds at most 12 KiB of a terminal's output (8 KiB in the
    /// pty's buffer, 4 KiB in the line discipline), so this always covers what was printed before the exit, and a
    /// program that never stops printing cannot keep the session open.
    const LATE_LIMIT: usize = 64 * 1024;

    /// Stays readable from the moment the command has exited.
    #[derive(Clone)]
    pub(crate) struct ExitSignal(Arc<OwnedFd>);

    impl ExitSignal {
        pub(crate) fn new() -> PtyResult<Self> {
            // SAFETY: eventfd takes no pointers; a non-negative result is a new descriptor that nobody else owns.
            let fd = unsafe { libc::eventfd(0, libc::EFD_CLOEXEC | libc::EFD_NONBLOCK) };
            if fd < 0 {
                return Err(Error::last_os_error().into());
            }
            // SAFETY: see above.
            Ok(Self(Arc::new(unsafe { OwnedFd::from_raw_fd(fd) })))
        }

        pub(crate) fn raise(&self) {
            // SAFETY: the descriptor is open while `self` lives. The write fails only at a count of u64::MAX - 1.
            unsafe { libc::eventfd_write(self.0.as_raw_fd(), 1) };
        }
    }

    pub(crate) fn open_reader(
        master: &dyn MasterPty,
        exited: &ExitSignal,
    ) -> PtyResult<Box<dyn Read + Send>> {
        Ok(Box::new(TerminalReader {
            terminal: duplicate(master)?,
            exited: exited.clone(),
            grace_ends: None,
            late: 0,
        }))
    }

    pub(crate) fn open_writer(
        master: &dyn MasterPty,
        exited: &ExitSignal,
    ) -> PtyResult<Box<dyn Write + Send>> {
        let terminal = duplicate(master)?;
        // SAFETY: plain flag calls on an open descriptor. The flag belongs to the open terminal, so the reader sees
        // it too; it only reads after poll.
        let set = unsafe {
            let flags = libc::fcntl(terminal.as_raw_fd(), libc::F_GETFL);
            libc::fcntl(terminal.as_raw_fd(), libc::F_SETFL, flags | libc::O_NONBLOCK)
        };
        if set < 0 {
            return Err(Error::last_os_error().into());
        }
        Ok(Box::new(TerminalWriter {
            writer: take_writer(master)?,
            terminal,
            exited: exited.clone(),
        }))
    }

    struct TerminalReader {
        terminal: File,
        exited: ExitSignal,
        /// Set once the command has exited.
        grace_ends: Option<Instant>,
        late: usize,
    }

    impl Read for TerminalReader {
        fn read(&mut self, buffer: &mut [u8]) -> std::io::Result<usize> {
            loop {
                let late = self.grace_ends.is_some_and(|ends| Instant::now() >= ends);
                let exited = self.grace_ends.is_none().then_some(&self.exited);
                let ready = wait_for(&self.terminal, libc::POLLIN, exited, self.grace_ends)?;
                if ready.exited {
                    self.grace_ends = Some(Instant::now() + DRAIN_GRACE);
                }
                if late && (!ready.terminal || self.late >= LATE_LIMIT) {
                    return Ok(0);
                }
                if !ready.terminal {
                    continue;
                }
                match self.terminal.read(buffer) {
                    Err(error) if error.kind() == ErrorKind::WouldBlock => {}
                    Ok(count) => {
                        self.late += if late { count } else { 0 };
                        return Ok(count);
                    }
                    // EIO: no process holds the terminal any more.
                    error => return error,
                }
            }
        }
    }

    struct TerminalWriter {
        writer: Box<dyn Write + Send>,
        terminal: File,
        exited: ExitSignal,
    }

    impl Write for TerminalWriter {
        fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
            loop {
                match self.writer.write(bytes) {
                    Err(error) if error.kind() == ErrorKind::WouldBlock => {}
                    done => return done,
                }
                if wait_for(&self.terminal, libc::POLLOUT, Some(&self.exited), None)?.exited {
                    return Err(Error::new(ErrorKind::BrokenPipe, "the command has exited"));
                }
            }
        }

        fn flush(&mut self) -> std::io::Result<()> {
            self.writer.flush()
        }
    }

    struct Ready {
        terminal: bool,
        exited: bool,
    }

    /// Waits until the terminal is ready for `events` or gone, `exited` is raised, or `until` has come.
    fn wait_for(
        terminal: &File,
        events: libc::c_short,
        exited: Option<&ExitSignal>,
        until: Option<Instant>,
    ) -> std::io::Result<Ready> {
        let poll = |fd: RawFd, events| libc::pollfd {
            fd,
            events,
            revents: 0,
        };
        // poll skips a negative descriptor.
        let exited = exited.map_or(-1, |signal| signal.0.as_raw_fd());
        let mut waits = [poll(terminal.as_raw_fd(), events), poll(exited, libc::POLLIN)];
        loop {
            let limit = until.map_or(-1, |until| {
                until
                    .saturating_duration_since(Instant::now())
                    .as_micros()
                    .div_ceil(1000) as libc::c_int
            });
            // SAFETY: `waits` is a live array of the given length for the whole call.
            if unsafe { libc::poll(waits.as_mut_ptr(), waits.len() as libc::nfds_t, limit) } >= 0 {
                break;
            }
            let error = Error::last_os_error();
            if error.kind() != ErrorKind::Interrupted {
                return Err(error);
            }
        }
        Ok(Ready {
            terminal: waits[0].revents != 0,
            exited: waits[1].revents != 0,
        })
    }

    fn duplicate(master: &dyn MasterPty) -> PtyResult<File> {
        let fd = master
            .as_raw_fd()
            .ok_or_else(|| PtyError::new("pty master has no descriptor"))?;
        // SAFETY: `master` keeps `fd` open for the duration of the call.
        Ok(unsafe { BorrowedFd::borrow_raw(fd) }.try_clone_to_owned()?.into())
    }
}

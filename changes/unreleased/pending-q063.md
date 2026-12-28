<!-- changes-log: crates/senpi-pty/changes.md -->
## 2026-12-29 - A Linux session settles while a program it left running holds the terminal (senpi#PR)

### What changed

- `crates/senpi-pty/src/terminal_io.rs` (new): on Linux the reader and the writer of the PTY master also wait for an exit signal (an `eventfd`). After it the reader takes output for 250 ms more, then what the kernel still holds, and ends. A writer that waits for room ends at once.
- `crates/senpi-pty/src/session.rs`: opens both ends through that module and raises the signal once the shell has been reaped.
- `crates/senpi-pty/src/held_terminal_tests.rs` (new): the scenarios, with a count of threads and descriptors.

### Why

- macOS takes the terminal away when the shell exits. Linux keeps it open while any process holds it, so after `setsid server &` the session ran to its timeout, was reported as timed out, and the timeout ended the server.

### Why an extension could not handle it

- Native session lifecycle in the PTY crate.

### Expected merge conflict zones

- LOW: the start and the two wait paths in `session.rs`.

<!-- changes-log: packages/coding-agent/CHANGELOG.md -->
### Fixed
- On Linux, a `bash` command that starts a server with `setsid` or with `nohup`-like handling of SIGHUP now returns when the shell exits. It used to run to its timeout, which then ended the server too ([#PR](https://github.com/code-yeongyu/senpi/pull/PR)).

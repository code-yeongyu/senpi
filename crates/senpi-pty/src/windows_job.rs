//! The Job Object that holds what a Windows terminal started (senpi#9956).
//!
//! Closing a pseudo console only asks its programs to end. One that stays (`ping`, for example) keeps the console host
//! alive, the host keeps the output pipe open, and the session never reported its exit. Terminating the job ends them.

use portable_pty::{Child, ChildKiller};
use std::io::Error;
use std::mem::size_of;
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::ptr::null;
use std::sync::Arc;
use windows_sys::Win32::Foundation::{FILETIME, HANDLE, INVALID_HANDLE_VALUE};
use windows_sys::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS,
};
use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, IsProcessInJob, TerminateJobObject,
};
use windows_sys::Win32::System::Threading::{
    GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SET_QUOTA, PROCESS_TERMINATE,
};

#[derive(Debug, Clone)]
struct TerminalJob(Arc<OwnedHandle>);

impl ChildKiller for TerminalJob {
    fn kill(&mut self) -> std::io::Result<()> {
        // SAFETY: the job handle is owned by `self` and open.
        if unsafe { TerminateJobObject(self.handle(), 1) } == 0 {
            return Err(Error::last_os_error());
        }
        Ok(())
    }

    fn clone_killer(&self) -> Box<dyn ChildKiller + Send + Sync> {
        Box::new(self.clone())
    }
}

/// Ends the command and everything it started. Without a job (Windows refused it) only the command itself.
pub(crate) fn tree_killer(child: &(dyn Child + Send + Sync)) -> Box<dyn ChildKiller + Send + Sync> {
    let job = child
        .as_raw_handle()
        .zip(child.process_id())
        .and_then(|(process, pid)| TerminalJob::own(process, pid).ok());
    match job {
        Some(job) => Box::new(job),
        None => child.clone_killer(),
    }
}

impl TerminalJob {
    fn handle(&self) -> HANDLE {
        self.0.as_raw_handle()
    }

    fn own(process: HANDLE, pid: u32) -> std::io::Result<Self> {
        // SAFETY: both pointers may be null (default security, no name); a non-null result is a handle we own.
        let job = unsafe {
            let handle = CreateJobObjectW(null(), null());
            if handle.is_null() {
                return Err(Error::last_os_error());
            }
            Self(Arc::new(OwnedHandle::from_raw_handle(handle)))
        };
        // SAFETY: `process` is the child's handle, which its owner keeps open for this call.
        if unsafe { AssignProcessToJobObject(job.handle(), process) } == 0 {
            return Err(Error::last_os_error());
        }
        if let Some(created) = created_at(process) {
            job.own_earlier_children(pid, created);
        }
        Ok(job)
    }

    /// The command runs before it is in the job, so a child it started that early is outside. Children of a member
    /// are members from their start, so the rounds end as soon as one finds nothing new.
    fn own_earlier_children(&self, root: u32, root_created: u64) {
        let mut members = vec![(root, root_created)];
        loop {
            let mut grew = false;
            for (pid, parent) in process_parents() {
                if members.iter().any(|(member, _)| *member == pid) {
                    continue;
                }
                let Some((_, parent_created)) = members.iter().find(|(member, _)| *member == parent) else {
                    continue;
                };
                let rights = PROCESS_SET_QUOTA | PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION;
                // SAFETY: a non-null result is a handle we own.
                let process = unsafe {
                    let handle = OpenProcess(rights, 0, pid);
                    if handle.is_null() {
                        continue;
                    }
                    OwnedHandle::from_raw_handle(handle)
                };
                // Windows reuses process ids: a program older than the parent it names is a stranger (senpi#2999).
                let Some(created) = created_at(process.as_raw_handle()).filter(|at| at >= parent_created)
                else {
                    continue;
                };
                members.push((pid, created));
                if !self.holds(process.as_raw_handle()) {
                    // SAFETY: both handles are open. A refusal means the program has ended or may not be moved.
                    unsafe { AssignProcessToJobObject(self.handle(), process.as_raw_handle()) };
                    grew = true;
                }
            }
            if !grew {
                return;
            }
        }
    }

    fn holds(&self, process: HANDLE) -> bool {
        let mut result = 0;
        // SAFETY: both handles are open and `result` outlives the call.
        unsafe { IsProcessInJob(process, self.handle(), &mut result) != 0 && result != 0 }
    }
}

fn created_at(process: HANDLE) -> Option<u64> {
    let zero = FILETIME {
        dwLowDateTime: 0,
        dwHighDateTime: 0,
    };
    let (mut created, mut exited, mut kernel, mut user) = (zero, zero, zero, zero);
    // SAFETY: `process` is open and the four structures outlive the call.
    let read = unsafe { GetProcessTimes(process, &mut created, &mut exited, &mut kernel, &mut user) };
    (read != 0).then(|| (u64::from(created.dwHighDateTime) << 32) | u64::from(created.dwLowDateTime))
}

/// `(pid, parent pid)` of every process; empty when Windows gives no list.
fn process_parents() -> Vec<(u32, u32)> {
    let mut found = Vec::new();
    // SAFETY: the snapshot handle is checked and owned; `entry` carries its size, as the calls require.
    unsafe {
        let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snapshot == INVALID_HANDLE_VALUE {
            return found;
        }
        let snapshot = OwnedHandle::from_raw_handle(snapshot);
        let mut entry: PROCESSENTRY32W = std::mem::zeroed();
        entry.dwSize = size_of::<PROCESSENTRY32W>() as u32;
        let mut more = Process32FirstW(snapshot.as_raw_handle(), &mut entry);
        while more != 0 {
            found.push((entry.th32ProcessID, entry.th32ParentProcessID));
            more = Process32NextW(snapshot.as_raw_handle(), &mut entry);
        }
    }
    found
}

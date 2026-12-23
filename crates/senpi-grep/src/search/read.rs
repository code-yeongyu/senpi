use super::sink::search_reader;
use crate::cancel::{CancelToken, Checkpoint};
use crate::walk::Candidate;
use crate::{GrepMatch, GrepOptions, GrepWarning};
use grep_regex::RegexMatcher;
use std::fs::File;
use std::io::{self, Read, Seek, SeekFrom};

const READ_CHUNK: usize = 64 * 1024;

#[derive(Default)]
pub(super) struct FileResult {
    pub(super) rows: Vec<GrepMatch>,
    pub(super) matching: u32,
    pub(super) per_file_limit: bool,
    pub(super) binary: bool,
    pub(super) warning: Option<GrepWarning>,
}

/// Reads the whole file once through a fixed buffer. A NUL anywhere makes the
/// file binary, even past the point a capped search would stop reading.
fn contains_nul(file: &mut File, cancel: &CancelToken) -> io::Result<bool> {
    let mut buffer = vec![0_u8; READ_CHUNK];
    loop {
        cancel.check(Checkpoint::Read)?;
        let n = file.read(&mut buffer)?;
        if n == 0 {
            return Ok(false);
        }
        if memchr::memchr(0, &buffer[..n]).is_some() {
            return Ok(true);
        }
    }
}

fn search_file(
    candidate: &Candidate,
    options: &GrepOptions,
    regex: &RegexMatcher,
    cancel: &CancelToken,
    identities: &[String],
) -> io::Result<FileResult> {
    cancel.check(Checkpoint::BeforeRead)?;
    let mut file = File::open(&candidate.path)?;
    let metadata = file.metadata()?;
    for path in identities {
        match same_identity(&file, &metadata, path) {
            Ok(true) => {
                return Err(io::Error::new(
                    io::ErrorKind::PermissionDenied,
                    format!("IDENTITY_FILE_REFUSED {path}"),
                ))
            }
            Ok(false) => {}
            Err(e) if e.kind() == io::ErrorKind::NotFound || e.kind() == io::ErrorKind::NotADirectory => {}
            Err(e) => return Err(e),
        }
    }
    if !metadata.is_file() {
        return Err(io::Error::other("candidate is no longer a regular file"));
    }
    // A late NUL must discard earlier matches in every output mode.
    if contains_nul(&mut file, cancel)? {
        return Ok(FileResult {
            binary: true,
            ..FileResult::default()
        });
    }
    cancel.check(Checkpoint::Read)?;
    file.seek(SeekFrom::Start(0))?;
    search_reader(candidate, options, regex, cancel, file)
}

pub(super) fn search_one(
    candidate: &Candidate,
    options: &GrepOptions,
    regex: &RegexMatcher,
    cancel: &CancelToken,
    identities: &[String],
) -> io::Result<FileResult> {
    match search_file(candidate, options, regex, cancel, identities) {
        Ok(result) => Ok(result),
        Err(error) if cancel.is_aborted() || cancel.timed_out() => Err(error),
        Err(error) if error.kind() == io::ErrorKind::PermissionDenied => Err(error),
        Err(error) => Ok(FileResult {
            warning: Some(GrepWarning {
                path: Some(candidate.display.clone()),
                code: "IO_ERROR".into(),
                message: error.to_string(),
            }),
            ..FileResult::default()
        }),
    }
}

#[cfg(unix)]
fn same_identity(_: &File, info: &std::fs::Metadata, path: &str) -> io::Result<bool> {
    use std::os::unix::fs::MetadataExt;
    let protected = std::fs::metadata(path)?;
    Ok((protected.dev(), protected.ino()) == (info.dev(), info.ino()))
}

#[cfg(windows)]
fn same_identity(file: &File, _: &std::fs::Metadata, path: &str) -> io::Result<bool> {
    use std::os::windows::fs::OpenOptionsExt;
    let protected = File::options().access_mode(0).open(path)?;
    Ok(same_file::Handle::from_file(protected)? == same_file::Handle::from_file(file.try_clone()?)?)
}

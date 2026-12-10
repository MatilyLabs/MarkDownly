use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::{self, Write},
    path::{Path, PathBuf},
};

const UTF8_BOM: &[u8] = &[0xEF, 0xBB, 0xBF];

#[tauri::command]
pub(crate) async fn document_identity(path: PathBuf) -> Result<PathBuf, String> {
    tauri::async_runtime::spawn_blocking(move || path.canonicalize().unwrap_or(path))
        .await
        .map_err(|error| error.to_string())
}

pub(crate) fn is_markdown_path(path: &Path) -> bool {
    path.extension()
        .and_then(|extension| extension.to_str())
        .is_some_and(|extension| {
            ["md", "markdown", "mdown", "mkd"]
                .iter()
                .any(|known| extension.eq_ignore_ascii_case(known))
        })
}

#[tauri::command]
pub(crate) fn resolve_markdown_link(
    document: PathBuf,
    relative: String,
) -> Result<PathBuf, String> {
    let relative = percent_encoding::percent_decode_str(&relative)
        .decode_utf8()
        .map_err(|_| "Invalid encoding in the Markdown link.")?;
    let path = Path::new(relative.as_ref());
    if relative.starts_with('/')
        || relative.contains(['\\', ':'])
        || relative.chars().any(char::is_control)
        || !is_markdown_path(path)
    {
        return Err("Only relative Markdown file links can open in MarkDownly.".into());
    }
    let folder = document
        .parent()
        .filter(|_| document.is_absolute())
        .ok_or("Save the current document to open relative links.")?;
    Ok(folder.join(path))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Document {
    text: String,
    line_ending: &'static str,
    line_endings: Option<String>,
    bom: bool,
    version: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Destination {
    version: Option<String>,
    same_file: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SaveRequest {
    path: PathBuf,
    text: String,
    line_ending: String,
    line_endings: Option<String>,
    bom: bool,
    previous_path: Option<PathBuf>,
    expected_version: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(
    tag = "status",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub(crate) enum SaveOutcome {
    Saved {
        version: String,
    },
    Conflict {
        version: Option<String>,
        disk_text: Option<String>,
    },
}

#[tauri::command]
pub(crate) async fn open_document(path: String) -> Result<Document, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let bytes = fs::read(&path).map_err(|error| format!("Could not open {path}: {error}"))?;
        decode(bytes).map_err(|error| format!("Could not open {path}: {error}"))
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub(crate) async fn inspect_destination(
    path: PathBuf,
    current_path: Option<PathBuf>,
) -> Result<Destination, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let canonical = path.canonicalize().ok();
        let same_file = current_path.is_some_and(|current| {
            current == path || canonical.is_some() && canonical == current.canonicalize().ok()
        });
        let bytes = read_current(&path)
            .map_err(|error| format!("Could not check {}: {error}", path.display()))?;
        Ok(Destination {
            version: bytes.as_deref().map(file_version),
            same_file,
        })
    })
    .await
    .map_err(|error| error.to_string())?
}

fn file_version(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn decode(bytes: Vec<u8>) -> Result<Document, &'static str> {
    let version = file_version(&bytes);
    let mut text = String::from_utf8(bytes).map_err(|_| "the file is not valid UTF-8")?;
    let bom = text.starts_with('\u{feff}');
    if bom {
        text.drain(..UTF8_BOM.len());
    }

    let original = text.as_bytes();
    let crlf = original.windows(2).filter(|pair| *pair == b"\r\n").count();
    let lf = original.iter().filter(|byte| **byte == b'\n').count() - crlf;
    let cr = original.iter().filter(|byte| **byte == b'\r').count() - crlf;
    let line_ending = if crlf > 0 && crlf >= lf && crlf >= cr {
        "CRLF"
    } else if cr > lf {
        "CR"
    } else {
        "LF"
    };
    let line_endings = ([crlf, lf, cr]
        .into_iter()
        .filter(|count| *count > 0)
        .count()
        > 1)
    .then(|| {
        let mut endings = String::with_capacity(crlf + lf + cr);
        let mut bytes = original.iter().copied().peekable();
        while let Some(byte) = bytes.next() {
            match byte {
                b'\r' if bytes.next_if_eq(&b'\n').is_some() => endings.push('w'),
                b'\r' => endings.push('c'),
                b'\n' => endings.push('l'),
                _ => {}
            }
        }
        endings
    });
    if crlf + cr > 0 {
        text = text.replace("\r\n", "\n").replace('\r', "\n");
    }

    Ok(Document {
        text,
        line_ending,
        line_endings,
        bom,
        version,
    })
}

fn encode(request: &SaveRequest) -> io::Result<Vec<u8>> {
    let endings = match request.line_ending.as_str() {
        "LF" => b'l',
        "CRLF" => b'w',
        "CR" => b'c',
        _ => {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "Unknown line ending",
            ))
        }
    };
    let mut bytes = Vec::with_capacity(request.text.len() + UTF8_BOM.len());
    if request.bom {
        bytes.extend_from_slice(UTF8_BOM);
    }
    if request.line_endings.is_none() && endings == b'l' {
        bytes.extend_from_slice(request.text.as_bytes());
        return Ok(bytes);
    }
    let mut map = request.line_endings.as_deref().map(str::bytes);
    for part in request.text.split_inclusive('\n') {
        if let Some(line) = part.strip_suffix('\n') {
            bytes.extend_from_slice(line.as_bytes());
            let marker = match map.as_mut() {
                Some(map) => map.next(),
                None => Some(endings),
            };
            match marker {
                Some(b'l') => bytes.push(b'\n'),
                Some(b'w') => bytes.extend_from_slice(b"\r\n"),
                Some(b'c') => bytes.push(b'\r'),
                _ => {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidInput,
                        "Invalid line ending map",
                    ))
                }
            }
        } else {
            bytes.extend_from_slice(part.as_bytes());
        }
    }
    if map.as_mut().is_some_and(|map| map.next().is_some()) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "Invalid line ending map",
        ));
    }
    Ok(bytes)
}

fn read_current(path: &Path) -> io::Result<Option<Vec<u8>>> {
    match fs::read(path) {
        Ok(bytes) => Ok(Some(bytes)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

fn conflict(bytes: Option<Vec<u8>>, version: Option<String>) -> SaveOutcome {
    let disk_text = bytes.and_then(|bytes| String::from_utf8(bytes).ok());
    SaveOutcome::Conflict { version, disk_text }
}

#[tauri::command]
pub(crate) async fn save_document(request: SaveRequest) -> Result<SaveOutcome, String> {
    tauri::async_runtime::spawn_blocking(move || {
        save_checked(&request)
            .map_err(|error| format!("Could not save {}: {error}", request.path.display()))
    })
    .await
    .map_err(|error| error.to_string())?
}

fn save_checked(request: &SaveRequest) -> io::Result<SaveOutcome> {
    let original = read_current(&request.path)?;
    let expected = request.expected_version.as_deref();
    let current_version = original.as_deref().map(file_version);
    if current_version.as_deref() != expected {
        return Ok(conflict(original, current_version));
    }

    let bytes = encode(request)?;
    let version = file_version(&bytes);
    if let Some(previous) = &request.previous_path {
        crate::images::carry_attachments(&request.text, previous, &request.path)?;
    }
    if original.as_deref() == Some(bytes.as_slice()) {
        return Ok(SaveOutcome::Saved { version });
    }

    let actual_path = match request.path.canonicalize() {
        Ok(path) => path,
        Err(error) if error.kind() == io::ErrorKind::NotFound => request.path.clone(),
        Err(error) => return Err(error),
    };
    let parent = actual_path
        .parent()
        .filter(|path| !path.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    let mut pending = tempfile::NamedTempFile::new_in(parent)?;
    pending.write_all(&bytes)?;
    if let Ok(metadata) = fs::metadata(&actual_path) {
        pending.as_file().set_permissions(metadata.permissions())?;
    }
    pending.as_file().sync_all()?;

    // Recheck after preparing the temporary file, immediately before replacement.
    let latest = read_current(&actual_path)?;
    let latest_version = latest.as_deref().map(file_version);
    if latest_version.as_deref() != expected {
        return Ok(conflict(latest, latest_version));
    }
    if expected.is_none() {
        if let Err(error) = pending.persist_noclobber(&actual_path) {
            if error.error.kind() == io::ErrorKind::AlreadyExists {
                let latest = read_current(&actual_path)?;
                let version = latest.as_deref().map(file_version);
                return Ok(conflict(latest, version));
            }
            return Err(error.error);
        }
    } else {
        pending.persist(actual_path)?;
    }
    Ok(SaveOutcome::Saved { version })
}

#[cfg(test)]
mod tests {
    #[test]
    fn localized_markdown_links_resolve_from_the_document_directory() {
        let root = tempfile::tempdir().unwrap();
        let document = root.path().join("notes").join("index.md");
        let relative = "../Setup%20%E6%97%A5.MD".to_string();
        assert_eq!(
            super::resolve_markdown_link(document.clone(), relative).unwrap(),
            root.path().join("notes").join("../Setup 日.MD")
        );
        for target in [
            "%2fshare.md",
            "C%3Afile.md",
            "%5c%5cserver.md",
            "photo.png",
            "%00x.md",
        ] {
            assert!(super::resolve_markdown_link(document.clone(), target.into()).is_err());
        }
    }

    use super::*;

    fn request(path: PathBuf, document: Document) -> SaveRequest {
        SaveRequest {
            path,
            text: document.text,
            line_ending: document.line_ending.into(),
            line_endings: document.line_endings,
            bom: document.bom,
            previous_path: None,
            expected_version: Some(document.version),
        }
    }

    #[test]
    fn unchanged_markdown_round_trips_byte_for_byte() {
        let folder = tempfile::tempdir().unwrap();
        for (index, raw) in [
            &b"\xef\xbb\xbf# Caf\xc3\xa9\r\n\r\n- \r\n- x  \r\n\r\n"[..],
            &b"# Heading\r\n\n- \r- x  \n\r\n"[..],
            &b"# Heading\r\r- last line"[..],
            &b"# Heading\n\n- \n- last line  "[..],
            &b""[..],
        ]
        .into_iter()
        .enumerate()
        {
            let path = folder.path().join(format!("{index}.md"));
            fs::write(&path, raw).unwrap();
            let mut original = request(path.clone(), decode(raw.to_vec()).unwrap());
            assert_eq!(encode(&original).unwrap(), raw);
            assert!(matches!(
                save_checked(&original).unwrap(),
                SaveOutcome::Saved { .. }
            ));
            assert_eq!(fs::read(&path).unwrap(), raw);
            original.path = folder.path().join(format!("copy-{index}.md"));
            original.expected_version = None;
            save_checked(&original).unwrap();
            assert_eq!(fs::read(original.path).unwrap(), raw);
        }
    }

    #[test]
    fn protects_external_changes_and_rechecks_explicit_overwrite() {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("notes.md");
        fs::write(&path, "original\n").unwrap();
        let mut save = request(path.clone(), decode(fs::read(&path).unwrap()).unwrap());
        save.text = "my draft\n".into();
        fs::write(&path, "external\n").unwrap();
        let SaveOutcome::Conflict { version, disk_text } = save_checked(&save).unwrap() else {
            panic!("expected a conflict");
        };
        assert_eq!(disk_text.as_deref(), Some("external\n"));
        assert_eq!(fs::read_to_string(&path).unwrap(), "external\n");
        save.expected_version = version;
        fs::write(&path, "another update\n").unwrap();
        let SaveOutcome::Conflict { version, .. } = save_checked(&save).unwrap() else {
            panic!("expected a second conflict");
        };
        save.expected_version = version;
        assert!(matches!(
            save_checked(&save).unwrap(),
            SaveOutcome::Saved { .. }
        ));
        assert_eq!(fs::read_to_string(&path).unwrap(), "my draft\n");
        fs::remove_file(&path).unwrap();
        assert!(matches!(
            save_checked(&save).unwrap(),
            SaveOutcome::Conflict { version: None, .. }
        ));
    }

    #[test]
    fn refuses_to_clobber_an_unexpected_save_as_destination() {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("existing.md");
        let mut save = request(path.clone(), decode(b"draft".to_vec()).unwrap());
        save.expected_version = None;
        fs::write(&path, "existing").unwrap();
        assert!(matches!(
            save_checked(&save).unwrap(),
            SaveOutcome::Conflict { .. }
        ));
        assert_eq!(fs::read_to_string(&path).unwrap(), "existing");
    }
}

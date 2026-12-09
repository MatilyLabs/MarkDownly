use serde::Serialize;
use std::{
    fs,
    io::{self, Write},
    path::Path,
};

const UTF8_BOM: &[u8] = &[0xEF, 0xBB, 0xBF];

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Document {
    text: String,
    line_ending: &'static str,
    bom: bool,
}

#[tauri::command]
pub(crate) async fn open_document(path: String) -> Result<Document, String> {
    let bytes = fs::read(&path).map_err(|error| format!("Could not open {path}: {error}"))?;
    decode(bytes).map_err(|error| format!("Could not open {path}: {error}"))
}

fn decode(bytes: Vec<u8>) -> Result<Document, &'static str> {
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

    if crlf + cr > 0 {
        text = text.replace("\r\n", "\n").replace('\r', "\n");
    }

    Ok(Document {
        text,
        line_ending,
        bom,
    })
}

#[tauri::command]
pub(crate) async fn save_document(
    path: String,
    text: String,
    line_ending: String,
    bom: bool,
    previous_path: Option<String>,
) -> Result<(), String> {
    let newline = match line_ending.as_str() {
        "LF" => "\n",
        "CRLF" => "\r\n",
        "CR" => "\r",
        _ => return Err("Unknown line ending".into()),
    };
    if let Some(original) = previous_path {
        crate::images::carry_attachments(&text, Path::new(&original), Path::new(&path))
            .map_err(|error| format!("Could not carry the image attachments to {path}: {error}"))?;
    }
    write_atomic(Path::new(&path), &text, newline, bom)
        .map_err(|error| format!("Could not save {path}: {error}"))
}

fn write_atomic(path: &Path, text: &str, newline: &str, bom: bool) -> io::Result<()> {
    let actual_path = match fs::canonicalize(path) {
        Ok(actual_path) => actual_path,
        Err(error) if error.kind() == io::ErrorKind::NotFound => path.to_path_buf(),
        Err(error) => return Err(error),
    };
    let parent = actual_path
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    let mut pending = tempfile::NamedTempFile::new_in(parent)?;
    if bom {
        pending.write_all(UTF8_BOM)?;
    }
    if newline == "\n" {
        pending.write_all(text.as_bytes())?;
    } else {
        pending.write_all(text.replace('\n', newline).as_bytes())?;
    }
    if let Ok(metadata) = fs::metadata(&actual_path) {
        pending.as_file().set_permissions(metadata.permissions())?;
    }
    pending.as_file().sync_all()?;
    pending.persist(actual_path)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trip_unicode_bom_crlf_and_file_replacement() {
        let folder = tempfile::tempdir().unwrap();
        let file = folder.path().join("notes.md");
        fs::write(&file, b"old text").unwrap();
        write_atomic(&file, "# Caf\u{00e9}\n\nSecond line\n", "\r\n", true).unwrap();
        let bytes = fs::read(file).unwrap();
        assert_eq!(bytes, b"\xef\xbb\xbf# Caf\xc3\xa9\r\n\r\nSecond line\r\n");
        let document = decode(bytes).unwrap();
        assert_eq!(document.text, "# Caf\u{00e9}\n\nSecond line\n");
        assert_eq!(document.line_ending, "CRLF");
        assert!(document.bom);
    }
}

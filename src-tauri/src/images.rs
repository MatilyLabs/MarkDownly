use percent_encoding::percent_decode_str;
use quick_xml::{events::Event as XmlEvent, Reader};
use std::{
    collections::{hash_map::DefaultHasher, HashMap, VecDeque},
    fs::{self, File},
    hash::{Hash, Hasher},
    io::{self, Read, Write},
    path::{Component, Path, PathBuf},
    sync::{Arc, Mutex},
};
use tauri::{
    http,
    ipc::{InvokeBody, Request},
};

const MAX_IMAGE_BYTES: u64 = 24 * 1024 * 1024;
const MAX_PREVIEWS: usize = 512;
pub(crate) const PREVIEW_ORIGIN: &str = if cfg!(any(windows, target_os = "android")) {
    "http://md-image.localhost/"
} else {
    "md-image://localhost/"
};

#[derive(Clone, Default)]
pub(crate) struct PreviewImages(Arc<Mutex<PreviewEntries>>);

#[derive(Default)]
struct PreviewEntries {
    paths: HashMap<String, PathBuf>,
    oldest: VecDeque<String>,
}

pub(crate) fn local_path(url: &str, directory: &Path) -> Result<PathBuf, &'static str> {
    let decoded = percent_decode_str(url.split(['?', '#']).next().unwrap_or_default())
        .decode_utf8()
        .map_err(|_| "Image path contains invalid UTF-8")?;
    let relative = Path::new(decoded.as_ref());
    if relative.as_os_str().is_empty()
        || decoded.contains(':')
        || relative
            .components()
            .any(|part| matches!(part, Component::Prefix(_) | Component::RootDir))
    {
        return Err("Preview supports relative local image paths");
    }
    let path = directory
        .join(relative)
        .canonicalize()
        .map_err(|_| "Local image could not be found")?;
    if !path.starts_with(directory) {
        return Err("Image is outside the document folder");
    }
    Ok(path)
}

impl PreviewImages {
    pub(crate) fn url(&self, url: &str, directory: Option<&Path>) -> Result<String, &'static str> {
        let url = url.trim();
        if let Some(remote) = internet_image(url) {
            return Ok(remote);
        }
        let path = local_path(
            url,
            directory.ok_or("Save the document to preview this local image")?,
        )?;
        let metadata = path
            .metadata()
            .map_err(|_| "Local image could not be opened")?;
        if !metadata.is_file() || metadata.len() > MAX_IMAGE_BYTES {
            return Err("Image must be a file no larger than 24 MiB");
        }
        let mut hasher = DefaultHasher::new();
        (path.as_path(), metadata.len(), metadata.modified().ok()).hash(&mut hasher);
        let id = format!("{:016x}", hasher.finish());
        let mut entries = self.0.lock().map_err(|_| "Image preview unavailable")?;
        if !entries.paths.contains_key(&id) {
            let mut header = Vec::new();
            File::open(&path)
                .map_err(|_| "Local image could not be opened")?
                .take(64 * 1024)
                .read_to_end(&mut header)
                .map_err(|_| "Local image could not be read")?;
            if image_format(&header).is_none() {
                return Err("Preview supports PNG, JPEG, GIF, WebP, and SVG images");
            }
            if entries.oldest.len() == MAX_PREVIEWS {
                if let Some(old) = entries.oldest.pop_front() {
                    entries.paths.remove(&old);
                }
            }
            entries.oldest.push_back(id.clone());
            entries.paths.insert(id.clone(), path);
        }
        Ok(format!("{PREVIEW_ORIGIN}{id}"))
    }

    pub(crate) fn response(&self, id: &str) -> http::Response<Vec<u8>> {
        let path = self
            .0
            .lock()
            .ok()
            .and_then(|entries| entries.paths.get(id).cloned());
        let image = path.and_then(|path| {
            if path.canonicalize().ok()? != path {
                return None;
            }
            read_image(File::open(path).ok()?).ok()
        });
        let builder = http::Response::builder()
            .header("X-Content-Type-Options", "nosniff")
            .header(
                "Content-Security-Policy",
                "default-src 'none'; style-src 'unsafe-inline'; sandbox",
            );
        match image {
            Some((bytes, (mime, _))) => builder
                .header("Content-Type", mime)
                .header("Cache-Control", "private, max-age=86400, immutable")
                .body(bytes)
                .unwrap(),
            None => builder
                .status(http::StatusCode::NOT_FOUND)
                .body(Vec::new())
                .unwrap(),
        }
    }
}

fn internet_image(url: &str) -> Option<String> {
    let (scheme, _) = url.split_once("://")?;
    if !scheme.eq_ignore_ascii_case("https")
        || url.contains('\\')
        || url.chars().any(char::is_control)
    {
        return None;
    }
    let parsed = tauri::Url::parse(url).ok()?;
    if !parsed.username().is_empty() || parsed.password().is_some() || parsed.host_str().is_none() {
        return None;
    }
    Some(parsed.into())
}

fn image_format(bytes: &[u8]) -> Option<(&'static str, &'static str)> {
    match bytes {
        [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, ..] => Some(("image/png", "png")),
        [0xFF, 0xD8, 0xFF, ..] => Some(("image/jpeg", "jpg")),
        [b'G', b'I', b'F', b'8', b'7' | b'9', b'a', ..] => Some(("image/gif", "gif")),
        [b'R', b'I', b'F', b'F', _, _, _, _, b'W', b'E', b'B', b'P', ..] => {
            Some(("image/webp", "webp"))
        }
        _ if is_svg(bytes) => Some(("image/svg+xml", "svg")),
        _ => None,
    }
}

fn is_svg(bytes: &[u8]) -> bool {
    let mut xml = Reader::from_reader(bytes);
    xml.config_mut().trim_text(true);
    loop {
        match xml.read_event() {
            Ok(XmlEvent::Start(tag) | XmlEvent::Empty(tag)) => {
                return tag.local_name().as_ref() == "svg"
            }
            Ok(XmlEvent::Decl(_) | XmlEvent::Comment(_) | XmlEvent::DocType(_)) => {}
            Ok(XmlEvent::Text(text)) if text.is_empty() => {}
            _ => return false,
        }
    }
}

fn read_image(file: File) -> io::Result<(Vec<u8>, (&'static str, &'static str))> {
    let metadata = file.metadata()?;
    if !metadata.is_file() || metadata.len() > MAX_IMAGE_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "Select an image no larger than 24 MiB",
        ));
    }
    let mut bytes = Vec::with_capacity(metadata.len() as usize);
    file.take(MAX_IMAGE_BYTES + 1).read_to_end(&mut bytes)?;
    let format = validate_image(&bytes)?;
    Ok((bytes, format))
}

fn validate_image(bytes: &[u8]) -> io::Result<(&'static str, &'static str)> {
    if bytes.len() as u64 > MAX_IMAGE_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "Select an image no larger than 24 MiB",
        ));
    }
    image_format(bytes).ok_or_else(|| {
        io::Error::new(
            io::ErrorKind::InvalidData,
            "Choose a PNG, JPEG, GIF, WebP, or SVG image",
        )
    })
}

fn document_dir(path: &Path) -> io::Result<PathBuf> {
    path.parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."))
        .canonicalize()
}

fn assets_dir(folder: &Path) -> io::Result<PathBuf> {
    let path = folder.join("assets");
    match fs::create_dir(&path) {
        Ok(()) => {}
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
        Err(error) => return Err(error),
    }
    let actual = path.canonicalize()?;
    if actual.parent() != Some(folder)
        || !actual
            .file_name()
            .is_some_and(|name| name.to_string_lossy().eq_ignore_ascii_case("assets"))
        || !actual.is_dir()
    {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "The assets folder must be a local folder beside the document",
        ));
    }
    Ok(actual)
}

fn store(document: &str, name: &str, bytes: &[u8]) -> io::Result<String> {
    let (_, extension) = validate_image(bytes)?;
    let directory = assets_dir(&document_dir(Path::new(document))?)?;
    let stem = Path::new(name)
        .file_stem()
        .and_then(|value| value.to_str())
        .unwrap_or("image");
    let safe: String = stem
        .chars()
        .take(72)
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect();
    let safe = safe.trim_matches('-');
    let safe = if safe.is_empty() { "image" } else { safe };
    let mut file = tempfile::NamedTempFile::new_in(&directory)?;
    file.write_all(bytes)?;
    for suffix in 0.. {
        let name = if suffix == 0 {
            format!("image-{safe}.{extension}")
        } else {
            format!("image-{safe}-{suffix}.{extension}")
        };
        match file.persist_noclobber(directory.join(&name)) {
            Ok(_) => return Ok(format!("assets/{name}")),
            Err(error) if error.error.kind() == io::ErrorKind::AlreadyExists => file = error.file,
            Err(error) => return Err(error.error),
        }
    }
    unreachable!()
}

#[tauri::command]
pub(crate) async fn attach_image_file(document: String, source: String) -> Result<String, String> {
    let path = Path::new(&source);
    let (bytes, _) = read_image(File::open(path).map_err(|error| error.to_string())?)
        .map_err(|error| error.to_string())?;
    let name = path
        .file_name()
        .and_then(|value| value.to_str())
        .unwrap_or("image");
    store(&document, name, &bytes).map_err(|error| error.to_string())
}

#[tauri::command]
pub(crate) fn attach_image_paste(request: Request<'_>) -> Result<String, String> {
    let document = request
        .headers()
        .get("md-document")
        .and_then(|header| header.to_str().ok())
        .and_then(|value| percent_decode_str(value).decode_utf8().ok())
        .ok_or("Save the document before attaching an image")?;
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err("Expected image bytes from the clipboard".into());
    };
    store(&document, "clipboard", bytes).map_err(|error| error.to_string())
}

pub(crate) fn carry_attachments(text: &str, original: &Path, target: &Path) -> io::Result<()> {
    use pulldown_cmark::{Event, Options, Parser, Tag};
    let original = document_dir(original)?;
    let target = document_dir(target)?;
    if original == target {
        return Ok(());
    }
    let mut copied = std::collections::HashSet::new();
    for event in Parser::new_ext(text, Options::ENABLE_TABLES | Options::ENABLE_FOOTNOTES) {
        let Event::Start(Tag::Image { dest_url, .. }) = event else {
            continue;
        };
        let Some(name) = dest_url.strip_prefix("assets/image-") else {
            continue;
        };
        if !name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '.')
            || !copied.insert(dest_url.to_string())
        {
            continue;
        }
        let source = local_path(&dest_url, &original).map_err(io::Error::other)?;
        let (bytes, _) = read_image(File::open(source)?)?;
        let directory = assets_dir(&target)?;
        let destination = directory.join(format!("image-{name}"));
        let mut pending = tempfile::NamedTempFile::new_in(directory)?;
        pending.write_all(&bytes)?;
        if let Err(error) = pending.persist_noclobber(&destination) {
            if error.error.kind() != io::ErrorKind::AlreadyExists {
                return Err(error.error);
            }
            if destination.canonicalize()? != destination
                || read_image(File::open(destination)?)?.0 != bytes
            {
                return Err(io::Error::new(
                    io::ErrorKind::AlreadyExists,
                    format!("The destination has a different attachment named image-{name}"),
                ));
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn attachments_are_unique_portable_and_previewable() {
        let a = tempfile::tempdir().unwrap();
        let b = tempfile::tempdir().unwrap();
        let doc = a.path().join("note.md");
        let bytes = b"\x89PNG\r\n\x1a\n\0\0\0\0";
        let doc_str = doc.to_str().unwrap();
        let first = store(doc_str, "My image.png", bytes).unwrap();
        let second = store(doc_str, "My image.png", bytes).unwrap();
        assert_ne!(first, second);
        let text = format!("![test]({first})");
        let copy = b.path().join("copy.md");
        carry_attachments(&text, &doc, &copy).unwrap();
        carry_attachments(&text, &doc, &copy).unwrap();
        assert_eq!(fs::read(b.path().join(&first)).unwrap(), bytes);
        let preview = PreviewImages::default();
        let root = b.path().canonicalize().unwrap();
        let url = preview.url(&first, Some(&root)).unwrap();
        assert_eq!(
            preview.response(url.rsplit('/').next().unwrap()).body(),
            bytes
        );
        assert!(store(doc_str, "fake.png", b"<html/>").is_err());
        assert!(preview
            .url("http://example.test/a.png", Some(&root))
            .is_err());
        assert_eq!(
            preview.url("https://example.test/a.svg", None).unwrap(),
            "https://example.test/a.svg"
        );
    }
}

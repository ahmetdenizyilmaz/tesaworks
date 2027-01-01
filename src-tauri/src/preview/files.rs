//! What can be previewed, and which files a preview may read.
use std::collections::BTreeMap;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Component, Path, PathBuf};
use std::time::SystemTime;
use serde::Serialize;
use sha2::{Digest, Sha256};

/// A reply without a byte range is read whole.
const MAX_WHOLE: u64 = 256 * 1024 * 1024;
/// Part of a video sent at once; the player asks for the next one by itself.
const CHUNK: u64 = 2 * 1024 * 1024;
const MAX_TEXT: u64 = 20 * 1024 * 1024;
const MAX_WATCHED: usize = 400;
/// Our own pages, under a name no file can have: names that start with a dot are refused.
pub const VIEWER: &str = "/.tesaworks/view/";
pub const ABOUT: &str = "/.tesaworks/about/";

#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind { Html, Image, Video, Audio, Pdf, Text }

fn extension(path: &Path) -> String {
    path.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase()
}

/// `None`: not something a browser shows. Chrome has no AVI, WMV, HEIC, TIFF or PSD either.
pub fn kind(path: &Path) -> Option<Kind> {
    if path.file_name()?.to_str()?.starts_with('.') { return None; }
    by_name(path).or_else(|| is_text(path).then_some(Kind::Text))
}

/// Without opening the file: a folder can hold thousands.
fn by_name(path: &Path) -> Option<Kind> {
    Some(match extension(path).as_str() {
        "html" | "htm" | "xhtml" => Kind::Html,
        "png" | "jpg" | "jpeg" | "jfif" | "gif" | "webp" | "avif" | "bmp" | "ico" | "svg" | "apng" => Kind::Image,
        "mp4" | "m4v" | "webm" | "mov" | "mkv" | "ogv" => Kind::Video,
        "mp3" | "wav" | "ogg" | "oga" | "opus" | "flac" | "m4a" | "aac" | "weba" => Kind::Audio,
        "pdf" => Kind::Pdf,
        _ => return None,
    })
}

/// By content, so that any source file, log or Dockerfile works.
fn is_text(path: &Path) -> bool {
    let mut start = Vec::new();
    let Ok(file) = std::fs::File::open(path) else { return false };
    if file.metadata().map_or(true, |m| !m.is_file() || m.len() > MAX_TEXT) || file.take(8192).read_to_end(&mut start).is_err() { return false; }
    !start.contains(&0) && match std::str::from_utf8(&start) {
        Ok(_) => true,
        // Cut inside a letter, or an older encoding with few unusual bytes.
        Err(e) => e.valid_up_to() + 4 > start.len() || start.iter().filter(|b| **b < 9).count() == 0,
    }
}

/// Files whose usual program only shows them. Anything that could run is not here.
pub fn opens_safely(path: &Path) -> bool {
    matches!(kind(path), Some(Kind::Html | Kind::Image | Kind::Video | Kind::Audio | Kind::Pdf))
        || ["txt", "md", "log", "csv", "json", "avi", "wmv", "mpg", "mpeg", "heic", "heif", "tif", "tiff", "psd", "docx", "xlsx", "pptx", "odt", "ods", "rtf"]
            .contains(&extension(path).as_str())
}

pub fn mime(path: &Path) -> &'static str {
    match extension(path).as_str() {
        "html" | "htm" => "text/html; charset=utf-8", "xhtml" => "application/xhtml+xml",
        "js" | "mjs" | "cjs" => "text/javascript; charset=utf-8", "css" => "text/css; charset=utf-8",
        "json" | "map" | "webmanifest" => "application/json; charset=utf-8", "xml" => "application/xml; charset=utf-8",
        "vtt" => "text/vtt; charset=utf-8", "wasm" => "application/wasm", "pdf" => "application/pdf",
        "png" | "apng" => "image/png", "jpg" | "jpeg" | "jfif" => "image/jpeg", "gif" => "image/gif", "webp" => "image/webp",
        "avif" => "image/avif", "bmp" => "image/bmp", "ico" => "image/x-icon", "svg" => "image/svg+xml",
        "mp4" | "m4v" | "mov" => "video/mp4", "webm" | "mkv" => "video/webm", "ogv" => "video/ogg",
        "mp3" => "audio/mpeg", "wav" => "audio/wav", "ogg" | "oga" | "opus" => "audio/ogg", "flac" => "audio/flac",
        "m4a" => "audio/mp4", "aac" => "audio/aac", "weba" => "audio/webm",
        "woff" => "font/woff", "woff2" => "font/woff2", "ttf" => "font/ttf", "otf" => "font/otf",
        "glb" => "model/gltf-binary", "gltf" => "model/gltf+json",
        _ => "text/plain; charset=utf-8",
    }
}

type Stamp = (Option<SystemTime>, u64);
fn stamp(path: &Path) -> Option<Stamp> {
    std::fs::metadata(path).ok().map(|m| (m.modified().ok(), m.len()))
}

/// The file being shown and the folder its page may read from.
pub struct Local {
    pub file: PathBuf,
    pub root: PathBuf,
    /// A web origin of its own for each folder, so previews cannot read each other's storage.
    pub host: String,
    pub kind: Kind,
    /// The folder is Downloads, the home folder or the like: a page there gets
    /// the files beside it, and not everything below.
    pub shallow: bool,
    /// Requests for files that are not in the folder.
    pub missing: usize,
    seen: BTreeMap<PathBuf, Option<Stamp>>,
    last: BTreeMap<PathBuf, Option<Stamp>>,
}

impl Local {
    pub fn open(file: &Path, whole_project: bool) -> Result<Self, String> {
        let file = plain(file.canonicalize().map_err(|_| format!("{} was not found", file.display()))?);
        if !file.is_file() { return Err(format!("{} is a folder", file.display())); }
        let kind = kind(&file).ok_or_else(|| format!("{} files cannot be previewed", match extension(&file) { e if e.is_empty() => "Such".into(), e => e.to_uppercase() }))?;
        let folder = file.parent().ok_or("The file has no folder")?.to_path_buf();
        let root = if whole_project { project(&file).unwrap_or(folder) } else { folder };
        let shallow = broad(&root) && !(whole_project && may_allow(&root));
        let host = format!("p{}.localhost", &format!("{:x}", Sha256::digest(root.to_string_lossy().to_lowercase().as_bytes()))[..24]);
        Ok(Self { file, root, host, kind, shallow, missing: 0, seen: BTreeMap::new(), last: BTreeMap::new() })
    }

    /// Where the panel goes: pages and PDFs as they are, the rest in our viewer.
    pub fn address(&self) -> tauri::Url {
        let mut url: tauri::Url = format!("http://preview.{}/", self.host).parse().unwrap();
        let name = self.file.strip_prefix(&self.root).unwrap_or(&self.file).to_string_lossy().replace('\\', "/");
        let path = if matches!(self.kind, Kind::Html | Kind::Pdf) { format!("/{name}") } else { format!("{VIEWER}{name}") };
        // `%` in a file name is not an escape.
        url.set_path(&path.replace('%', "%25"));
        url
    }

    /// A folder that would give the page what it asked for in vain.
    pub fn more(&self) -> Option<PathBuf> {
        if self.missing == 0 { return None; }
        if self.shallow { return Some(self.root.clone()).filter(|root| may_allow(root)); }
        project(&self.file).filter(|p| *p != self.root && self.root.starts_with(p))
    }

    /// Next to the page, or in the folder that a browser saves with it, such as
    /// "Report_files" for "Report.html".
    fn beside(&self, file: &Path) -> bool {
        let Ok(rest) = file.strip_prefix(&self.root) else { return false };
        if rest.components().count() < 2 { return true; }
        let folder = rest.iter().next().unwrap_or_default().to_string_lossy();
        self.file.file_stem().and_then(|page| page.to_str()).and_then(|page| folder.strip_prefix(page))
            .is_some_and(|suffix| suffix.len() > 1 && suffix.starts_with(['_', '-']))
    }

    pub fn owns(&self, url: &tauri::Url) -> bool {
        url.scheme() == "http" && url.port().is_none() && url.host_str().and_then(|h| h.strip_prefix("preview.")) == Some(self.host.as_str())
    }

    /// The page moved on by itself: a link, or the next picture.
    pub fn moved(&mut self, url: &tauri::Url) {
        if !self.owns(url) { return; }
        let path = url.path().strip_prefix(VIEWER).map_or_else(|| url.path().to_owned(), |rest| format!("/{rest}"));
        if let Some(file) = self.find(&path).filter(|f| *f != self.file) {
            if let Some(kind) = kind(&file) { self.kind = kind; self.file = file; self.fresh(); }
        }
    }

    /// A page is loading: forget which files the previous one used.
    pub fn fresh(&mut self) {
        self.missing = 0;
        self.seen = BTreeMap::from([(self.file.clone(), stamp(&self.file))]);
        self.last.clear();
    }

    /// True once after a file of the page has changed and stopped changing.
    pub fn changed(&mut self) -> bool {
        let now: BTreeMap<PathBuf, Option<Stamp>> = self.seen.keys().map(|p| (p.clone(), stamp(p))).collect();
        // Half-written: an export, or a build that replaces files one by one.
        let settled = now == self.last;
        let changed = settled && now != self.seen && now.get(&self.file).is_some_and(Option::is_some);
        if changed { self.seen = now.clone(); }
        self.last = now;
        changed
    }

    /// A file below the folder. Never one above it, and never a hidden one such as `.env`.
    fn find(&self, path: &str) -> Option<PathBuf> {
        let decoded = decode(path.strip_prefix('/')?)?;
        let relative = Path::new(&decoded);
        if decoded.contains(['\\', ':', '\0']) || relative.components().any(|c| match c {
            Component::Normal(name) => name.to_str().map_or(true, |n| n.starts_with('.') && n != ".well-known"),
            _ => true,
        }) { return None; }
        let mut found = plain(self.root.join(relative).canonicalize().ok()?);
        if found.is_dir() { found = plain(found.join("index.html").canonicalize().ok()?); }
        // A link inside the folder may point out of it.
        if !found.starts_with(&self.root) || hidden(&found, &self.root) { return None; }
        if self.shallow && !self.beside(&found) { return None; }
        Some(found).filter(|file| file.is_file())
    }

    pub fn serve(&mut self, method: &str, path: &str, range: Option<&str>) -> Served {
        if method != "GET" && method != "HEAD" { return Served::error(405); }
        if let Some(rest) = path.strip_prefix(VIEWER) {
            return if self.find(&format!("/{rest}")).is_some() { Served::page(include_str!("viewer.html")) } else { Served::error(404) };
        }
        if let Some(rest) = path.strip_prefix(ABOUT) {
            return match self.find(&format!("/{rest}")) { Some(file) => Served::json(self.about(&file)), None => Served::error(404) };
        }
        let Some(file) = self.find(path) else {
            // Browsers ask for an icon whether the page has one or not.
            if path != "/favicon.ico" { self.missing += 1; }
            return Served::error(404);
        };
        if self.seen.len() < MAX_WATCHED { self.seen.entry(file.clone()).or_insert_with(|| stamp(&file)); }
        read(&file, range, method == "HEAD").unwrap_or_else(|_| Served::error(500))
    }

    /// For the viewer: the file, and its neighbours of the same kind.
    fn about(&self, file: &Path) -> serde_json::Value {
        let this = kind(file);
        let family = |k: Option<Kind>| match k { Some(Kind::Video | Kind::Audio) => Some(Kind::Video), k => k };
        let mut names: Vec<String> = if matches!(this, Some(Kind::Image | Kind::Video | Kind::Audio)) {
            std::fs::read_dir(file.parent().unwrap_or(&self.root)).into_iter().flatten().flatten().take(5000)
                .filter(|e| family(by_name(&e.path())) == family(this))
                .filter_map(|e| e.file_name().into_string().ok()).filter(|n| !n.starts_with('.')).collect()
        } else { vec![] };
        names.sort_by_key(|n| natural(n));
        let size = std::fs::metadata(file).map_or(0, |m| m.len());
        serde_json::json!({"kind": this, "name": file.file_name().map(|n| n.to_string_lossy()), "size": size, "files": names})
    }
}


/// "2.png" before "10.png".
fn natural(name: &str) -> Vec<(String, u64)> {
    let mut parts = vec![(String::new(), 0u64)];
    let mut in_number = false;
    for c in name.to_lowercase().chars() {
        if let Some(digit) = c.to_digit(10) {
            let last = parts.last_mut().unwrap();
            last.1 = last.1.saturating_mul(10).saturating_add(digit as u64);
            in_number = true;
        } else {
            if in_number { parts.push((String::new(), 0)); in_number = false; }
            parts.last_mut().unwrap().0.push(c);
        }
    }
    parts
}

/// Windows adds `\\?\` to a full path; nothing else expects it.
fn plain(path: PathBuf) -> PathBuf {
    match path.to_str().and_then(|p| p.strip_prefix(r"\\?\")) {
        Some(rest) if rest.as_bytes().get(1) == Some(&b':') => PathBuf::from(rest),
        _ => path,
    }
}

fn hidden(file: &Path, root: &Path) -> bool {
    file.strip_prefix(root).map_or(true, |rest| rest.components().any(|c| {
        let name = c.as_os_str().to_string_lossy();
        name.starts_with('.') && name != ".well-known"
    }))
}

/// Folders that hold much more than one page and its files.
fn broad(folder: &Path) -> bool {
    let places = [dirs::home_dir(), dirs::download_dir(), dirs::desktop_dir(), dirs::document_dir(), dirs::picture_dir(), dirs::video_dir(), dirs::audio_dir(),
        dirs::public_dir(), dirs::data_dir(), dirs::data_local_dir(), Some(std::env::temp_dir()), std::env::var_os("OneDrive").map(PathBuf::from)];
    folder.parent().is_none() || places.into_iter().flatten().any(|place| real(place).starts_with(folder))
}

/// Downloads may be opened up for pages in it. The home folder and a drive never.
fn may_allow(folder: &Path) -> bool {
    let places = [dirs::home_dir(), dirs::data_dir(), dirs::data_local_dir()];
    folder.parent().is_some() && !places.into_iter().flatten().any(|place| real(place).starts_with(folder))
}

fn real(place: PathBuf) -> PathBuf {
    place.canonicalize().map(plain).unwrap_or(place)
}

/// The project a file belongs to. Never a whole drive or the home folder.
pub fn project(file: &Path) -> Option<PathBuf> {
    let home = dirs::home_dir();
    file.parent()?.ancestors()
        .take_while(|folder| folder.parent().is_some() && Some(*folder) != home.as_deref() && !home.as_deref().is_some_and(|h| h.starts_with(folder)))
        .find(|folder| [".git", "package.json", "Cargo.toml", "pyproject.toml"].iter().any(|n| folder.join(n).exists()))
        .map(Path::to_path_buf)
}

fn decode(value: &str) -> Option<String> {
    let mut bytes = Vec::with_capacity(value.len());
    let mut input = value.bytes();
    while let Some(byte) = input.next() {
        if byte != b'%' { bytes.push(byte); continue; }
        let mut digit = || (input.next()? as char).to_digit(16);
        bytes.push((digit()? * 16 + digit()?) as u8);
    }
    String::from_utf8(bytes).ok()
}

pub struct Served { pub status: u16, pub mime: &'static str, pub body: Vec<u8>, pub range: Option<String>, pub length: Option<u64>, pub ours: bool }
impl Served {
    pub fn error(status: u16) -> Self { Self { status, mime: "text/plain", body: Vec::new(), range: None, length: None, ours: false } }
    fn page(html: &str) -> Self { Self { status: 200, mime: "text/html; charset=utf-8", body: html.as_bytes().to_vec(), range: None, length: None, ours: true } }
    fn json(value: serde_json::Value) -> Self { Self { status: 200, mime: "application/json", body: value.to_string().into_bytes(), range: None, length: None, ours: true } }
}

/// `bytes=5-9`, `bytes=5-` or `bytes=-5`, as first and last byte.
fn wanted(range: &str, size: u64) -> Option<(u64, u64)> {
    let (from, to) = range.strip_prefix("bytes=")?.split(',').next()?.trim().split_once('-')?;
    let (from, to) = match (from.parse::<u64>().ok(), to.parse::<u64>().ok()) {
        (Some(from), to) => (from, to.unwrap_or(u64::MAX).min(size.checked_sub(1)?)),
        (None, Some(last)) => (size.saturating_sub(last), size.checked_sub(1)?),
        _ => return None,
    };
    (from <= to).then_some((from, to.min(from + CHUNK - 1)))
}

fn read(path: &Path, range: Option<&str>, head: bool) -> std::io::Result<Served> {
    let mut file = std::fs::File::open(path)?;
    let size = file.metadata()?.len();
    let mut served = Served { status: 200, mime: mime(path), body: Vec::new(), range: None, length: Some(size), ours: false };
    if let Some(range) = range {
        let Some((from, to)) = wanted(range, size) else {
            return Ok(Served { status: 416, range: Some(format!("bytes */{size}")), length: Some(0), ..served });
        };
        served.status = 206;
        served.range = Some(format!("bytes {from}-{to}/{size}"));
        served.length = Some(to - from + 1);
        if !head {
            file.seek(SeekFrom::Start(from))?;
            file.take(to - from + 1).read_to_end(&mut served.body)?;
            served.length = Some(served.body.len() as u64);
        }
    } else if size > MAX_WHOLE && !head {
        return Ok(Served::error(413));
    } else if !head {
        file.read_to_end(&mut served.body)?;
        served.length = Some(served.body.len() as u64);
    }
    Ok(served)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn folder() -> PathBuf {
        let folder = std::env::temp_dir().join(format!("tesaworks-preview-{}", uuid::Uuid::new_v4()));
        for (name, text) in [("project/package.json", "{}"), ("project/site/index.html", "<h1>"), ("project/site/a b%20ğ.html", "x"), ("project/site/.env", "SECRET"),
            ("project/site/sub/.git/config", "SECRET"), ("project/site/sub/index.html", "sub"), ("project/style.css", "css"), ("outside.txt", "SECRET"),
            ("project/site/2.png", "p"), ("project/site/10.png", "p"), ("project/site/1.PNG", "p"), ("project/site/clip.mp4", "0123456789")] {
            let path = folder.join(name);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, text).unwrap();
        }
        folder
    }
    fn get(local: &mut Local, path: &str) -> (u16, String) {
        let served = local.serve("GET", path, None);
        (served.status, String::from_utf8_lossy(&served.body).into_owned())
    }

    #[test]
    fn a_page_reads_its_folder_and_nothing_else() {
        let folder = folder();
        let mut page = Local::open(&folder.join("project/site/index.html"), false).unwrap();
        assert_eq!(get(&mut page, "/index.html"), (200, "<h1>".into()));
        assert_eq!(get(&mut page, "/sub/").1, "sub");
        assert_eq!(get(&mut page, "/a%20b%2520%C4%9F.html").1, "x");
        for path in ["/.env", "/%2eenv", "/sub/.git/config", "/../style.css", "/%2e%2e/style.css", "/..%2fstyle.css", "/..%5cstyle.css", "/sub/../../style.css",
            "/C:/Windows/win.ini", "/%5c%5cserver/share", "//server/share", "/index.html%00.png", "/missing.js", "", "index.html"] {
            let (status, body) = get(&mut page, path);
            assert!(status == 404 && body.is_empty(), "{path}: {status} {body}");
        }
        assert_eq!(page.serve("POST", "/index.html", None).status, 405);
        assert!(page.missing > 0);

        // The whole project only when asked for, and still nothing hidden or above it.
        assert_eq!(project(&page.file), Some(page.root.parent().unwrap().to_path_buf()));
        let mut page = Local::open(&folder.join("project/site/index.html"), true).unwrap();
        assert_eq!(page.address().path(), "/site/index.html");
        assert_eq!(get(&mut page, "/style.css"), (200, "css".into()));
        for path in ["/site/.env", "/../outside.txt", "/outside.txt"] { assert_eq!(get(&mut page, path).0, 404, "{path}"); }
        std::fs::remove_dir_all(folder).unwrap();
    }

    #[test]
    fn a_page_in_downloads_does_not_get_everything_below() {
        for place in [dirs::home_dir(), dirs::download_dir(), dirs::data_local_dir()].into_iter().flatten().map(real) {
            assert!(broad(&place), "{}", place.display());
            assert!(!broad(&place.join("one-page")));
        }
        assert!(broad(Path::new(if cfg!(windows) { r"C:\" } else { "/" })));
        assert!(!may_allow(&real(dirs::home_dir().unwrap())) && !may_allow(real(dirs::home_dir().unwrap()).parent().unwrap()));

        let folder = folder();
        for name in ["index_files/a.css", "index/private.txt", "other_files/a.css"] {
            let file = folder.join("project/site").join(name);
            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
            std::fs::write(file, "x").unwrap();
        }
        let mut page = Local::open(&folder.join("project/site/index.html"), false).unwrap();
        assert!(!page.shallow);
        page.shallow = true;
        for (path, status) in [("/index.html", 200), ("/a%20b%2520%C4%9F.html", 200), ("/index_files/a.css", 200), ("/", 200),
            ("/sub/index.html", 404), ("/sub/", 404), ("/index/private.txt", 404), ("/other_files/a.css", 404)] {
            assert_eq!(get(&mut page, path).0, status, "{path}");
        }
        assert_eq!(page.more(), Some(page.root.clone()), "somebody can still allow it");
        std::fs::remove_dir_all(folder).unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn a_link_inside_the_folder_does_not_lead_out_of_it() {
        let folder = folder();
        let link = folder.join("project").join("site").join("shortcut");
        // A junction needs no administrator rights.
        let made = std::process::Command::new("cmd").args(["/C", "mklink", "/J"]).arg(&link).arg(&folder).output().unwrap();
        assert!(made.status.success());
        let mut page = Local::open(&folder.join("project/site/index.html"), false).unwrap();
        assert_eq!(get(&mut page, "/shortcut/outside.txt").0, 404);
        std::fs::remove_dir(link).unwrap();
        std::fs::remove_dir_all(folder).unwrap();
    }

    #[test]
    fn every_folder_has_its_own_origin_and_addresses_survive_odd_names() {
        let folder = folder();
        let odd = Local::open(&folder.join("project/site/a b%20ğ.html"), false).unwrap();
        let other = Local::open(&folder.join("project/site/sub/index.html"), false).unwrap();
        assert!(odd.host != other.host && odd.owns(&odd.address()) && !odd.owns(&other.address()));
        for url in ["http://preview.localhost/", "https://example.com/", "http://preview.evil.test/"] { assert!(!odd.owns(&url.parse().unwrap())); }
        let mut local = Local::open(&folder.join("project/site/index.html"), false).unwrap();
        local.moved(&odd.address());
        assert!(local.file.ends_with("a b%20ğ.html"), "{:?}", local.file);
        let mut picture = Local::open(&folder.join("project/site/2.png"), false).unwrap();
        assert_eq!(picture.address().path(), "/.tesaworks/view/2.png");
        let about: serde_json::Value = serde_json::from_str(&get(&mut picture, "/.tesaworks/about/2.png").1).unwrap();
        assert_eq!((&about["kind"], &about["files"]), (&serde_json::json!("image"), &serde_json::json!(["1.PNG", "2.png", "10.png"])));
        picture.moved(&format!("http://preview.{}/.tesaworks/view/10.png", picture.host).parse().unwrap());
        assert!(picture.file.ends_with("10.png"));
        assert_eq!(get(&mut picture, "/.tesaworks/view/.env").0, 404);
        std::fs::remove_dir_all(folder).unwrap();
    }

    #[test]
    fn video_is_read_in_parts() {
        assert_eq!(wanted("bytes=2-4", 10), Some((2, 4)));
        assert_eq!(wanted("bytes=5-", 10), Some((5, 9)));
        assert_eq!(wanted("bytes=-3", 10), Some((7, 9)));
        assert_eq!(wanted("bytes=0-", 1 << 33), Some((0, CHUNK - 1)));
        assert_eq!(wanted("bytes=8589934590-", 1 << 33), Some((8589934590, 8589934591)));
        for bad in ["bytes=10-", "bytes=4-2", "items=0-1", "bytes=-", "bytes=x-y"] { assert_eq!(wanted(bad, 10), None, "{bad}"); }
        assert_eq!(wanted("bytes=0-", 0), None);
        let folder = folder();
        let mut clip = Local::open(&folder.join("project/site/clip.mp4"), false).unwrap();
        let part = clip.serve("GET", "/clip.mp4", Some("bytes=3-5"));
        assert_eq!((part.status, part.body.as_slice(), part.range.as_deref(), part.length), (206, b"345".as_slice(), Some("bytes 3-5/10"), Some(3)));
        assert_eq!(clip.serve("GET", "/clip.mp4", Some("bytes=10-")).status, 416);
        let head = clip.serve("HEAD", "/clip.mp4", None);
        assert!(head.body.is_empty() && head.length == Some(10));
        std::fs::remove_dir_all(folder).unwrap();
    }

    #[test]
    fn a_change_is_reported_once_and_only_when_it_is_finished() {
        let folder = folder();
        let mut page = Local::open(&folder.join("project/site/index.html"), false).unwrap();
        page.fresh();
        get(&mut page, "/sub/index.html");
        assert!(!page.changed() && !page.changed());
        std::fs::write(folder.join("project/site/sub/index.html"), "longer").unwrap();
        assert!(!page.changed(), "it may still be written");
        std::fs::write(folder.join("project/site/sub/index.html"), "longer still").unwrap();
        assert!(!page.changed());
        assert!(page.changed() && !page.changed());
        std::fs::remove_file(&page.file).unwrap();
        assert!(!page.changed() && !page.changed(), "gone: keep showing the last version");
        std::fs::remove_dir_all(folder).unwrap();
    }

    #[test]
    fn kinds_are_recognised_and_programs_are_never_started() {
        let folder = folder();
        for (name, bytes) in [("Dockerfile", b"FROM x".as_slice()), ("old.srt", b"\xfd\xfe latin"), ("data.bin", b"a\0b"), ("run.js", b"1"), ("a.avi", b"RIFF\0"), (".hidden.html", b"x")] {
            std::fs::write(folder.join(name), bytes).unwrap();
        }
        let of = |name: &str| kind(&folder.join(name));
        assert_eq!((of("Dockerfile"), of("old.srt"), of("run.js")), (Some(Kind::Text), Some(Kind::Text), Some(Kind::Text)));
        assert_eq!((of("data.bin"), of("a.avi"), of(".hidden.html"), of("nothing.xyz")), (None, None, None, None));
        assert!(Local::open(&folder.join("a.avi"), false).err().unwrap().contains("AVI"));
        for name in ["a.avi", "x.pdf", "x.html", "notes.md"] { assert!(opens_safely(&folder.join(name)), "{name}"); }
        for name in ["run.js", "x.exe", "x.bat", "x.ps1", "x.py", "x.lnk", "x.vbs", "Dockerfile"] { assert!(!opens_safely(&folder.join(name)), "{name}"); }
        std::fs::remove_dir_all(folder).unwrap();
    }
}

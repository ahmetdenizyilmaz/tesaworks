//! File references shared by MCP-connected agents and the local Board UI.
use crate::{db::Database, panelbus::registry::PanelInfo};
use rusqlite::{params, Connection, OptionalExtension};
use serde::Serialize;
use serde_json::{json, Value};
use std::{
    io::Read,
    path::{Path, PathBuf},
};
use tauri::{AppHandle, Emitter, Manager};

const CHANGED: &str = "llm-board-changed";
const PREVIEW_LIMIT: u64 = 1024 * 1024;

pub fn create_tables(db: &Connection) -> rusqlite::Result<()> {
    db.execute_batch(
        "BEGIN;
        CREATE TABLE IF NOT EXISTS board_tags (
            id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, lookup TEXT NOT NULL UNIQUE,
            description TEXT NOT NULL
        );
        INSERT OR IGNORE INTO board_tags VALUES
          (1,'Doc','doc','Guides, documentation and reference material prepared for the user.'),
          (2,'Open','open','Actions or inputs needed from the user to move work forward.'),
          (3,'Test','test','Manual tests for the user, with steps and expected results.');
        CREATE TABLE IF NOT EXISTS board_entries (
            id INTEGER PRIMARY KEY, tag_id INTEGER NOT NULL REFERENCES board_tags(id),
            session_key TEXT NOT NULL, panel_id TEXT NOT NULL, session_name TEXT NOT NULL,
            provider TEXT NOT NULL, path TEXT NOT NULL, title TEXT NOT NULL,
            done INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL,
            UNIQUE(tag_id, session_key, path)
        );
        CREATE INDEX IF NOT EXISTS board_entries_session ON board_entries(session_key);
        COMMIT;",
    )
}

#[derive(Serialize)]
pub struct Tag {
    id: i64,
    name: String,
    description: String,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    id: i64,
    tag_id: i64,
    session_key: String,
    session_name: String,
    provider: String,
    path: String,
    title: String,
    done: bool,
    created_at: i64,
}
#[derive(Serialize)]
pub struct Board {
    tags: Vec<Tag>,
    entries: Vec<Entry>,
}

fn tags(db: &Connection) -> rusqlite::Result<Vec<Tag>> {
    let mut q = db.prepare("SELECT id,name,description FROM board_tags ORDER BY id")?;
    let rows = q.query_map([], |r| {
        Ok(Tag {
            id: r.get(0)?,
            name: r.get(1)?,
            description: r.get(2)?,
        })
    })?;
    rows.collect()
}
fn snapshot(db: &Connection) -> rusqlite::Result<Board> {
    let mut q = db.prepare(
        "SELECT id,tag_id,session_key,session_name,provider,path,title,done,created_at
        FROM board_entries ORDER BY done,created_at DESC,id DESC",
    )?;
    let entries = q
        .query_map([], |r| {
            Ok(Entry {
                id: r.get(0)?,
                tag_id: r.get(1)?,
                session_key: r.get(2)?,
                session_name: r.get(3)?,
                provider: r.get(4)?,
                path: r.get(5)?,
                title: r.get(6)?,
                done: r.get(7)?,
                created_at: r.get(8)?,
            })
        })?
        .collect::<rusqlite::Result<_>>()?;
    Ok(Board {
        tags: tags(db)?,
        entries,
    })
}
fn text_field<'a>(input: &'a str, label: &str, max: usize) -> Result<&'a str, String> {
    let value = input.trim();
    if value.is_empty() || value.chars().count() > max || value.contains('\0') {
        return Err(format!("{label} must be between 1 and {max} characters."));
    }
    Ok(value)
}
fn save_tag(
    db: &Connection,
    id: Option<i64>,
    name: &str,
    description: &str,
) -> Result<i64, String> {
    let name = text_field(name, "Tag name", 64)?;
    if name.chars().any(char::is_control) {
        return Err("Use a single line for the tag name.".into());
    }
    let description = text_field(description, "Description", 1000)?;
    let key = name.to_lowercase();
    let existing = db
        .query_row("SELECT id FROM board_tags WHERE lookup=?", [&key], |r| {
            r.get::<_, i64>(0)
        })
        .optional()
        .map_err(err)?;
    if existing.is_some() && existing != id {
        return Err("A tab with this name already exists.".into());
    }
    if let Some(id) = id {
        if db
            .execute(
                "UPDATE board_tags SET name=?1,lookup=?2,description=?3 WHERE id=?4",
                params![name, key, description, id],
            )
            .map_err(err)?
            == 0
        {
            return Err("This tab no longer exists.".into());
        }
        Ok(id)
    } else {
        db.execute(
            "INSERT INTO board_tags(name,lookup,description) VALUES(?,?,?)",
            params![name, key, description],
        )
        .map_err(err)?;
        Ok(db.last_insert_rowid())
    }
}
fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}
fn extension(path: &Path) -> String {
    path.extension()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_lowercase()
}

fn document(raw: &str, cwd: &Path) -> Result<PathBuf, String> {
    let value = text_field(raw, "File path", 32767)?;
    let path = Path::new(value);
    let path = if path.is_absolute() {
        path.to_owned()
    } else {
        if !cwd.is_absolute() {
            return Err("Use an absolute path when the session has no working directory.".into());
        }
        cwd.join(path)
    };
    fn local(p: &Path) -> Result<(), String> {
        #[cfg(windows)]
        {
            use std::path::{Component, Prefix};
            if !matches!(p.components().next(),Some(Component::Prefix(c)) if matches!(c.kind(), Prefix::Disk(_) | Prefix::VerbatimDisk(_)))
                || p.components()
                    .any(|c| matches!(c,Component::Normal(s) if s.to_string_lossy().contains(':')))
            {
                return Err("Choose a file on a local drive.".into());
            }
        }
        if !matches!(extension(p).as_str(), "md" | "markdown" | "txt" | "pdf") {
            return Err("Choose a Markdown, TXT or PDF file.".into());
        }
        Ok(())
    }
    local(&path)?;
    let resolved = dunce::canonicalize(&path)
        .map_err(|_| format!("File is missing or inaccessible: {}", path.display()))?;
    local(&resolved)?;
    if !resolved.is_file() {
        return Err("Choose a regular document file.".into());
    }
    Ok(resolved)
}
fn entry_path(db: &Connection, id: i64) -> Result<String, String> {
    db.query_row("SELECT path FROM board_entries WHERE id=?", [id], |r| {
        r.get(0)
    })
    .optional()
    .map_err(err)?
    .ok_or_else(|| "Board entry no longer exists.".into())
}
fn post(
    db: &mut Connection,
    panel: &PanelInfo,
    tag: &str,
    path: &Path,
    title: Option<&str>,
) -> Result<Value, String> {
    let path = path.to_str().ok_or("File path is not valid Unicode.")?;
    let title = text_field(
        title.unwrap_or_else(|| {
            Path::new(path)
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or(path)
        }),
        "Title",
        240,
    )?;
    let tx = db.transaction().map_err(err)?;
    let tag_id: i64 = tx
        .query_row(
            "SELECT id FROM board_tags WHERE lookup=?",
            [tag.trim().to_lowercase()],
            |r| r.get(0),
        )
        .optional()
        .map_err(err)?
        .ok_or("Unknown board tag. Call list_board_tags for the current names and descriptions.")?;
    let provider = panel.provider.as_deref().unwrap_or("claude");
    let fallback = format!("panel:{}", panel.id);
    let key = panel
        .session_id
        .as_ref()
        .filter(|s| !s.is_empty())
        .map(|s| format!("{provider}:{s}"))
        .unwrap_or_else(|| fallback.clone());
    if key != fallback {
        // Some terminals learn the conversation ID after their first turn.
        tx.execute(
            "UPDATE OR IGNORE board_entries SET session_key=? WHERE session_key=?",
            params![key, fallback],
        )
        .map_err(err)?;
        // The same document can already exist under the known conversation ID
        // when a restored panel posts before it learns that ID. Keep its done state.
        tx.execute(
            "UPDATE board_entries AS known SET done=1 WHERE known.session_key=?1 AND known.done=0
             AND EXISTS (SELECT 1 FROM board_entries AS old WHERE old.session_key=?2
                 AND old.done=1 AND old.tag_id=known.tag_id AND old.path=known.path)",
            params![key, fallback],
        )
        .map_err(err)?;
        tx.execute("DELETE FROM board_entries WHERE session_key=?", [&fallback])
            .map_err(err)?;
    }
    let (id, done): (i64, bool) = tx.query_row(
        "INSERT INTO board_entries(tag_id,session_key,panel_id,session_name,provider,path,title,created_at)
        VALUES (?1,?2,?3,?4,?5,?6,?7,?8) ON CONFLICT(tag_id,session_key,path) DO UPDATE SET
        title=excluded.title,session_name=excluded.session_name,panel_id=excluded.panel_id RETURNING id,done",
        params![tag_id, key, panel.id, panel.name, provider, path, title, chrono::Utc::now().timestamp_millis()],
        |r| Ok((r.get(0)?, r.get(1)?)),
    ).map_err(err)?;
    tx.commit().map_err(err)?;
    Ok(json!({"id":id,"done":done,"tag":tag,"path":path}))
}
pub fn live_tags(app: &AppHandle) -> Result<Vec<Tag>, String> {
    let db = app
        .try_state::<Database>()
        .ok_or("Board database unavailable.")?;
    let conn = db.conn.lock().map_err(err)?;
    tags(&conn).map_err(err)
}
pub fn tools(tags: &[Tag]) -> Vec<Value> {
    let guidance = tags
        .iter()
        .map(|t| format!("{} — {}", t.name, t.description))
        .collect::<Vec<_>>()
        .join("\n");
    vec![
        json!({"name":"list_board_tags","description":"Read the current Agent Board tab names and posting guidelines. Call before posting so user edits are respected without reconnecting.","inputSchema":{"type":"object","properties":{},"additionalProperties":false}}),
        json!({"name":"post_to_board","description":format!("Add a local document reference to the user's Agent Board. First call list_board_tags, choose one current tag, and write the file before posting. The desktop records the calling session automatically. Current routing guidelines:\n{guidance}"),
        "inputSchema":{"type":"object","properties":{"tag":{"type":"string","description":"One current tab name from list_board_tags."},"path":{"type":"string","description":"Existing local .md, .markdown, .txt or .pdf file. Absolute or relative to this panel's working directory."},"title":{"type":"string","description":"Optional short title. Defaults to the file name."}},"required":["tag","path"],"additionalProperties":false}}),
    ]
}
pub async fn publish(app: AppHandle, panel: PanelInfo, args: Value) -> Result<Value, String> {
    #[derive(serde::Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Input {
        tag: String,
        path: String,
        title: Option<String>,
    }
    let input: Input = serde_json::from_value(args).map_err(err)?;
    tauri::async_runtime::spawn_blocking(move || {
        let path = document(&input.path, Path::new(&panel.cwd))?;
        let db = app.state::<Database>();
        let result = post(
            &mut *db.conn.lock().map_err(err)?,
            &panel,
            &input.tag,
            &path,
            input.title.as_deref(),
        )?;
        let _ = app.emit(CHANGED, ());
        Ok(result)
    })
    .await
    .map_err(err)?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn restored_panel_merges_early_posts_and_keeps_completed_items() {
        let mut db = Connection::open_in_memory().unwrap();
        create_tables(&db).unwrap();
        let path = Path::new("guide.md");
        let mut panel = PanelInfo::ui_sender();
        panel.session_id = Some("existing-thread".into());
        post(&mut db, &panel, "Doc", path, None).unwrap();

        panel.id = "restored-panel".into();
        panel.session_id = None;
        let early = post(&mut db, &panel, "Doc", path, None).unwrap();
        db.execute(
            "UPDATE board_entries SET done=1 WHERE id=?",
            [early["id"].as_i64().unwrap()],
        )
        .unwrap();
        post(&mut db, &panel, "Test", Path::new("checks.md"), None).unwrap();
        panel.session_id = Some("existing-thread".into());
        post(&mut db, &panel, "Doc", path, None).unwrap();

        let items = snapshot(&db).unwrap().entries;
        assert_eq!(items.len(), 2);
        assert!(items
            .iter()
            .all(|e| e.session_key == "claude:existing-thread"));
        assert!(items.iter().any(|e| e.title == "guide.md" && e.done));
    }
}
#[tauri::command]
pub async fn board_snapshot(db: tauri::State<'_, Database>) -> Result<Board, String> {
    snapshot(&*db.conn.lock().map_err(err)?).map_err(err)
}
#[tauri::command]
pub async fn board_save_tag(
    app: AppHandle,
    db: tauri::State<'_, Database>,
    id: Option<i64>,
    name: String,
    description: String,
) -> Result<i64, String> {
    let id = save_tag(&*db.conn.lock().map_err(err)?, id, &name, &description)?;
    let _ = app.emit(CHANGED, ());
    Ok(id)
}
#[tauri::command]
pub async fn board_set_done(
    app: AppHandle,
    db: tauri::State<'_, Database>,
    id: i64,
    done: bool,
) -> Result<(), String> {
    if db
        .conn
        .lock()
        .map_err(err)?
        .execute(
            "UPDATE board_entries SET done=? WHERE id=?",
            params![done, id],
        )
        .map_err(err)?
        == 0
    {
        return Err("Board entry no longer exists.".into());
    }
    let _ = app.emit(CHANGED, ());
    Ok(())
}
#[tauri::command]
pub async fn board_file(
    db: tauri::State<'_, Database>,
    id: i64,
    preview: bool,
) -> Result<Option<String>, String> {
    let raw = entry_path(&*db.conn.lock().map_err(err)?, id)?;
    tauri::async_runtime::spawn_blocking(move || {
        let path = document(&raw, Path::new(""))?;
        if !preview {
            open::that_detached(path).map_err(err)?;
            return Ok(None);
        }
        if !matches!(extension(&path).as_str(), "md" | "markdown") {
            return Err("Preview is available for Markdown files.".into());
        }
        let mut bytes = Vec::new();
        std::fs::File::open(path)
            .map_err(err)?
            .take(PREVIEW_LIMIT + 1)
            .read_to_end(&mut bytes)
            .map_err(err)?;
        if bytes.len() as u64 > PREVIEW_LIMIT {
            return Err(
                "This Markdown file exceeds the 1 MiB preview limit. Open the file to read it."
                    .into(),
            );
        }
        Ok(Some(
            String::from_utf8(bytes)
                .map_err(|_| "Use Open file for documents that are not UTF-8.".to_owned())?
                .trim_start_matches('\u{feff}')
                .to_owned(),
        ))
    })
    .await
    .map_err(err)?
}

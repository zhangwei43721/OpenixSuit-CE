use crate::log_capture::{self, LogCapturePolicy};
use crate::state::{epoch_ms, AppState};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::fs::{self, File};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tauri::{AppHandle, Emitter, State};
use tauri_plugin_opener::OpenerExt;
use tempfile::NamedTempFile;

// 多个客户端可以同时整理文件；后台采集只会写入各自已经登记的活动文件。
static FILE_OPERATIONS: Mutex<()> = Mutex::new(());

#[derive(Clone, Default, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(default)]
pub struct LogOrigin {
    pub workspace_id: Option<String>,
    pub workspace_name: Option<String>,
    pub profile_id: Option<String>,
    pub profile_name: Option<String>,
    pub channel_id: Option<String>,
    pub channel: Option<String>,
}

impl LogOrigin {
    pub(crate) fn resolve(mut self, fallback_channel: &str) -> Result<Self, String> {
        if self.workspace_name.is_none() {
            if let Some(id) = &self.workspace_id {
                self.workspace_name = Some(
                    crate::monitor::workspace_list()?
                        .into_iter()
                        .find(|ws| &ws.id == id)
                        .ok_or_else(|| format!("Unknown workspace: {id}"))?
                        .name,
                );
            }
        }
        if !fallback_channel.is_empty() {
            self.channel
                .get_or_insert_with(|| fallback_channel.to_owned());
        }
        Ok(self)
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub(crate) struct Record {
    #[serde(flatten)]
    pub origin: LogOrigin,
    pub source: String,
    pub started_ms: u64,
    // 设备路径或 ADB 命令的快照。
    pub detail: String,
}

impl Record {
    pub fn new(origin: LogOrigin, source: &str, detail: String) -> Self {
        Self {
            origin,
            source: source.into(),
            started_ms: epoch_ms(),
            detail,
        }
    }
}

fn metadata_file(path: &Path) -> PathBuf {
    path.with_file_name(format!(
        ".{}.openix-log.json",
        path.file_name().unwrap_or_default().to_string_lossy()
    ))
}

pub(crate) fn write_record(path: &Path, record: &Record) -> Result<(), String> {
    let parent = path.parent().ok_or("Missing log directory")?;
    let mut file = NamedTempFile::new_in(parent).map_err(|e| e.to_string())?;
    serde_json::to_writer(&mut file, record).map_err(|e| e.to_string())?;
    file.flush().map_err(|e| e.to_string())?;
    file.persist(metadata_file(path))
        .map_err(|e| e.to_string())?;
    Ok(())
}

fn read_record(path: &Path) -> Option<Record> {
    let file = metadata_file(path);
    if !fs::symlink_metadata(&file).ok()?.is_file() {
        return None;
    }
    serde_json::from_reader(File::open(file).ok()?).ok()
}

fn enumerate(policy: &LogCapturePolicy) -> Result<Vec<Value>, String> {
    let active = policy.active_paths();
    crate::serial::list_log_files(policy)?
        .into_iter()
        .map(|entry| {
            let path = Path::new(&entry.path);
            let record = read_record(path);
            let mut info = serde_json::to_value(&entry).map_err(|e| e.to_string())?;
            info["managed"] = json!(record.is_some());
            info["active"] = json!(active.contains(path));
            if let Some(record) = record {
                let meta = serde_json::to_value(record).map_err(|e| e.to_string())?;
                info.as_object_mut()
                    .unwrap()
                    .extend(meta.as_object().unwrap().clone());
            }
            Ok(info)
        })
        .collect()
}

fn get_paths(request: &Value) -> Result<Vec<PathBuf>, String> {
    let paths: Vec<PathBuf> =
        serde_json::from_value(request["paths"].clone()).map_err(|_| "Expected paths array")?;
    let mut seen = HashSet::new();
    Ok(paths
        .into_iter()
        .filter(|path| seen.insert(path.clone()))
        .collect())
}

// 临时文件位于目标卷。完成整份复制后再发布，不覆盖同名文件。
fn copy_unique(path: &Path, directory: &Path) -> Result<PathBuf, String> {
    let name = path.file_name().ok_or("Missing file name")?;
    let mut target = directory.join(name);
    if !target
        .extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("log"))
    {
        let mut name = name.to_owned();
        name.push(".log");
        target = directory.join(name);
    }
    let base = target
        .file_stem()
        .unwrap_or_default()
        .to_string_lossy()
        .into_owned();
    let mut temp = NamedTempFile::new_in(directory).map_err(|e| e.to_string())?;
    let mut source = File::open(path).map_err(|e| e.to_string())?;
    let modified = source
        .metadata()
        .and_then(|m| m.modified())
        .map_err(|e| e.to_string())?;
    io::copy(&mut source, &mut temp)
        .and_then(|_| temp.as_file().sync_all())
        .map_err(|e| e.to_string())?;
    temp.as_file()
        .set_modified(modified)
        .map_err(|e| e.to_string())?;
    for n in 1.. {
        match temp.persist_noclobber(&target) {
            Ok(_) => return Ok(target),
            Err(e) if e.error.kind() == io::ErrorKind::AlreadyExists => {
                temp = e.file;
                target = directory.join(format!("{base} ({n}).log"));
            }
            Err(e) => return Err(e.to_string()),
        }
    }
    unreachable!()
}

fn copy_record(path: &Path, directory: &Path, record: &Record) -> Result<PathBuf, String> {
    let target = copy_unique(path, directory)?;
    if let Err(error) = write_record(&target, record) {
        let _ = fs::remove_file(target);
        return Err(error);
    }
    Ok(target)
}

fn remove_record(path: &Path) -> Result<(), String> {
    fs::remove_file(path).map_err(|e| e.to_string())?;
    match fs::remove_file(metadata_file(path)) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(format!("Removed log but failed to remove metadata: {e}")),
    }
}

fn external_record(path: &Path, origin: LogOrigin) -> Record {
    let mut record = Record::new(origin, "imported", String::new());
    record.started_ms = fs::metadata(path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map_or(0, |v| v.as_millis() as u64);
    record
}

fn operation(
    action: &str,
    path: &Path,
    root: &Path,
    files: &HashSet<PathBuf>,
    active: &HashSet<PathBuf>,
    origin: &LogOrigin,
) -> Result<PathBuf, String> {
    if !path.is_absolute() || !fs::symlink_metadata(path).is_ok_and(|m| m.file_type().is_file()) {
        return Err("Expected an absolute path to a regular file".into());
    }
    if action == "import" {
        if !path
            .extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case("log") || ext.eq_ignore_ascii_case("txt"))
        {
            return Err("Select a .log or .txt file".into());
        }
        let channel = path.file_stem().unwrap_or_default().to_string_lossy();
        let record = external_record(path, origin.clone().resolve(&channel)?);
        return copy_record(path, root, &record);
    }
    if !files.contains(path) {
        return Err("Unknown log file".into());
    }
    if active.contains(path) {
        return Err("Log is being recorded".into());
    }
    match action {
        "delete" => remove_record(path)?,
        "assign" => {
            let mut record =
                read_record(path).unwrap_or_else(|| external_record(path, LogOrigin::default()));
            record.origin = origin
                .clone()
                .resolve(record.origin.channel.as_deref().unwrap_or_default())?;
            write_record(path, &record)?;
        }
        "migrate" => {
            if path.parent().and_then(|dir| dir.canonicalize().ok()) == root.canonicalize().ok() {
                return Ok(path.to_owned());
            }
            let record =
                read_record(path).unwrap_or_else(|| external_record(path, LogOrigin::default()));
            let dest = copy_record(path, root, &record)?;
            if let Err(error) = fs::remove_file(path) {
                let _ = remove_record(&dest);
                return Err(error.to_string());
            }
            let _ = fs::remove_file(metadata_file(path));
            return Ok(dest);
        }
        _ => return Err("Unsupported file operation".into()),
    }
    Ok(path.to_owned())
}

// 翻页和定位只校验当前文件；大目录无需为每一页重读所有来源快照。
fn check_history_file(policy: &LogCapturePolicy, path: &Path) -> Result<(), String> {
    let valid = path.is_absolute()
        && path
            .extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case("log"))
        && policy
            .history_directories()?
            .iter()
            .any(|root| Some(root.as_path()) == path.parent())
        && fs::symlink_metadata(path).is_ok_and(|m| m.is_file());
    if valid {
        Ok(())
    } else {
        Err("Unknown log file".into())
    }
}

fn execute(app: &AppHandle, policy: &LogCapturePolicy, request: Value) -> Result<Value, String> {
    let scope = policy.for_workspace(request["storage_workspace_id"].as_str())?;
    let action = request["action"].as_str().ok_or("Missing action")?;
    if let Some(id) = request["enforce_workspace_id"].as_str() {
        if action != "import" {
            let targets = request["paths"].as_array().into_iter().flatten().filter_map(Value::as_str)
                .chain(request["path"].as_str());
            for target in targets {
                let path = Path::new(target);
                check_history_file(policy, path)?;
                let owner = read_record(path).and_then(|record| record.origin.workspace_id);
                if owner.as_deref().unwrap_or("") != id && !(action == "assign" && owner.is_none()) {
                    return Err(format!("Log file '{target}' does not belong to workspace '{id}'"));
                }
            }
        }
    }
    if matches!(action, "read" | "locate") {
        let path = Path::new(request["path"].as_str().ok_or("Missing log path")?);
        check_history_file(policy, path)?;
        let record = read_record(path);
        let entry =
            json!({"path":path,"managed":record.is_some(),"source":record.map(|r|r.source)});
        return crate::log_history_query::query(&request, &[entry]);
    }
    if matches!(action, "list" | "search") {
        let entries = crate::log_history_query::filter_entries(&request, enumerate(policy)?);
        return if action == "list" {
            Ok(
                json!({"directory":log_capture::capture_settings(&scope)?.directory, "files":entries}),
            )
        } else {
            crate::log_history_query::query(&request, &entries)
        };
    }
    let _guard = FILE_OPERATIONS.lock().map_err(|e| e.to_string())?;
    if action == "reveal" {
        if let Some(path) = request["path"].as_str() {
            check_history_file(policy, Path::new(path))?;
            app.opener()
                .reveal_item_in_dir(path)
                .map_err(|e| e.to_string())?;
        } else {
            app.opener()
                .open_path(scope.logs_directory()?.to_string_lossy(), None::<String>)
                .map_err(|e| e.to_string())?;
        }
        return Ok(Value::Null);
    }
    if !matches!(action, "delete" | "import" | "migrate" | "assign") {
        return Err(format!("Unknown history action: {action}"));
    }
    let paths = get_paths(&request)?;
    let mut origin: LogOrigin =
        serde_json::from_value(request.get("origin").cloned().unwrap_or_else(|| json!({})))
            .map_err(|e| e.to_string())?;
    if matches!(action, "import" | "assign") {
        origin = if let Some(id) = &origin.profile_id {
            crate::log_profiles::get_profile(id)?.origin(Some(origin), "")?
        } else {
            origin.resolve("")?
        };
    }
    if action == "migrate" {
        if let Some(directory) = request.get("directory") {
            let patch = serde_json::from_value(json!({"directory":directory}))
                .map_err(|e| e.to_string())?;
            log_capture::patch_capture_settings(app, &scope, patch)?;
        }
    }
    let root = scope.logs_directory()?;
    let active = policy.active_paths();
    let files = crate::serial::list_log_files(policy)?
        .into_iter()
        .map(|f| PathBuf::from(f.path))
        .collect();
    let mut succeeded = Vec::new();
    let mut failed = Vec::new();
    for path in paths {
        if action == "migrate" && request["storage_workspace_id"].as_str().is_some_and(|id|
            read_record(&path).and_then(|record| record.origin.workspace_id).as_deref() != Some(id)) {
            failed.push(json!({"path":path, "error":"File belongs to another workspace"}));
            continue;
        }
        match operation(action, &path, &root, &files, &active, &origin) {
            Ok(dest) => succeeded.push(dest),
            Err(error) => failed.push(json!({"path":path,"error":error})),
        }
    }
    let _ = app.emit("log-history-changed", ());
    Ok(json!({"succeeded":succeeded,"failed":failed}))
}

pub(crate) async fn dispatch(
    app: &AppHandle,
    state: &AppState,
    request: Value,
) -> Result<Value, String> {
    let policy = state.log_capture.clone();
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || execute(&app, &policy, request))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn log_history(
    app: AppHandle,
    state: State<'_, AppState>,
    request: Value,
) -> Result<Value, String> {
    dispatch(&app, &state, request).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn migration_keeps_both_colliding_files_origin_and_modified_time() {
        let source = tempfile::tempdir().unwrap();
        let dest = tempfile::tempdir().unwrap();
        let path = source.path().join("boot.log");
        let existing = dest.path().join("boot.log");
        fs::write(&path, "first board").unwrap();
        let time = std::time::UNIX_EPOCH + std::time::Duration::from_secs(1663300000);
        File::open(&path).unwrap().set_modified(time).unwrap();
        let origin = LogOrigin {
            workspace_id: Some("board".into()),
            workspace_name: Some("My board".into()),
            channel: Some("USB".into()),
            ..Default::default()
        };
        write_record(
            &path,
            &Record::new(origin.clone(), "serial", "COM12".into()),
        )
        .unwrap();
        fs::write(&existing, "second board").unwrap();
        let files = HashSet::from([path.clone()]);
        assert!(operation("migrate", &path, dest.path(), &files, &files, &origin).is_err());
        assert!(path.exists());
        let result = operation(
            "migrate",
            &path,
            dest.path(),
            &files,
            &HashSet::new(),
            &origin,
        )
        .unwrap();
        assert_ne!(result, existing);
        assert_eq!(fs::read_to_string(existing).unwrap(), "second board");
        assert_eq!(fs::read_to_string(&result).unwrap(), "first board");
        assert_eq!(fs::metadata(&result).unwrap().modified().unwrap(), time);
        assert_eq!(read_record(&result).unwrap().origin, origin);
        assert!(!path.exists() && !metadata_file(&path).exists());
    }

    #[test]
    fn import_copies_external_files_and_delete_only_accepts_listed_inactive_logs() {
        let source = tempfile::tempdir().unwrap();
        let dest = tempfile::tempdir().unwrap();
        let path = source.path().join("captured.txt");
        fs::write(&path, "external").unwrap();
        let empty = HashSet::new();
        let origin = LogOrigin::default();
        let imported = operation("import", &path, dest.path(), &empty, &empty, &origin).unwrap();
        assert!(imported.starts_with(dest.path()) && imported.extension().unwrap() == "log");
        assert_eq!(read_record(&imported).unwrap().source, "imported");
        let files = HashSet::from([imported.clone()]);
        assert!(operation("delete", &path, dest.path(), &files, &empty, &origin).is_err());
        assert!(operation("delete", &imported, dest.path(), &files, &files, &origin).is_err());
        operation("delete", &imported, dest.path(), &files, &empty, &origin).unwrap();
        assert!(path.exists() && !imported.exists() && !metadata_file(&imported).exists());
    }
}

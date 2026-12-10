use super::{workspaces_path, DeviceWorkspace, WorkspaceTarget};
use crate::state::load_json_or_default;
use std::collections::HashSet;
use std::sync::Mutex;
use tauri::{AppHandle, Emitter, Manager};

static WRITES: Mutex<()> = Mutex::new(());

#[tauri::command]
pub fn workspace_list() -> Result<Vec<DeviceWorkspace>, String> {
    let mut workspaces: Vec<DeviceWorkspace> = load_json_or_default(&workspaces_path()?)?;
    for workspace in &mut workspaces {
        normalize_adb(workspace);
    }
    Ok(workspaces)
}

pub(crate) fn configured_workspace(id: Option<&str>) -> Result<Option<DeviceWorkspace>, String> {
    let key = id.unwrap_or("");
    let workspace = workspace_list()?.into_iter().find(|workspace| workspace.id == key);
    if workspace.is_none() && !key.is_empty() {
        return Err(format!("Unknown workspace: {key}"));
    }
    Ok(workspace)
}

fn normalize_adb(workspace: &mut DeviceWorkspace) {
    if workspace.adb_targets.is_empty() && !workspace.adb_serial.trim().is_empty() {
        workspace.adb_targets.push(WorkspaceTarget {
            label: "ADB".into(),
            target: workspace.adb_serial.trim().into(),
        });
    }
    workspace.adb_serial = workspace
        .adb_targets
        .iter()
        .find(|slot| !slot.target.is_empty())
        .map(|slot| slot.target.clone())
        .unwrap_or_default();
}

fn validate_slots<'a>(slots: impl Iterator<Item = (&'a str, &'a str)>) -> Result<(), String> {
    let mut labels = HashSet::new();
    let mut targets = HashSet::new();
    for (label, target) in slots {
        if label.trim().is_empty() || !labels.insert(label.trim()) {
            return Err(format!(
                "Connection names must be nonempty and unique: '{label}'"
            ));
        }
        if !target.is_empty() && !targets.insert(target) {
            return Err(format!(
                "Connection is already bound in this workspace: '{target}'"
            ));
        }
    }
    Ok(())
}

fn change(
    app: &AppHandle,
    edit: impl FnOnce(&mut Vec<DeviceWorkspace>) -> Result<(), String>,
) -> Result<Vec<DeviceWorkspace>, String> {
    let _guard = WRITES
        .lock()
        .map_err(|_| "Workspace storage is unavailable")?;
    let path = workspaces_path()?;
    let mut workspaces = load_json_or_default(&path)?;
    edit(&mut workspaces)?;
    let directory = path.parent().ok_or("Invalid workspace directory")?;
    std::fs::create_dir_all(directory).map_err(|e| e.to_string())?;
    let mut temp = tempfile::NamedTempFile::new_in(directory).map_err(|e| e.to_string())?;
    serde_json::to_writer_pretty(temp.as_file_mut(), &workspaces).map_err(|e| e.to_string())?;
    temp.persist(&path).map_err(|e| e.to_string())?;
    let _ = app.emit("workspaces-changed", &workspaces);
    Ok(workspaces)
}

#[tauri::command]
pub fn workspace_upsert(
    app: AppHandle,
    mut workspace: DeviceWorkspace,
) -> Result<Vec<DeviceWorkspace>, String> {
    if (!workspace.id.is_empty() && workspace.id.trim().is_empty()) || workspace.name.trim().is_empty() {
        return Err("Workspace name is required and its ID cannot consist of whitespace".into());
    }
    normalize_adb(&mut workspace);
    for targets in [&workspace.adb_targets, &workspace.fel_targets] {
        validate_slots(
            targets
                .iter()
                .map(|slot| (slot.label.as_str(), slot.target.as_str())),
        )?;
    }
    validate_slots(
        workspace
            .serial_ports
            .iter()
            .map(|slot| (slot.label.as_str(), slot.port_name.as_str())),
    )?;
    for slot in &workspace.serial_ports {
        if slot.baud_rate == 0 {
            return Err(format!("Baud rate must be positive for '{}'", slot.label));
        }
        if let Some(coding) = &slot.line_coding {
            coding.validate()?;
        }
    }
    change(&app, |all| {
        if let Some(existing) = all.iter_mut().find(|item| item.id == workspace.id) {
            *existing = workspace;
        } else {
            all.push(workspace);
        }
        Ok(())
    })
}

#[tauri::command]
pub fn workspace_remove(app: AppHandle, id: String) -> Result<Vec<DeviceWorkspace>, String> {
    if id.is_empty() {
        return Err("The built-in workspace cannot be removed".into());
    }
    if crate::plugins::workspace_busy(&app, &id) {
        return Err("Stop this workspace's active plugin tasks and providers before removing it".into());
    }
    if app.state::<crate::state::AppState>().busy_in(&crate::workspace_window::label(&id)) {
        return Err("Wait for this workspace's device operation to finish before removing it".into());
    }
    let sessions = crate::log_sessions::log_sessions_list(app.state())?;
    let bridge = crate::serial::bridge::serial_bridge_status(app.state(), Some(id.clone()))?;
    if sessions
        .iter()
        .any(|session| session.origin.workspace_id.as_ref() == Some(&id))
        || bridge.is_some_and(|bridge| bridge.origin.workspace_id.as_ref() == Some(&id))
    {
        return Err("Stop this workspace's active captures and bridge before removing it".into());
    }
    let result = change(&app, |all| {
        let index = all
            .iter()
            .position(|w| w.id == id)
            .ok_or_else(|| format!("Unknown workspace: {id}"))?;
        all.remove(index);
        Ok(())
    })?;
    if let Some(window) = app.get_webview_window(&crate::workspace_window::label(&id)) {
        window.destroy().map_err(|e| e.to_string())?;
    }
    Ok(result)
}

pub(crate) fn copied_id(target: &str, source_id: &str) -> String {
    use sha2::{Digest, Sha256};
    format!("copy-{:x}", Sha256::digest(format!("{}:{target}{source_id}", target.len())))
}

#[tauri::command]
pub async fn workspace_copy_template(
    app: AppHandle,
    state: tauri::State<'_, crate::state::AppState>,
    source_id: String,
    target_id: String,
) -> Result<(), String> {
    if source_id == target_id { return Err("Choose a different workspace as template".into()); }
    let workspaces = workspace_list()?;
    let source = workspaces.iter().find(|w| w.id == source_id).ok_or("Unknown template workspace")?;
    let target = workspaces.iter().find(|w| w.id == target_id).ok_or("Unknown destination workspace")?;
    crate::log_profiles::copy_profiles(&app, source, target)?;
    crate::triggers::copy_drafts(&app, source, target)?;
    let settings = crate::log_capture::capture_settings(&state.log_capture.for_workspace(Some(&source_id))?)?.settings;
    let policy = state.log_capture.for_workspace(Some(&target_id))?;
    let patch = serde_json::json!({
        "save_continuous": settings.save_continuous, "keywords": settings.keywords,
        "before_lines": settings.before_lines, "after_lines": settings.after_lines
    });
    crate::log_capture::patch_capture_settings(&app, &policy, patch.as_object().unwrap().clone())?;
    Ok(())
}

#[cfg(test)]
mod binding_tests {
    use super::*;

    #[test]
    fn legacy_adb_becomes_a_named_slot_without_auto_selecting_hardware() {
        let mut ws: DeviceWorkspace = serde_json::from_value(serde_json::json!({
            "id": "glasses", "name": "Glasses", "adb_serial": "legacy",
            "serial_ports": [{"label":"UART","port_name":"COM4","baud_rate":1500000}]
        }))
        .unwrap();
        normalize_adb(&mut ws);
        assert_eq!(ws.adb_targets[0].target, "legacy");
        assert_eq!(ws.serial_ports[0].baud_rate, 1500000);
        ws.adb_targets[0].target.clear();
        normalize_adb(&mut ws);
        assert!(ws.adb_serial.is_empty());
    }

    #[test]
    fn empty_template_slots_are_valid_and_duplicate_bindings_are_rejected() {
        assert!(validate_slots([("main", ""), ("aux", "")].into_iter()).is_ok());
        assert!(validate_slots([("main", "COM1"), ("aux", "COM1")].into_iter()).is_err());
    }
}

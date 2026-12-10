use crate::adb_log::device_command;
use crate::log_history::LogOrigin;
use crate::log_sessions::LogHighlightRule;
use crate::serial::{SerialLineCoding, SerialOptions};
use crate::state::{app_data_dir, load_json_or_default};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashSet};
use crate::monitor::DeviceWorkspace;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::PathBuf;
use std::sync::Mutex;
use tauri::{AppHandle, Emitter};

static PROFILES_LOCK: Mutex<()> = Mutex::new(());

#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct LogProfile {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) workspace_id: Option<String>,
    name: String,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    connection_labels: BTreeMap<String, String>,
    #[serde(default)]
    pub(crate) sources: Vec<LogSource>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) bridge: Option<BridgeProfile>,
    #[serde(default)]
    notes: String,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub(crate) enum LogSource {
    Serial {
        label: String,
        port_name: String,
        baud_rate: u32,
        #[serde(skip_serializing_if = "Option::is_none")]
        line_coding: Option<SerialLineCoding>,
        #[serde(skip_serializing_if = "Option::is_none")]
        serial_options: Option<SerialOptions>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        highlight_rules: Vec<LogHighlightRule>,
        #[serde(default = "default_level_colors", skip_serializing_if = "is_true")]
        level_colors: bool,
    },
    Adb {
        label: String,
        serial: String,
        command: String,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        highlight_rules: Vec<LogHighlightRule>,
        #[serde(default = "default_level_colors", skip_serializing_if = "is_true")]
        level_colors: bool,
    },
}

fn default_level_colors() -> bool {
    true
}

fn is_true(value: &bool) -> bool {
    *value
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct BridgeProfile {
    pub(crate) first: SerialEndpoint,
    pub(crate) second: SerialEndpoint,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct SerialEndpoint {
    pub(crate) label: String,
    pub(crate) port_name: String,
    pub(crate) baud_rate: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) line_coding: Option<SerialLineCoding>,
}

impl LogSource {
    pub(crate) fn label(&self) -> &str {
        match self {
            Self::Serial { label, .. } | Self::Adb { label, .. } => label,
        }
    }
}

impl LogProfile {
    fn visit_targets(&mut self, mut visit: impl FnMut(String, bool, &mut String)) {
        for source in &mut self.sources {
            match source {
                LogSource::Serial { label, port_name, .. } => visit(format!("source:{label}"), false, port_name),
                LogSource::Adb { label, serial, .. } => visit(format!("source:{label}"), true, serial),
            }
        }
        if let Some(bridge) = &mut self.bridge {
            visit("bridge:first".into(), false, &mut bridge.first.port_name);
            visit("bridge:second".into(), false, &mut bridge.second.port_name);
        }
    }

    fn resolve_bindings(&mut self, workspace: Option<&DeviceWorkspace>) {
        let bindings = self.connection_labels.clone();
        self.visit_targets(|key, adb, value| {
            if let Some(label) = bindings.get(&key) {
                *value = workspace.and_then(|ws| {
                    if adb { ws.adb_targets.iter().find(|s| &s.label == label).map(|s| &s.target) }
                    else { ws.serial_ports.iter().find(|s| &s.label == label).map(|s| &s.port_name) }
                }).cloned().unwrap_or_default();
            }
        });
    }

    fn copy_for(&self, source: &DeviceWorkspace, target: &DeviceWorkspace) -> Self {
        let mut copy = self.clone();
        copy.id = crate::monitor::workspaces::copied_id(&target.id, &self.id);
        copy.workspace_id = Some(target.id.clone());
        let mut bindings = self.connection_labels.clone();
        copy.visit_targets(|key, adb, value| {
            if !value.is_empty() {
                let label = if adb {
                    source.adb_targets.iter().find(|s| &s.target == value).map(|s| &s.label)
                } else {
                    source.serial_ports.iter().find(|s| &s.port_name == value).map(|s| &s.label)
                };
                if let Some(label) = label { bindings.insert(key, label.clone()); }
            }
            value.clear();
        });
        copy.connection_labels = bindings;
        copy
    }
}

pub(crate) fn copy_profiles(app: &AppHandle, source: &DeviceWorkspace, target: &DeviceWorkspace) -> Result<(), String> {
    let _guard = PROFILES_LOCK.lock().map_err(|e| e.to_string())?;
    let path = profiles_path()?;
    let mut profiles: Vec<LogProfile> = load_json_or_default(&path)?;
    let copies: Vec<_> = profiles.iter().filter(|p| p.workspace_id.as_ref() == Some(&source.id))
        .map(|p| p.copy_for(source, target))
        .filter(|copy| !profiles.iter().any(|p| p.id == copy.id))
        .collect();
    if !copies.is_empty() {
        profiles.extend(copies);
        write_profiles(&path, &profiles)?;
        let _ = app.emit("log-profiles-changed", &target.id);
    }
    Ok(())
}

fn require_value(field: &str, value: &str) -> Result<(), String> {
    if value.trim().is_empty() || value.contains('\0') {
        return Err(format!("{field} must be nonempty and contain no NUL bytes"));
    }
    Ok(())
}

impl LogProfile {
    // 已配置采集通道时，互转用同一份线路参数；独立两端的旧预设仍可载入。
    fn sync_bridge_channels(&mut self) {
        let Some(bridge) = &mut self.bridge else { return };
        for endpoint in [&mut bridge.first, &mut bridge.second] {
            let by_port = self.sources.iter().find(|source|
                matches!(source, LogSource::Serial { port_name, .. } if !port_name.is_empty() && *port_name == endpoint.port_name));
            let source = by_port.or_else(|| self.sources.iter().find(|source|
                matches!(source, LogSource::Serial { label, .. } if *label == endpoint.label)));
            if let Some(LogSource::Serial { label, port_name, baud_rate, line_coding, .. }) = source {
                endpoint.label.clone_from(label);
                endpoint.port_name.clone_from(port_name);
                endpoint.baud_rate = *baud_rate;
                endpoint.line_coding.clone_from(line_coding);
            }
        }
    }

    pub(crate) fn origin(
        &self,
        origin: Option<LogOrigin>,
        channel: &str,
    ) -> Result<LogOrigin, String> {
        let mut origin = origin.unwrap_or_default();
        if self.workspace_id.is_some()
            && origin.workspace_id.is_some()
            && self.workspace_id != origin.workspace_id
        {
            return Err("Profile belongs to another workspace".into());
        }
        origin.workspace_id = origin.workspace_id.or_else(|| self.workspace_id.clone());
        origin.profile_id = Some(self.id.clone());
        origin.profile_name = Some(self.name.clone());
        origin.resolve(channel)
    }

    pub(crate) fn validate(&self) -> Result<(), String> {
        require_value("Profile id", &self.id)?;
        if self.id != self.id.trim() {
            return Err("Profile id must not have surrounding whitespace".into());
        }
        require_value("Profile name", &self.name)?;
        if self.sources.is_empty() && self.bridge.is_none() {
            return Err("A log profile requires at least one source or a serial bridge".into());
        }
        let mut labels = HashSet::new();
        let mut serial_ports = HashSet::new();
        let mut adb_commands = HashSet::new();
        for source in &self.sources {
            let label = source.label();
            require_value("Source label", label)?;
            if label != label.trim() || !labels.insert(label) {
                return Err(format!(
                    "The source label '{label}' must be unique and have no surrounding whitespace"
                ));
            }
            match source {
                LogSource::Serial {
                    port_name,
                    baud_rate,
                    line_coding,
                    highlight_rules,
                    ..
                } => {
                    check_serial(port_name, *baud_rate)?;
                    if let Some(coding) = line_coding {
                        coding.validate()?;
                    }
                    validate_highlight_rules(highlight_rules)?;
                    if !serial_ports.insert(port_name) {
                        return Err(format!("Repeated serial port '{port_name}'"));
                    }
                }
                LogSource::Adb {
                    serial, command, highlight_rules, ..
                } => {
                    validate_highlight_rules(highlight_rules)?;
                    require_value("ADB serial", serial)?;
                    require_value("ADB command", command)?;
                    if serial.contains(char::is_whitespace) {
                        return Err("ADB serial must not contain whitespace".into());
                    }
                    if !adb_commands.insert((serial, device_command(command)?)) {
                        return Err(format!("Repeated ADB command for device '{serial}'"));
                    }
                }
            }
        }
        if let Some(bridge) = &self.bridge {
            for endpoint in [&bridge.first, &bridge.second] {
                require_value("Bridge endpoint label", &endpoint.label)?;
                check_serial(&endpoint.port_name, endpoint.baud_rate)?;
                if let Some(coding) = &endpoint.line_coding {
                    coding.validate()?;
                }
            }
            if bridge.first.port_name == bridge.second.port_name {
                return Err("A serial bridge requires two different serial ports".into());
            }
        }
        Ok(())
    }
}

fn validate_highlight_rules(rules: &[LogHighlightRule]) -> Result<(), String> {
    if rules.len() > 32 {
        return Err("A source may have at most 32 highlight rules".into());
    }
    for rule in rules {
        if rule.keyword.trim().is_empty()
            || rule.keyword.chars().count() > 128
            || rule.keyword.contains('\0')
        {
            return Err("Highlight keywords must contain 1 to 128 characters and no NUL bytes".into());
        }
    }
    Ok(())
}

fn check_serial(port_name: &str, baud_rate: u32) -> Result<(), String> {
    require_value("Serial port name", port_name)?;
    if port_name != port_name.trim() || baud_rate == 0 {
        return Err(
            "Serial port names must have no surrounding whitespace and baud rates must be positive"
                .into(),
        );
    }
    Ok(())
}

fn profiles_path() -> Result<PathBuf, String> {
    Ok(app_data_dir()?.join("log-profiles.json"))
}

#[tauri::command]
pub fn log_profiles_list() -> Result<Vec<LogProfile>, String> {
    let mut profiles: Vec<LogProfile> = load_json_or_default(&profiles_path()?)?;
    let workspaces = if profiles.iter().any(|p| !p.connection_labels.is_empty()) {
        crate::monitor::workspace_list()?
    } else { Vec::new() };
    for profile in &mut profiles {
        if !profile.connection_labels.is_empty() {
            let ws = workspaces.iter().find(|ws| Some(&ws.id) == profile.workspace_id.as_ref());
            profile.resolve_bindings(ws);
        }
        profile.sync_bridge_channels();
    }
    Ok(profiles)
}

pub(crate) fn save_profile(app: &AppHandle, mut profile: LogProfile) -> Result<LogProfile, String> {
    if !profile.connection_labels.is_empty() {
        let workspace = crate::monitor::workspace_list()?.into_iter()
            .find(|ws| Some(&ws.id) == profile.workspace_id.as_ref());
        if let Some(ws) = workspace {
            let mut bindings = std::mem::take(&mut profile.connection_labels);
            profile.visit_targets(|key, adb, value| {
                if value.is_empty() { return; }
                let label = if adb { ws.adb_targets.iter().find(|s| &s.target == value).map(|s| &s.label) }
                    else { ws.serial_ports.iter().find(|s| &s.port_name == value).map(|s| &s.label) };
                if let Some(label) = label { bindings.insert(key, label.clone()); }
                else { bindings.remove(&key); }
            });
            profile.connection_labels = bindings;
        }
    }
    profile.sync_bridge_channels();
    profile.validate()?;
    let saved = upsert_profile(&profiles_path()?, profile)?;
    let _ = app.emit("log-profiles-changed", &saved.id);
    Ok(saved)
}

#[tauri::command]
pub async fn log_profile_save(app: AppHandle, profile: LogProfile) -> Result<LogProfile, String> {
    tauri::async_runtime::spawn_blocking(move || save_profile(&app, profile))
        .await
        .map_err(|error| error.to_string())?
}

pub(crate) fn get_profile(id: &str) -> Result<LogProfile, String> {
    log_profiles_list()?
        .into_iter()
        .find(|profile| profile.id == id)
        .ok_or_else(|| format!("Log profile '{id}' not found"))
}

pub(crate) fn delete_profile(app: &AppHandle, id: &str) -> Result<(), String> {
    let _guard = PROFILES_LOCK.lock().map_err(|e| e.to_string())?;
    let path = profiles_path()?;
    let mut profiles: Vec<LogProfile> = load_json_or_default(&path)?;
    let index = profiles
        .iter()
        .position(|p| p.id == id)
        .ok_or("Unknown log profile")?;
    profiles.remove(index);
    write_profiles(&path, &profiles)?;
    let _ = app.emit("log-profiles-changed", id);
    Ok(())
}

#[tauri::command]
pub async fn log_profile_delete(app: AppHandle, id: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || delete_profile(&app, &id))
        .await
        .map_err(|e| e.to_string())?
}

fn upsert_profile(path: &PathBuf, profile: LogProfile) -> Result<LogProfile, String> {
    let _guard = PROFILES_LOCK
        .lock()
        .map_err(|_| "Log profile storage lock poisoned".to_string())?;
    let mut profiles: Vec<LogProfile> = load_json_or_default(path)?;
    if let Some(existing) = profiles
        .iter_mut()
        .find(|candidate| candidate.id == profile.id)
    {
        if existing.workspace_id != profile.workspace_id {
            return Err("Another workspace already owns this profile ID".into());
        }
        *existing = profile.clone();
    } else {
        profiles.push(profile.clone());
    }

    write_profiles(path, &profiles)?;
    Ok(profile)
}

fn write_profiles(path: &PathBuf, profiles: &[LogProfile]) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|err| err.to_string())?;
    }
    let json = serde_json::to_vec_pretty(&profiles).map_err(|err| err.to_string())?;
    let temporary = path.with_extension(format!("{}.tmp", std::process::id()));
    // 先完成同目录临时文件，再替换旧配置，读取端始终能读到完整版本。
    let mut out = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temporary)
        .map_err(|err| err.to_string())?;
    let result = out.write_all(&json).and_then(|_| out.sync_all());
    drop(out);
    if let Err(error) = result.and_then(|_| fs::rename(&temporary, path)) {
        let _ = fs::remove_file(&temporary);
        return Err(format!("Failed to update log profiles: {error}"));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn retains_mixed_sources_and_only_replaces_the_profile_with_the_same_id() {
        let root = std::env::temp_dir().join(format!(
            "openix-log-profiles-{}-{}",
            std::process::id(),
            crate::state::epoch_ms()
        ));
        let path = root.join("log-profiles.json");
        let first: LogProfile = serde_json::from_value(json!({
            "id": "bench",
            "name": "Bench logs",
            "notes": "离线日志",
            "sources": [
                {"type": "serial", "label": "USB", "port_name": "/dev/ttyACM3", "baud_rate": 1000000,
                    "highlight_rules": [{"keyword": "ready", "color": "green"}]},
                {"type": "adb", "label": "Kernel", "serial": "test-device", "command": "  adb shell cat /dev/kmsg  ",
                    "highlight_rules": [{"keyword": "panic", "color": "red"}], "level_colors": false}
            ]
        }))
        .unwrap();
        first.validate().unwrap();
        assert_eq!(upsert_profile(&path, first.clone()).unwrap(), first);

        let mut second = first.clone();
        second.id = "other".into();
        upsert_profile(&path, second.clone()).unwrap();
        let mut edited = first;
        edited.name = "台架日志".into();
        upsert_profile(&path, edited.clone()).unwrap();
        assert_eq!(
            load_json_or_default::<Vec<LogProfile>>(&path).unwrap(),
            vec![edited, second]
        );
        let saved: serde_json::Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        assert_eq!(saved[0]["sources"][0]["highlight_rules"][0]["keyword"], "ready");
        assert_eq!(saved[0]["sources"][1]["highlight_rules"][0]["color"], "red");
        assert_eq!(saved[0]["sources"][1]["level_colors"], false);
        assert_eq!(fs::read_dir(&root).unwrap().count(), 1);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn round_trips_serial_parameters_and_formats_with_legacy_endpoints() {
        let input = json!({
            "id": "serial-formats",
            "name": "Serial formats",
            "sources": [{
                "type": "serial",
                "label": "USB",
                "port_name": "/dev/ttyACM3",
                "baud_rate": 9600,
                "line_coding": {
                    "data_bits": 7,
                    "stop_bits": 2,
                    "parity": "even",
                    "flow_control": "software"
                },
                "serial_options": {
                    "receive_format": "hex",
                    "send_format": "text",
                    "charset": "utf-8",
                    "line_ending": "crlf",
                    "auto_scroll": false
                }
            }],
            "bridge": {
                "first": { "label": "A", "port_name": "/dev/ttyUSB0", "baud_rate": 115200 },
                "second": { "label": "B", "port_name": "/dev/ttyUSB1", "baud_rate": 115200 }
            },
            "notes": ""
        });
        let profile: LogProfile = serde_json::from_value(input.clone()).unwrap();
        profile.validate().unwrap();
        assert_eq!(serde_json::to_value(&profile).unwrap(), input);

        let mut invalid = input;
        invalid["sources"][0]["line_coding"]["data_bits"] = json!(4);
        let invalid: LogProfile = serde_json::from_value(invalid).unwrap();
        assert!(invalid.validate().is_err());
    }

    #[test]
    fn rejects_duplicate_sources_and_invalid_adb_commands() {
        let mut profile: LogProfile = serde_json::from_value(json!({
            "id": "fixture",
            "name": "Fixture",
            "sources": [
                {"type": "adb", "label": "first", "serial": "test-device", "command": "cat /dev/kmsg"},
                {"type": "adb", "label": "second", "serial": "test-device", "command": "adb shell cat /dev/kmsg"}
            ]
        }))
        .unwrap();
        assert!(profile.notes.is_empty());
        assert!(profile.validate().unwrap_err().contains("Repeated ADB"));
        if let LogSource::Adb { command, .. } = &mut profile.sources[1] {
            *command = "adb reboot".into();
        }
        assert!(profile.validate().is_err());
    }

    #[test]
    fn bridge_with_a_configured_channel_uses_the_channel_settings() {
        let mut profile: LogProfile=serde_json::from_value(json!({
            "id":"bench","name":"Bench",
            "sources":[{"type":"serial","label":"Main","port_name":"COM4","baud_rate":1500000}],
            "bridge":{"first":{"label":"Main","port_name":"COM3","baud_rate":115200},
                "second":{"label":"Peer","port_name":"COM5","baud_rate":9600}}
        })).unwrap();
        profile.sync_bridge_channels();
        profile.validate().unwrap();
        let bridge=profile.bridge.unwrap();
        assert_eq!((&bridge.first.port_name,bridge.first.baud_rate),(&"COM4".to_owned(),1500000));
        assert_eq!(bridge.second.baud_rate,9600);
    }

    #[test]
    fn accepts_bridge_only_profiles_and_rejects_an_endpoint_reused_as_its_peer() {
        let mut profile: LogProfile = serde_json::from_value(json!({
            "id": "bridge",
            "name": "Bridge",
            "bridge": {
                "first": {"label": "A", "port_name": "/dev/ttyUSB0", "baud_rate": 115200},
                "second": {"label": "B", "port_name": "/dev/ttyUSB1", "baud_rate": 9600}
            }
        }))
        .unwrap();
        assert!(profile.sources.is_empty());
        assert!(profile.validate().is_ok());
        let bridge = profile.bridge.as_mut().unwrap();
        bridge.second.port_name = bridge.first.port_name.clone();
        assert!(profile.validate().is_err());
    }
}

#[cfg(test)]
mod template_tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn copied_profile_remaps_when_previously_unbound_slots_are_bound() {
        let src: DeviceWorkspace = serde_json::from_value(json!({
            "id":"A", "adb_targets":[{"label":"SOC","target":"adbA"}],
            "serial_ports":[{"label":"port","port_name":"COM3","baud_rate":115200}]
        })).unwrap();
        let mut dst: DeviceWorkspace = serde_json::from_value(json!({
            "id":"B", "adb_targets":[{"label":"SOC","target":""}],
            "serial_ports":[{"label":"port","port_name":"","baud_rate":115200}]
        })).unwrap();
        let original: LogProfile = serde_json::from_value(json!({
            "id":"logs","name":"debug","sources":[
                {"type":"adb","label":"Kernel","serial":"adbA","command":"dmesg -w"},
                {"type":"serial","label":"Console","port_name":"COM3","baud_rate":115200}
            ]
        })).unwrap();
        let mut copy = original.copy_for(&src, &dst);
        assert_ne!(copy.id, original.id);
        copy.resolve_bindings(Some(&dst));
        assert_eq!(serde_json::to_value(&copy).unwrap()["sources"][0]["serial"], "");
        dst.adb_targets[0].target = "adbB".into();
        dst.serial_ports[0].port_name = "COM7".into();
        copy.resolve_bindings(Some(&dst));
        let result = serde_json::to_value(&copy).unwrap();
        assert_eq!(result["sources"][0]["serial"], "adbB");
        assert_eq!(result["sources"][0]["command"], "dmesg -w");
        assert_eq!(result["sources"][1]["port_name"], "COM7");
        copy.validate().unwrap();
    }
}

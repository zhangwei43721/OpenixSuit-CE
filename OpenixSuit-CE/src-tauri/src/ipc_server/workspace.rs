use super::HttpRequest;
use crate::{adb, efex, log_sessions, monitor, serial, state::AppState};
use monitor::DeviceWorkspace;
use serde_json::{json, Value};
use tauri::{AppHandle, Manager};

pub(crate) fn find(id: &str) -> Result<DeviceWorkspace, String> {
    monitor::workspaces::configured_workspace(Some(id))?
        .ok_or_else(|| format!("Unknown workspace: {id}"))
}

fn adb_bindings(workspace: &DeviceWorkspace) -> Vec<&str> {
    if workspace.adb_targets.is_empty() {
        return (!workspace.adb_serial.is_empty())
            .then_some(workspace.adb_serial.as_str())
            .into_iter()
            .collect();
    }
    workspace
        .adb_targets
        .iter()
        .map(|slot| slot.target.as_str())
        .filter(|id| !id.is_empty())
        .collect()
}

pub(crate) fn has_adb_binding(ws: &DeviceWorkspace, target: &str) -> bool {
    adb_bindings(ws).contains(&target)
}

pub(crate) fn has_adb(
    ws: &DeviceWorkspace,
    devices: &[adb::AdbDevice],
    device: &adb::AdbDevice,
) -> bool {
    adb_bindings(ws).iter().any(|&target| {
        (device.target() == target
            && devices
                .iter()
                .filter(|other| other.target() == target)
                .count()
                == 1)
            || (device.serial == target
                && devices
                    .iter()
                    .filter(|other| other.serial == target)
                    .count()
                    == 1)
    })
}

pub(crate) fn adb_target(ws: &DeviceWorkspace, requested: &str) -> Result<String, String> {
    select_adb_target(ws, &adb::adb_list_devices()?, requested)
}

fn select_adb_target(
    ws: &DeviceWorkspace,
    devices: &[adb::AdbDevice],
    requested: &str,
) -> Result<String, String> {
    let candidates = devices
        .iter()
        .filter(|device| device.is_online() && has_adb(ws, devices, device))
        .filter(|device| {
            requested.is_empty() || requested == device.target() || requested == device.serial
        })
        .collect::<Vec<_>>();
    match candidates.as_slice() {
        [device] => Ok(device.target().to_owned()),
        [] => Err(format!(
            "No connected ADB target matches workspace '{}'",
            ws.name
        )),
        _ => Err(format!(
            "Select one of the ADB targets bound to workspace '{}'",
            ws.name
        )),
    }
}

pub(crate) fn has_fel(ws: &DeviceWorkspace, device: &efex::DeviceInfo) -> bool {
    ws.fel_targets
        .iter()
        .any(|entry| device.id == entry.target || device.usb_path.as_ref() == Some(&entry.target))
        || adb_bindings(ws).iter().any(|target| {
            target
                .strip_prefix("adb-usb:")
                .and_then(|value| value.split_once('#'))
                .is_some_and(|(path, _)| device.usb_path.as_deref() == Some(path))
        })
}

pub(crate) fn bound_fel(ws: &DeviceWorkspace, devices: &[efex::DeviceInfo]) -> Vec<efex::DeviceInfo> {
    devices.iter().filter(|device| {
        has_fel(ws, device) && devices.iter().filter(|candidate| candidate.id == device.id).count() == 1
    }).cloned().collect()
}

pub(super) fn bound_ports(ws: &DeviceWorkspace, ports: &[serial::SerialPortInfo]) -> Vec<String> {
    ws.serial_ports
        .iter()
        .filter_map(|slot| resolve_port(slot, ports))
        .collect()
}

pub(crate) fn resolve_port(
    slot: &monitor::WorkspaceSerialSlot,
    ports: &[serial::SerialPortInfo],
) -> Option<String> {
    let has_name = |port: &serial::SerialPortInfo, name: &str| {
        port.port_name == name || port.aliases.iter().any(|alias| alias == name)
    };
    let Some(binding) = &slot.binding else {
        return ports
            .iter()
            .find(|port| has_name(port, &slot.port_name))
            .map(|port| port.port_name.clone());
    };
    let candidates: Vec<_> = ports
        .iter()
        .filter(|port| {
            port.vid == Some(binding.vid)
                && port.pid == Some(binding.pid)
                && port.serial_number == binding.serial_number
                && binding
                    .usb_interface
                    .is_none_or(|interface| port.usb_interface == Some(interface))
        })
        .collect();
    if candidates.len() == 1 && !binding.serial_number.is_empty() {
        return Some(candidates[0].port_name.clone());
    }
    let name = binding.location.as_deref().or_else(|| {
        binding
            .serial_number
            .is_empty()
            .then_some(slot.port_name.as_str())
    })?;
    candidates
        .iter()
        .find(|port| has_name(port, name))
        .map(|port| port.port_name.clone())
}

fn set_id(parent: &mut Value, id: &str) -> Result<(), String> {
    if !parent.is_object() && !parent.is_null() {
        return Err("Workspace parameters must be an object".into());
    }
    if parent["workspace_id"]
        .as_str()
        .is_some_and(|value| value != id)
    {
        return Err("Conflicting workspace IDs".into());
    }
    parent["workspace_id"] = json!((!id.is_empty()).then_some(id));
    Ok(())
}

pub(super) fn needs_device_scope(req: &HttpRequest) -> bool {
    let path = req.path.as_str();
    if path == "/api/plugin" {
        let body = serde_json::from_slice::<Value>(&req.body).unwrap_or_default();
        return matches!(
            body["action"].as_str(),
            Some(
                "run" | "confirm" | "cancel" | "provider_start" | "provider_call" | "provider_stop"
            )
        );
    }
    path.starts_with("/api/adb/")
        || path.starts_with("/api/efel/")
        || path.starts_with("/api/flash")
        || path.starts_with("/api/partition-read/")
        || matches!(
            path,
            "/api/fes/exit"
                | "/api/raw"
                | "/api/power/action"
                | "/api/serial/open"
                | "/api/serial/close"
                | "/api/serial/write"
                | "/api/serial/bridge/start"
                | "/api/serial/bridge/stop"
                | "/api/log-sessions/start"
                | "/api/log-sessions/stop"
                | "/api/log-ui"
                | "/api/monitor/metrics"
        )
}

pub(super) fn legacy_scope(req: &HttpRequest) -> Option<String> {
    if matches!(
        req.path.as_str(),
        "/api/log-sessions" | "/api/serial/bridge" | "/api/serial/bridge/stop"
    ) {
        return req.query.get("workspace_id").cloned();
    }
    let key = match req.path.as_str() {
        "/api/log-ui" => "params",
        "/api/serial/open" | "/api/log-sessions/start" | "/api/serial/bridge/start" => "origin",
        _ => return None,
    };
    let body = serde_json::from_slice::<Value>(&req.body).ok()?;
    body[key]["workspace_id"].as_str().map(str::to_owned)
}

pub(super) fn prepare(
    app: &AppHandle,
    req: &mut HttpRequest,
    ws: &DeviceWorkspace,
) -> Result<(), String> {
    let id = ws.id.as_str();
    if req
        .query
        .get("workspace_id")
        .is_some_and(|other| other != id)
    {
        return Err("Conflicting workspace IDs".into());
    }
    let mut body = if req.body.is_empty() {
        json!({})
    } else {
        serde_json::from_slice(&req.body).map_err(|e| e.to_string())?
    };
    match req.path.as_str() {
        "/api/status"
        | "/api/inspect"
        | "/api/unpack"
        | "/api/convert"
        | "/api/serial/ports"
        | "/api/partition-read/cancel"
        | "/api/power/action" => {}
        "/api/monitor/metrics" => {
            let target = adb_target(ws, req.query.get("serial").map_or("", String::as_str))?;
            req.query.insert("serial".into(), target);
        }
        path if path.starts_with("/api/adb/") => {
            body["serial"] = json!(adb_target(ws, body["serial"].as_str().unwrap_or_default())?);
        }
        "/api/fes/exit"
        | "/api/partition-read/list"
        | "/api/partition-read/export"
        | "/api/raw"
        | "/api/flash"
        | "/api/flash/execute"
        | "/api/flash/plan"
        | "/api/efel/read"
        | "/api/efel/write"
        | "/api/efel/exec" => {
            let backend = app
                .state::<AppState>()
                .usb_backend
                .lock()
                .map_err(|e| e.to_string())?
                .clone();
            let devices = efex::scan_devices_with_backend(&backend);
            let requested = body["device_id"].as_str().filter(|id| !id.is_empty());
            let address = match (body["bus"].as_u64(), body["port"].as_u64()) {
                (Some(bus), Some(port)) => Some(format!("bus:{bus}-port:{port}")),
                (None, None) => None,
                _ => return Err("Provide bus and port together".into()),
            };
            let matches: Vec<_> = devices
                .iter()
                .filter(|device| has_fel(ws, device))
                .filter(|device| {
                    requested
                        .or(address.as_deref())
                        .is_none_or(|target| target == device.id)
                })
                .collect();
            let [target] = matches.as_slice() else {
                return Err(format!(
                    "Select one connected FEL/FES device bound to workspace '{}'",
                    ws.name
                ));
            };
            if devices.iter().filter(|other| other.id == target.id).count() != 1 {
                return Err("USB address is ambiguous".into());
            }
            let (bus, port) = target
                .id
                .strip_prefix("bus:")
                .and_then(|v| v.split_once("-port:"))
                .ok_or("Invalid USB address")?;
            body["bus"] = json!(bus.parse::<u8>().map_err(|e| e.to_string())?);
            body["port"] = json!(port.parse::<u8>().map_err(|e| e.to_string())?);
            body["device_id"] = json!(target.id);
            if let Some(adb) = body["boot_check"]["adbTarget"].as_str() {
                if !has_adb_binding(ws, adb) {
                    return Err(
                        "Boot verification ADB target does not belong to this workspace".into(),
                    );
                }
            }
        }
        "/api/plugin" => set_id(&mut body["args"], id)?,
        "/api/log-ui" => set_id(&mut body["params"], id)?,
        "/api/log-storage"
        | "/api/log-sessions"
        | "/api/serial/bridge"
        | "/api/serial/bridge/stop" => {
            req.query.insert("workspace_id".into(), id.into());
        }
        "/api/serial/open" | "/api/log-sessions/start" | "/api/serial/bridge/start" => {
            set_id(&mut body["origin"], id)?
        }
        "/api/serial/write"
        | "/api/serial/close"
        | "/api/log-sessions/stop"
        | "/api/serial/logs" => {
            let session_id = req
                .query
                .get("session_id")
                .map(String::as_str)
                .or_else(|| body["session_id"].as_str());
            if !log_sessions::log_sessions_list(app.state())?
                .iter()
                .any(|session| {
                    Some(session.id.as_str()) == session_id
                        && session.origin.workspace_id.as_deref().unwrap_or("") == id
                })
            {
                return Err("Select a session owned by this workspace".into());
            }
        }
        "/api/log-history" => {
            body["storage_workspace_id"] = json!((!id.is_empty()).then_some(id));
            body["enforce_workspace_id"] = json!(id);
            match body["action"].as_str() {
                Some("list" | "search") => {
                    set_id(&mut body, id)?;
                    body["workspace_id"] = json!(id);
                }
                Some("import" | "assign") => set_id(&mut body["origin"], id)?,
                _ => {}
            }
        }
        "/api/log-profiles/remove" => {
            let profile =
                crate::log_profiles::get_profile(body["id"].as_str().ok_or("Missing profile ID")?)?;
            if profile.workspace_id.as_deref().unwrap_or("") != id {
                return Err("Log profile does not belong to this workspace".into());
            }
        }
        "/api/log-profiles" | "/api/triggers/rules" | "/api/power/profiles"
            if req.method == "POST" =>
        {
            set_id(&mut body, id)?
        }
        "/api/log-profiles"
        | "/api/triggers/rules"
        | "/api/triggers/incidents"
        | "/api/power/profiles" => {}
        _ => return Err(format!("{} is not a workspace operation", req.path)),
    }
    if req.method != "GET" {
        req.body = serde_json::to_vec(&body).map_err(|error| error.to_string())?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::monitor::WorkspaceTarget;

    #[test]
    fn same_serial_on_another_usb_port_is_not_an_allowed_target() {
        let mut ws = DeviceWorkspace::default();
        let devices = adb::parse_devices("List of devices attached\nboard device usb:1-2 transport_id:4\nboard device usb:1-3 transport_id:5\n");
        ws.adb_targets.push(WorkspaceTarget {
            label: "目标".into(),
            target: "board".into(),
        });
        assert_eq!(devices.len(), 2);
        assert!(devices.iter().all(|device| !has_adb(&ws, &devices, device)));
        ws.adb_targets[0].target = devices[0].target().to_owned();
        assert!(has_adb(&ws, &devices, &devices[0]));
        assert!(!has_adb(&ws, &devices, &devices[1]));
        let boot = |path: &str| efex::DeviceInfo {
            id: "bus:1-port:2".into(),
            chip: String::new(),
            mode: String::new(),
            backend: String::new(),
            usb_path: Some(path.into()),
        };
        assert!(has_fel(&ws, &boot("usb:1-2")));
        assert!(!has_fel(&ws, &boot("usb:1-3")));
    }

    #[test]
    fn default_workspace_uses_its_bound_online_device_only() {
        let mut devices = adb::parse_devices(
            "List of devices attached\nboard device usb:1-2 transport_id:4\nboard device usb:1-3 transport_id:5\n",
        );
        let mut workspace = DeviceWorkspace::default();
        assert!(select_adb_target(&workspace, &devices, "").is_err());
        workspace.adb_targets.push(WorkspaceTarget {
            label: "Device".into(),
            target: devices[0].target().to_owned(),
        });
        assert_eq!(select_adb_target(&workspace, &devices, "").unwrap(), devices[0].target());
        assert!(select_adb_target(&workspace, &devices, devices[1].target()).is_err());
        devices[0].state = "Offline".into();
        assert!(select_adb_target(&workspace, &devices, "").is_err());
    }

    #[test]
    fn ambiguous_fel_id_cannot_be_used_in_a_workspace() {
        let workspace = DeviceWorkspace {
            fel_targets: vec![WorkspaceTarget { label: "Device".into(), target: "usb:1-2.3".into() }],
            ..Default::default()
        };
        let first = efex::DeviceInfo {
            id: "bus:1-port:3".into(), chip: "Sunxi".into(),
            mode: "FEL".into(), backend: "libusb".into(), usb_path: Some("usb:1-2.3".into()),
        };
        let second = efex::DeviceInfo { usb_path: Some("usb:1-4.3".into()), ..first.clone() };
        assert_eq!(bound_fel(&workspace, &[first.clone()]).len(), 1);
        assert!(bound_fel(&workspace, &[first, second]).is_empty());
    }

    #[test]
    fn rejects_an_explicit_workspace_conflict() {
        let mut binding = json!({"workspace_id": "A"});
        assert!(set_id(&mut binding, "B").is_err());
        assert_eq!(binding["workspace_id"], "A");
    }
    #[test]
    fn built_in_workspace_keeps_legacy_unscoped_data() {
        let mut request = json!({"workspace_id": ""});
        set_id(&mut request, "").unwrap();
        assert!(request["workspace_id"].is_null());
        let mut other = json!({"workspace_id": "board"});
        assert!(set_id(&mut other, "").is_err());
        assert_eq!(crate::workspace_window::label(""), "main");
    }

}

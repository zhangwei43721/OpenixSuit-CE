use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder};

pub fn label(id: &str) -> String {
    if id.is_empty() { return "main".into(); }
    let mut name = String::from("workspace-");
    for byte in id.bytes() {
        use std::fmt::Write;
        write!(name, "{byte:02x}").unwrap();
    }
    name
}

pub fn decode_id(hex: &str) -> Option<String> {
    if hex.is_empty() || hex.len() % 2 != 0 || !hex.is_ascii() { return None; }
    let bytes = (0..hex.len()).step_by(2).map(|i| u8::from_str_radix(&hex[i..i + 2], 16).ok()).collect::<Option<Vec<_>>>()?;
    String::from_utf8(bytes).ok()
}

pub fn workspace_from_label(name: &str) -> Option<String> {
    decode_id(name.strip_prefix("workspace-")?)
}

#[tauri::command]
pub async fn open_workspace_window(app: AppHandle, id: Option<String>, background: Option<bool>) -> Result<(), String> {
    let workspace = match id {
        Some(id) => Some(crate::monitor::workspaces::workspace_list()?.into_iter()
            .find(|workspace| workspace.id == id).ok_or("Unknown workspace")?),
        None => None,
    };
    let name = workspace.as_ref().map(|item| label(&item.id)).unwrap_or_else(|| "main".into());
    let window = if let Some(window) = app.get_webview_window(&name) {
        window
    } else {
        let title = workspace.map(|item| format!("{} · OpenixSuit-CE", item.name))
            .unwrap_or_else(|| "OpenixSuit-CE".into());
        WebviewWindowBuilder::new(&app, &name, WebviewUrl::App("index.html".into()))
            .title(title).inner_size(1280., 800.).min_inner_size(1024., 680.)
            .visible(false).build().or_else(|err| app.get_webview_window(&name).ok_or(err))
            .map_err(|e| e.to_string())?
    };
    if background == Some(true) { return Ok(()); }
    window.unminimize().and_then(|_| window.show()).and_then(|_| window.set_focus())
        .map_err(|e| e.to_string())
}

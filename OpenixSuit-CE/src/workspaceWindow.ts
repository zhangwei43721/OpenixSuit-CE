import { getCurrentWindow } from "@tauri-apps/api/window";

export function windowWorkspaceId(): string | null {
  const label = getCurrentWindow().label;
  if (!label.startsWith("workspace-")) return null;
  const bytes = label.slice("workspace-".length).match(/../g) ?? [];
  return new TextDecoder().decode(Uint8Array.from(bytes, byte => parseInt(byte, 16)));
}

export function workspaceKey(key: string) {
  const id = windowWorkspaceId();
  return id ? `workspace:${encodeURIComponent(id)}:${key}` : key;
}

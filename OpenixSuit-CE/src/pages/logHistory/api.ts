import { windowWorkspaceId } from "../../workspaceWindow";
import { invoke } from "@tauri-apps/api/core";

import type { LogOrigin } from "../../types/workbench";
export type { LogOrigin } from "../../types/workbench";

export interface HistoryFile extends LogOrigin {
  path: string;
  directory: string;
  file_name: string;
  size_bytes: number;
  modified_secs: number;
  started_ms?: number | null;
  source?: string | null;
  active: boolean;
  managed: boolean;
}

export interface HistoryList {
  directory: string;
  files: HistoryFile[];
}

export interface OperationResult {
  succeeded: string[];
  failed: { path: string; error: string }[];
}

export interface SearchCursor {
  file: number;
  offset: number;
}

export interface LogHit {
  path: string;
  offset: number;
  text: string;
  before: string[];
  after: string[];
}

export interface SearchPage {
  hits: LogHit[];
  next: SearchCursor | null;
}

export interface ContentPage {
  lines: { offset: number; text: string; received_ms?: number | null }[];
  start: number;
  end: number;
  has_before: boolean;
  has_after: boolean;
}

export function historyRequest<T>(action: string, args: Record<string, unknown> = {}) {
  return invoke<T>("log_history", { request: { action, storage_workspace_id: windowWorkspaceId(), ...args } });
}

export function sizeLabel(bytes: number) {
  if (bytes < 1024) return bytes + " B";
  if (bytes < 1024 ** 2) return (bytes / 1024).toFixed(1) + " KiB";
  if (bytes < 1024 ** 3) return (bytes / 1024 ** 2).toFixed(1) + " MiB";
  return (bytes / 1024 ** 3).toFixed(1) + " GiB";
}

export function suggestChannels(files: HistoryFile[]) {
  return [...new Set(files.flatMap((file) => (file.channel ? [file.channel] : [])))].sort();
}

import { getCurrentWindow } from "@tauri-apps/api/window";
import { workspaceAdbSlots, workspaceSerialPorts } from "../utils/workspaceBindings";
import { savedWorkspacePanes, workspacePanesKey } from "./logWorkspaceStorage";
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { confirm, save } from "@tauri-apps/plugin-dialog";
import { writeTextFile } from "@tauri-apps/plugin-fs";
import {
  Cable,
  ChevronDown,
  ChevronUp,
  Copy,
  Download,
  Eye,
  EyeOff,
  History,
  Plug,
  PlugZap,
  Plus,
  RefreshCw,
  Search,
  Send,
  Settings2,
  Terminal,
  Trash2,
  X,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { adbDeviceKey, adbDeviceOnline, adbSerialAmbiguous, resolveAdbDevice, type AdbDevice } from "../components/TopBar";
import { isAtLogEnd, LogViewport } from "../components/LogViewport";
import {
  DeviceWorkspace,
  LogOrigin,
  LogProfile,
  LogProfileSource,
  LogSession,
  LogSessionChange,
  SerialDataPayload,
  SerialCharset,
  SerialFormat,
  SerialLineCoding,
  SerialLineEnding,
  SerialPortInfo,
  SerialSessionInfo,
  SerialViewOptions,
} from "../types/workbench";
import { AnsiText, stripAnsi } from "../utils/ansi";
import { configuredHighlightRules, detectLogLevelFormat, type LogHighlightRule } from "../utils/logHighlight";
import { useAdbLogOutput, type AdbLogStream } from "./useAdbLogOutput";
import { SerialBridgePanel, type BridgeSettingsHandle } from "./SerialBridgePanel";
import LogHistoryPage from "./LogHistoryPage";
import { LogProfileControls } from "./LogProfileControls";
import { BAUD_RATES, SerialPaneSettings } from "./SerialPaneSettings";
import { PaneSettingsPopover } from "./PaneSettingsPopover";
import { LogColorSettings } from "./LogColorSettings";
import { LogColorProvider, useLogColorSettings } from "../store/logColors";
import { LogCaptureSettings } from "./LogCaptureSettings";
import { layoutPatch, panePatch, sharedHighlightPatch, paneSettings as cliPaneSettings, settingsObject, type LogUiRequest } from "./logUiPaneSettings";
import { appendHexRows, hexToBase64, SERIAL_LINE_SUFFIX, type BufferedLine } from "./serialFormats";
import { findSerialPort, portHasName, readSerialPortBinding, type SerialPortBinding } from "./serialPortBinding";

interface SerialPageProps {
  activeWorkspace?: DeviceWorkspace | null;
  workspaces?: DeviceWorkspace[];
  adbDevices: AdbDevice[];
  selectedAdbSerial: string;
  onRefreshDevices: () => Promise<unknown>;
  onLog: (msg: string) => void;
}

type LogPanePanel = "search" | "command";

export interface SerialPaneState {
  paneId: string;
  pendingConnection?: string;
  workspaceId: string;
  profileId?: string;
  profileName?: string;
  label?: string;
  source: "serial" | "adb";
  adbSerial: string;
  adbCommand: string;
  lastAdbStream?: AdbLogStream;
  portName: string;
  connectedPortName?: string;
  serialBinding?: SerialPortBinding;
  baudRate: number;
  customBaud: boolean;
  coding: SerialLineCoding;
  charset: SerialCharset;
  receiveFormat: SerialFormat;
  sendFormat: SerialFormat;
  sessionId: string | null;
  connected: boolean;
  resumeConnected: boolean;
  connecting: boolean;
  stopping: boolean;
  dtr: boolean;
  rts: boolean;
  hidden: boolean;
  panel?: LogPanePanel;
  showTimestamps: boolean;
  ansiEnabled: boolean;
  highlightRules: LogHighlightRule[];
  levelColors: boolean;
  autoScroll: boolean;
  followPaused: boolean;
  followNewLines: number;
  filterOnly: boolean;
  searchQuery: string;
  lineEnding: SerialLineEnding;
  inputText: string;
  cmdHistory: Record<SerialFormat, string[]>;
  historyIndex: number;
  lines: BufferedLine[];
  hexRows: BufferedLine[];
  endsWithNewline: boolean;
  error: string | null;
}

const b64ToBytes = (b64: string): Uint8Array => {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
};

const decodeChunk = (bytes: Uint8Array, charset: SerialCharset): string => {
  try {
    if (charset === "latin1") {
      let out = "";
      for (const b of bytes) out += String.fromCharCode(b);
      return out;
    }
    return new TextDecoder(charset).decode(bytes);
  } catch {
    return new TextDecoder().decode(bytes);
  }
};

const defaultCoding = (): SerialLineCoding => ({
  data_bits: 8,
  stop_bits: 1,
  parity: "none",
  flow_control: "none",
});

const MAX_BUFFER_LINES = 4000;
const LOG_COLUMNS_KEY = "openix_log_columns";


const PANE_SETTING_KEYS = [
  "paneId", "pendingConnection", "workspaceId", "profileId", "profileName", "label", "source", "adbSerial", "adbCommand", "portName", "serialBinding", "baudRate", "customBaud",
  "coding", "charset", "receiveFormat", "sendFormat", "hidden", "showTimestamps",
  "ansiEnabled", "highlightRules", "levelColors", "autoScroll", "filterOnly", "searchQuery", "lineEnding", "resumeConnected",
] as const satisfies readonly (keyof SerialPaneState)[];

function loadPaneSettings(workspaceId: string): SerialPaneState[] | null {
  try {
    const saved: unknown = savedWorkspacePanes(workspaceId);
    if (!Array.isArray(saved)) return null;
    const ids = new Set<string>();
    return saved.flatMap((item) => {
      if (!item || (item.source !== "serial" && item.source !== "adb")) return [];
      const values = Object.fromEntries(PANE_SETTING_KEYS.filter((key) => key in item).map((key) => [key, item[key]]));
      const { paneId, ...settings } = values;
      const pane = { ...createPane(), ...settings };
      if (typeof paneId === "string" && paneId && !ids.has(paneId)) pane.paneId = paneId;
      ids.add(pane.paneId);
      pane.resumeConnected = values.resumeConnected === true;
      return [pane];
    });
  } catch {
    return null;
  }
}

function serializePaneSettings(panes: SerialPaneState[]): string {
  return JSON.stringify(panes.map((pane) =>
    Object.fromEntries(PANE_SETTING_KEYS.map((key) => [key, pane[key]]))
  ));
}

function formatNowTime(): string {
  const d = new Date();
  return d.toTimeString().slice(0, 8);
}

function createPane(portName = "", baudRate = 115200, label?: string): SerialPaneState {
  return {
    paneId: `pane-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    label,
    workspaceId: "",
    source: "serial",
    adbSerial: "",
    adbCommand: "",
    portName,
    baudRate,
    customBaud: !BAUD_RATES.includes(baudRate),
    coding: defaultCoding(),
    charset: "utf-8",
    receiveFormat: "text",
    sendFormat: "text",
    sessionId: null,
    connected: false,
    resumeConnected: false,
    connecting: false,
    stopping: false,
    dtr: false,
    rts: false,
    hidden: false,
    showTimestamps: true,
    ansiEnabled: true,
    highlightRules: [],
    levelColors: true,
    autoScroll: true,
    followPaused: false,
    followNewLines: 0,
    filterOnly: false,
    searchQuery: "",
    lineEnding: "lf",
    inputText: "",
    cmdHistory: { text: [], hex: [] },
    historyIndex: -1,
    lines: [],
    hexRows: [],
    endsWithNewline: true,
    error: null,
  };
}

function serialViewOptions(pane: SerialPaneState): SerialViewOptions {
  return {
    receive_format: pane.receiveFormat,
    send_format: pane.sendFormat,
    charset: pane.charset,
    line_ending: pane.lineEnding,
    auto_scroll: pane.autoScroll,
  };
}

function loadSerialView(options?: SerialViewOptions): Partial<SerialPaneState> {
  if (!options) return {};
  return {
    receiveFormat: options.receive_format,
    sendFormat: options.send_format,
    charset: options.charset,
    lineEnding: options.line_ending,
    autoScroll: options.auto_scroll,
  };
}

function paneLines(pane: SerialPaneState): BufferedLine[] {
  return pane.source === "serial" && pane.receiveFormat === "hex" ? pane.hexRows : pane.lines;
}

function createProfilePane(source: LogProfileSource): SerialPaneState {
  if (source.type === "serial") {
    const pane = createPane(source.port_name, source.baud_rate, source.label);
    return {
      ...pane,
      coding: source.line_coding ?? pane.coding,
      ...loadSerialView(source.serial_options),
      highlightRules: source.highlight_rules ?? [],
      levelColors: source.level_colors ?? true,
    };
  }
  const pane = { ...createPane("", 115200, source.label), source: "adb" as const, adbSerial: source.serial, adbCommand: source.command };
  return { ...pane, highlightRules: source.highlight_rules ?? [], levelColors: source.level_colors ?? true };
}

function normalizeAdbCommand(command: string): string {
  return command.trim().replace(/^adb\s+(?:shell\s+|(?=logcat(?:\s|$)))/, "");
}

function adbTarget(value: string, devices: AdbDevice[]): string {
  const device = resolveAdbDevice(value, devices);
  return device ? adbDeviceKey(device) : value;
}

function matchesProfilePane(
  pane: SerialPaneState,
  profilePane: SerialPaneState,
  selectedAdbSerial: string,
  adbDevices: AdbDevice[],
): boolean {
  if (pane.source !== profilePane.source) return false;
  return pane.source === "serial"
    ? pane.portName === profilePane.portName && pane.baudRate === profilePane.baudRate
    : adbTarget(pane.adbSerial || selectedAdbSerial, adbDevices) === adbTarget(profilePane.adbSerial, adbDevices) &&
        normalizeAdbCommand(pane.adbCommand) === normalizeAdbCommand(profilePane.adbCommand);
}

function emptyPane(pane: SerialPaneState): boolean {
  return pane.source === "serial" && !pane.label && !pane.portName && !pane.sessionId &&
    !pane.adbSerial && !pane.adbCommand && !pane.connecting && !pane.stopping && !pane.error &&
    !pane.lines.length && !pane.hexRows.length;
}

function attachLogSession(
  panes: SerialPaneState[],
  session: LogSession,
  selectedAdbSerial: string,
  ports: SerialPortInfo[],
  adbDevices: AdbDevice[],
): SerialPaneState[] {
  let index = panes.findIndex((pane) => pane.sessionId === session.id);
  const origin = session.origin;
  const sourcePane = {
    ...createProfilePane({ ...session, label: origin?.channel || session.label || "" }),
    workspaceId: origin?.workspace_id || "",
    profileId: origin?.profile_id || undefined,
    profileName: origin?.profile_name || undefined,
  };
  if (index < 0 && origin?.channel_id) {
    index = panes.findIndex((pane) => pane.workspaceId === sourcePane.workspaceId &&
      pane.paneId === origin.channel_id && !pane.sessionId);
  }
  const livePort = session.type === "serial" ? findSerialPort(ports, session.port_name) : undefined;
  if (index < 0) {
    const matches = (pane: SerialPaneState) => {
      if (pane.workspaceId !== sourcePane.workspaceId || pane.sessionId || pane.connecting || pane.stopping) return false;
      if (session.type === "serial" && livePort) {
        return pane.source === "serial" && pane.baudRate === session.baud_rate &&
          findSerialPort(ports, pane.portName, pane.serialBinding) === livePort;
      }
      return matchesProfilePane(pane, sourcePane, selectedAdbSerial, adbDevices);
    };
    if (origin?.channel || session.label) {
      index = panes.findIndex((pane) => pane.label === (origin?.channel || session.label) && matches(pane));
    }
    if (index < 0) index = panes.findIndex((pane) => pane.resumeConnected && matches(pane));
    if (index < 0) index = panes.findIndex(matches);
  }
  if (index < 0) index = panes.findIndex((pane) => emptyPane(pane) && pane.workspaceId === sourcePane.workspaceId && !pane.panel);

  const existing = panes[index];
  const next = {
    ...sourcePane,
    ...existing,
    label: existing?.label || sourcePane.label || undefined,
    profileId: sourcePane.profileId ?? existing?.profileId,
    profileName: sourcePane.profileName ?? existing?.profileName,
    source: sourcePane.source,
    sessionId: session.id,
    connected: true,
    resumeConnected: true,
    connecting: false,
    error: null,
    ...(session.type === "serial"
      ? {
          portName: existing?.portName || sourcePane.portName,
          connectedPortName: sourcePane.portName,
          serialBinding: existing?.serialBinding ?? readSerialPortBinding(livePort),
          baudRate: sourcePane.baudRate,
          customBaud: sourcePane.customBaud,
          coding: session.line_coding ?? existing?.coding ?? sourcePane.coding,
          ...((!existing || emptyPane(existing)) && loadSerialView(session.serial_options)),
        }
      : {
          adbSerial: sourcePane.adbSerial,
          adbCommand: existing?.adbCommand || sourcePane.adbCommand,
          ...(existing?.sessionId !== session.id && {
            lines: [],
            endsWithNewline: true,
            lastAdbStream: undefined,
          }),
        }),
    ...((!existing || emptyPane(existing)) && session.display_options && {
      highlightRules: session.display_options.highlight_rules,
      levelColors: session.display_options.level_colors,
    }),
  };
  return index < 0 ? [...panes, next] : panes.map((pane, i) => i === index ? next : pane);
}

function endLogSession(
  panes: SerialPaneState[],
  sessionId: string,
  error?: string | null,
  interrupted = false
): SerialPaneState[] {
  return panes.map((pane) => pane.sessionId === sessionId ? {
    ...pane, sessionId: null, connected: false, connecting: false, stopping: false,
    resumeConnected: interrupted && !pane.stopping,
    connectedPortName: undefined, dtr: false, rts: false, error: error || null,
  } : pane);
}

function adbDeviceAvailable(devices: AdbDevice[], serial: string): boolean {
  return adbDeviceOnline(resolveAdbDevice(serial, devices));
}

function appendChunkToLines(
  prevLines: BufferedLine[],
  endsWithNewline: boolean,
  chunk: string,
  timestamp: string
): { lines: BufferedLine[]; endsWithNewline: boolean; addedLines: number } {
  if (!chunk) return { lines: prevLines, endsWithNewline, addedLines: 0 };
  const ts = timestamp ? timestamp.slice(0, 12) : formatNowTime();
  const normalized = chunk.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const parts = normalized.split("\n");
  const next = prevLines.slice();
  let sequence = (next[next.length - 1]?.sequence ?? -1) + 1;

  let startIdx = 0;
  if (!endsWithNewline && next.length > 0) {
    next[next.length - 1] = {
      ...next[next.length - 1],
      text: next[next.length - 1].text + parts[0],
    };
    startIdx = 1;
  }

  let addedLines = 0;
  for (let i = startIdx; i < parts.length; i++) {
    // Skip trailing empty segment after final newline until real chars arrive
    if (i === parts.length - 1 && parts[i] === "") {
      continue;
    }
    next.push({ sequence: sequence++, ts, text: parts[i] });
    addedLines++;
  }

  const ended = normalized.endsWith("\n");
  const trimmed =
    next.length > MAX_BUFFER_LINES ? next.slice(next.length - MAX_BUFFER_LINES) : next;

  return { lines: trimmed, endsWithNewline: ended, addedLines };
}

export function SerialPage(props: SerialPageProps) {
  return (
    <LogColorProvider>
      <SerialPageContent {...props} />
    </LogColorProvider>
  );
}

function SerialPageContent({
  activeWorkspace,
  workspaces = [],
  adbDevices,
  selectedAdbSerial,
  onRefreshDevices,
  onLog,
}: SerialPageProps) {
  const { t, i18n } = useTranslation();
  const { rules: sharedHighlightRules, save: saveSharedHighlightRules } = useLogColorSettings();
  const isEn = i18n.language.startsWith("en");

  const [subView, setSubView] = useState<"live" | "logs" | "bridge" | "settings">("live");
  const [sessionsLoaded, setSessionsLoaded] = useState(false);
  const workspaceId = activeWorkspace?.id || "";
  const bridges = useRef(new Map<string, BridgeSettingsHandle>());
  const paneKey = workspacePanesKey(workspaceId);
  const profileKey = `openix_log_applied_profile:${workspaceId}`;
  const [appliedProfiles, setAppliedProfiles] = useState<Record<string, { id: string; name: string }>>(() => {
    try {
      const raw = localStorage.getItem(profileKey);
      const profile = raw === null
        ? JSON.parse(localStorage.getItem("openix_log_applied_profiles") || "{}")?.[workspaceId]
        : JSON.parse(raw);
      return profile ? { [workspaceId]: profile } : {};
    } catch { return {}; }
  });
  const appliedProfileRef = useRef(appliedProfiles);
  appliedProfileRef.current = appliedProfiles;
  const rememberProfile = (scope: string, profile: LogProfile) => {
    setAppliedProfiles((previous) => ({ ...previous, [scope]: { id: profile.id, name: profile.name } }));
  };
  useEffect(() => {
    localStorage.setItem(profileKey, JSON.stringify(appliedProfiles[workspaceId] ?? null));
  }, [appliedProfiles, workspaceId, profileKey]);
  const [paneSettings, setPaneSettings] = useState<{ paneId: string; anchor: HTMLButtonElement } | null>(null);
  const paneSettingsId = useId();
  const closePaneSettings = useCallback(() => setPaneSettings(null), []);
  useEffect(() => {
    if (subView !== "live") closePaneSettings();
  }, [subView, closePaneSettings]);
  const [bridgeSettingsHost, setBridgeSettingsHost] = useState<HTMLDivElement | null>(null);
  const showBridgeSettings = useRef(false);
  useLayoutEffect(() => {
    if (subView !== "settings" || !bridgeSettingsHost || !showBridgeSettings.current) return;
    showBridgeSettings.current = false;
    bridgeSettingsHost.scrollIntoView({ block: "start", inline: "nearest" });
    bridgeSettingsHost.focus({ preventScroll: true });
  }, [bridgeSettingsHost, subView]);
  const [enlargedPaneId, setEnlargedPaneId] = useState<string | null>(null);
  const readColumns = (id: string) => {
    const value = Number(localStorage.getItem(id ? `${LOG_COLUMNS_KEY}:${id}` : LOG_COLUMNS_KEY));
    return value === 3 || value === 4 ? value : 2;
  };
  const [columnCounts, setColumnCounts] = useState<Record<string, number>>({});
  const columnCount = columnCounts[workspaceId] ?? readColumns(workspaceId);
  const saveColumns = (id: string, columns: number) => {
    localStorage.setItem(id ? `${LOG_COLUMNS_KEY}:${id}` : LOG_COLUMNS_KEY, String(columns));
    setColumnCounts((previous) => ({ ...previous, [id]: columns }));
  };
  const [ports, setPorts] = useState<SerialPortInfo[]>([]);
  const boundSlot = (name: string) => !name ? undefined : activeWorkspace?.serial_ports.find((slot) => slot.port_name === name ||
    !!findSerialPort(ports, slot.port_name, slot.binding) && findSerialPort(ports, slot.port_name, slot.binding) === findSerialPort(ports, name));
  const [loadingPorts, setLoadingPorts] = useState(false);
  const [refreshingDevices, setRefreshingDevices] = useState(false);

  const [panes, setPanes] = useState<SerialPaneState[]>(() => {
    const saved = loadPaneSettings(workspaceId);
    if (saved) return saved;
    const slots = activeWorkspace?.serial_ports ?? [];
    return (slots.length ? slots.map((slot) => ({ ...createPane(slot.port_name, slot.baud_rate || 115200, slot.label), coding: slot.line_coding ?? defaultCoding(), serialBinding: slot.binding })) : [createPane()])
      .map((pane) => ({ ...pane, workspaceId }));
  });
  useEffect(() => {
    if (!activeWorkspace) return;
    setPanes((previous) => previous.map((pane) => {
      if (pane.sessionId) return pane;
      if (pane.pendingConnection && pane.source === "adb" && !pane.adbSerial) {
        const target = activeWorkspace.adb_targets?.find(slot => slot.label === pane.pendingConnection)?.target;
        return target ? { ...pane, adbSerial: target, pendingConnection: undefined } : pane;
      }
      if (pane.source !== "serial") return pane;
      if (pane.pendingConnection && !pane.portName) {
        const target = activeWorkspace.serial_ports.find(slot => slot.label === pane.pendingConnection);
        return target?.port_name ? { ...pane, portName: target.port_name, baudRate: target.baud_rate,
          coding: target.line_coding ?? defaultCoding(), serialBinding: target.binding, pendingConnection: undefined } : pane;
      }
      const slot = boundSlot(pane.portName);
      return slot ? { ...pane, baudRate: slot.baud_rate, customBaud: !BAUD_RATES.includes(slot.baud_rate),
        coding: slot.line_coding ?? defaultCoding(), serialBinding: slot.binding ?? pane.serialBinding } : pane;
    }));
  }, [activeWorkspace, ports]);
  const workspacePanes = panes;
  useEffect(() => {
    let mounted = true;
    const subscription = listen<DeviceWorkspace[]>("workspaces-changed", ({ payload }) => {
      if (!mounted) return;
      const ids = new Set(["", ...payload.map((entry) => entry.id)]);
      setPanes((previous) => previous.filter((pane) => ids.has(pane.workspaceId) || !!pane.sessionId));
      setAppliedProfiles((previous) => Object.fromEntries(Object.entries(previous).filter(([id]) => ids.has(id))));
    });
    return () => {
      mounted = false;
      void subscription.then((off) => off()).catch(() => {});
    };
  }, []);
  useEffect(() => {
    let mounted = true;
    let revision = 0;
    const reconcile = async () => {
      const request = ++revision;
      const list = await invoke<LogProfile[]>("log_profiles_list");
      if (!mounted || request !== revision) return;
      const byId = new Map(list.map((profile) => [profile.id, profile]));
      setAppliedProfiles((previous) => Object.fromEntries(Object.entries(previous).flatMap(([scope, saved]) => {
        const profile = byId.get(saved.id);
        return profile ? [[scope, { id: profile.id, name: profile.name }]] : [];
      })));
      setPanes((previous) => previous.map((pane) => {
        if (!pane.profileId) return pane;
        const profile = byId.get(pane.profileId);
        return profile?.name === pane.profileName ? pane : {
          ...pane, profileId: profile?.id, profileName: profile?.name,
        };
      }));
    };
    const subscription = listen("log-profiles-changed", () => {
      void reconcile().catch((cause) => onLog(String(cause)));
    });
    return () => {
      mounted = false;
      void subscription.then((off) => off()).catch(() => {});
    };
  }, [onLog]);
  const runningCount = workspacePanes.filter(pane => pane.connected).length;

  const paneSettingsSnapshot = serializePaneSettings(panes);
  useLayoutEffect(() => {
    try {
      if (localStorage.getItem(paneKey) !== paneSettingsSnapshot) {
        localStorage.setItem(paneKey, paneSettingsSnapshot);
      }
    } catch (error) {
      onLog(`Failed to save log pane settings: ${String(error)}`);
    }
  }, [paneSettingsSnapshot, paneKey, onLog]);

  const scrollRefs = useRef<Record<string, HTMLDivElement>>({});
  const formatScrollPositions = useRef<Record<string, Partial<Record<SerialFormat, number>>>>({});
  const searchMatchPositions = useRef<Record<string, number>>({});
  const pendingFormatScroll = useRef(new Map<string, symbol>());
  const gridRef = useRef<HTMLDivElement>(null);
  const gridScrollBeforeEnlarge = useRef<number | null>(null);
  const newPaneId = useRef<string | null>(null);
  const panesRef = useRef(panes);
  panesRef.current = panes;
  const portsRef = useRef(ports);
  portsRef.current = ports;
  const selectedAdbSerialRef = useRef(selectedAdbSerial);
  selectedAdbSerialRef.current = selectedAdbSerial;
  const adbDevicesRef = useRef(adbDevices);
  adbDevicesRef.current = adbDevices;
  const pendingSessionSnapshot = useRef<Set<string> | null>(null);
  const restoreSerialRef = useRef<(ports: SerialPortInfo[]) => void>(() => {});
  const serialRestoreAttempts = useRef(new Map<string, string>());
  const restoreAdbRef = useRef<(devices: AdbDevice[]) => void>(() => {});
  const cliSettingsHandler = useRef<(request: LogUiRequest) => Promise<unknown>>(async () => null);

  const refreshPorts = useCallback(async (quiet = false) => {
    if (!quiet) setLoadingPorts(true);
    try {
      const list = await invoke<SerialPortInfo[]>("serial_list_ports");
      const discovered = Array.isArray(list) ? list : [];
      setPorts(activeWorkspace ? workspaceSerialPorts(activeWorkspace, discovered) : discovered);
    } catch (err) {
      if (!quiet) onLog(`serial_list_ports error: ${String(err)}`);
    } finally {
      if (!quiet) setLoadingPorts(false);
    }
  }, [onLog, activeWorkspace]);

  const syncExistingSessions = useCallback(async () => {
    const changedIds = new Set<string>();
    pendingSessionSnapshot.current = changedIds;
    try {
      const sessions = await invoke<LogSession[]>("log_sessions_list");
      if (!Array.isArray(sessions) || pendingSessionSnapshot.current !== changedIds) return false;
      // 先收到的实时事件比会话列表的快照更新，优先采用实时状态。
      const unchanged = sessions.filter((session) => (session.origin?.workspace_id || "") === workspaceId && !changedIds.has(session.id));
      flushSync(() => setPanes((prev) => unchanged.reduce(
        (next, session) => attachLogSession(next, session, selectedAdbSerialRef.current, portsRef.current, adbDevicesRef.current), prev
      )));
      return true;
    } catch (error) {
      onLog(`log_sessions_list error: ${String(error)}`);
      return false;
    } finally {
      if (pendingSessionSnapshot.current === changedIds) pendingSessionSnapshot.current = null;
    }
  }, [onLog, workspaceId]);

  const refreshExistingSessions = useCallback(async () => {
    await syncExistingSessions();
  }, [syncExistingSessions]);

  useEffect(() => {
    refreshPorts();
  }, [refreshPorts]);

  const waitingForSerial = panes.some((pane) => pane.source === "serial" && pane.resumeConnected && !pane.connected);
  useEffect(() => {
    if (!sessionsLoaded || !waitingForSerial) return;
    void refreshPorts(true);
    const timer = setInterval(() => void refreshPorts(true), 3000);
    return () => clearInterval(timer);
  }, [refreshPorts, sessionsLoaded, waitingForSerial]);

  useEffect(() => {
    setPanes((current) => {
      const learned = current.map((pane) => {
        if (pane.source !== "serial" || !pane.connectedPortName || pane.serialBinding) return pane;
        const binding = readSerialPortBinding(findSerialPort(ports, pane.connectedPortName));
        return binding ? { ...pane, serialBinding: binding } : pane;
      });
      return learned.some((pane, index) => pane !== current[index]) ? learned : current;
    });
    if (sessionsLoaded) restoreSerialRef.current(ports);
  }, [ports, sessionsLoaded]);

  const refreshSources = async () => {
    setRefreshingDevices(true);
    try {
      await Promise.all([refreshPorts(), onRefreshDevices()]);
    } finally {
      setRefreshingDevices(false);
    }
  };

  // Charset decoder state per pane (TextDecoder keeps incomplete multibyte
  // trailing bytes between chunks internally via stream: true)
  const decoderRefs = useRef<Record<string, { decoder: TextDecoder | null; charset: SerialCharset }>>({});

  const getDecoder = (paneId: string, charset: SerialCharset) => {
    let entry = decoderRefs.current[paneId];
    if (!entry || entry.charset !== charset) {
      entry = {
        decoder: charset === "latin1" ? null : new TextDecoder(charset, { fatal: false }),
        charset,
      };
      decoderRefs.current[paneId] = entry;
    }
    return entry;
  };

  const clearDecoder = useCallback((paneId: string) => {
    delete decoderRefs.current[paneId];
  }, []);

  // Listen to serial-data events
  useEffect(() => {
    const listener = listen<SerialDataPayload>("serial-data", (event) => {
      const payload = event.payload;
      if (!payload || !panesRef.current.some((pane) => pane.sessionId === payload.session_id)) return;
      setPanes((prev) =>
        prev.map((pane) => {
          if (pane.source !== "serial" || pane.sessionId !== payload.session_id) return pane;
          // Prefer raw bytes decoded with the pane charset; fall back to backend lossy chunk.
          let text = payload.chunk;
          let hexRows = pane.hexRows;
          if (payload.data_base64 && payload.data_base64.length > 0) {
            try {
              const bytes = b64ToBytes(payload.data_base64);
              hexRows = appendHexRows(hexRows, bytes, payload.timestamp ? payload.timestamp.slice(0, 12) : formatNowTime());
              if (pane.charset === "latin1") {
                text = decodeChunk(bytes, pane.charset);
              } else {
                const entry = getDecoder(pane.paneId, pane.charset);
                // stream: true retains incomplete multibyte trailing bytes
                text = entry.decoder!.decode(bytes, { stream: true });
              }
            } catch {
              text = payload.chunk;
            }
          }
          const updated = appendChunkToLines(
            pane.lines,
            pane.endsWithNewline,
            text,
            payload.timestamp
          );
          return {
            ...pane,
            lines: updated.lines,
            hexRows,
            endsWithNewline: updated.endsWithNewline,
            followNewLines: pane.followPaused
              ? pane.followNewLines + updated.addedLines
              : 0,
          };
        })
      );
    });
    return () => {
      void listener.then((unlisten) => unlisten()).catch(() => {});
    };
  }, []);

  const onAdbChunk = useCallback((id: string, text: string, timestamp: string, stream: AdbLogStream) => {
    setPanes((prev) => prev.map((pane) => {
      if (pane.source !== "adb" || pane.sessionId !== id) return pane;
      const startsAnotherStream = pane.lastAdbStream !== undefined && pane.lastAdbStream !== stream;
      const updated = appendChunkToLines(
        pane.lines,
        pane.endsWithNewline || startsAnotherStream,
        text,
        timestamp
      );
      return {
        ...pane,
        ...updated,
        lastAdbStream: stream,
        followNewLines: pane.followPaused
          ? pane.followNewLines + updated.addedLines
          : 0,
      };
    }));
  }, []);

  const ownsSession = useCallback((id: string) => panesRef.current.some((pane) => pane.sessionId === id), []);
  const adbOutput = useAdbLogOutput(onAdbChunk, ownsSession);

  useEffect(() => {
    let mounted = true;
    const subscription = listen<LogSessionChange>("log-sessions-changed", ({ payload }) => {
      if (!mounted) return;
      const { kind, session, error } = payload;
      if ((session.origin?.workspace_id || "") !== workspaceId) return;
      pendingSessionSnapshot.current?.add(session.id);
      if (kind === "started") {
        flushSync(() => setPanes((prev) => attachLogSession(
          prev, session, selectedAdbSerialRef.current, portsRef.current, adbDevicesRef.current,
        )));
        return;
      }
      const pane = panesRef.current.find((item) => item.sessionId === session.id);
      if (pane?.source === "serial") clearDecoder(pane.paneId);
      const interrupted = kind === "interrupted";
      flushSync(() => setPanes((prev) => endLogSession(prev, session.id, interrupted ? null : error, interrupted)));
    });
    void subscription.catch(() => {}).then(async () => {
      if (!mounted) return;
      if (await syncExistingSessions() && mounted) setSessionsLoaded(true);
    });
    return () => {
      mounted = false;
      pendingSessionSnapshot.current = null;
      void subscription.then((unlisten) => unlisten()).catch(() => {});
    };
  }, [clearDecoder, syncExistingSessions, workspaceId]);

  useEffect(() => {
    if (sessionsLoaded && adbOutput.ready) restoreAdbRef.current(adbDevices);
  }, [adbDevices, adbOutput.ready, sessionsLoaded]);

  useEffect(() => {
    let mounted = true;
    if (!sessionsLoaded) return;
    let queue = Promise.resolve();
    const subscription = getCurrentWindow().listen<LogUiRequest>("log-ui-request", ({ payload }) => {
      queue = queue.then(async () => {
        if (!mounted) return;
        let value: unknown = null;
        let error: string | null = null;
        try {
          value = await cliSettingsHandler.current(payload);
        } catch (cause) {
          error = cause instanceof Error ? cause.message : String(cause);
        }
        await invoke("log_ui_reply", { id: payload.id, value, error });
      }).catch((error) => onLog(`log_ui_reply error: ${String(error)}`));
    });
    void subscription.then(() => { if (mounted) return invoke("log_ui_ready"); }).catch((error) => onLog(`log-ui-request error: ${String(error)}`));
    return () => {
      mounted = false;
      void subscription.then((unlisten) => unlisten()).catch(() => {});
    };
  }, [onLog, sessionsLoaded]);

  useLayoutEffect(() => {
    for (const pane of panes) {
      const el = scrollRefs.current[pane.paneId];
      if (!el || pane.hidden || !el.clientHeight) continue;
      const pendingFormat = pendingFormatScroll.current.get(pane.paneId);
      if (pendingFormat) {
        el.scrollTop = pane.autoScroll && !pane.followPaused
          ? el.scrollHeight : formatScrollPositions.current[pane.paneId]?.[pane.receiveFormat] ?? 0;
        requestAnimationFrame(() => requestAnimationFrame(() => {
          if (pendingFormatScroll.current.get(pane.paneId) === pendingFormat) {
            pendingFormatScroll.current.delete(pane.paneId);
          }
        }));
      }
    }
    if (newPaneId.current && panes.some((pane) => pane.paneId === newPaneId.current)) {
      const grid = gridRef.current;
      if (grid) grid.scrollTop = grid.scrollHeight;
      newPaneId.current = null;
    }
  }, [panes, enlargedPaneId, subView]);

  const updatePane = useCallback((paneId: string, patch: Partial<SerialPaneState>) => {
    setPanes((prev) => prev.map((p) => (p.paneId === paneId ? { ...p, ...patch } : p)));
  }, []);

  const rememberReceivePosition = (pane: SerialPaneState) => {
    const element = scrollRefs.current[pane.paneId];
    if (element?.clientHeight) {
      const positions = formatScrollPositions.current[pane.paneId] ?? {};
      positions[pane.receiveFormat] = element.scrollTop;
      formatScrollPositions.current[pane.paneId] = positions;
    }
  };

  const handleReceiveScroll = (pane: SerialPaneState, element: HTMLDivElement) => {
    if (!pane.autoScroll || pendingFormatScroll.current.has(pane.paneId)) return;
    const scrollable = element.scrollHeight > element.clientHeight;
    if (!scrollable) return;
    const paused = !isAtLogEnd(element);
    if (paused !== pane.followPaused) updatePane(pane.paneId, { followPaused: paused, ...(paused ? {} : { followNewLines: 0 }) });
  };

  const jumpToLatest = (pane: SerialPaneState) => {
    const element = scrollRefs.current[pane.paneId];
    if (element) element.scrollTop = element.scrollHeight;
    if (pane.followPaused) updatePane(pane.paneId, { followPaused: false, followNewLines: 0 });
  };

  const findMatch = (pane: SerialPaneState, direction: -1 | 1) => {
    const query = pane.searchQuery.trim().toLowerCase();
    if (!query) return;
    const matchingIndexes = paneLines(pane).flatMap((line, index) =>
      stripAnsi(line.text).toLowerCase().includes(query) ? [index] : []
    );
    if (!matchingIndexes.length) return;
    const current = searchMatchPositions.current[pane.paneId] ?? (direction > 0 ? -1 : 0);
    const next = (current + direction + matchingIndexes.length) % matchingIndexes.length;
    searchMatchPositions.current[pane.paneId] = next;
    const line = scrollRefs.current[pane.paneId]?.querySelector<HTMLElement>(`[data-log-line="${matchingIndexes[next]}"]`);
    line?.scrollIntoView({ block: "center" });
  };

  const handleLoadLogProfile = (profile: LogProfile, scope = workspaceId) => {
    if (profile.workspace_id && profile.workspace_id !== scope) throw new Error(t("logWorkspace.otherProfile"));
    if (!bridges.current.get(scope)?.loadProfile(profile)) {
      throw new Error(t("multiLog.profiles.stopBridgeToLoad"));
    }
    const sources = [...profile.sources];
    if (profile.bridge) {
      for (const endpoint of [profile.bridge.first, profile.bridge.second]) {
        if (!sources.some((entry) => entry.type === "serial" && entry.port_name === endpoint.port_name)) {
          sources.push({ type: "serial", ...endpoint });
        }
      }
    }
    const profilePanes = sources.map((source) => {
      const pane = { ...createProfilePane(source), workspaceId: scope, profileId: profile.id, profileName: profile.name };
      return source.type === "adb" ? { ...pane, adbSerial: adbTarget(source.serial, adbDevices) } : pane;
    });
    setPanes((previous) => {
      const next = previous.filter((pane) => pane.workspaceId === scope &&
        (pane.sessionId || pane.resumeConnected || pane.connecting || pane.stopping || !pane.profileId || pane.profileId === profile.id));
      const claimed = new Set<string>();
      for (const [index, profilePane] of profilePanes.entries()) {
        const source = sources[index];
        const matches = (pane: SerialPaneState) => !claimed.has(pane.paneId) && matchesProfilePane(pane, profilePane, selectedAdbSerial, adbDevices);
        const activeIndex = next.findIndex((pane) => (pane.sessionId !== null || pane.connecting) && matches(pane));
        const matchingIndex = activeIndex >= 0 ? activeIndex : next.findIndex(matches);
        if (matchingIndex >= 0) {
          const pane = next[matchingIndex];
          claimed.add(pane.paneId);
          next[matchingIndex] = {
            ...pane,
            profileId: profile.id, profileName: profile.name, label: profilePane.label,
            highlightRules: profilePane.highlightRules,
            levelColors: profilePane.levelColors,
            ...(pane.source === "adb" && { adbSerial: profilePane.adbSerial }),
            ...(source.type === "serial" && {
              ...loadSerialView(source.serial_options),
              ...(!pane.sessionId && source.line_coding && { coding: source.line_coding }),
            }),
          };
        } else {
          claimed.add(profilePane.paneId);
          const emptyIndex = next.findIndex(emptyPane);
          if (emptyIndex >= 0) next[emptyIndex] = profilePane;
          else next.push(profilePane);
        }
      }
      return [...previous.filter((pane) => pane.workspaceId !== scope),
        ...next.filter((pane) => claimed.has(pane.paneId) || pane.sessionId || pane.resumeConnected || (!pane.profileId && !emptyPane(pane)))];
    });
    rememberProfile(scope, profile);
    onLog(t("multiLog.profiles.loaded", { name: profile.name }));
  };

  const handleConnect = async (pane: SerialPaneState, restorePort?: SerialPortInfo) => {
    if (pane.source !== "serial" || pane.connected || pane.connecting) return;
    const slot = boundSlot(pane.portName);
    const resolved = restorePort ?? (slot && findSerialPort(ports, slot.port_name, slot.binding));
    const port = resolved && !portHasName(resolved, pane.portName) ? resolved.port_name : pane.portName;
    if (activeWorkspace && port && !findSerialPort(ports, port, pane.serialBinding)) {
      updatePane(pane.paneId, { error: t("logWorkspace.portUnavailable") });
      return;
    }
    if (!port) {
      updatePane(pane.paneId, {
        resumeConnected: false,
        error: isEn ? "Please select a serial port" : "请先选择串口设备",
      });
      return;
    }
    const requestedId = `serial-${pane.paneId}-${Date.now()}`;
    clearDecoder(pane.paneId);
    updatePane(pane.paneId, { connecting: true, error: null, sessionId: requestedId, panel: undefined });
    try {
      const session = await invoke<SerialSessionInfo>("serial_open", {
        sessionId: requestedId,
        origin: paneOrigin(pane),
        portName: port,
        baudRate: pane.baudRate,
        lineCoding: pane.coding,
        serialOptions: serialViewOptions(pane),
      });
      setPanes((prev) => prev.map((current) => current.sessionId === requestedId ? {
        ...current, sessionId: session.id, connected: true, connecting: false,
        connectedPortName: session.port_name, baudRate: session.baud_rate, resumeConnected: true,
      } : current));
      if (panesRef.current.some((current) => current.sessionId === requestedId)) {
        serialRestoreAttempts.current.delete(pane.paneId);
      }
      onLog(
        isEn
          ? `Serial opened: ${port} @ ${pane.baudRate}`
          : `串口已连接: ${port} @ ${pane.baudRate}`
      );
      return session.id;
    } catch (err) {
      const msg = String(err);
      setPanes((prev) => endLogSession(prev, requestedId, msg, !!restorePort));
      onLog(`serial_open error: ${msg}`);
    }
  };

  const workspacePanePatch = (values: Record<string, unknown>, pane: SerialPaneState) => {
    const patch = panePatch(values, pane, BAUD_RATES);
    if (!activeWorkspace) {
      if (patch.portName !== undefined || patch.adbSerial !== undefined) {
        throw new Error("Open a device workspace to bind a new connection");
      }
      return patch;
    }
    if (patch.baudRate !== undefined || patch.coding !== undefined) {
      throw new Error("Set baud rate and line coding on the workspace connection using workspace-save");
    }
    if (patch.portName) {
      const slot = boundSlot(patch.portName);
      if (!slot) throw new Error(t("logWorkspace.portUnavailable"));
      Object.assign(patch, { portName: slot.port_name, baudRate: slot.baud_rate, coding: slot.line_coding ?? defaultCoding(), serialBinding: slot.binding });
    }
    if (patch.adbSerial && !workspaceAdbSlots(activeWorkspace).some((slot) => slot.target === patch.adbSerial)
      && !resolveAdbDevice(patch.adbSerial, adbDevices)) {
      throw new Error(t("logWorkspace.portUnavailable"));
    }
    return patch;
  };

  cliSettingsHandler.current = async ({ action, params }) => {
    const { workspace_id: requested, ...values } = settingsObject(params, action);
    const scope = requested === undefined ? workspaceId : requested === null ? "" : requested;
    if (scope !== workspaceId) {
      throw new Error(`Unknown workspace: ${String(scope)}`);
    }
    const bridge = bridges.current.get(scope);
    if (!bridge) throw new Error("Log settings are still loading");
    const scoped = () => panesRef.current.filter((pane) => pane.workspaceId === scope);
    let columns = columnCounts[scope] ?? readColumns(scope);
    let highlightRules = sharedHighlightRules;
    switch (action) {
      case "get":
        if (Object.keys(values).length) throw new Error("get does not accept settings");
        break;
      case "pane-add": {
        const profile = appliedProfiles[scope];
        if (!activeWorkspace) throw new Error("Open a device workspace to add a channel");
        const pane = { ...createPane(), workspaceId: scope, profileId: profile?.id, profileName: profile?.name };
        const patch = workspacePanePatch(values, pane);
        flushSync(() => setPanes((previous) => [...previous, { ...pane, ...patch }]));
        break;
      }
      case "pane-copy":
      case "pane-start":
      case "pane-stop":
      case "pane-remove": {
        const pane = scoped().find((entry) => entry.paneId === values.pane_id);
        if (!pane) throw new Error(`Unknown pane in workspace: ${values.pane_id}`);
        if (Object.keys(values).some((key) => key !== "pane_id")) throw new Error("Expected pane_id only");
        if (action === "pane-start") {
          if (pane.connecting || pane.stopping) throw new Error("Capture is changing state");
          if (!pane.connected) {
            const sid = pane.source === "serial" ? await handleConnect(pane) : await handleStartAdb(pane);
            if (!sid) throw new Error(panesRef.current.find((entry) => entry.paneId === pane.paneId)?.error || "Could not start capture");
          }
          flushSync(() => setPanes((previous) => [...previous]));
        } else if (action === "pane-stop") {
          if (pane.connecting || pane.stopping) throw new Error("Capture is changing state");
          if (pane.sessionId && !(await handleDisconnect(pane))) throw new Error("Could not stop capture");
          flushSync(() => updatePane(pane.paneId, { resumeConnected: false }));
        } else if (action === "pane-copy") {
          const copy = copyPane(pane);
          flushSync(() => setPanes((previous) => [...previous, copy]));
        } else {
          if (!(await handleRemovePane(pane))) throw new Error("Could not remove the pane");
          flushSync(() => setPanes((previous) => [...previous]));
        }
        break;
      }
      case "profile-load": {
        const profiles = await invoke<LogProfile[]>("log_profiles_list");
        const profile = profiles.find((entry) => entry.id === values.profile_id);
        if (!profile) throw new Error(`Unknown profile: ${values.profile_id}`);
        flushSync(() => handleLoadLogProfile(profile, scope));
        break;
      }
      case "pane-set": {
        if (typeof values.pane_id !== "string" || !values.pane_id) {
          throw new Error("pane_id must be a nonempty pane ID");
        }
        const pane = scoped().find((item) => item.paneId === values.pane_id);
        if (!pane) throw new Error(`Unknown pane: ${values.pane_id}`);
        const patch = workspacePanePatch(values, pane);
        const apply = (current: SerialPaneState[]) =>
          current.map((item) => item.paneId === pane.paneId ? { ...item, ...patch } : item);
        localStorage.setItem(paneKey, serializePaneSettings(apply(panesRef.current)));
        if (patch.receiveFormat && patch.receiveFormat !== pane.receiveFormat) {
          rememberReceivePosition(pane);
          pendingFormatScroll.current.set(pane.paneId, Symbol());
        }
        if (patch.source && patch.source !== pane.source) clearDecoder(pane.paneId);
        flushSync(() => {
          setPanes(apply);
          if (patch.hidden) {
            setEnlargedPaneId((current) => current === pane.paneId ? null : current);
            setPaneSettings((current) => current?.paneId === pane.paneId ? null : current);
          }
        });
        break;
      }
      case "layout-set": {
        const patch = layoutPatch(values, scoped());
        if (patch.columns !== undefined) columns = patch.columns;
        const order = patch.order;
        const reorder = (current: SerialPaneState[]) => {
          const byId = new Map(current.map((pane) => [pane.paneId, pane]));
          return [...(order ?? []).flatMap((id) => {
            const pane = byId.get(id);
            byId.delete(id);
            return pane ? [pane] : [];
          }), ...byId.values()];
        };
        if (order) localStorage.setItem(paneKey, serializePaneSettings(reorder(panesRef.current)));
        flushSync(() => {
          if (patch.columns !== undefined) saveColumns(scope, columns);
          if (order) setPanes(reorder);
        });
        break;
      }
      case "highlight-set":
        highlightRules = sharedHighlightPatch(values);
        flushSync(() => saveSharedHighlightRules(highlightRules));
        break;
      case "bridge-set":
        await bridge.setSettings(values);
        break;
      default:
        throw new Error(`Unknown log settings action: ${action}`);
    }
    return {
      workspace_id: scope || null, profile_id: appliedProfileRef.current[scope]?.id ?? null,
      panes: scoped().map(cliPaneSettings), columns, bridge: bridge.getSettings(),
      shared_highlight_rules: configuredHighlightRules(highlightRules),
    };
  };

  const adbDeviceForPane = (pane: SerialPaneState) =>
    pane.pendingConnection && !pane.adbSerial ? "" : adbTarget(pane.adbSerial || workspaces.find((ws) => ws.id === pane.workspaceId)?.adb_serial
      || (pane.workspaceId === workspaceId ? selectedAdbSerial : ""), adbDevices);

  const handleStartAdb = async (pane: SerialPaneState, serial = adbDeviceForPane(pane)) => {
    if (activeWorkspace && !adbDeviceAvailable(adbDevices, serial)) {
      updatePane(pane.paneId, { error: t("logWorkspace.portUnavailable") });
      return;
    }
    const command = pane.adbCommand.trim();
    if (!serial || !command || !adbOutput.ready || pane.sessionId) return;
    const sessionId = `adb-log-${pane.paneId}-${Date.now()}`;
    updatePane(pane.paneId, {
      sessionId,
      adbSerial: serial,
      connecting: true,
      panel: undefined,
      error: null,
      lines: pane.resumeConnected ? pane.lines : [],
      endsWithNewline: true,
      lastAdbStream: undefined,
    });
    try {
      await invoke("adb_log_open", { sessionId, serial, command, origin: paneOrigin(pane) });
      setPanes((prev) => prev.map((current) => current.sessionId === sessionId
        ? { ...current, connected: true, connecting: false, resumeConnected: true }
        : current));
      return sessionId;
    } catch (err) {
      adbOutput.forget(sessionId);
      setPanes((prev) => endLogSession(prev, sessionId, String(err)));
    }
  };

  restoreSerialRef.current = (available) => {
    const attempts = serialRestoreAttempts.current;
    for (const pane of panesRef.current) {
      if (pane.source !== "serial" || !pane.resumeConnected) {
        attempts.delete(pane.paneId);
        continue;
      }
      if (pane.sessionId) continue;
      const port = findSerialPort(available, pane.portName, pane.serialBinding);
      if (!port) {
        attempts.delete(pane.paneId);
      } else if (attempts.get(pane.paneId) !== port.port_name) {
        attempts.set(pane.paneId, port.port_name);
        void handleConnect(pane, port);
      }
    }
  };

  restoreAdbRef.current = (devices) => {
    for (const pane of panesRef.current) {
      if (pane.source !== "adb" || !pane.resumeConnected || pane.sessionId) continue;
      if (adbSerialAmbiguous(pane.adbSerial, devices)) {
        updatePane(pane.paneId, { resumeConnected: false, error: t("multiLog.adbSerialAmbiguous") });
      } else if (adbDeviceAvailable(devices, pane.adbSerial)) {
        void handleStartAdb(pane, adbTarget(pane.adbSerial, devices));
      }
    }
  };

  const handleDisconnect = async (pane: SerialPaneState): Promise<boolean> => {
    if (!pane.sessionId || pane.stopping) return false;
    const sessionId = pane.sessionId;
    updatePane(pane.paneId, { stopping: true });
    try {
      await invoke("log_session_stop", { sessionId });
      if (pane.source === "serial") {
        clearDecoder(pane.paneId);
        onLog(isEn ? `Serial closed: ${pane.portName}` : `串口已断开: ${pane.portName}`);
      }
      setPanes((prev) => endLogSession(prev, sessionId));
      return true;
    } catch (err) {
      const msg = String(err);
      setPanes((prev) => prev.map((current) => current.sessionId === sessionId
        ? { ...current, stopping: false, error: msg }
        : current));
      onLog(`log_session_stop error: ${msg}`);
      return false;
    }
  };

  const handleConnectAllWorkspace = async () => {
    for (const { paneId } of workspacePanes) {
      const pane = panesRef.current.find((item) => item.paneId === paneId);
      if (pane?.source === "serial" && !pane.connected && !pane.connecting && !pane.stopping && pane.portName) {
        await handleConnect(pane);
      }
    }
  };

  const handleToggleSignal = async (pane: SerialPaneState, kind: "dtr" | "rts") => {
    if (!pane.sessionId || !pane.connected) return;
    const nextDtr = kind === "dtr" ? !pane.dtr : pane.dtr;
    const nextRts = kind === "rts" ? !pane.rts : pane.rts;
    try {
      await invoke("serial_set_signals", {
        sessionId: pane.sessionId,
        dtr: nextDtr,
        rts: nextRts,
      });
      updatePane(pane.paneId, { dtr: nextDtr, rts: nextRts });
    } catch (err) {
      const msg = String(err);
      updatePane(pane.paneId, { error: msg });
      onLog(`serial_set_signals error: ${msg}`);
    }
  };

  const handleSendCommand = async (pane: SerialPaneState) => {
    if (!pane.sessionId || !pane.connected) return;
    const raw = pane.inputText;
    try {
      if (pane.sendFormat === "hex") {
        const dataBase64 = hexToBase64(raw);
        if (dataBase64 === null) {
          updatePane(pane.paneId, { error: t("multiLog.hexError") });
          return;
        }
        if (!dataBase64) return;
        await invoke("serial_write_bytes", { sessionId: pane.sessionId, dataBase64 });
      } else {
        const data = raw + SERIAL_LINE_SUFFIX[pane.lineEnding];
        if (!data) return;
        await invoke("serial_write", { sessionId: pane.sessionId, data });
      }
      const history = pane.cmdHistory[pane.sendFormat];
      const nextHistory =
        raw.trim() && history[0] !== raw ? [raw, ...history].slice(0, 50) : history;
      updatePane(pane.paneId, {
        inputText: "",
        cmdHistory: { ...pane.cmdHistory, [pane.sendFormat]: nextHistory },
        historyIndex: -1,
        error: null,
      });
    } catch (err) {
      const msg = String(err);
      updatePane(pane.paneId, { error: msg });
      onLog(`serial_write error: ${msg}`);
    }
  };

  const handleExportLog = async (pane: SerialPaneState) => {
    const content = paneLines(pane)
      .map((l) => (pane.showTimestamps ? `[${l.ts}] ${stripAnsi(l.text)}` : stripAnsi(l.text)))
      .join("\n");
    try {
      const source = pane.source === "adb" ? `adb-${pane.adbSerial}` : pane.portName || "serial";
      const defaultName = `${source.replace(/[^a-zA-Z0-9_-]/g, "_")}_${Date.now()}.log`;
      const path = await save({
        defaultPath: defaultName,
        filters: [{ name: "Log Files", extensions: ["log", "txt"] }],
      });
      if (path) {
        await writeTextFile(path, content);
        onLog(t("multiLog.exported", { path }));
      }
    } catch (err) {
      onLog(`Export log error: ${String(err)}`);
    }
  };

  const handleAddPane = () => {
    const profile = appliedProfiles[workspaceId];
    const pane = { ...createPane(), workspaceId, profileId: profile?.id, profileName: profile?.name };
    newPaneId.current = pane.paneId;
    setEnlargedPaneId(null);
    setPanes((prev) => [...prev, pane]);
  };

  const copyPane = (source: SerialPaneState) => {
    const settings = Object.fromEntries(PANE_SETTING_KEYS.map((key) => [key, source[key]]));
    const pane = createPane();
    return { ...pane, ...settings, paneId: pane.paneId, label: t("logWorkspace.copyName", { name: paneName(source) }),
      resumeConnected: false, hidden: false };
  };
  const handleRemovePane = async (pane: SerialPaneState) => {
    if (pane.connecting || pane.stopping) return false;
    if (pane.connected && pane.sessionId && !(await handleDisconnect(pane))) return false;
    delete formatScrollPositions.current[pane.paneId];
    pendingFormatScroll.current.delete(pane.paneId);
    setEnlargedPaneId((id) => id === pane.paneId ? null : id);
    setPaneSettings((current) => current?.paneId === pane.paneId ? null : current);
    setPanes((prev) => prev.filter((p) => p.paneId !== pane.paneId));
    return true;
  };

  const visiblePanes = useMemo(() => workspacePanes.filter((p) => !p.hidden), [workspacePanes]);
  const enlarged = visiblePanes.some((pane) => pane.paneId === enlargedPaneId);
  const displayedPaneCount = enlarged ? 1 : visiblePanes.length;
  const columns = Math.max(1, Math.min(columnCount, displayedPaneCount));
  const compactHeader = columns > 2;
  const iconPadding = compactHeader ? "px-0.5 py-1" : "p-1.5";
  const hiddenPanes = workspacePanes.filter((pane) => pane.hidden);
  const settingsPane = visiblePanes.find((pane) => pane.paneId === paneSettings?.paneId);
  const paneName = (pane: SerialPaneState) =>
    pane.label?.trim() || t("multiLog.paneName", { number: panes.filter((entry) => entry.workspaceId === pane.workspaceId).indexOf(pane) + 1 });
  const paneOrigin = (pane: SerialPaneState): LogOrigin => ({
    workspace_id: pane.workspaceId || undefined,
    workspace_name: workspaces.find((ws) => ws.id === pane.workspaceId)?.name,
    profile_id: pane.profileId, profile_name: pane.profileName,
    channel_id: pane.paneId, channel: paneName(pane),
  });
  const logProfileSnapshot = () => {
    const labels = new Set<string>();
    const sources: LogProfileSource[] = [];
    for (const pane of workspacePanes) {
      const serial = adbDeviceForPane(pane).trim();
      const command = pane.adbCommand.trim();
      const portName = pane.portName.trim();
      if (pane.source === "adb" ? !serial || !command : !portName) continue;
      const base = paneName(pane);
      let label = base;
      for (let suffix = 2; labels.has(label); suffix += 1) {
        label = `${base} (${suffix})`;
      }
      labels.add(label);
      sources.push(pane.source === "adb"
        ? { type: "adb", label, serial, command, highlight_rules: configuredHighlightRules(pane.highlightRules), level_colors: pane.levelColors }
        : {
            type: "serial", label, port_name: portName, baud_rate: pane.baudRate,
            line_coding: pane.coding, serial_options: serialViewOptions(pane),
            highlight_rules: configuredHighlightRules(pane.highlightRules), level_colors: pane.levelColors,
          });
    }
    const bridge = bridges.current.get(workspaceId)?.getProfileBridge(sources);
    return sources.length || bridge ? { sources, bridge } : null;
  };
  const togglePanel = (pane: SerialPaneState, panel: LogPanePanel) => {
    updatePane(pane.paneId, { panel: pane.panel === panel ? undefined : panel });
  };
  const togglePaneSettings = (paneId: string, anchor: HTMLButtonElement) => {
    setPaneSettings((current) => current?.paneId === paneId ? null : { paneId, anchor });
  };
  const openBridgeSettings = () => {
    showBridgeSettings.current = true;
    setSubView("settings");
  };

  const clearPane = (pane: SerialPaneState) => {
    clearDecoder(pane.paneId);
    delete formatScrollPositions.current[pane.paneId];
    updatePane(pane.paneId, { lines: [], hexRows: [], endsWithNewline: true, followPaused: false });
  };
  const toggleEnlargedPane = (paneId: string) => {
    if (enlargedPaneId === paneId) {
      setEnlargedPaneId(null);
    } else {
      gridScrollBeforeEnlarge.current = gridRef.current?.scrollTop ?? 0;
      setEnlargedPaneId(paneId);
    }
  };

  useLayoutEffect(() => {
    if (subView !== "live" || enlarged || gridScrollBeforeEnlarge.current === null) return;
    if (gridRef.current) gridRef.current.scrollTop = gridScrollBeforeEnlarge.current;
    gridScrollBeforeEnlarge.current = null;
  }, [enlarged, subView]);

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-col gap-2">
      {/* Top Toolbar */}
      <div className="ui-toolbar min-w-0 shrink-0 px-2.5 py-1">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <div className="ui-segmented max-w-full flex-wrap">
            <button
              onClick={() => setSubView("live")}
              className={`ui-segmented-btn ${
                subView === "live"
                  ? "bg-blue-600 text-white shadow-sm"
                  : "text-slate-600 hover:text-slate-900 dark:text-slate-300 dark:hover:text-white"
              }`}
            >
              <Terminal className="w-3.5 h-3.5" />
              {t("multiLog.liveTab")}
            </button>
            <button
              onClick={() => setSubView("logs")}
              className={`ui-segmented-btn ${
                subView === "logs"
                  ? "bg-blue-600 text-white shadow-sm"
                  : "text-slate-600 hover:text-slate-900 dark:text-slate-300 dark:hover:text-white"
              }`}
            >
              <History className="w-3.5 h-3.5" />
              {t("serial.logsTab", { defaultValue: isEn ? "Saved Logs" : "历史日志浏览" })}
            </button>
            <button
              type="button"
              onClick={() => setSubView("bridge")}
              className={`ui-segmented-btn whitespace-nowrap ${
                subView === "bridge"
                  ? "bg-blue-600 text-white shadow-sm"
                  : "text-slate-600 hover:text-slate-900 dark:text-slate-300 dark:hover:text-white"
              }`}
            >
              <Cable className="w-3.5 h-3.5" />
              {t("multiLog.bridge.tab")}
            </button>
            <button
              type="button"
              onClick={() => setSubView("settings")}
              className={`ui-segmented-btn ${
                subView === "settings"
                  ? "bg-blue-600 text-white shadow-sm"
                  : "text-slate-600 hover:text-slate-900 dark:text-slate-300 dark:hover:text-white"
              }`}
            >
              <Settings2 className="h-3.5 w-3.5" />
              {t("multiLog.settingsPage.tab")}
            </button>
          </div>

          {subView === "live" && runningCount > 0 && (
            <span className="whitespace-nowrap text-xs text-slate-500">
              {t("logWorkspace.running", { count: runningCount })}
            </span>
          )}

          {subView === "live" && appliedProfiles[workspaceId] && (
            <span className="min-w-0 max-w-48 truncate text-xs text-slate-500"
              title={appliedProfiles[workspaceId].name}>
              {t("logWorkspace.loaded", { name: appliedProfiles[workspaceId].name })}
            </span>
          )}
          {workspacePanes.some((pane) => pane.source === "serial" && pane.portName) && subView === "live" && (
            <button onClick={handleConnectAllWorkspace} className="ui-btn-success px-2.5 py-1">
              {isEn ? "Connect All" : "一键全连"}
            </button>
          )}
        </div>

        {subView === "live" ? (
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <button
              onClick={refreshSources}
              disabled={loadingPorts || refreshingDevices}
              className="ui-btn-secondary px-2.5 py-1"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loadingPorts || refreshingDevices ? "animate-spin" : ""}`} />
              {t("multiLog.refreshSources")}
            </button>
            <button
              disabled={!activeWorkspace} title={!activeWorkspace ? (isEn ? "Add log channels in a device workspace" : "请在设备工作区新增采集通道") : undefined}
              onClick={handleAddPane}
              className="ui-btn-primary px-2.5 py-1"
            >
              <Plus className="w-3.5 h-3.5" />
              {t("multiLog.addPane", { total: workspacePanes.length })}
            </button>
          </div>
        ) : null}
      </div>

      {subView === "settings" && (
        <section aria-label={t("multiLog.settingsPage.tab")} className="min-h-0 min-w-0 flex-1 overflow-y-auto">
          <div className="mx-auto max-w-4xl space-y-4 p-1">
            <section className="ui-card text-sm">
              <div className="ui-card-header rounded-t-xl">
                <h2 className="ui-title text-sm">{t("multiLog.profiles.select")}</h2>
                <LogProfileControls key={workspaceId} workspaceId={workspaceId} appliedId={appliedProfiles[workspaceId]?.id}
                  onDeleted={(id) => {
                    setAppliedProfiles((current) => Object.fromEntries(Object.entries(current).filter(([, profile]) => profile.id !== id)));
                    setPanes((previous) => previous.map((pane) => pane.profileId === id
                      ? { ...pane, profileId: undefined, profileName: undefined } : pane));
                  }}
                  onSaved={(profile) => {
                    rememberProfile(workspaceId, profile);
                    setPanes((previous) => previous.map((pane) => pane.workspaceId === workspaceId
                      ? { ...pane, profileId: profile.id, profileName: profile.name } : pane));
                  }}
                  onLoad={handleLoadLogProfile} onLog={onLog} snapshot={logProfileSnapshot} />
              </div>
              <section className="space-y-3 p-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <h3 className="font-medium">{t("multiLog.settingsPage.capture")}</h3>

                </div>
                <label className="flex flex-wrap items-center justify-between gap-3 text-xs">
                  {t("multiLog.columnCount")}
                  <select
                    value={columnCount}
                    onChange={(event) => {
                      saveColumns(workspaceId, Number(event.target.value));
                    }}
                    className="ui-select min-w-20"
                  >
                    {[2, 3, 4].map((count) => (
                      <option key={count} value={count}>{t("multiLog.columns", { count })}</option>
                    ))}
                  </select>
                </label>
              </section>
              <div
                ref={setBridgeSettingsHost}
                role="group"
                aria-label={t("multiLog.settingsPage.bridge")}
                tabIndex={-1}
                className="min-w-0 scroll-mt-1 rounded-b-xl"
              />
            </section>
            <LogColorSettings />
            <LogCaptureSettings />
          </div>
        </section>
      )}

      {/* Live Multi-pane Serial Console */}
      {subView === "live" || subView === "settings" ? (
        <div className={subView === "live" ? "flex min-h-0 flex-1 flex-col gap-2" : "hidden"}>
          {visiblePanes.length === 0 ? (
            <div className="ui-card flex-1 flex flex-col items-center justify-center p-8 text-slate-500 dark:text-slate-400">
              <p className="text-sm">
                {t(workspacePanes.length ? "multiLog.allHidden" : "multiLog.noPanes")}
              </p>
            </div>
          ) : (
            <div
              ref={gridRef}
              style={{ gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` }}
              className={`grid min-h-0 flex-1 gap-2 overflow-y-auto ${displayedPaneCount > columns * 2 ? "auto-rows-[max(10rem,calc((100%_-_0.5rem)/2))]" : "auto-rows-fr"}`}
            >
              {visiblePanes.map((pane, index) => {
                const fillsLastRow = index % columns === 0 && index === visiblePanes.length - 1;
                const isAdb = pane.source === "adb";
                const isBusy = pane.connected || pane.connecting || pane.stopping;
                const waitingForDevice = !isBusy && pane.resumeConnected;
                const canStop = pane.connected || waitingForDevice;
                const adbSerial = adbDeviceForPane(pane);
                const adbReady = isAdb && adbDeviceAvailable(adbDevices, adbSerial);
                const sourceSummary = isAdb
                  ? adbSerial || t("multiLog.adbSource")
                  : pane.connectedPortName || pane.portName || t("multiLog.serialSource");
                const name = paneName(pane);
                const isEnlarged = enlargedPaneId === pane.paneId;
                const toggleLayoutHint = t(isEnlarged ? "multiLog.restorePaneLayout" : "multiLog.enlargePane");
                const closeLabel = t(pane.connected ? "multiLog.closeActivePane" : "multiLog.closePane");
                const connectionLabel = waitingForDevice ? t("multiLog.cancelRestore") : isAdb
                  ? t(pane.stopping ? "multiLog.stopping" : pane.connected ? "multiLog.stop" : pane.connecting ? "multiLog.starting" : "multiLog.start")
                  : pane.connected
                    ? (isEn ? "Disconnect" : "断开")
                    : pane.connecting ? (isEn ? "Opening..." : "连接中...") : (isEn ? "Connect" : "连接");
                const receivedLines = paneLines(pane);
                const hexOutput = !isAdb && pane.receiveFormat === "hex";
                const history = pane.cmdHistory[pane.sendFormat];
                const searchNeedle = pane.searchQuery.trim().toLowerCase();
                const matchingLineCount = searchNeedle
                  ? receivedLines.reduce((count, line) => count + Number(stripAnsi(line.text).toLowerCase().includes(searchNeedle)), 0)
                  : 0;
                const displayLines = receivedLines
                  .map((l) => (pane.showTimestamps ? `[${l.ts}] ${l.text}` : l.text))
                  .join("\n");

                return (
                  <div
                    key={pane.paneId}
                    className={`ui-card min-h-0 min-w-0 flex-col overflow-hidden ${enlarged && !isEnlarged ? "hidden" : "flex"} ${fillsLastRow ? "col-span-full" : ""}`}
                  >
                    <div className={`flex min-w-0 shrink-0 flex-wrap items-center border-b border-slate-200 py-1 dark:border-slate-800 ${compactHeader ? "gap-0.5 px-1.5" : "gap-1 px-2"}`}>
                      <span className={`h-2 w-2 shrink-0 rounded-full ${pane.connected ? "bg-emerald-500" : "bg-slate-400"}`} />
                      <button
                        type="button"
                        data-pane-title
                        aria-pressed={isEnlarged}
                        onDoubleClick={() => toggleEnlargedPane(pane.paneId)}
                        onClick={(event) => {
                          if (event.detail === 0) toggleEnlargedPane(pane.paneId);
                        }}
                        title={`${name} · ${sourceSummary}\n${toggleLayoutHint}`}
                        className="flex min-w-12 flex-1 select-none items-baseline gap-1.5 text-left"
                      >
                        <span className="truncate text-xs font-semibold">
                          {name}
                        </span>
                        <span className={`truncate text-[11px] text-slate-500 dark:text-slate-400 ${compactHeader ? "sr-only" : ""}`}>{sourceSummary}</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => togglePanel(pane, "search")}
                        aria-expanded={pane.panel === "search"}
                        aria-label={t("multiLog.toggleSearch")}
                        title={t("multiLog.toggleSearch")}
                        className={`shrink-0 rounded-md ${iconPadding} ${pane.panel === "search" || pane.searchQuery ? "bg-blue-500/15 text-blue-600 dark:text-blue-400" : "text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800"}`}
                      >
                        <Search className="h-3.5 w-3.5" />
                      </button>
                      {!isAdb && (
                        <button
                          type="button"
                          onClick={() => togglePanel(pane, "command")}
                          aria-expanded={pane.panel === "command"}
                          aria-label={t("multiLog.toggleCommand")}
                          title={t("multiLog.toggleCommand")}
                          className={`shrink-0 rounded-md ${iconPadding} ${pane.panel === "command" ? "bg-blue-500/15 text-blue-600 dark:text-blue-400" : "text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800"}`}
                        >
                          <Terminal className="h-3.5 w-3.5" />
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={(event) => togglePaneSettings(pane.paneId, event.currentTarget)}
                        aria-label={t("multiLog.settings")}
                        aria-haspopup="dialog"
                        aria-expanded={paneSettings?.paneId === pane.paneId}
                        aria-controls={paneSettings?.paneId === pane.paneId ? paneSettingsId : undefined}
                        title={t("multiLog.settings")}
                        className={`shrink-0 rounded-md ${iconPadding} ${paneSettings?.paneId === pane.paneId ? "bg-blue-500/15 text-blue-600 dark:text-blue-400" : "text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800"}`}
                      >
                        <Settings2 className="h-3.5 w-3.5" />
                      </button>
                      {!compactHeader && (
                        <button
                          type="button"
                          onClick={() => handleExportLog(pane)}
                          title={isEn ? "Export .log" : "导出 .log"}
                          className="shrink-0 rounded-md p-1.5 text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800"
                        >
                          <Download className="h-3.5 w-3.5" />
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => {
                          if (waitingForDevice) updatePane(pane.paneId, { resumeConnected: false });
                          else if (pane.connected) void handleDisconnect(pane);
                          else if (isAdb) void handleStartAdb(pane);
                          else void handleConnect(pane);
                        }}
                        disabled={pane.connecting || pane.stopping || (!canStop && isAdb && (
                          !adbReady || !pane.adbCommand.trim() || !adbOutput.ready
                        ))}
                        title={connectionLabel}
                        className={`${canStop ? "ui-btn-danger" : "ui-btn-success"} shrink-0 whitespace-nowrap py-1 ${compactHeader ? "px-0.5" : "px-2"}`}
                      >
                        {canStop ? <PlugZap className="w-3.5 h-3.5" /> : <Plug className="w-3.5 h-3.5" />}
                        <span className={compactHeader ? "sr-only" : undefined}>{connectionLabel}</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          if (isEnlarged) setEnlargedPaneId(null);
                          if (paneSettings?.paneId === pane.paneId) closePaneSettings();
                          updatePane(pane.paneId, { hidden: true, panel: undefined });
                        }}
                        title={t("multiLog.hidePane")}
                        aria-label={t("multiLog.hidePane")}
                        className={`shrink-0 rounded-md ${iconPadding} text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800`}
                      >
                        <EyeOff className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={async () => {
                          if (!pane.connected || await confirm(t("logWorkspace.removeActive", { name: paneName(pane) }))) {
                            void handleRemovePane(pane);
                          }
                        }}
                        disabled={pane.connecting || pane.stopping}
                        title={closeLabel}
                        aria-label={closeLabel}
                        className={`shrink-0 rounded-md ${iconPadding} text-slate-400 hover:bg-rose-500/10 hover:text-rose-600 disabled:opacity-40 dark:hover:text-rose-400`}
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    </div>

                    {pane.panel === "search" && (
                      <div className="flex shrink-0 items-center justify-between gap-2 px-2.5 py-1 border-b border-slate-100 dark:border-slate-800/80 bg-slate-50/50 dark:bg-slate-900">
                        <div className="flex min-w-0 items-center gap-1.5 flex-1">
                          <Search className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                          <input
                            type="text"
                            autoFocus
                            value={pane.searchQuery}
                            onChange={(e) => {
                              delete searchMatchPositions.current[pane.paneId];
                              updatePane(pane.paneId, { searchQuery: e.target.value });
                            }}
                            placeholder={t("multiLog.search")}
                            className="min-w-0 flex-1 bg-transparent text-xs text-slate-700 dark:text-slate-200 placeholder-slate-400 focus:outline-none"
                          />
                          {pane.searchQuery && (
                            <>
                              <span className="whitespace-nowrap text-[11px] text-slate-500" aria-live="polite">{matchingLineCount}</span>
                              <button type="button" onClick={() => findMatch(pane, -1)} disabled={!matchingLineCount} aria-label={isEn ? "Previous match" : "上一个匹配项"} title={isEn ? "Previous match" : "上一个匹配项"} className="rounded p-0.5 text-slate-500 hover:bg-slate-200 disabled:opacity-40 dark:hover:bg-slate-800">
                                <ChevronUp className="h-3.5 w-3.5" />
                              </button>
                              <button type="button" onClick={() => findMatch(pane, 1)} disabled={!matchingLineCount} aria-label={isEn ? "Next match" : "下一个匹配项"} title={isEn ? "Next match" : "下一个匹配项"} className="rounded p-0.5 text-slate-500 hover:bg-slate-200 disabled:opacity-40 dark:hover:bg-slate-800">
                                <ChevronDown className="h-3.5 w-3.5" />
                              </button>
                              <button
                                onClick={() => {
                                  delete searchMatchPositions.current[pane.paneId];
                                  updatePane(pane.paneId, { searchQuery: "" });
                                }}
                                aria-label={isEn ? "Clear search" : "清除搜索"}
                                className="text-slate-400 hover:text-slate-600"
                              >
                                <X className="w-3.5 h-3.5" />
                              </button>
                            </>
                          )}
                        </div>
                        <label className="flex shrink-0 items-center gap-1.5 text-[11px] text-slate-500 dark:text-slate-400 cursor-pointer select-none">
                          <input
                            type="checkbox"
                            checked={pane.filterOnly}
                            onChange={(e) => updatePane(pane.paneId, { filterOnly: e.target.checked })}
                            className="rounded-md border-slate-300 dark:border-slate-700"
                          />
                          {isEn ? "Filter" : "仅看匹配"}
                        </label>
                      </div>
                    )}
                    {(pane.error || (isAdb && adbOutput.listenerError)) && (
                      <div className="max-h-14 shrink-0 overflow-y-auto break-all border-b border-rose-500/20 bg-rose-500/10 px-2.5 py-1 text-xs text-rose-600 dark:text-rose-400">
                        {pane.error || t("multiLog.listenerError", { error: adbOutput.listenerError })}
                      </div>
                    )}
                    {waitingForDevice && (
                      <div className="shrink-0 truncate px-2.5 py-1 text-xs text-amber-700 dark:text-amber-400" role="status">
                        {t(isAdb ? "multiLog.adbRestoreWaiting" : "multiLog.serialRestoreWaiting")}
                      </div>
                    )}

                    <div className="relative min-h-0 flex-1">
                      {/* Output Terminal Area */}
                      <LogViewport
                        follow={pane.autoScroll && !pane.followPaused}
                        firstSequence={receivedLines[0]?.sequence}
                        viewKey={`${pane.source}:${pane.receiveFormat}:${pane.filterOnly ? pane.searchQuery : ""}`}
                        viewportRef={(el) => {
                          if (el) scrollRefs.current[pane.paneId] = el;
                          else delete scrollRefs.current[pane.paneId];
                        }}
                        onScroll={(event) => handleReceiveScroll(pane, event.currentTarget)}
                        data-log-output
                        className="h-full overflow-auto px-2.5 py-1.5 bg-slate-50 dark:bg-slate-950 text-slate-800 dark:text-slate-100"
                      >
                        {receivedLines.length === 0 ? (
                          <div className="text-xs text-slate-400 dark:text-slate-600 font-mono">
                            {!waitingForDevice && (isAdb
                              ? t(isBusy ? "multiLog.adbWaiting" : "multiLog.adbHint")
                              : pane.connected
                                ? isEn
                                ? "Connected. Waiting for serial data..."
                                : "已连接，等待串口数据..."
                              : t("multiLog.serialHint"))}
                          </div>
                        ) : (
                          <AnsiText
                            text={displayLines}
                            firstSequence={receivedLines[0].sequence}
                            showTimestamps={pane.showTimestamps}
                            ansiEnabled={pane.ansiEnabled && !hexOutput}
                            searchQuery={pane.searchQuery}
                            filterOnly={pane.filterOnly}
                            highlightRules={hexOutput ? undefined : pane.highlightRules}
                            levelFormat={pane.levelColors && !hexOutput
                              ? (isAdb ? detectLogLevelFormat(normalizeAdbCommand(pane.adbCommand)) : "serial")
                              : undefined}
                          />
                        )}
                      </LogViewport>
                      {!pane.panel && receivedLines.length > 0 && (!pane.autoScroll || pane.followPaused) && (
                        <button
                          type="button"
                          onClick={() => jumpToLatest(pane)}
                          className="ui-btn-secondary absolute bottom-2 right-3 px-2 py-1"
                        >
                          <ChevronDown className="h-3.5 w-3.5" />
                          {pane.followPaused && pane.followNewLines > 0
                            ? `${isEn ? "New" : "新增"} ${pane.followNewLines} · ${t("multiLog.jumpToLatest")}`
                            : t("multiLog.jumpToLatest")}
                        </button>
                      )}
                    </div>

                    {/* Bottom Command Input */}
                    {!isAdb && pane.panel === "command" && (
                      <div className="flex shrink-0 flex-wrap items-center gap-1.5 px-2 py-1 border-t border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/60">
                        <span className="shrink-0 text-xs text-slate-500 dark:text-slate-400">
                          {t(pane.sendFormat === "hex" ? "multiLog.formatHex" : "multiLog.formatText")}
                          {pane.sendFormat === "text" && ` · ${pane.lineEnding === "none" ? t("multiLog.noLineEnding") : pane.lineEnding.toUpperCase()}`}
                        </span>
                        <input
                          type="text"
                          autoFocus
                          aria-label={t("multiLog.sendInput")}
                          value={pane.inputText}
                          disabled={!pane.connected}
                          onChange={(e) => updatePane(pane.paneId, { inputText: e.target.value })}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") {
                              e.preventDefault();
                              handleSendCommand(pane);
                            } else if (e.key === "ArrowUp") {
                              if (history.length === 0) return;
                              e.preventDefault();
                              const nextIdx = Math.min(
                                pane.historyIndex + 1,
                                history.length - 1
                              );
                              updatePane(pane.paneId, {
                                historyIndex: nextIdx,
                                inputText: history[nextIdx],
                              });
                            } else if (e.key === "ArrowDown") {
                              if (pane.historyIndex < 0) return;
                              e.preventDefault();
                              const nextIdx = pane.historyIndex - 1;
                              updatePane(pane.paneId, {
                                historyIndex: nextIdx,
                                inputText: nextIdx >= 0 ? history[nextIdx] : "",
                              });
                            }
                          }}
                          placeholder={
                            pane.connected
                              ? pane.sendFormat === "hex"
                                ? t("multiLog.hexExample")
                                : isEn
                                  ? "Type command and press Enter (Up/Down for history)..."
                                  : "输入指令回车发送（上下键切换历史）..."
                              : isEn
                              ? "Connect serial port to send..."
                              : "连接串口后可发送指令..."
                          }
                          className="ui-input min-w-12 flex-1 px-2 py-1 font-mono"
                        />
                        <button
                          onClick={() => handleSendCommand(pane)}
                          disabled={!pane.connected}
                          className="ui-btn-primary shrink-0 px-2 py-1"
                        >
                          <Send className="w-3.5 h-3.5" />
                          {isEn ? "Send" : "发送"}
                        </button>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {hiddenPanes.length > 0 && (
            <div className="flex shrink-0 items-center gap-1.5 overflow-x-auto">
              {hiddenPanes.map((pane) => {
                const name = paneName(pane);
                return (
                  <button
                    type="button"
                    key={pane.paneId}
                    onClick={() => {
                      setEnlargedPaneId(null);
                      updatePane(pane.paneId, { hidden: false });
                    }}
                    className="ui-btn-secondary shrink-0 px-2 py-1"
                  >
                    <Eye className="h-3.5 w-3.5" />
                    {t("multiLog.showPane", { name })}
                  </button>
                );
              })}
            </div>
          )}
        </div>
      ) : subView === "logs" ? (
        <LogHistoryPage workspace={activeWorkspace ?? null} />
      ) : null}
      {subView === "live" && paneSettings && settingsPane && (
        <PaneSettingsPopover
          key={settingsPane.paneId}
          anchor={paneSettings.anchor}
          id={paneSettingsId}
          title={`${t("multiLog.settings")} · ${paneName(settingsPane)}`}
          closeLabel={t("multiLog.closeSettings")}
          onClose={closePaneSettings}
          actions={(
            <>
              <button type="button" onClick={() => {
                const copy = copyPane(settingsPane);
                setPanes((previous) => [...previous, copy]);
                setPaneSettings(null);
              }} className="ui-btn-secondary px-2.5 py-1">
                <Copy className="h-3.5 w-3.5" />{t("logWorkspace.copy")}
              </button>
              <button type="button" onClick={() => handleExportLog(settingsPane)} className="ui-btn-secondary px-2.5 py-1">
                <Download className="h-3.5 w-3.5" />
                {t("log.export")}
              </button>
              <button type="button" onClick={() => clearPane(settingsPane)} className="ui-btn-secondary px-2.5 py-1">
                <Trash2 className="h-3.5 w-3.5" />
                {t("logWorkspace.clearDisplay")}
              </button>
            </>
          )}
        >
          <SerialPaneSettings
            pane={settingsPane}
            paneNumber={workspacePanes.indexOf(settingsPane) + 1}
            ports={ports}
            workspace={activeWorkspace}
            adbDevices={adbDevices}
            adbSerial={adbDeviceForPane(settingsPane)}
            onChange={(patch) => {
              if (patch.receiveFormat && patch.receiveFormat !== settingsPane.receiveFormat) {
                rememberReceivePosition(settingsPane);
                pendingFormatScroll.current.set(settingsPane.paneId, Symbol());
              }
              const changedPort = (patch.portName !== undefined && patch.portName !== settingsPane.portName) ||
                (patch.source !== undefined && patch.source !== settingsPane.source);
              const slot = patch.portName ? boundSlot(patch.portName) : undefined;
              updatePane(settingsPane.paneId, changedPort ? {
                ...patch, serialBinding: slot?.binding,
                ...(slot && { baudRate: slot.baud_rate, coding: slot.line_coding ?? defaultCoding(), customBaud: !BAUD_RATES.includes(slot.baud_rate) }),
              } : patch);
            }}
            onToggleSignal={(kind) => void handleToggleSignal(settingsPane, kind)}
          />
        </PaneSettingsPopover>
      )}
      {[activeWorkspace].map((workspace) => {
        const scope = workspace?.id || "";
        const current = scope === workspaceId;
        const applied = appliedProfiles[scope];
        return <div key={scope} className={current && subView === "bridge" ? "flex min-h-0 flex-1 flex-col" : "hidden"}>
          <SerialBridgePanel
            origin={{ workspace_id: workspace?.id || undefined, workspace_name: workspace?.name,
              profile_id: applied?.id, profile_name: applied?.name, channel: t("multiLog.bridge.tab") }}
            visible={current && subView === "bridge"}
            settingsRef={(handle) => { if (handle) bridges.current.set(scope, handle); else bridges.current.delete(scope); }}
            connectEndpoint={async (id) => {
              const pane = panesRef.current.find((entry) => entry.paneId === id && entry.workspaceId === scope);
              if (!pane || pane.stopping || pane.connecting) throw new Error(t("logWorkspace.portUnavailable"));
              if (pane.connected && pane.sessionId) return pane.sessionId;
              const sid = await handleConnect(pane);
              if (!sid) throw new Error(t("logWorkspace.openFailed", { name: paneName(pane) }));
              return sid;
            }}
            connectionsRestored={sessionsLoaded}
            settingsHost={current ? bridgeSettingsHost : null}
            onShowSettings={openBridgeSettings}
            onBridgeError={refreshExistingSessions}
            onLog={onLog}
            ports={panes.flatMap((pane) =>
              pane.workspaceId === scope && pane.source === "serial" && !pane.stopping && (pane.portName || pane.connectedPortName)
                ? [{
                    paneId: pane.paneId, sessionId: pane.sessionId && pane.connected ? pane.sessionId : undefined,
                    portName: pane.connectedPortName || pane.portName,
                    restorePortName: pane.connectedPortName && pane.connectedPortName !== pane.portName
                      ? pane.portName : undefined,
                    baudRate: pane.baudRate, lineCoding: pane.coding, label: paneName(pane), charset: pane.charset,
                  }]
                : []
            )}
          />
        </div>;
      })}
    </div>
  );
}

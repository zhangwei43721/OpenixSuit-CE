import { useCallback, useEffect, useMemo, useState } from "react";
import { ask, message } from "@tauri-apps/plugin-dialog";
import { listen } from "@tauri-apps/api/event";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { useTranslation } from "react-i18next";
import { getFirstSidebarTab, Sidebar, TabKey } from "./components/Sidebar";
import { AdbDevice, adbDeviceKey, adbDeviceLabel, efexDeviceLabel, adbDeviceOnline, adbSerialAmbiguous, resolveAdbDevice, FelDevice, TopBar } from "./components/TopBar";
import { LogDrawer } from "./components/LogDrawer";
import { AppSettings, loadSettings, saveSettings, ThemeMode } from "./store/settings";
import { FlashHub } from "./pages/FlashHub";
import { SerialPage } from "./pages/SerialPage";
import { EfelDebugger } from "./pages/EfelDebugger";
import { AdbExplorer, type AdbJumpRequest } from "./pages/AdbExplorer";
import { AdbTerminalPage } from "./pages/AdbTerminalPage";
import { DeviceMonitorPage } from "./pages/DeviceMonitorPage";
import { AdbScreenPage } from "./pages/AdbScreenPage";
import { GpioViewer } from "./pages/GpioViewer";
import { AutomationPage } from "./pages/AutomationPage";
import { AiWorkbenchPage } from "./pages/AiWorkbenchPage";
import { PluginRunner } from "./pages/PluginRunner";
import { SettingsPage } from "./pages/SettingsPage";
import { copyWorkspaceLayout } from "./utils/workspaceTemplate";
import { WorkspaceMenu } from "./components/WorkspaceMenu";
import { WorkspaceModal } from "./components/WorkspaceModal";
import { getExtensionTabs, InstalledPlugin } from "./types/plugin";
import { DeviceWorkspace } from "./types/workbench";

import { defaultWorkspace, workspaceNeedsLogRestore } from "./pages/logWorkspaceStorage";
import { workspaceKey, windowWorkspaceId } from "./workspaceWindow";
import { workspaceAdbSlots, workspaceAdbDevices, workspaceFelDevices } from "./utils/workspaceBindings";

function resolveTheme(mode: ThemeMode): "dark" | "light" {
  if (mode === "dark" || mode === "light") return mode;
  return window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches
    ? "dark"
    : "light";
}

function applyTheme(mode: ThemeMode): "dark" | "light" {
  const effective = resolveTheme(mode);
  document.documentElement.classList.toggle("dark", effective === "dark");
  localStorage.setItem("theme_mode", mode);
  return effective;
}

interface AiSyncEventPayload {
  workspace_id?: string;
  source: string;
  action: string;
  status: "started" | "completed" | "error";
  message: string;
}

export default function App() {
  const { i18n } = useTranslation();
  const [activeTab, setActiveTab] = useState<TabKey>(() => (localStorage.getItem(workspaceKey("active_tab")) as TabKey) || getFirstSidebarTab());
  const [visitedTabs, setVisitedTabs] = useState<Record<string, boolean>>(() => ({
    firmware: false,
    serial: false,
    debugger: false,
    adb: false,
    "adb-term": false,
    monitor: false,
    screen: false,
    gpio: false,
    automation: false,
    ai: false,
    settings: false,
    [activeTab]: true,
  }));
  const [pluginsLoaded, setPluginsLoaded] = useState(false);
  const [plugins, setPlugins] = useState<InstalledPlugin[]>([]);
  const extensionTabs = useMemo(() => getExtensionTabs(plugins), [plugins]);
  const [workspaces, setWorkspaces] = useState<DeviceWorkspace[]>([]);
  const [workspacesLoaded, setWorkspacesLoaded] = useState(false);
  const activeWorkspaceId = windowWorkspaceId();
  const [workspaceModal, setWorkspaceModal] = useState<{
    open: boolean;
    editing: DeviceWorkspace | null;
  }>({ open: false, editing: null });
  const [syncEvents, setSyncEvents] = useState<
    Array<{ time: string; source: string; action: string; status: string; message: string }>
  >([]);
  const [adbJumpRequest, setAdbJumpRequest] = useState<AdbJumpRequest | null>(null);

  const inheritedDefault = useMemo(() => defaultWorkspace(i18n.t("nav.globalDefault")), [i18n.language]);
  const workspaceList = useMemo(() => workspaces.some(ws => ws.id === "")
    ? workspaces
    : [inheritedDefault, ...workspaces], [workspaces, inheritedDefault]);
  const activeWorkspace = workspaceList.find(workspace => workspace.id === (activeWorkspaceId ?? "")) ?? null;

  const refreshWorkspaces = useCallback(async () => {
    try {
      const list = await invoke<DeviceWorkspace[]>("workspace_list");
      setWorkspaces(Array.isArray(list) ? list : []);
      if (!activeWorkspaceId) {
        for (const item of list.filter(item => workspaceNeedsLogRestore(item.id))) {
          void invoke("open_workspace_window", { id: item.id, background: true }).catch(error => message(String(error), { kind: "error" }));
        }
      }
    } catch {
      setWorkspaces([]);
    } finally {
      setWorkspacesLoaded(true);
    }
  }, []);

  const refreshPlugins = useCallback(async () => {
    try {
      const list = await invoke<InstalledPlugin[]>("plugin_request", { action: "list", args: { workspace_id: activeWorkspaceId } });
      setPlugins(Array.isArray(list) ? list : []);
    } catch {
      setPlugins([]);
    } finally {
      setPluginsLoaded(true);
    }
  }, []);
  const [collapsed, setCollapsed] = useState(false);
  const [isFlashing, setIsFlashing] = useState(false);
  const [switchingEfex, setSwitchingEfex] = useState(false);
  const [efexSwitchNotice, setEfexSwitchNotice] = useState<{ text: string; failed?: boolean } | null>(null);
  const [aiSyncStatus, setAiSyncStatus] = useState<string | null>(null);
  const [allFelDevices, setFelDevices] = useState<FelDevice[]>([]);
  const [allAdbDevices, setAdbDevices] = useState<AdbDevice[]>([]);
  const adbDevices = useMemo(() => activeWorkspace ? workspaceAdbDevices(activeWorkspace, allAdbDevices) : [], [activeWorkspace, allAdbDevices]);
  const felDevices = useMemo(() => activeWorkspace ? workspaceFelDevices(activeWorkspace, allFelDevices) : [], [activeWorkspace, allFelDevices]);
  const adbSlots = activeWorkspace ? workspaceAdbSlots(activeWorkspace) : [];
  const [chosenTarget, setPreferredAdbTarget] = useState(() => localStorage.getItem(workspaceKey("adb_target")) || "");
  const adbDeviceKeyForSlot = (target: string) => { const match = resolveAdbDevice(target, allAdbDevices); return match ? adbDeviceKey(match) : ""; };
  const preferredAdbTarget = adbSlots.find(slot => slot.target === chosenTarget || adbDeviceKeyForSlot(slot.target) === chosenTarget)?.target || adbSlots.find(slot => slot.target)?.target || "";
  const adbNames = new Map(adbSlots.map(slot => [slot.target, slot.label]));
  const selectedAdbDevice = resolveAdbDevice(preferredAdbTarget, adbDevices);
  const selectedAdbTarget = selectedAdbDevice ? adbDeviceKey(selectedAdbDevice) : "";
  const selectedAdbSerial = adbDeviceOnline(selectedAdbDevice) ? selectedAdbTarget : "";
  const [logs, setLogs] = useState<string[]>([]);
  const [logOpen, setLogOpen] = useState(false);
  const [settings, setSettings] = useState<AppSettings>(() => ({
    language: "zh-CN",
    theme: (localStorage.getItem("theme_mode") as ThemeMode) || "system",
    usb_backend: "auto",
  }));
  const [effectiveTheme, setEffectiveTheme] = useState<"dark" | "light">(() =>
    resolveTheme((localStorage.getItem("theme_mode") as ThemeMode) || "system")
  );

  const appendLog = useCallback((msg: string) => {
    const time = new Date().toLocaleTimeString();
    setLogs((prev) => [...prev.slice(-499), `[${time}] ${msg}`]);
  }, []);

  const selectTab = (tab: TabKey) => {
    localStorage.setItem(workspaceKey("active_tab"), tab);
    setActiveTab(tab);
    setVisitedTabs((prev) => (prev[tab] ? prev : { ...prev, [tab]: true }));
  };

  const applyAdbDevices = useCallback((devices: AdbDevice[]) => {
    setAdbDevices(devices);
  }, []);

  const refreshAllDevices = async () => {
    const [felList, adbList] = await Promise.all([
      invoke<FelDevice[]>("scan_devices").catch(() => []),
      invoke<AdbDevice[]>("adb_list_devices").catch(() => []),
    ]);
    setFelDevices(felList);
    applyAdbDevices(adbList);
    return { felList, adbList };
  };

  useEffect(() => {
    setEffectiveTheme(applyTheme(settings.theme));
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const onSystemChange = () => {
      if (settings.theme === "system") {
        setEffectiveTheme(applyTheme("system"));
      }
    };
    mq.addEventListener("change", onSystemChange);
    return () => mq.removeEventListener("change", onSystemChange);
  }, [settings.theme]);

  useEffect(() => {
    let shown = false;
    const showWin = () => {
      if (shown) return;
      shown = true;
      if (!activeWorkspaceId) getCurrentWindow().show().catch(() => {});
    };
    const fallbackTimer = setTimeout(showWin, 250);

    loadSettings()
      .then((loaded) => {
        setSettings(loaded);
        i18n.changeLanguage(loaded.language);
        setEffectiveTheme(applyTheme(loaded.theme));
      })
      .catch(() => {})
      .finally(() => {
        requestAnimationFrame(showWin);
      });

    const initScanTimer = setTimeout(() => {
      refreshAllDevices();
      refreshPlugins();
      refreshWorkspaces();
    }, 50);

    const unlisten = listen<{ connected: boolean; count: number }>("usb-hotplug", (event) => {
      if (!activeWorkspaceId) appendLog(
        `USB 热插拔事件: ${event.payload.connected ? "connected" : "disconnected"} (${event.payload.count})`
      );
      refreshAllDevices();
    });
    const unlistenWorkspaces = listen<DeviceWorkspace[]>("workspaces-changed", ({ payload }) => {
      setWorkspaces(payload);
    });
    const unlistenTab = getCurrentWindow().listen<string>("workspace-select-tab", ({ payload }) => {
      if (payload === "serial") selectTab("serial");
    });
    const unlistenSettings = listen<AppSettings>("settings-changed", ({ payload }) => {
      setSettings(payload); void i18n.changeLanguage(payload.language);
    });
    const unlistenPlugins = listen("plugins-changed", () => { refreshPlugins(); });

    const unlistenAiSync = listen<AiSyncEventPayload>("ai-sync-event", (event) => {
      if ((event.payload.workspace_id ?? null) !== activeWorkspaceId) return;
      const { source, action, status, message } = event.payload;
      appendLog(`[AI] ${action}: ${message}`);
      setSyncEvents((prev) => [
        ...prev.slice(-199),
        {
          time: new Date().toLocaleTimeString(),
          source,
          action,
          status,
          message,
        },
      ]);
      if (status === "started") {
        setAiSyncStatus(action);
        if (action === "flash" || action === "raw") {
          setIsFlashing(true);
        }
      } else if (status === "completed" || status === "error") {
        setAiSyncStatus(null);
        if (action === "flash" || action === "raw") {
          setIsFlashing(false);
        }
        if (
          status === "completed" &&
          (action === "plugin-install" || action === "plugin-uninstall")
        ) {
          refreshPlugins();
        }
      }
    });

    const unlistenFlashLog = getCurrentWindow().listen<{ stage: string; level: string; message: string }>(
      "flash-log",
      (event) => {
        if (event.payload?.message) {
          const warnTag = event.payload.level === "warn" ? "[WARN] " : "";
          appendLog(`[${event.payload.stage || "FLASH"}] ${warnTag}${event.payload.message}`);
        }
      }
    );

    const unlistenAdb = listen<AdbDevice[]>("discovered-adb-devices", ({ payload }) => {
      if (activeWorkspaceId) applyAdbDevices(payload);
    });
    const adbTimer = activeWorkspaceId ? undefined : setInterval(() => {
      invoke<AdbDevice[]>("adb_list_devices")
        .catch(() => [])
        .then(devices => { applyAdbDevices(devices); return getCurrentWindow().emit("discovered-adb-devices", devices); })
        .catch(() => {});
    }, 3000);

    return () => {
      clearTimeout(fallbackTimer);
      clearTimeout(initScanTimer);
      clearInterval(adbTimer);
      unlistenAdb.then(fn => fn());
      unlisten.then((fn) => fn());
      unlistenWorkspaces.then((fn) => fn());
      unlistenTab.then(fn => fn());
      unlistenSettings.then(fn => fn());
      unlistenPlugins.then((fn) => fn());
      unlistenAiSync.then((fn) => fn());
      unlistenFlashLog.then((fn) => fn());
    };
  }, [i18n, refreshPlugins, refreshWorkspaces, appendLog, applyAdbDevices]);

  useEffect(() => {
    if (
      pluginsLoaded && activeTab.startsWith("ext:") &&
      !extensionTabs.some((ext) => ext.key === activeTab)
    ) {
      selectTab(getFirstSidebarTab());
    }
  }, [activeTab, extensionTabs, pluginsLoaded]);

  const handleSelectAdbSerial = (next: string) => {
    const device = resolveAdbDevice(next, adbDevices);
    const target = adbSerialAmbiguous(next, adbDevices) ? `adb-ambiguous:${next}` : device ? adbDeviceKey(device) : next;
    setPreferredAdbTarget(target);
    localStorage.setItem(workspaceKey("adb_target"), target);
  };

  const handleAdbRoot = async () => {
    if (!selectedAdbSerial) return;
    try {
      const res = await invoke<string>("adb_root", { serial: selectedAdbSerial });
      appendLog(`[${selectedAdbSerial}] adb root: ${res || "OK"}`);
      await refreshAllDevices();
    } catch (err) {
      appendLog(`adb root 失败: ${String(err)}`);
    }
  };

  const handleAdbReboot = async () => {
    if (!selectedAdbSerial) return;
    try {
      await invoke("adb_reboot", { serial: selectedAdbSerial });
      appendLog(`[${selectedAdbSerial}] 已发送重启指令`);
      setTimeout(refreshAllDevices, 2500);
    } catch (err) {
      appendLog(`重启设备失败: ${String(err)}`);
    }
  };

  const handleSwitchEfex = async () => {
    if (!selectedAdbSerial || !selectedAdbDevice || switchingEfex || isFlashing) return;
    const label = adbDeviceLabel(selectedAdbDevice, adbNames.get(selectedAdbSerial));
    const usbPath = selectedAdbDevice.usb_path;
    setSwitchingEfex(true);
    setEfexSwitchNotice({ text: i18n.t("status.waitEfexTarget", { label }) });
    try {
      const res = await invoke<string>("adb_reboot_efex", { serial: selectedAdbSerial });
      appendLog(res);
      if (!usbPath || !/^usb:\d+-\d+(?:\.\d+)*$/.test(usbPath)) {
        setEfexSwitchNotice({ text: i18n.t("status.unverifiedEfexTarget", { label }) });
        await refreshAllDevices();
        return;
      }
      for (let attempt = 0; attempt < 12; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 750));
        const { felList } = await refreshAllDevices();
        const match = felList.find((device) => device.usb_path === usbPath);
        if (match && (match.mode.startsWith("FEL (") || match.mode.startsWith("FES ("))) {
          setEfexSwitchNotice({ text: i18n.t("status.verifiedEfexTarget", { label, device: efexDeviceLabel(match) }) });
          return;
        }
      }
      setEfexSwitchNotice({ text: i18n.t("status.efexTargetTimeout", { label }), failed: true });
    } catch (error) {
      const text = i18n.t("status.efexTargetFailed", { label, error: String(error) });
      appendLog(text);
      setEfexSwitchNotice({ text, failed: true });
    } finally {
      setSwitchingEfex(false);
    }
  };

  const handleExitFes = async (deviceId: string, action: "reboot" | "fel") => {
    if (isFlashing || switchingEfex) {
      throw new Error(i18n.t("fesExit.busy"));
    }
    const matchingDevices = felDevices.filter((device) => device.id === deviceId);
    if (matchingDevices.length !== 1 || matchingDevices[0].mode !== "FES (U-Boot)") {
      throw new Error(i18n.t("fesExit.deviceUnavailable"));
    }

    try {
      await invoke<void>("fes_exit", { deviceId, action });
      const message = i18n.t(action === "reboot" ? "fesExit.rebootSent" : "fesExit.felSent");
      appendLog(`[${deviceId}] ${message}`);
      await refreshAllDevices();
    } catch (error) {
      appendLog(`[${deviceId}] ${i18n.t("fesExit.failed", { error: String(error) })}`);
      throw error;
    }
  };

  const updateSettings = async (patch: Partial<AppSettings>) => {
    const next = { ...settings, ...patch };
    setSettings(next);
    if (patch.language) i18n.changeLanguage(patch.language);
    if (patch.theme) setEffectiveTheme(applyTheme(patch.theme));
    if (patch.usb_backend) {
      try {
        await invoke("set_usb_backend", { backend: patch.usb_backend });
        appendLog(`切换 USB 后端为: ${patch.usb_backend}`);
      } catch (err) {
        appendLog(`切换 USB 后端失败: ${String(err)}`);
      }
    }
    await saveSettings(next).catch(() => {});
  };

  useEffect(() => {
    void getCurrentWindow().setTitle("OpenixSuit-CE").catch(() => {});
  }, []);

  const handleSelectWorkspace = (id: string) => {
    if ((id || null) === activeWorkspaceId) return;
    void invoke("open_workspace_window", { id: id || null }).catch(error => message(String(error), { kind: "error" }));
  };

  const handleSaveWorkspace = async (ws: DeviceWorkspace, template?: DeviceWorkspace, configureLogs = false) => {
    await invoke("workspace_upsert", { workspace: ws });
    if (template) await copyWorkspaceLayout(template, ws);
    if (configureLogs) localStorage.setItem(`workspace:${encodeURIComponent(ws.id)}:active_tab`, "serial");
    if (!ws.id) {
      if (activeWorkspaceId) await invoke("open_workspace_window", { id: null });
      if (configureLogs) {
        localStorage.setItem("active_tab", "serial");
        await getCurrentWindow().emitTo("main", "workspace-select-tab", "serial");
      }
      return;
    }
    await invoke("open_workspace_window", { id: ws.id });
    if (configureLogs) {
      const label = "workspace-" + Array.from(new TextEncoder().encode(ws.id), n => n.toString(16).padStart(2, "0")).join("");
      await getCurrentWindow().emitTo(label, "workspace-select-tab", "serial");
    }
  };

  const handleDeleteWorkspace = async (id: string) => {
    if (!await ask(i18n.t("workspaceConnections.confirmRemove", { name: workspaces.find(item => item.id === id)?.name || id }), { kind: "warning" })) return;
    try {
      if (activeWorkspaceId === id) await invoke("open_workspace_window", { id: null });
      await invoke("workspace_remove", { id });
    } catch (error) {
      await message(String(error), { title: i18n.t("logWorkspace.deleteFailed"), kind: "error" });
      return;
    }
  };

  return (
    <div className="flex h-screen flex-col bg-white text-slate-900 dark:bg-slate-950 dark:text-slate-100">
      <TopBar
        workspaceMenu={
          <WorkspaceMenu
            workspaces={workspaceList}
            activeId={activeWorkspaceId ?? ""}
            disabled={isFlashing || !workspacesLoaded}
            select={handleSelectWorkspace}
            configure={() => setWorkspaceModal({ open: true, editing: activeWorkspace })}
            create={() => setWorkspaceModal({ open: true, editing: null })}
            remove={() => { if (activeWorkspaceId) void handleDeleteWorkspace(activeWorkspaceId); }}
          />
        }
        felDevices={felDevices}
        adbDevices={adbDevices}
        selectedAdbTarget={selectedAdbTarget}
        adbNames={adbNames}
        unavailableAdbTarget={!!preferredAdbTarget && !selectedAdbDevice}
        aiSyncStatus={aiSyncStatus}
        switchingEfex={switchingEfex}
        deviceActionBusy={isFlashing}
        onSelectAdbSerial={handleSelectAdbSerial}
        onRefreshDevices={refreshAllDevices}
        onAdbRoot={handleAdbRoot}
        onAdbReboot={handleAdbReboot}
        onSwitchEfex={handleSwitchEfex}
        onExitFes={handleExitFes}
      />
      {efexSwitchNotice && (
        <div role={efexSwitchNotice.failed ? "alert" : "status"}
          className={`flex items-center justify-between gap-3 border-b px-4 py-1.5 text-xs ${efexSwitchNotice.failed ? "text-rose-700 dark:text-rose-300" : "text-slate-700 dark:text-slate-200"}`}>
          <span>{efexSwitchNotice.text}</span>
          {!switchingEfex && <button type="button" className="ui-btn-secondary py-1" onClick={() => setEfexSwitchNotice(null)}>
            {i18n.t("common.close")}
          </button>}
        </div>
      )}

      <div className="flex flex-1 overflow-hidden">
        <Sidebar
          activeTab={activeTab}
          collapsed={collapsed}
          locked={isFlashing}
          extensionTabs={extensionTabs}
          onSelect={selectTab}
          onToggleCollapse={() => setCollapsed((c) => !c)}
        />
        <main className="flex-1 overflow-auto bg-slate-50/80 p-5 dark:bg-slate-950">
          {visitedTabs.firmware && (
            <div className={activeTab === "firmware" ? "h-full" : "hidden"}>
              <FlashHub
                workspace={activeWorkspace}
                felDevices={felDevices}
                isFlashing={isFlashing}
                onFlashingChange={setIsFlashing}
                onLog={appendLog}
              />
            </div>
          )}
          {workspacesLoaded && (!activeWorkspaceId || activeWorkspace) && (
            <div className={activeTab === "serial" ? "h-full" : "hidden"}>
              <SerialPage
                visible={activeTab === "serial"}
                activeWorkspace={activeWorkspace}
                workspaces={workspaceList}
                adbDevices={adbDevices}
                selectedAdbSerial={selectedAdbSerial}
                onRefreshDevices={refreshAllDevices}
                onLog={appendLog}
              />
            </div>
          )}
          {visitedTabs.debugger && (
            <div className={activeTab === "debugger" ? "h-full" : "hidden"}>
              <EfelDebugger devices={felDevices} onScan={refreshAllDevices} theme={effectiveTheme} onLog={appendLog} />
            </div>
          )}
          {visitedTabs.adb && (
            <div className={activeTab === "adb" ? "h-full" : "hidden"}>
              <AdbExplorer
                serial={selectedAdbSerial}
                theme={effectiveTheme}
                jumpRequest={adbJumpRequest}
                onLog={appendLog}
              />
            </div>
          )}
          {visitedTabs["adb-term"] && (
            <div className={activeTab === "adb-term" ? "h-full" : "hidden"}>
              <AdbTerminalPage serial={selectedAdbSerial} onLog={appendLog} />
            </div>
          )}
          {visitedTabs.monitor && (
            <div className={activeTab === "monitor" ? "h-full" : "hidden"}>
              <DeviceMonitorPage
                serial={selectedAdbSerial}
                onLog={appendLog}
                onNavigateAdbPath={(path, kind) => {
                  if (!selectedAdbSerial) return;
                  setAdbJumpRequest({ serial: selectedAdbSerial, path, kind });
                  selectTab("adb");
                }}
              />
            </div>
          )}
          {visitedTabs.screen && (
            <div className={activeTab === "screen" ? "h-full" : "hidden"}>
              <AdbScreenPage key={selectedAdbSerial} serial={selectedAdbSerial} onLog={appendLog} />
            </div>
          )}
          {visitedTabs.gpio && (
            <div className={activeTab === "gpio" ? "h-full" : "hidden"}>
              <GpioViewer
                key={selectedAdbSerial}
                serial={selectedAdbSerial}
                adbLabel={selectedAdbDevice ? adbDeviceLabel(selectedAdbDevice, adbNames.get(selectedAdbSerial)) : selectedAdbSerial}
                felDevices={felDevices}
                onLog={appendLog}
              />
            </div>
          )}
          {visitedTabs.automation && (
            <div className={activeTab === "automation" ? "h-full" : "hidden"}>
              <AutomationPage workspace={activeWorkspace} onLog={appendLog} />
            </div>
          )}
          {visitedTabs.ai && (
            <div className={activeTab === "ai" ? "h-full" : "hidden"}>
              <AiWorkbenchPage syncEvents={syncEvents} onLog={appendLog} />
            </div>
          )}
          {extensionTabs.map((ext) =>
            visitedTabs[ext.key] ? (
              <div key={ext.key} className={activeTab === ext.key ? "h-full" : "hidden"}>
                <PluginRunner item={ext} serial={selectedAdbSerial} adbDevices={adbDevices} felDevices={felDevices} onLog={appendLog} />
              </div>
            ) : null
          )}
          {visitedTabs.settings && (
            <div className={activeTab === "settings" ? "h-full" : "hidden"}>
              <SettingsPage
                settings={settings}
                plugins={plugins}
                onUpdate={updateSettings}
                onRefreshPlugins={refreshPlugins}
                onOpenAiWorkbench={() => selectTab("ai")}
                onLog={appendLog}
              />
            </div>
          )}
        </main>
      </div>

      {workspaceModal.open && (
        <WorkspaceModal
          initial={workspaceModal.editing}
          workspaces={workspaces.filter(ws => ws.id)}
          felDevices={allFelDevices}
          adbDevices={allAdbDevices}
          onClose={() => setWorkspaceModal({ open: false, editing: null })}
          onSave={handleSaveWorkspace}
        />
      )}

      <LogDrawer
        logs={logs}
        open={logOpen}
        onToggle={() => setLogOpen((o) => !o)}
        onClear={() => setLogs([])}
      />
    </div>
  );
}

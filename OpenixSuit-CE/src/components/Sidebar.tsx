import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  Activity,
  Archive,
  ArchiveRestore,
  ArrowUpDown,
  Bot,
  Cable,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Cpu,
  Download,
  FolderSync,
  GripVertical,
  RotateCcw,
  Settings,
  Smartphone,
  SquareTerminal,
  Terminal,
  Zap,
} from "lucide-react";
import { PluginTabItem } from "../types/plugin";
import { ExtensionIcon } from "./ExtensionIcon";
import { useSidebarDrag } from "./useSidebarDrag";

export type CoreTabKey =
  | "firmware"
  | "serial"
  | "debugger"
  | "adb"
  | "adb-term"
  | "monitor"
  | "screen"
  | "gpio"
  | "automation"
  | "ai"
  | "settings";
export type TabKey = CoreTabKey | `ext:${string}`;

type GroupId = "firmware" | "debug" | "automation";

interface SidebarLayoutConfig {
  groupOrder: GroupId[];
  itemOrder: Record<GroupId, CoreTabKey[]>;
  collapsedGroups: Record<string, boolean>;
  uncommonItems: CoreTabKey[];
}

const SIDEBAR_LAYOUT_STORAGE_KEY = "openix_sidebar_layout_v1";

const DEFAULT_GROUP_ORDER: GroupId[] = ["firmware", "debug", "automation"];

const DEFAULT_ITEM_ORDER: Record<GroupId, CoreTabKey[]> = {
  firmware: ["firmware", "debugger", "gpio"],
  debug: ["monitor", "serial", "adb-term", "adb", "screen"],
  automation: ["automation", "ai"],
};

function getDefaultLayout(): SidebarLayoutConfig {
  return {
    groupOrder: [...DEFAULT_GROUP_ORDER],
    itemOrder: {
      firmware: [...DEFAULT_ITEM_ORDER.firmware],
      debug: [...DEFAULT_ITEM_ORDER.debug],
      automation: [...DEFAULT_ITEM_ORDER.automation],
    },
    collapsedGroups: { uncommon: true },
    uncommonItems: [],
  };
}

function mergeOrder<T extends string>(saved: unknown, defaults: T[]): T[] {
  const arr = Array.isArray(saved) ? saved.filter((x): x is T => defaults.includes(x as T)) : [];
  const unique = Array.from(new Set(arr));
  for (const item of defaults) {
    if (!unique.includes(item)) unique.push(item);
  }
  return unique;
}

function loadSidebarLayout(): SidebarLayoutConfig {
  const def = getDefaultLayout();
  try {
    const raw = localStorage.getItem(SIDEBAR_LAYOUT_STORAGE_KEY);
    if (!raw) return def;
    const parsed = JSON.parse(raw) as Partial<SidebarLayoutConfig>;
    const allNavKeys = [
      ...DEFAULT_ITEM_ORDER.firmware,
      ...DEFAULT_ITEM_ORDER.debug,
      ...DEFAULT_ITEM_ORDER.automation,
    ];
    const uncommonItems = Array.isArray(parsed.uncommonItems)
      ? Array.from(
          new Set(parsed.uncommonItems.filter((k): k is CoreTabKey => allNavKeys.includes(k)))
        )
      : [];

    return {
      groupOrder: mergeOrder(parsed.groupOrder, DEFAULT_GROUP_ORDER),
      itemOrder: {
        firmware: mergeOrder(parsed.itemOrder?.firmware, DEFAULT_ITEM_ORDER.firmware),
        debug: mergeOrder(parsed.itemOrder?.debug, DEFAULT_ITEM_ORDER.debug),
        automation: mergeOrder(parsed.itemOrder?.automation, DEFAULT_ITEM_ORDER.automation),
      },
      collapsedGroups:
        parsed.collapsedGroups && typeof parsed.collapsedGroups === "object"
          ? { uncommon: true, ...parsed.collapsedGroups }
          : { uncommon: true },
      uncommonItems,
    };
  } catch {
    return def;
  }
}

export function getFirstSidebarTab(): CoreTabKey {
  const layout = loadSidebarLayout();
  const uncommonSet = new Set(layout.uncommonItems);
  for (const groupId of layout.groupOrder) {
    const first = layout.itemOrder[groupId].find((key) => !uncommonSet.has(key));
    if (first) return first;
  }
  return layout.uncommonItems[0] ?? "firmware";
}

function reorderList<T>(list: T[], fromIdx: number, toIdx: number): T[] {
  if (fromIdx < 0 || toIdx < 0 || fromIdx >= list.length || toIdx >= list.length) return list;
  const next = [...list];
  const [moved] = next.splice(fromIdx, 1);
  next.splice(toIdx, 0, moved);
  return next;
}

interface SidebarProps {
  activeTab: TabKey;
  collapsed: boolean;
  locked: boolean;
  extensionTabs: PluginTabItem[];
  onSelect: (tab: TabKey) => void;
  onToggleCollapse: () => void;
}

export function Sidebar({
  activeTab,
  collapsed,
  locked,
  extensionTabs,
  onSelect,
  onToggleCollapse,
}: SidebarProps) {
  const { t } = useTranslation();
  const [layout, setLayout] = useState<SidebarLayoutConfig>(() => loadSidebarLayout());
  const [editingOrder, setEditingOrder] = useState(false);

  useEffect(() => {
    try {
      localStorage.setItem(SIDEBAR_LAYOUT_STORAGE_KEY, JSON.stringify(layout));
    } catch {
      // ignore quota errors
    }
  }, [layout]);

  const itemMeta = useMemo<
    Record<Exclude<CoreTabKey, "settings">, { label: string; shortLabel: string; icon: React.ReactNode }>
  >(
    () => ({
      firmware: {
        label: t("nav.flash"),
        shortLabel: t("nav.short.flash"),
        icon: <Download className="h-4 w-4 shrink-0" />,
      },
      debugger: {
        label: t("nav.debugger"),
        shortLabel: t("nav.short.debugger"),
        icon: <Terminal className="h-4 w-4 shrink-0" />,
      },
      gpio: {
        label: t("nav.gpio"),
        shortLabel: t("nav.short.gpio"),
        icon: <Cpu className="h-4 w-4 shrink-0" />,
      },
      monitor: {
        label: t("nav.monitor"),
        shortLabel: t("nav.short.monitor"),
        icon: <Activity className="h-4 w-4 shrink-0" />,
      },
      serial: {
        label: t("nav.serial"),
        shortLabel: t("nav.short.serial"),
        icon: <Cable className="h-4 w-4 shrink-0" />,
      },
      "adb-term": {
        label: t("nav.adbTerm"),
        shortLabel: t("nav.short.adbTerm"),
        icon: <SquareTerminal className="h-4 w-4 shrink-0" />,
      },
      adb: {
        label: t("nav.adb"),
        shortLabel: t("nav.short.adb"),
        icon: <FolderSync className="h-4 w-4 shrink-0" />,
      },
      screen: {
        label: t("nav.screen"),
        shortLabel: t("nav.short.screen"),
        icon: <Smartphone className="h-4 w-4 shrink-0" />,
      },
      automation: {
        label: t("nav.automation"),
        shortLabel: t("nav.short.automation"),
        icon: <Zap className="h-4 w-4 shrink-0" />,
      },
      ai: {
        label: t("nav.ai"),
        shortLabel: t("nav.short.ai"),
        icon: <Bot className="h-4 w-4 shrink-0" />,
      },
    }),
    [t]
  );

  const groupTitles: Record<GroupId, string> = {
    firmware: t("nav.groupFirmware"),
    debug: t("nav.groupDebug"),
    automation: t("nav.groupAutomation"),
  };

  const toggleGroupCollapsed = (groupId: string) => {
    setLayout((prev) => ({
      ...prev,
      collapsedGroups: {
        ...prev.collapsedGroups,
        [groupId]: !prev.collapsedGroups[groupId],
      },
    }));
  };

  const foldToUncommon = (key: CoreTabKey) => {
    setLayout((prev) => {
      if (prev.uncommonItems.includes(key)) return prev;
      return {
        ...prev,
        uncommonItems: [...prev.uncommonItems, key],
      };
    });
  };

  const restoreFromUncommon = (key: CoreTabKey) => {
    setLayout((prev) => ({
      ...prev,
      uncommonItems: prev.uncommonItems.filter((k) => k !== key),
    }));
  };

  const resetLayout = () => {
    setLayout(getDefaultLayout());
  };

  const showEditMode = editingOrder && !collapsed;
  const startDrag = useSidebarDrag(showEditMode && !locked);

  const dropGroup = (groupId: GroupId, target: GroupId) => {
    setLayout((prev) => ({
      ...prev,
      groupOrder: reorderList(
        prev.groupOrder,
        prev.groupOrder.indexOf(groupId),
        prev.groupOrder.indexOf(target)
      ),
    }));
  };

  const dropItem = (groupId: GroupId | "uncommon", key: CoreTabKey, target: CoreTabKey) => {
    setLayout((prev) => {
      const order = groupId === "uncommon" ? prev.uncommonItems : prev.itemOrder[groupId];
      const next = reorderList(order, order.indexOf(key), order.indexOf(target));
      return groupId === "uncommon"
        ? { ...prev, uncommonItems: next }
        : { ...prev, itemOrder: { ...prev.itemOrder, [groupId]: next } };
    });
  };

  const itemLayout = collapsed ? "sidebar-compact-item" : "gap-2 px-2.5 text-left text-sm";
  const activeItem = collapsed ? "" : "bg-blue-600 text-white shadow-sm";
  const groupSeparator = `border-t border-slate-200 dark:border-slate-800 ${
    collapsed ? "mt-2 pt-2" : "mt-2.5 pt-2.5"
  }`;

  return (
    <aside
      style={{ width: collapsed ? 80 : 226 }}
      className="flex shrink-0 flex-col border-r border-slate-200 bg-slate-50 transition-[width] motion-reduce:transition-none dark:border-slate-800 dark:bg-slate-900"
    >
      <div className={`flex h-10 shrink-0 items-center gap-1 border-b border-slate-200 px-1 dark:border-slate-800 ${
        collapsed ? "justify-center" : "justify-between"
      }`}>
        <button
          type="button"
          disabled={locked}
          onClick={onToggleCollapse}
          aria-expanded={!collapsed}
          aria-label={t(collapsed ? "nav.expand" : "nav.collapse")}
          title={t(collapsed ? "nav.expand" : "nav.collapse")}
          className={`flex h-6 shrink-0 items-center gap-1 rounded-md px-1 text-xs text-slate-500 hover:bg-slate-200 disabled:opacity-50 dark:text-slate-400 dark:hover:bg-slate-800 ${
            collapsed ? "w-7 justify-center" : ""
          }`}
        >
          {collapsed ? <ChevronRight className="size-3.5" /> : <ChevronLeft className="size-4" />}
          {!collapsed && <span className="whitespace-nowrap">{t("nav.collapse")}</span>}
        </button>

        {!collapsed && (
          <div className="flex shrink-0 items-center">
            {showEditMode && (
              <button
                type="button"
                disabled={locked}
                onClick={resetLayout}
                title={t("nav.resetOrder")}
                aria-label={t("nav.resetOrder")}
                className="flex size-6 items-center justify-center rounded-md text-slate-500 hover:bg-slate-200 disabled:opacity-50 dark:text-slate-400 dark:hover:bg-slate-800"
              >
                <RotateCcw className="size-3.5" aria-hidden="true" />
              </button>
            )}
            <button
              type="button"
              disabled={locked}
              onClick={() => setEditingOrder(value => !value)}
              title={t(showEditMode ? "nav.doneEditing" : "nav.customizeOrder")}
              aria-label={t(showEditMode ? "nav.doneEditing" : "nav.customizeOrder")}
              aria-pressed={showEditMode}
              className={`flex size-6 items-center justify-center rounded-md disabled:opacity-50 ${showEditMode
                ? "bg-blue-600 text-white"
                : "text-slate-500 hover:bg-slate-200 dark:text-slate-400 dark:hover:bg-slate-800"}`}
            >
              {showEditMode ? <Check className="size-3.5" /> : <ArrowUpDown className="size-3.5" />}
            </button>
          </div>
        )}
      </div>

      <nav className={`flex-1 overflow-x-hidden overflow-y-auto ${collapsed ? "px-1 py-2 [scrollbar-width:thin]" : "p-2"}`}>
        {layout.groupOrder.map((groupId, gIdx) => {
          const visibleKeys = layout.itemOrder[groupId].filter(
            (k) => !layout.uncommonItems.includes(k)
          );
          if (visibleKeys.length === 0 && !showEditMode) return null;
          const isGroupCollapsed = Boolean(layout.collapsedGroups[groupId]) && !showEditMode;

          return (
            <div
              key={groupId}
              data-sidebar-group={groupId}
              className={gIdx > 0 ? groupSeparator : ""}
            >
              {!collapsed && (
                <div className="mb-1 flex items-center justify-between px-2">
                  <button
                    type="button"
                    onPointerDown={(event) =>
                      startDrag(event, "[data-sidebar-group]", (target) =>
                        dropGroup(groupId, target.dataset.sidebarGroup as GroupId)
                      )
                    }
                    onClick={() => !showEditMode && toggleGroupCollapsed(groupId)}
                    className={`flex flex-1 select-none items-center gap-1 rounded-md px-1 py-0.5 text-left text-[11px] font-medium uppercase tracking-wider transition ${
                      showEditMode
                        ? "cursor-grab touch-none text-slate-600 dark:text-slate-300"
                        : "text-slate-400 hover:text-slate-700 dark:text-slate-500 dark:hover:text-slate-300"
                    }`}
                  >
                    {showEditMode ? (
                      <GripVertical className="h-3 w-3 shrink-0 text-slate-400" />
                    ) : isGroupCollapsed ? (
                      <ChevronRight className="h-3 w-3 shrink-0" />
                    ) : (
                      <ChevronDown className="h-3 w-3 shrink-0" />
                    )}
                    <span className="truncate">{groupTitles[groupId]}</span>
                    {isGroupCollapsed && (
                      <span className="ml-auto rounded-md bg-slate-200/80 px-1 text-[10px] font-normal text-slate-500 dark:bg-slate-800 dark:text-slate-400">
                        {visibleKeys.length}
                      </span>
                    )}
                  </button>
                </div>
              )}

              {(!isGroupCollapsed || collapsed) && (
                <div className="space-y-1">
                  {visibleKeys.map((key) => {
                    const meta = itemMeta[key as Exclude<CoreTabKey, "settings">];
                    if (!meta) return null;
                    return (
                      <div
                        key={key}
                        data-sidebar-item="true"
                        data-sidebar-item-group={groupId}
                        data-sidebar-item-key={key}
                        className="flex items-center gap-1 rounded-lg"
                      >
                        <button
                          disabled={locked}
                          title={collapsed ? meta.label : undefined}
                          aria-label={collapsed ? meta.label : undefined}
                          aria-current={!showEditMode && activeTab === key ? "page" : undefined}
                          onPointerDown={(event) =>
                            startDrag(event, "[data-sidebar-item]", (target) =>
                              dropItem(groupId, key, target.dataset.sidebarItemKey as CoreTabKey)
                            )
                          }
                          onClick={() => !showEditMode && onSelect(key)}
                          className={`flex min-w-0 flex-1 select-none items-center rounded-lg py-1.5 transition disabled:opacity-50 ${itemLayout} ${
                            showEditMode
                              ? "cursor-grab touch-none text-slate-700 hover:bg-slate-200 dark:text-slate-300 dark:hover:bg-slate-800"
                              : activeTab === key
                              ? activeItem
                              : "text-slate-700 hover:bg-slate-200 dark:text-slate-300 dark:hover:bg-slate-800"
                          }`}
                        >
                          {showEditMode && <GripVertical className="h-3.5 w-3.5 shrink-0 opacity-60" />}
                          {!collapsed && meta.icon}
                          <span className="truncate">{collapsed ? meta.shortLabel : meta.label}</span>
                        </button>

                        {showEditMode && (
                          <button
                            type="button"
                            onClick={() => foldToUncommon(key)}
                            title={t("nav.foldItem")}
                            className="rounded-md p-1 text-slate-400 hover:bg-amber-500/15 hover:text-amber-600 dark:hover:text-amber-400"
                          >
                            <Archive className="h-3 w-3" />
                          </button>
                        )}
                      </div>
                    );
                  })}
                  {visibleKeys.length === 0 && showEditMode && (
                    <div className="rounded-md border border-dashed border-slate-200 px-2.5 py-1.5 text-[11px] text-slate-400 dark:border-slate-800">
                      —
                    </div>
                  )}
                </div>
              )}
            </div>
          );
        })}

        {layout.uncommonItems.length > 0 && (
          <div className={groupSeparator}>
            {!collapsed && (
              <button
                type="button"
                onClick={() => toggleGroupCollapsed("uncommon")}
                className="mb-1 flex w-full items-center gap-1 rounded-md px-3 py-0.5 text-left text-[11px] font-medium uppercase tracking-wider text-slate-400 hover:text-slate-700 dark:text-slate-500 dark:hover:text-slate-300"
              >
                {layout.collapsedGroups.uncommon && !showEditMode ? (
                  <ChevronRight className="h-3 w-3 shrink-0" />
                ) : (
                  <ChevronDown className="h-3 w-3 shrink-0" />
                )}
                <span className="truncate">{t("nav.groupUncommon")}</span>
                <span className="ml-auto rounded-md bg-slate-200/80 px-1 text-[10px] font-normal text-slate-500 dark:bg-slate-800 dark:text-slate-400">
                  {layout.uncommonItems.length}
                </span>
              </button>
            )}

            {(!layout.collapsedGroups.uncommon || showEditMode || collapsed) && (
              <div className="space-y-1">
                {layout.uncommonItems.map((key) => {
                  const meta = itemMeta[key as Exclude<CoreTabKey, "settings">];
                  if (!meta) return null;
                  return (
                    <div
                      key={key}
                      data-sidebar-item="true"
                      data-sidebar-item-group="uncommon"
                      data-sidebar-item-key={key}
                      className="flex items-center gap-1 rounded-lg"
                    >
                      <button
                        disabled={locked}
                        title={collapsed ? meta.label : undefined}
                        aria-label={collapsed ? meta.label : undefined}
                        aria-current={!showEditMode && activeTab === key ? "page" : undefined}
                        onPointerDown={(event) =>
                          startDrag(event, "[data-sidebar-item]", (target) =>
                            dropItem("uncommon", key, target.dataset.sidebarItemKey as CoreTabKey)
                          )
                        }
                        onClick={() => !showEditMode && onSelect(key)}
                        className={`flex min-w-0 flex-1 select-none items-center rounded-lg py-1.5 transition disabled:opacity-50 ${itemLayout} ${
                          showEditMode
                            ? "cursor-grab touch-none text-slate-600 hover:bg-slate-200 dark:text-slate-400 dark:hover:bg-slate-800"
                            : activeTab === key
                            ? activeItem
                            : "text-slate-600 hover:bg-slate-200 dark:text-slate-400 dark:hover:bg-slate-800"
                        }`}
                      >
                        {showEditMode && <GripVertical className="h-3.5 w-3.5 shrink-0 opacity-60" />}
                        {!collapsed && meta.icon}
                        <span className="truncate">{collapsed ? meta.shortLabel : meta.label}</span>
                      </button>

                      {showEditMode && (
                        <button
                          type="button"
                          onClick={() => restoreFromUncommon(key)}
                          title={t("nav.unfoldItem")}
                          className="rounded-md p-1 text-slate-400 hover:bg-emerald-500/15 hover:text-emerald-600 dark:hover:text-emerald-400"
                        >
                          <ArchiveRestore className="h-3 w-3" />
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {extensionTabs.length > 0 && (
          <div className={groupSeparator}>
            {!collapsed && (
              <button
                type="button"
                onClick={() => toggleGroupCollapsed("extensions")}
                className="mb-1 flex w-full items-center gap-1 rounded-md px-3 py-0.5 text-left text-[11px] font-medium uppercase tracking-wider text-slate-400 hover:text-slate-700 dark:text-slate-500 dark:hover:text-slate-300"
              >
                {layout.collapsedGroups.extensions ? (
                  <ChevronRight className="h-3 w-3 shrink-0" />
                ) : (
                  <ChevronDown className="h-3 w-3 shrink-0" />
                )}
                <span className="truncate">{t("nav.extensions")}</span>
                {layout.collapsedGroups.extensions && (
                  <span className="ml-auto rounded-md bg-slate-200/80 px-1 text-[10px] font-normal text-slate-500 dark:bg-slate-800 dark:text-slate-400">
                    {extensionTabs.length}
                  </span>
                )}
              </button>
            )}

            {(!layout.collapsedGroups.extensions || collapsed) && (
              <div className="space-y-1">
                {extensionTabs.map((ext) => (
                  <button
                    key={ext.key}
                    disabled={locked}
                    title={collapsed ? ext.label : ext.plugin.manifest.name}
                    aria-current={activeTab === ext.key ? "page" : undefined}
                    onClick={() => onSelect(ext.key)}
                    className={`flex w-full items-center rounded-lg py-1.5 transition disabled:opacity-50 ${itemLayout} ${
                      activeTab === ext.key
                        ? activeItem
                        : "text-slate-700 hover:bg-slate-200 dark:text-slate-300 dark:hover:bg-slate-800"
                    }`}
                  >
                    {!collapsed && <ExtensionIcon icon={ext.icon} className="h-4 w-4 shrink-0" />}
                    <span className={collapsed ? "line-clamp-2 min-w-0 [overflow-wrap:anywhere]" : "truncate"}>
                      {ext.label}
                    </span>
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
      </nav>

      <div className={`border-t border-slate-200 dark:border-slate-800 ${collapsed ? "px-1 py-2" : "p-2"}`}>
        <button
          disabled={locked}
          title={collapsed ? t("nav.settings") : undefined}
          aria-label={collapsed ? t("nav.settings") : undefined}
          aria-current={activeTab === "settings" ? "page" : undefined}
          onClick={() => onSelect("settings")}
          className={`flex w-full items-center rounded-lg py-2 transition disabled:opacity-50 ${itemLayout} ${
            activeTab === "settings"
              ? activeItem
              : "text-slate-700 hover:bg-slate-200 dark:text-slate-300 dark:hover:bg-slate-800"
          }`}
        >
          {!collapsed && <Settings className="h-4 w-4 shrink-0" />}
          <span className="truncate">{t(collapsed ? "nav.short.settings" : "nav.settings")}</span>
        </button>
      </div>
    </aside>
  );
}

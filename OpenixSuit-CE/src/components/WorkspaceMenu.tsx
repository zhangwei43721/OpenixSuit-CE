import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { Check, ChevronDown, Plus, Settings, Trash2 } from "lucide-react";
import type { DeviceWorkspace } from "../types/workbench";

interface Props {
  workspaces: DeviceWorkspace[];
  activeId: string;
  disabled: boolean;
  select: (id: string) => void;
  configure: () => void;
  create: () => void;
  remove: () => void;
}

export function WorkspaceMenu({ workspaces, activeId, disabled, select, configure, create, remove }: Props) {
  const { t } = useTranslation();
  const menu = useRef<HTMLDetailsElement>(null);
  const trigger = useRef<HTMLElement>(null);
  const name = workspaces.find(workspace => workspace.id === activeId)?.name ?? t("nav.workspaces");
  const label = t("nav.switchWorkspaceFor", { name });

  useEffect(() => {
    const dismiss = (event: PointerEvent) => {
      if (event.target instanceof Node && menu.current && !menu.current.contains(event.target)) {
        menu.current.open = false;
      }
    };
    document.addEventListener("pointerdown", dismiss);
    return () => document.removeEventListener("pointerdown", dismiss);
  }, []);

  useEffect(() => {
    if (disabled && menu.current) menu.current.open = false;
  }, [disabled]);

  const close = () => {
    if (menu.current) menu.current.open = false;
    trigger.current?.focus();
  };

  const choose = (action: () => void) => {
    close();
    action();
  };

  const item = "flex min-h-8 w-full items-center gap-2 rounded-md px-2 text-left hover:bg-slate-100 dark:hover:bg-slate-800";

  return (
    <details ref={menu} className="group relative min-w-0" onKeyDown={event => {
      if (event.key === "Escape" && menu.current?.open) {
        event.preventDefault();
        close();
      }
    }}>
      <summary
        ref={trigger}
        title={label}
        aria-label={label}
        aria-disabled={disabled}
        onClick={event => { if (disabled) event.preventDefault(); }}
        className="ui-btn-secondary flex h-7 max-w-40 cursor-pointer list-none gap-1.5 px-2 text-xs aria-disabled:opacity-50 [&::-webkit-details-marker]:hidden"
      >
        <span className="min-w-0 truncate">{name}</span>
        <ChevronDown className="size-3.5 shrink-0 text-slate-500 group-open:rotate-180" aria-hidden="true" />
      </summary>
      <div className="ui-card absolute left-0 top-full z-40 mt-1 w-56 p-1.5 text-xs shadow-lg">
        <ul className="max-h-[min(45vh,18rem)] overflow-y-auto" aria-label={t("nav.workspaces")}>
          {workspaces.map(workspace => (
            <li key={workspace.id}>
              <button
                type="button"
                className={item}
                title={workspace.name}
                disabled={disabled}
                aria-current={workspace.id === activeId ? "true" : undefined}
                onClick={() => choose(() => select(workspace.id))}
              >
                <span className="min-w-0 flex-1 truncate">{workspace.name}</span>
                {workspace.id === activeId && <Check className="size-3.5 shrink-0 text-blue-600 dark:text-blue-400" aria-hidden="true" />}
              </button>
            </li>
          ))}
        </ul>
        <div className="mt-1 border-t border-slate-200 pt-1 dark:border-slate-700">
          <button type="button" className={item} disabled={disabled} onClick={() => choose(configure)}>
            <Settings className="size-3.5 shrink-0" aria-hidden="true" />{t("workspaceConnections.settings")}
          </button>
          <button type="button" className={item} disabled={disabled} onClick={() => choose(create)}>
            <Plus className="size-3.5 shrink-0" aria-hidden="true" />{t("nav.addWorkspace")}
          </button>
          {activeId && (
            <button type="button" className={`${item} text-rose-600 dark:text-rose-400`} disabled={disabled} onClick={() => choose(remove)}>
              <Trash2 className="size-3.5 shrink-0" aria-hidden="true" />{t("nav.removeCurrentWorkspace")}
            </button>
          )}
        </div>
      </div>
    </details>
  );
}

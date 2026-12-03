import type { Folder, Tab } from "@shared/protocol";
import { EllipsisIcon, PlusIcon, XIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { AgentBadge } from "@/components/agent-badge";
import { FolderIcon } from "@/components/folder-icon";
import { MachineTag } from "@/components/machine-tag";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { useWorkspaceActions } from "@/components/workspace-actions";
import {
  ItemMenu,
  machineOfTarget,
  type MenuTarget,
  RenameDialog,
} from "@/components/workspace-menus";
import { MachineScope } from "@/lib/machines";
import { relativeTo, tildify } from "@/lib/paths";
import { routes } from "@/lib/route";
import { cn } from "@/lib/utils";
import { leadTerminal, type MachineWindow, tabAgent } from "@/lib/workspace";

type WorkspaceListProps = {
  windows: MachineWindow[];
  /** The tab open in the detail view, if any. */
  selectedTabId: string | null;
};

type OpenMenu = (target: MenuTarget) => void;

export function WorkspaceList({ windows, selectedTabId }: WorkspaceListProps) {
  const several = windows.length > 1;
  const [menu, setMenu] = useState<MenuTarget | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [renaming, setRenaming] = useState<MenuTarget | null>(null);
  const openMenu = (target: MenuTarget) => {
    setMenu(target);
    setMenuOpen(true);
  };
  if (windows.length === 0) {
    return (
      <p className="px-1 py-8 text-center text-sm leading-6 text-muted-foreground">
        No window is open in Hako on your Mac. A new tab opens one.
      </p>
    );
  }
  return (
    <div className="flex flex-col gap-8">
      {windows.map((window) => {
        // Windows are counted on each machine by itself.
        const number =
          windows.filter((other) => other.machine === window.machine).indexOf(window) + 1;
        return (
          <section
            key={window.id}
            className="flex flex-col gap-3"
            aria-label={`Window ${number}${window.machine === "mac" ? "" : ` on ${window.machine}`}`}
          >
            {several ? (
              <h2 className="flex items-baseline gap-2 px-1 text-sm font-semibold">
                Window {number}
                <MachineTag machine={window.machine} className="self-center" />
                {window.active ? (
                  <span className="font-normal text-muted-foreground">in front</span>
                ) : null}
              </h2>
            ) : null}
            <WindowContents window={window} selectedTabId={selectedTabId} onMenu={openMenu} />
          </section>
        );
      })}
      <MachineScope machine={machineOfTarget(menu)}>
        <ItemMenu target={menu} open={menuOpen} onOpenChange={setMenuOpen} onRename={setRenaming} />
      </MachineScope>
      <RenameDialog target={renaming} onClose={() => setRenaming(null)} />
    </div>
  );
}

function WindowContents({
  window,
  selectedTabId,
  onMenu,
}: {
  window: MachineWindow;
  selectedTabId: string | null;
  onMenu: OpenMenu;
}) {
  const loose = window.tabs.filter(
    (tab) =>
      tab.folder_id === null || !window.folders.some((folder) => folder.id === tab.folder_id),
  );
  if (window.folders.length === 0 && loose.length === 0) {
    return <p className="px-1 text-sm text-muted-foreground">No tabs open in this window.</p>;
  }
  return (
    <>
      {window.folders.map((folder) => (
        <FolderBox
          key={folder.id}
          folder={folder}
          machine={window.machine}
          tabs={window.tabs.filter((tab) => tab.folder_id === folder.id)}
          windowActive={window.active}
          selectedTabId={selectedTabId}
          onMenu={onMenu}
        />
      ))}
      {loose.length > 0 ? (
        <div>
          {window.folders.length > 0 ? (
            <h3 className="px-1 pb-1 text-[0.8125rem] text-muted-foreground">Outside folders</h3>
          ) : null}
          <ul className="divide-y border-y">
            {loose.map((tab) => (
              <TabRow
                key={tab.id}
                tab={tab}
                machine={window.machine}
                directory={null}
                front={window.active && tab.active}
                selected={tab.id === selectedTabId}
                onMenu={onMenu}
              />
            ))}
          </ul>
        </div>
      ) : null}
    </>
  );
}

type FolderBoxProps = {
  folder: Folder;
  machine: string;
  tabs: Tab[];
  windowActive: boolean;
  selectedTabId: string | null;
  onMenu: OpenMenu;
};

/** A folder drawn as a box: a lid in the folder's colour, and its tabs inside. */
function FolderBox({ folder, machine, tabs, windowActive, selectedTabId, onMenu }: FolderBoxProps) {
  const { canAct, creatingIn, newTab, arrivedFolderId } = useWorkspaceActions();
  const creating = creatingIn === folder.id;
  const arrived = arrivedFolderId === folder.id;
  const box = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!arrived) return;
    const calm = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    box.current?.scrollIntoView({ block: "center", behavior: calm ? "auto" : "smooth" });
  }, [arrived]);
  return (
    <section
      ref={box}
      aria-label={`Folder ${folder.name}`}
      className={cn(
        "overflow-hidden rounded-lg border bg-card",
        // Without motion the ring simply stays for as long as the folder is pointed out.
        arrived && "animate-arrive motion-reduce:ring-2 motion-reduce:ring-lid",
      )}
    >
      <div
        aria-hidden="true"
        className="h-[3px] bg-input"
        style={folder.color ? { backgroundColor: folder.color } : undefined}
      />
      <header className="flex items-center gap-3 py-1.5 pr-1.5 pl-3">
        <FolderIcon folder={folder} />
        <div className="min-w-0 flex-1 py-1">
          <h3 className="flex items-center gap-2 text-[0.9375rem] leading-5 font-semibold">
            <span className="truncate">{folder.name}</span>
            <MachineTag machine={machine} />
          </h3>
          <p className="truncate font-mono text-xs leading-5 text-muted-foreground" translate="no">
            {tildify(folder.directory)}
          </p>
        </div>
        <Button
          variant="ghost"
          size="icon-touch"
          className="text-muted-foreground"
          aria-label={`More for the folder ${folder.name}`}
          onClick={() => onMenu({ kind: "folder", folder })}
        >
          <EllipsisIcon />
        </Button>
        <Button
          variant="secondary"
          size="icon-touch"
          aria-label={`New terminal in ${folder.name}`}
          disabled={!canAct || creating}
          onClick={() => newTab(folder.id)}
        >
          {creating ? <Spinner /> : <PlusIcon />}
        </Button>
      </header>
      {tabs.length > 0 ? (
        <ul className="divide-y border-t">
          {tabs.map((tab) => (
            <TabRow
              key={tab.id}
              tab={tab}
              machine={machine}
              directory={folder.directory}
              front={windowActive && tab.active}
              selected={tab.id === selectedTabId}
              onMenu={onMenu}
            />
          ))}
        </ul>
      ) : (
        <p className="border-t px-3 py-3 text-sm text-muted-foreground">
          Nothing open here. The plus opens a terminal in this folder.
        </p>
      )}
    </section>
  );
}

type TabRowProps = {
  tab: Tab;
  machine: string;
  /** The directory of the folder the tab sits in, which working directories are shown relative to. */
  directory: string | null;
  /** True for the tab that is in front on the Mac right now. */
  front: boolean;
  selected: boolean;
  onMenu: OpenMenu;
};

function TabRow({ tab, machine, directory, front, selected, onMenu }: TabRowProps) {
  const { canAct, openTab, askToClose } = useWorkspaceActions();
  const agent = tabAgent(tab);
  const lead = leadTerminal(tab);
  const cwd = lead?.cwd ? (directory ? relativeTo(directory, lead.cwd) : tildify(lead.cwd)) : null;
  const others = tab.panes.length - 1;

  return (
    <li className={cn("relative flex items-stretch", selected && "bg-accent")}>
      {tab.active ? (
        <span
          aria-hidden="true"
          className={cn("absolute inset-y-0 left-0 w-[3px]", front ? "bg-amber" : "bg-input")}
        />
      ) : null}
      <a
        // A tab opens on its terminal; one without a terminal has only its details to show.
        href={lead?.session_id ? routes.terminal(lead.session_id, machine) : routes.tab(tab.id)}
        aria-current={selected ? "page" : undefined}
        className="flex min-h-14 min-w-0 flex-1 flex-col justify-center gap-0.5 py-2.5 pr-1 pl-4 outline-none hover:bg-accent/50 focus-visible:bg-accent focus-visible:ring-2 focus-visible:ring-ring/60 focus-visible:ring-inset"
        onClick={() => openTab(tab)}
      >
        <span className="flex items-center gap-2">
          <span
            className={cn("truncate text-[0.9375rem] leading-5 font-medium", front && "text-lid")}
          >
            {tab.title}
          </span>
          {front ? <span className="sr-only">(in front on your Mac)</span> : null}
          {directory === null ? <MachineTag machine={machine} /> : null}
          {agent ? <AgentBadge agent={agent} /> : null}
        </span>
        {cwd || others > 0 ? (
          <span
            className="truncate font-mono text-xs leading-5 text-muted-foreground"
            translate="no"
          >
            {cwd}
            {others > 0 ? (
              <span>
                {cwd ? "  " : ""}+{others} {others === 1 ? "pane" : "panes"}
              </span>
            ) : null}
          </span>
        ) : null}
        {agent?.message ? (
          <span className="truncate text-[0.8125rem] leading-5 text-muted-foreground">
            {agent.message}
          </span>
        ) : null}
      </a>
      <Button
        variant="ghost"
        size="icon-touch"
        className="my-1 self-center text-muted-foreground"
        aria-label={`More for the tab ${tab.title}`}
        onClick={() => onMenu({ kind: "tab", tab })}
      >
        <EllipsisIcon />
      </Button>
      <Button
        variant="ghost"
        size="icon-touch"
        className="my-1 mr-1 self-center text-muted-foreground"
        aria-label={`Close tab ${tab.title}`}
        disabled={!canAct}
        onClick={() => askToClose(tab)}
      >
        <XIcon />
      </Button>
    </li>
  );
}

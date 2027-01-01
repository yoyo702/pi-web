"use client";
import { useUiLanguage } from "@/hooks/useUiLanguage";
import { HubNotices, modifyHubNotices } from "./HubNotices";
import { HubNotificationMachines, HubObscured, useHubDelivery, useHubTitle } from "@/hooks/useHubNotifications";
import { useHubSwipe } from "@/hooks/useHubSwipe";
import { HandoffNotice,OpenHubChat } from "./HubLaunch";
import { HubStatus, MobileLatency, type TaskFilter } from "./HubStatus";

import { useCallback, useEffectEvent, useEffect, useLayoutEffect, useRef, useState } from "react";
import dynamic from "next/dynamic";
import { HubStatusHost, MobileHubConnection } from "@/components/ChatSync";
import { WorkspaceContext } from "@/hooks/useWorkspaceScope";
import { barOf, useHubWorkspace, type Runtime } from "@/hooks/useHubWorkspace";
import { useHubNavigation } from "./useHubNavigation";
import { HubRail } from "./HubRail";
import { Search, X } from "lucide-react";
import { BottomBarTabs } from "@/components/BottomBarTabs";
import { useHubBack } from "@/hooks/useHubBack";
import { useHubState } from "@/hooks/useHubState";
import { useIsMobile } from "@/hooks/useIsMobile";
import { useKeyboardSpace } from "@/hooks/useKeyboardSpace";
import { bottomBarShortcut } from "@/lib/bottom-bar";
import { fetchJsonWithTimeout } from "@/lib/fetch-json";
import { hubRequest } from "@/lib/hub-client";
import { type ToHub, type ToMachine } from "@/lib/hub-protocol";
import { confirmAction, promptAction } from "@/lib/confirm-action";
import {
  activeKey, applyActive, applyOpenResult, applyReady, applySent, hubBarTabs, hubBots, hubProjectEntries, projectKey,
  selectConversation, selectMachine, selectTab, syncMachines, unsentRequest, type HubBarEntry, type HubRecent, type HubMachine, type HubState, type ShellState,
} from "@/lib/hub-shell";
import { forgetSaved } from "@/lib/hub-saved";
import { PhoneHomeContext, type PhoneHome } from "@/components/MobileNav";
import { readTrail, saveTrail, stepTrail, TRAIL_KEY, visitChat } from "@/lib/hub-trail";
import { waitingCount } from "@/lib/hub-home";
import { HubHome, type HomeCache } from "./HubHome";
import { HubSwitcher } from "./HubSwitcher";
import { MachineDialog, MachineLinkForm, type MachineDialogView } from "./MachineDialog";
import { MachinePage, machineProblem, type PageProps, type PageStatus } from "./MachinePage";
import { MachineMenu } from "./MachineMenu";
import styles from "./HubWorkspace.module.css";

const Workspace = dynamic(() => import("@/components/AppShell").then(module => module.AppShell), { ssr: false });

const DISMISSED_KEY = "pi-web-hub:dismissed-offline:v1";
/** What a page needs to open a project, which may have left the bottom bar meanwhile. */
function projectToOpen({ bar, machines }: HubState, machineId: string, projectRoot: string) {
  const { cwd, label } = bar.find(({ key }) => key === projectKey(machineId, projectRoot))
    ?? machines.find(({ id }) => id === machineId)?.projects.find((project) => project.projectRoot === projectRoot)
    ?? { cwd: projectRoot, label: projectRoot.split(/[\\/]/).filter(Boolean).at(-1) ?? projectRoot };
  return { projectRoot, cwd, label };
}

/** How long a new chat waits for its project to open. */
const NEW_CHAT_MS = 20_000;
export interface PageContext {
  hubRef: React.RefObject<HubState | null>;
  shellRef: React.RefObject<ShellState>;
  runtime: React.RefObject<Runtime | null>;
  receiver: React.RefObject<(machine: HubMachine, message: ToHub, state: HubState) => void>;
  told: React.RefObject<Map<string, { visible: boolean; bar: string }>>;
  wantsFocus: React.RefObject<boolean>;
  currentId: string | null;
  pages: Record<string, PageStatus>;
  setPage: (id: string, page: PageStatus | null) => void;
  update: (shell: ShellState) => void;
  blocked: boolean;
  /** Covered for the user, but in use: what is in it does not count as seen. */
  obscured: boolean;
}
export interface PageDriver {
  ids: string[];
  post: (id: string, message: ToMachine) => void;
  isUnsaved: (id: string) => Promise<boolean>;
  giveFocus?: () => void;
  unloaded?: (id: string, request: number, dirty: boolean) => void;
  render: (props: PageProps) => React.ReactNode;
}

function useWorkspacePages({ currentId, runtime, hubRef, receiver, told, setPage, blocked, obscured }: PageContext): PageDriver {
  const bound = useHubWorkspace(currentId, runtime, hubRef, receiver, told, setPage);
  const post = useCallback((id: string, message: ToMachine) => {
    if (runtime.current?.id === id) runtime.current.client.deliverWorkspace(message);
  }, [runtime]);
  return {
    ids: currentId ? [currentId] : [], post,
    isUnsaved: async id => runtime.current?.id === id && runtime.current.client.hasUnsavedContent(),
    render: props => <MachinePage key={props.machine.id} {...props}>
      {bound?.id === props.machine.id && <div className={`hub-workspace ${styles.workspace}`} inert={blocked} data-machine={bound.id}>
        <WorkspaceContext.Provider value={bound.scope}><HubObscured.Provider value={blocked || obscured}><Workspace /></HubObscured.Provider></WorkspaceContext.Provider>
      </div>}
    </MachinePage>,
  };
}
export function HubShell() {
  return <HubLayout usePages={useWorkspacePages} />;
}
export function HubLayout({ usePages }: { usePages: (context: PageContext) => PageDriver }) {
  const { messages: botLabels } = useUiLanguage();
  const unified = usePages === useWorkspacePages;
  const [statusHost, setStatusHost] = useState<HTMLDivElement | null>(null);
  const runtime = useRef<Runtime | null>(null);
  const { hub, live } = useHubState();
  useHubDelivery(unified && !!hub);
  useHubTitle(unified ? hub?.machines : undefined);
  const { shell, shellRef, update, removing, currentId, currentMachine, retained } = useHubNavigation(hub, unified, runtime);
  const isMobile = useIsMobile();
  useKeyboardSpace();
  const [pages, setPages] = useState<Record<string, PageStatus>>({});
  const [darkPages, setDarkPages] = useState<Record<string, boolean>>({});
  const [dialog, setDialog] = useState<MachineDialogView | null>(null);
  const [homeOpen, setHomeOpen] = useState(false);
  const [homeMenu, setHomeMenu] = useState<string | null>(null);
  const homeCache: HomeCache = useRef({});
  const [trail] = useState(() => ({ current: typeof window === "undefined" ? null : readTrail() }));
  const [managing, setManaging] = useState(false);
  const [isSwitcherOpen, setIsSwitcherOpen] = useState(false);
  // Keep dismissals above the frames so evicting a phone page cannot reopen an alert.
  const [dismissed, setDismissed] = useState<string[]>(() => {
    if (typeof window === "undefined") return [];
    try {
      const saved = JSON.parse(sessionStorage.getItem(DISMISSED_KEY) ?? "[]");
      return Array.isArray(saved) ? saved.filter(id => typeof id === "string") : [];
    } catch { return []; }
  });
  useEffect(() => {
    try { sessionStorage.setItem(DISMISSED_KEY, JSON.stringify(dismissed)); } catch { /* tab storage disabled */ }
  }, [dismissed]);
  const [hubNoticeClosed, setHubNoticeClosed] = useState(false);
  useEffect(() => { if (live) setHubNoticeClosed(false); }, [live]);
  useEffect(() => {
    if (!hub || !dismissed.length) return;
    const remaining = dismissed.filter(id => {
      const machine = hub.machines.find(candidate => candidate.id === id);
      return machine && (machine.connection !== "online" || (pages[id] && pages[id] !== "ready"));
    });
    if (remaining.length !== dismissed.length) setDismissed(remaining);
  }, [dismissed, hub, pages]);
  const [handoff,setHandoff]=useState<{message:string;chat?:HubRecent}>();
  const [notice, setNotice] = useState<string | null>(null);
  /** A machine just added here, to be shown once the hub's state has it. */
  const [addedId, setAddedId] = useState<string | null>(null);
  const [isSignedOut, setIsSignedOut] = useState(false);

  const hubRef = useRef(hub);
  hubRef.current = hub;
  /** What each page that has started was told last. */
  const told = useRef(new Map<string, { visible: boolean; bar: string }>());
  const wantsFocus = useRef(true);
  /** Folders sent to the hub for a bottom bar entry, by its key, until the hub's state has them. */
  const savingFolders = useRef(new Map<string, string>());

  const setPage = useCallback((machineId: string, status: PageStatus | null) => setPages((current) => {
    if ((current[machineId] ?? null) === status) return current;
    const next = { ...current };
    if (status) next[machineId] = status; else delete next[machineId];
    return next;
  }), []);

  const isCovered = !currentMachine || machineProblem(currentMachine, pages[currentMachine.id]) !== null;
  const receiver = useRef<PageContext["receiver"]["current"]>(() => {});
  const driver = usePages({ currentId, runtime, hubRef, shellRef, receiver, told, wantsFocus, pages, setPage, update,
    blocked: isCovered || managing || isSwitcherOpen || !!dialog, obscured: homeOpen });
  const { post, isUnsaved, giveFocus } = driver;
  const backToPage = () => { wantsFocus.current = true; giveFocus?.(); };
  /** Where a new chat is to begin once its page says that the project is open; anything else the user does drops it. */
  const newChatIn = useRef<{ key: string; until: number } | null>(null);
  const go = (next: ShellState) => {
    newChatIn.current = null;
    setNotice(null);
    setHomeOpen(false);
    if (next === shellRef.current) { backToPage(); return; }
    wantsFocus.current = true;
    update(next);
  };
  const openEntry = (entry: HubBarEntry | undefined) => { if (entry) go(selectTab(shellRef.current, entry)); };
  const newChat = (entry: HubBarEntry) => {
    if (activeKey(shellRef.current) === entry.key) { setHomeOpen(false); runtime.current?.client.railCommand("new-chat", entry.projectRoot); return; }
    openEntry(entry);
    // A project that does not open soon is not opened for a new chat later.
    newChatIn.current = { key: entry.key, until: Date.now() + NEW_CHAT_MS };
  };
  const openMachine = (machineId: string) => go(selectMachine(shellRef.current, machineId));

  const dismissProblem = (id: string) => {
    setDismissed(previous => [...previous, id]);
    const online = hub?.machines.filter(machine => machine.id !== id && machine.connection === "online" && !machineProblem(machine, pages[machine.id])) ?? [];
    const recent = shellRef.current.frames.find(other => online.some(machine => machine.id === other));
    const fallback = recent ?? online[0]?.id;
    if (fallback) openMachine(fallback);
  };

  const swipe = useHubSwipe(".project-mobile-trigger");
  const [inbox, setInbox] = useState<boolean | "recent" | TaskFilter | { project: string } | { machine: string }>(false);
  const openSwitcher = useCallback(() => { setInbox(false); setIsSwitcherOpen(true); }, []);
  const closeSwitcher = useCallback(() => { wantsFocus.current = true; setIsSwitcherOpen(false); }, []);
  /** Phones have a page for it; elsewhere the panel does. */
  const hasHome = unified && isMobile && !!hub?.machines.length;
  const showPlaces = () => { if (hasHome) setHomeOpen(true); else openSwitcher(); };
  const alertSequence = useRef(0);
  const navigateAlert = async (id: string) => {
    if (!/^[a-f0-9-]{36}$/.test(id)) return;
    const sequence = ++alertSequence.current;
    const target = await hubRequest<HubRecent | { machineId: string }>("GET", "alert/" + id).catch(() => null);
    if (sequence !== alertSequence.current) return;
    const machine = hubRef.current?.machines.find(m => m.id === target?.machineId);
    setManaging(false);
    setDialog(null);
    closeSwitcher();
    if (target && machine && "kind" in target && machine.connection === "online") {
      go(selectConversation(shellRef.current, target));
      void modifyHubNotices({ action: "dismiss", ids: [id] }).catch(() => {});
    } else if (machine) setDialog({ view: "health", machineId: machine.id });
    else { setInbox(true); setIsSwitcherOpen(true); }
  };
  const openAlert = useEffectEvent(navigateAlert);
  const readyForAlerts = !!hub && unified;
  useEffect(() => {
    if (!readyForAlerts) return;
    const id = new URLSearchParams(location.hash.slice(1)).get("alert");
    if (id) {
      history.replaceState(history.state, "", location.pathname + location.search);
      void openAlert(id);
    }
    const receive = (event: MessageEvent) => {
      if (event.data?.type !== "hub:open-alert") return;
      navigator.serviceWorker.controller?.postMessage({ type: "hub:alert-received", id: event.data.id });
      void openAlert(event.data.id);
    };
    navigator.serviceWorker?.addEventListener("message", receive);
    navigator.serviceWorker?.controller?.postMessage({ type: "hub:ready" });
    return () => navigator.serviceWorker?.removeEventListener("message", receive);
  }, [readyForAlerts]);
  const layout = useRef(isMobile);
  const hasPanel = hub?.machines.length !== 0;
  useEffect(() => {
    if (!hasPanel || layout.current !== isMobile) { closeSwitcher(); setHomeOpen(false); }
    layout.current = isMobile;
  }, [closeSwitcher, hasPanel, isMobile]);
  /** For a choice in the panel, which closes it. */
  const fromSwitcher = <T extends unknown[]>(action: (...args: T) => void) => (...args: T) => { closeSwitcher(); action(...args); };

  // Tells the pages what has changed, once the right one is on screen.
  useLayoutEffect(() => {
    if (!hub) return;
    for (const [id, before] of told.current) {
      const visible = id === currentId;
      const bar = barOf(hub, id);
      const now = { visible, bar: JSON.stringify(bar) };
      told.current.set(id, now);
      if (visible !== before.visible) post(id, { type: "visibility", visible });
      if (now.bar !== before.bar) post(id, { type: "bar", ...bar });
    }
    for (const [key, cwd] of savingFolders.current) {
      const entry = hub.bar.find((candidate) => candidate.key === key);
      if (!entry || entry.cwd === cwd) savingFolders.current.delete(key);
    }
    const request = unsentRequest(shell);
    // An offline machine's page could only fail to open it. Not when the state has moved on already: this runs again for that.
    if (request && !isCovered && pages[request.machineId] === "ready" && shellRef.current === shell) {
      const { machineId, projectRoot, requestId } = request;
      const project = projectToOpen(hub, machineId, projectRoot);
      update(applySent(shell));
      const recent = shell.pending?.recent;
      const cwd = recent?.cwd ?? savingFolders.current.get(projectKey(machineId, projectRoot)) ?? project.cwd;
      post(machineId, { type: "open-project", requestId, ...project, cwd,
        ...(recent && { conversation: { kind: recent.kind, id: recent.id, title: recent.title } }) });
    }
    giveFocus?.();
  }, [currentId, giveFocus, hub, isCovered, pages, post, shell, update, shellRef]);

  const dark = currentId ? darkPages[currentId] : undefined;
  useLayoutEffect(() => {
    if (dark === undefined) return;
    document.documentElement.classList.toggle("dark", dark);
    // For the first paint of the next load, see app/layout.tsx.
    try { localStorage.setItem("pi-theme", dark ? "dark" : "light"); } catch { /* storage can be unavailable */ }
  }, [dark]);

  const closeDialog = useCallback(() => { wantsFocus.current = true; setDialog(null); }, []);
  const { onPageStart } = useHubBack({ isPhone: isMobile, machineId: currentId, isOpen: managing || isSwitcherOpen || dialog !== null || homeOpen,
    onBack: dialog ? closeDialog : managing ? () => setManaging(false) : isSwitcherOpen ? closeSwitcher : homeMenu ? () => setHomeMenu(null) : () => setHomeOpen(false),
    ...(hasHome && { onIdle: () => setHomeOpen(true) }) });

  // What the pages say

  const changeBar = (body: Record<string, unknown>) => hubRequest("POST", "bar", body);
  const orNotice = (request: Promise<unknown>) => { request.catch((error: Error) => setNotice(error.message)); };

  const receive = (machine: HubMachine, message: ToHub, state: HubState) => {
    const { id, name } = machine;
    const isShown = shellRef.current.current?.machineId === id;
    switch (message.type) {
      case "ready": {
        const bar = barOf(state, id);
        told.current.set(id, { visible: isShown, bar: JSON.stringify(bar) });
        post(id, { type: "init", machineId: id, visible: isShown, ...bar });
        setPage(id, "ready");
        update(applyReady(shellRef.current, id));
        onPageStart();
        break;
      }
      case "active": {
        const { projectRoot, cwd, dark } = message;
        // A click in a frame counts as one in this window too. Browsers that cannot tell (Safari before 16.4) go back to the last project.
        update(applyActive(shellRef.current, id, message, navigator.userActivation?.isActive));
        const chatIn = newChatIn.current;
        if (chatIn && projectRoot !== null) {
          newChatIn.current = null;
          if (chatIn.key === projectKey(id, projectRoot) && Date.now() < chatIn.until) runtime.current?.client.railCommand("new-chat", projectRoot);
        }
        if (isShown && trail.current) {
          const chat = message.conversation && projectRoot && cwd ? { ...message.conversation, machineId: id, projectRoot, cwd, updatedAt: Date.now() } : null;
          trail.current = visitChat(trail.current, chat, Date.now());
          saveTrail(trail.current);
        }
        setDarkPages((current) => current[id] === dark ? current : { ...current, [id]: dark });
        const entry = projectRoot === null ? undefined : state.bar.find(({ key }) => key === projectKey(id, projectRoot));
        // The tab opens the worktree the user left. If saving fails, the page's next `active` tries again.
        if (isShown && entry && cwd && entry.cwd !== cwd && savingFolders.current.get(entry.key) !== cwd) {
          savingFolders.current.set(entry.key, cwd);
          changeBar({ action: "update", key: entry.key, cwd }).catch(() => { if (savingFolders.current.get(entry.key) === cwd) savingFolders.current.delete(entry.key); });
        }
        break;
      }
      case "open-result": {
        const { state: next, error } = applyOpenResult(shellRef.current, id, message);
        update(next);
        if (error) setNotice(`${name}: ${error}`);
        break;
      }
      case "toggle-bar": {
        if (!isShown) break;
        const { projectRoot, cwd, label } = message;
        const key = projectKey(id, projectRoot);
        orNotice(changeBar(state.bar.some((entry) => entry.key === key) ? { action: "remove", key } : { action: "add", machineId: id, projectRoot, cwd, label }));
        break;
      }
      case "shortcut":
        if (isShown && !dialog && !isSwitcherOpen) openEntry(state.bar[message.index]);
        break;
      // Only for the page the user sees, and with its name: the dialog does not show where it comes from.
      case "confirm":
        // One question at a time: what is asked while one is open is refused, so no page can pile them up.
        void (isShown ? confirmAction(`${name} — ${message.message}`, message.language) : Promise.resolve(false)).then((ok) => post(id, { type: "confirm-result", requestId: message.requestId, ok }));
        break;
      case "prompt":
        void (isShown ? promptAction(`${name} — ${message.message}`, message.value, message.language) : Promise.resolve(null)).then((value) => post(id, { type: "prompt-result", requestId: message.requestId, value }));
        break;
      case "unload-state":
        // Also the answer to onLoad's question.
        setPage(id, "ready");
        driver.unloaded?.(id, message.requestId, message.dirty);
        break;
      // From phones, where there is no bottom bar.
      case "open-switcher":
        if (isShown && !dialog) showPlaces();
        break;
    }
  };
  receiver.current = receive;
  const onKeyDown = (event: KeyboardEvent) => {
    if (unified && runtime.current && !isCovered) return;
    const index = bottomBarShortcut(event);
    const entry = index === null ? undefined : hub?.bar[index];
    if (!entry) return;
    event.preventDefault();
    openEntry(entry);
  };
  const shortcut = useRef(onKeyDown);
  shortcut.current = onKeyDown;
  useEffect(() => {
    const hearKey = (event: KeyboardEvent) => shortcut.current(event);
    document.addEventListener("keydown", hearKey);
    return () => document.removeEventListener("keydown", hearKey);
  }, []);

  // Machines

  const retry = useCallback(async (machineId: string) => {
    wantsFocus.current = true;
    try { await hubRequest("POST", `machines/${machineId}/retry`); } catch (error) { setNotice((error as Error).message); }
  }, []);
  const onConnected = useCallback(({ id }: HubMachine) => { closeDialog(); setAddedId(id); }, [closeDialog]);
  useEffect(() => {
    if (!addedId || !hub?.machines.some(({ id }) => id === addedId)) return;
    setAddedId(null);
    wantsFocus.current = true;
    update(selectMachine(shellRef.current, addedId));
  }, [addedId, hub, update, shellRef]);
  const removeMachine = async ({ id, name }: HubMachine) => {
    const tabs = hub?.bar.filter(({ machineId }) => machineId === id).length ?? 0;
    const mayLose = pages[id] === "ready" && await isUnsaved(id);
    const question = [
      `Remove ${name} from the hub?`,
      tabs ? `Its tabs in the bottom bar (${tabs}) are removed too.` : "",
      hub?.sharedDrafts ? "The hub will also delete all shared drafts for this machine." : "",
      mayLose ? "Its page may have unsaved changes, which would be lost." : "",
    ];
    if (!await confirmAction(question.filter(Boolean).join(" "))) return;
    removing.current = mayLose ? id : null;
    let revoked: boolean;
    try { ({ revoked } = await hubRequest<{ revoked: boolean }>("DELETE", `machines/${id}`)); }
    catch (error) { removing.current = null; throw error; }
    forgetSaved(id);
    if (!revoked) setNotice(`${name} was removed here, but could not be told. To end the hub's access, remove the hub there under Settings → Devices.`);
  };

  /** Also ends this browser's terminals and streams on all machines. */
  const signOut = async () => {
    const unsaved = await Promise.all((hub?.machines ?? []).filter(({ id }) => pages[id]).map(async ({ id, name }) => await isUnsaved(id) ? name : null));
    const names = unsaved.filter((name) => name !== null);
    if (retained && await isUnsaved(retained.id)) names.push(retained.name);
    if (names.length && !await confirmAction(`Sign out of the hub? There may be unsaved changes, which would be lost: ${names.join(", ")}.`)) { backToPage(); return; }
    try {
      const { response } = await fetchJsonWithTimeout("/api/auth/logout", { method: "POST" });
      if (!response.ok) throw new Error();
      forgetSaved();
      try { localStorage.removeItem(TRAIL_KEY); } catch { /* storage can be unavailable */ }
      setIsSignedOut(true);
    } catch { setNotice("The hub could not sign you out. Try again."); }
  };
  // Once the pages are gone, so that the browser does not ask about them again.
  useEffect(() => { if (isSignedOut) window.location.assign("/login"); }, [isSignedOut]);

  if (isSignedOut) return <main className="hub-shell"><p className="hub-page-loading" role="status">Signed out</p></main>;
  if (!hub) return <main className="hub-shell"><p className="hub-page-loading" role="status">{live ? "Opening the hub…" : "Not connected to the hub. Trying again…"}</p></main>;
  const { machines, bar } = hub;
  const projects = isSwitcherOpen ? hubProjectEntries(hub) : [];
  const bots = isSwitcherOpen && unified ? hubBots(hub, botLabels) : [];
  const openChat = (recent: HubRecent) => go(selectConversation(shellRef.current, recent));
  const isUp = ({ machineId }: HubRecent) => machines.some((machine) => machine.id === machineId && machine.connection === "online");
  const stepTo = (direction: Parameters<PhoneHome["step"]>[0]) => trail.current && stepTrail(trail.current, direction, isUp, Date.now());
  /** Without a page that works there is no navigation to lead back. */
  const isAlone = isCovered || !currentId || pages[currentId] !== "ready";
  const homePage = homeOpen && hasHome && <HubHome hub={hub} live={live} activeKey={activeKey(shell)} cache={homeCache} menu={homeMenu} setMenu={setHomeMenu}
    onOpen={openEntry} onChat={openChat} onNewChat={newChat} onSearch={() => { setInbox("recent"); setIsSwitcherOpen(true); }} onInbox={() => { setInbox(true); setIsSwitcherOpen(true); }}
    onTasks={(project) => { setInbox({ project }); setIsSwitcherOpen(true); }} onMore={openSwitcher} onManage={() => { setHomeOpen(false); setManaging(true); }}
    {...(isAlone ? { onClose: () => setHomeOpen(false) } : { onNewBot: () => { setHomeOpen(false); runtime.current?.client.railCommand("bots", "new"); },
      onAddProject: () => { setHomeOpen(false); runtime.current?.client.railCommand("add"); } })} />;
  const phoneHome: PhoneHome | null = hasHome ? {
    open: homeOpen && !isAlone, content: homePage, setOpen: setHomeOpen,
    waiting: waitingCount(hub, live),
    peek: (direction) => {
      const chat = stepTo(direction)?.chat;
      if (!chat) return null;
      const key = projectKey(chat.machineId, chat.projectRoot), place = [...hubProjectEntries(hub), ...hubBots(hub)].find((entry) => entry.key === key)?.label;
      return [place, chat.title].filter(Boolean).join(" · ");
    },
    step: (direction) => {
      const next = stepTo(direction);
      if (!next) return;
      trail.current = next.trail;
      openChat(next.chat);
    },
  } : null;
  return <main className="hub-shell">
    {unified && <HubNotices open={navigateAlert} />}
    <div className={styles.body}>
      {unified && machines.length > 0 && <HubRail hub={hub} currentId={currentId} selected={activeKey(shell)}
        managing={managing} close={() => setManaging(false)}
        open={entry => { setManaging(false); openEntry(entry); }} switcher={openSwitcher} inbox={() => { setInbox(true); setIsSwitcherOpen(true); }}
        command={(action, root) => { setManaging(false); runtime.current?.client.railCommand(action, root); }}
        toggleBar={entry => orNotice(changeBar(bar.some(item => item.key === entry.key)
          ? { action: "remove", key: entry.key } : { action: "add", ...entry }))} />}
    <div className="hub-pages" {...(unified && isMobile && swipe(direction => {
      setInbox(direction === "left" ? "recent" : true);
      setIsSwitcherOpen(true);
    }))}>
      {machines.length === 0 && !retained && <div className="hub-page-cover"><section className="hub-card">
        <MachineLinkForm onDone={onConnected} />
        <div className="hub-card-footer"><button type="button" onClick={() => setDialog({ view: "devices" })}>Hub devices & pairing</button><button type="button" onClick={() => void signOut()}>Sign out of the hub</button></div>
      </section></div>}
      <HandoffNotice.Provider value={(message,chat)=>setHandoff({message,chat})}>
      <OpenHubChat.Provider value={openChat}>
      <PhoneHomeContext.Provider value={phoneHome}>
      <HubNotificationMachines.Provider value={unified ? machines : null}>
      <HubStatusHost.Provider value={statusHost}>
      {driver.ids.map(id => {
        const machine = machines.find(candidate => candidate.id === id) ?? retained;
        return machine && <MobileHubConnection.Provider key={id} value={unified && isMobile && id === currentId
          ? <MobileLatency machine={machine} live={live} open={() => setDialog({ view: "health", machineId: id })} />
          : null}>
          {driver.render({ machine, visible: id === currentId, page: pages[id], onRetry: retry,
          onOpenDialog: setDialog, onSwitch: showPlaces, mobile: isMobile, compact: dismissed.includes(id),
          onDismiss: () => dismissProblem(id), onDetails: () => setDismissed(previous => previous.filter(other => other !== id)) })}
        </MobileHubConnection.Provider>;
      })}
      </HubStatusHost.Provider>
      </HubNotificationMachines.Provider>
      </PhoneHomeContext.Provider>
      </OpenHubChat.Provider>
      </HandoffNotice.Provider>
      {isAlone && homePage && <div className="phone-home is-alone">{homePage}</div>}
    </div>
    </div>
    {retained && <p className="hub-notice" role="alert">{retained.name} was removed. Copy your edits before leaving.
      <button onClick={() => go(syncMachines(shellRef.current, machines.map(m => m.id)))}>Leave workspace</button></p>}
    {!retained && live && machines.some(m => m.catalogSync?.state === "failed") && !hubNoticeClosed &&
      <p className="hub-notice" role="status"><button onClick={() => setDialog({ view: "manage" })}>Project sync failed · Manage machines</button>
        <button aria-label="Dismiss" onClick={() => setHubNoticeClosed(true)}><X size={13}/></button></p>}
    {!live && !hubNoticeClosed && <p className="hub-notice" role="status"><span>Not connected to the hub. Trying again…</span>
      <button type="button" aria-label="Dismiss" onClick={() => setHubNoticeClosed(true)}><X size={13} /></button></p>}
    {handoff && !notice && <p className="hub-notice" role="status"><span>{handoff.message}</span>
      {handoff.chat && <button type="button" onClick={()=>{go(selectConversation(shellRef.current,handoff.chat!));setHandoff(undefined);}}>Open chat</button>}
      <button type="button" aria-label="Dismiss handoff" onClick={()=>setHandoff(undefined)}><X size={13}/></button></p>}
    {notice && <p className="hub-notice" role="alert"><span>{notice}</span><button type="button" aria-label="Dismiss" title="Dismiss" onClick={() => { setNotice(null); backToPage(); }}><X size={13} /></button></p>}
    {machines.length > 0 && !isMobile && <div className="hub-bar">
      <MachineMenu machines={machines} currentId={currentId} live={live} onSelect={openMachine}
        tasks={unified ? {
          show: machine => { setInbox({ machine }); setIsSwitcherOpen(true); },
          open: recent => go(selectConversation(shellRef.current, recent)),
        } : undefined} onAdd={() => setDialog({ view: "add" })} onManage={() => setDialog({ view: "manage" })} onSignOut={() => void signOut()} />
      <button className="hub-machine-button" style={{ marginTop: 4, marginInlineStart: 4 }} aria-label="Projects and sessions" data-hint="Browse projects, sessions and tasks across machines" title="Projects and sessions" onClick={openSwitcher}><Search size={14} /></button>
      {bar.length > 0 && <BottomBarTabs tabs={hubBarTabs(hub, live)} activeKey={activeKey(shell)}
        onConversation={unified ? recent => go(selectConversation(shellRef.current, recent)) : undefined}
        onTasks={unified ? tab => { setInbox({ project: tab.key }); setIsSwitcherOpen(true); } : undefined}
        onSelect={(key) => openEntry(bar.find((entry) => entry.key === key))}
        onRemove={(key) => { orNotice(changeBar({ action: "remove", key })); backToPage(); }}
        onMove={(key, targetKey, position) => { orNotice(changeBar({ action: "move", key, targetKey, position })); backToPage(); }} />}
      {unified && <div className="hub-status-host pi-sync-host" ref={setStatusHost}>
        <HubStatus open={recent=>go(selectConversation(shellRef.current,recent))} machines={machines} currentId={currentId} live={live} manage={() => setDialog({ view: "manage" })}
          tasks={filter => { setInbox(filter); setIsSwitcherOpen(true); }} />
      </div>}
    </div>}
    {isSwitcherOpen && machines.length > 0 && <HubSwitcher inbox={inbox} catalog={hub.catalog} unified={unified} bots={bots} tabs={hubBarTabs({ machines, bar: projects }, live)} activeKey={activeKey(shell)} machines={machines} currentId={currentId} live={live}
      onConversation={fromSwitcher((recent: HubRecent) => go(selectConversation(shellRef.current, recent)))}
      onSelect={fromSwitcher((key: string) => openEntry([...projects, ...bots].find((entry) => entry.key === key)))} onSelectMachine={fromSwitcher(openMachine)}
      onAllProjects={unified ? fromSwitcher(() => setManaging(true)) : currentId && !isCovered && pages[currentId] === "ready" ? fromSwitcher(() => post(currentId, { type: "open-project-menu" })) : null}
      onAdd={fromSwitcher(() => setDialog({ view: "add" }))} onManage={fromSwitcher(() => setDialog({ view: "manage" }))} onSignOut={fromSwitcher(() => void signOut())} onClose={closeSwitcher} />}
    {dialog && <MachineDialog sharedDrafts={hub.sharedDrafts} unified={unified} live={live} view={dialog} machines={machines} onView={setDialog} onRetry={retry} onRemove={removeMachine} onClose={closeDialog} onConnected={onConnected} />}
  </main>;
}

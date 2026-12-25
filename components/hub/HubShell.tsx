"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { X } from "lucide-react";
import { BottomBarTabs } from "@/components/BottomBarTabs";
import { useHubBack } from "@/hooks/useHubBack";
import { useHubState } from "@/hooks/useHubState";
import { useIsMobile, useIsPhone } from "@/hooks/useIsMobile";
import { useKeyboardSpace } from "@/hooks/useKeyboardSpace";
import { BOTTOM_BAR_MAX, bottomBarShortcut } from "@/lib/bottom-bar";
import { fetchJsonWithTimeout } from "@/lib/fetch-json";
import { hubRequest } from "@/lib/hub-client";
import { HUB_PROTOCOL, HUB_SOURCE, hubMessage, parseToHub, type ToHub, type ToMachine } from "@/lib/hub-protocol";
import {
  EMPTY_SHELL, HUB_PLACE_STORAGE_KEY, activeKey, applyActive, applyOpenResult, applyReady, applySent, forgetPage, framesToEvict, hubBarTabs, parsePlace, projectKey,
  restorePlace, selectMachine, selectTab, syncMachines, unsentRequest, type HubBarEntry, type HubMachine, type HubState, type ShellState,
} from "@/lib/hub-shell";
import { HubSwitcher } from "./HubSwitcher";
import { MachineDialog, MachineLinkForm, type MachineDialogView } from "./MachineDialog";
import { MachineFrame, machineOrigin, machineProblem, type PageStatus } from "./MachineFrame";
import { MachineMenu } from "./MachineMenu";

/** Machines whose pages are kept, the one on screen included. */
const PAGE_LIMIT = { desktop: 3, phone: 1 };
const UNLOAD_TIMEOUT_MS = 1_000;

const barOf = ({ bar }: HubState, machineId: string) => ({
  barProjects: bar.filter((entry) => entry.machineId === machineId).map(({ projectRoot }) => projectRoot),
  barFull: bar.length >= BOTTOM_BAR_MAX,
});

/** This window's message to itself after a dialog. */
const DIALOG_CLOSED = "pi-web-hub-dialog-closed";

/** What a page needs to open a project, which may have left the bottom bar meanwhile. */
function projectToOpen({ bar, machines }: HubState, machineId: string, projectRoot: string) {
  const { cwd, label } = bar.find(({ key }) => key === projectKey(machineId, projectRoot))
    ?? machines.find(({ id }) => id === machineId)?.projects.find((project) => project.projectRoot === projectRoot)
    ?? { cwd: projectRoot, label: projectRoot.split(/[\\/]/).filter(Boolean).at(-1) ?? projectRoot };
  return { projectRoot, cwd, label };
}

/**
 * The hub's page: the machines' own pi-web pages in frames, one of them shown,
 * and one bottom bar for all. On phones a panel takes the bar's place, opened by
 * the project button in a machine's page. What is on screen is decided in lib/hub-shell.ts;
 * the messages are described in lib/hub-protocol.ts.
 */
export function HubShell() {
  const { hub, live } = useHubState();
  const isMobile = useIsMobile();
  useKeyboardSpace();
  const [shell, setShell] = useState<ShellState>(EMPTY_SHELL);
  /** Of machines that have a frame. */
  const [pages, setPages] = useState<Record<string, PageStatus>>({});
  const [darkPages, setDarkPages] = useState<Record<string, boolean>>({});
  const [dialog, setDialog] = useState<MachineDialogView | null>(null);
  const [isSwitcherOpen, setIsSwitcherOpen] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  /** A machine just added here, to be shown once the hub's state has it. */
  const [addedId, setAddedId] = useState<string | null>(null);
  const [isSignedOut, setIsSignedOut] = useState(false);

  // Messages and answers arrive between renders and must build on the latest state.
  const shellRef = useRef(shell);
  const update = useCallback((next: ShellState) => { shellRef.current = next; setShell(next); }, []);
  const hubRef = useRef(hub);
  hubRef.current = hub;
  const frames = useRef(new Map<string, HTMLIFrameElement>());
  /** What each page that has started was told last. */
  const told = useRef(new Map<string, { visible: boolean; bar: string }>());
  const questions = useRef(new Map<string, (dirty: boolean) => void>());
  const lastQuestion = useRef(0);
  const wantsFocus = useRef(true);
  const isAsking = useRef(false);
  /** Folders sent to the hub for a bottom bar entry, by its key, until the hub's state has them. */
  const savingFolders = useRef(new Map<string, string>());

  const post = useCallback((machineId: string, message: ToMachine) => {
    const machine = hubRef.current?.machines.find(({ id }) => id === machineId);
    if (machine) frames.current.get(machineId)?.contentWindow?.postMessage(hubMessage(message), machineOrigin(machine));
  }, []);

  const setPage = useCallback((machineId: string, status: PageStatus | null) => setPages((current) => {
    if ((current[machineId] ?? null) === status) return current;
    const next = { ...current };
    if (status) next[machineId] = status; else delete next[machineId];
    return next;
  }), []);

  /** Whether dropping a machine's page may lose something: it says so, or does not answer. One that never started has nothing to lose. */
  const isUnsaved = useCallback((machineId: string) => new Promise<boolean>((resolve) => {
    if (!told.current.has(machineId)) { resolve(false); return; }
    const requestId = ++lastQuestion.current;
    const question = `${machineId} ${requestId}`;
    const answer = (dirty: boolean) => { clearTimeout(timer); questions.current.delete(question); resolve(dirty); };
    const timer = setTimeout(() => answer(true), UNLOAD_TIMEOUT_MS);
    questions.current.set(question, answer);
    post(machineId, { type: "can-unload", requestId });
  }), [post]);

  /** Shows a browser dialog. It stops this window, so what pages ask for meanwhile arrives right after it and is `refused`: no page can pile up dialogs. */
  const ask = <T,>(show: () => T, refused: T): T => {
    if (isAsking.current) return refused;
    isAsking.current = true;
    const answer = show();
    // Arrives behind everything that is waiting now, and before a question that follows from the answer.
    window.postMessage(DIALOG_CLOSED, location.origin);
    return answer;
  };

  // Which machine and project

  useLayoutEffect(() => {
    if (!hub) return;
    const ids = hub.machines.map(({ id }) => id);
    let next = shellRef.current;
    if (next === EMPTY_SHELL) {
      let place = null;
      try { place = parsePlace(localStorage.getItem(HUB_PLACE_STORAGE_KEY)); } catch { /* storage can be unavailable */ }
      if (place && ids.includes(place.machineId)) next = restorePlace(next, place);
    }
    next = syncMachines(next, ids);
    if (next !== shellRef.current) update(next);
  }, [hub, update]);

  const { current } = shell;
  const currentId = current?.machineId ?? null;
  const currentMachine = hub?.machines.find(({ id }) => id === currentId);
  const isCovered = !currentMachine || machineProblem(currentMachine, pages[currentMachine.id]) !== null;

  useEffect(() => {
    if (!current) return;
    try { localStorage.setItem(HUB_PLACE_STORAGE_KEY, JSON.stringify(current)); } catch { /* storage can be unavailable */ }
  }, [current]);

  /** After a click in the shell its page gets the focus, or it would count as not being looked at. */
  const giveFocus = useCallback(() => {
    const frame = frames.current.get(shellRef.current.current?.machineId ?? "");
    if (!wantsFocus.current || !frame || isCovered || dialog || isSwitcherOpen) return;
    wantsFocus.current = false;
    frame.focus();
    // Safari leaves the frame the active element when a button here is clicked, so that the line above changes nothing.
    frame.contentWindow?.focus();
  }, [dialog, isCovered, isSwitcherOpen]);

  const backToPage = () => { wantsFocus.current = true; giveFocus(); };
  const go = (next: ShellState) => {
    setNotice(null);
    if (next === shellRef.current) { backToPage(); return; }
    wantsFocus.current = true;
    update(next);
  };
  const openEntry = (entry: HubBarEntry | undefined) => { if (entry) go(selectTab(shellRef.current, entry)); };
  const openMachine = (machineId: string) => go(selectMachine(shellRef.current, machineId));

  const openSwitcher = useCallback(() => setIsSwitcherOpen(true), []);
  const closeSwitcher = useCallback(() => { wantsFocus.current = true; setIsSwitcherOpen(false); }, []);
  // There is the bottom bar instead, or nothing to choose from.
  const hasPanel = isMobile && hub?.machines.length !== 0;
  useEffect(() => { if (!hasPanel) closeSwitcher(); }, [closeSwitcher, hasPanel]);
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
      post(machineId, { type: "open-project", requestId, ...project, cwd: savingFolders.current.get(projectKey(machineId, projectRoot)) ?? project.cwd });
    }
    giveFocus();
  }, [currentId, giveFocus, hub, isCovered, pages, post, shell, update]);

  const dark = currentId ? darkPages[currentId] : undefined;
  useLayoutEffect(() => {
    if (dark === undefined) return;
    document.documentElement.classList.toggle("dark", dark);
    // For the first paint of the next load, see app/layout.tsx.
    try { localStorage.setItem("pi-theme", dark ? "dark" : "light"); } catch { /* storage can be unavailable */ }
  }, [dark]);

  // Which pages are kept

  const onFrame = useCallback((machineId: string, frame: HTMLIFrameElement | null) => {
    if (frame) frames.current.set(machineId, frame);
    else { frames.current.delete(machineId); told.current.delete(machineId); }
    setPage(machineId, frame ? "loading" : null);
  }, [setPage]);

  // Another document may be in the frame now, such as an error page after the page reloaded itself. pi-web answers.
  const onLoad = useCallback((machineId: string) => {
    if (!told.current.has(machineId)) return;
    setPage(machineId, "loading");
    void isUnsaved(machineId);
  }, [isUnsaved, setPage]);
  const onTimeout = useCallback((machineId: string) => setPage(machineId, "failed"), [setPage]);

  // Over the limit, a page goes only after it said, while hidden, that it has nothing to lose. Whatever changes meanwhile starts this over:
  // another machine on screen, so that no answer is older than the user's last visit, and a page that has started, as it was not asked before.
  const pageLimit = useRef(PAGE_LIMIT.desktop);
  // Not a reason to start by itself: a window made smaller drops nothing before the next change.
  pageLimit.current = useIsPhone() ? PAGE_LIMIT.phone : PAGE_LIMIT.desktop;
  const kept = JSON.stringify(shell.frames.filter((id) => pages[id]).map((id) => [id, pages[id]]));
  useEffect(() => {
    const ids = (JSON.parse(kept) as [string, PageStatus][]).map(([id]) => id);
    if (ids.length <= pageLimit.current) return;
    let isOutdated = false;
    void (async () => {
      const asked = ids.filter((id) => id !== currentId && told.current.has(id));
      const unsaved = await Promise.all(asked.map(isUnsaved));
      const latest = shellRef.current;
      if (isOutdated || latest.current?.machineId !== currentId) return;
      const drop = (state: ShellState, canGo: (id: string) => boolean) => framesToEvict({ ...state, frames: state.frames.filter((id) => ids.includes(id)) }, pageLimit.current, new Set(ids.filter((id) => !canGo(id)))).reduce(forgetPage, state);
      // Before any page that works, those in which pi-web never started.
      const started = drop(latest, (id) => !told.current.has(id));
      update(drop(started, (id) => asked.some((askedId, index) => askedId === id && !unsaved[index])));
    })();
    return () => { isOutdated = true; };
  }, [currentId, isUnsaved, kept, update]);

  const closeDialog = useCallback(() => { wantsFocus.current = true; setDialog(null); }, []);
  const { onPageStart } = useHubBack({ isPhone: isMobile, machineId: currentId, isOpen: isSwitcherOpen || dialog !== null, onBack: dialog ? closeDialog : closeSwitcher });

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
        post(id, { type: "confirm-result", requestId: message.requestId, ok: isShown && ask(() => window.confirm(`${name} — ${message.message}`), false) });
        break;
      case "prompt":
        post(id, { type: "prompt-result", requestId: message.requestId, value: isShown ? ask(() => window.prompt(`${name} — ${message.message}`, message.value), null) : null });
        break;
      case "unload-state":
        // Also the answer to onLoad's question.
        setPage(id, "ready");
        questions.current.get(`${id} ${message.requestId}`)?.(message.dirty);
        break;
      // From phones, where there is no bottom bar.
      case "open-switcher":
        if (isShown && !dialog) openSwitcher();
        break;
    }
  };
  const onMessage = (event: MessageEvent) => {
    if (event.source === window && event.data === DIALOG_CLOSED) { isAsking.current = false; return; }
    const machine = hub?.machines.find(({ id }) => event.source !== null && frames.current.get(id)?.contentWindow === event.source);
    if (!hub || !machine || event.origin !== machineOrigin(machine)) return;
    if (event.data?.source === HUB_SOURCE && event.data.protocol !== HUB_PROTOCOL) {
      told.current.delete(machine.id);
      setPage(machine.id, "incompatible");
      return;
    }
    const message = parseToHub(event.data);
    if (message) receive(machine, message, hub);
  };
  const onKeyDown = (event: KeyboardEvent) => {
    const index = bottomBarShortcut(event);
    const entry = index === null ? undefined : hub?.bar[index];
    if (!entry) return;
    event.preventDefault();
    openEntry(entry);
  };
  const listeners = useRef({ onMessage, onKeyDown });
  listeners.current = { onMessage, onKeyDown };
  useEffect(() => {
    const hearMessage = (event: MessageEvent) => listeners.current.onMessage(event);
    const hearKey = (event: KeyboardEvent) => listeners.current.onKeyDown(event);
    window.addEventListener("message", hearMessage);
    document.addEventListener("keydown", hearKey);
    return () => { window.removeEventListener("message", hearMessage); document.removeEventListener("keydown", hearKey); };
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
  }, [addedId, hub, update]);
  const removeMachine = async ({ id, name }: HubMachine) => {
    const tabs = hub?.bar.filter(({ machineId }) => machineId === id).length ?? 0;
    const mayLose = pages[id] === "ready" && await isUnsaved(id);
    const question = [`Remove ${name} from the hub?`, tabs ? `Its tabs in the bottom bar (${tabs}) are removed too.` : "", mayLose ? "Its page may have unsaved changes, which would be lost." : ""];
    if (!ask(() => window.confirm(question.filter(Boolean).join(" ")), false)) return;
    const { revoked } = await hubRequest<{ revoked: boolean }>("DELETE", `machines/${id}`);
    if (!revoked) setNotice(`${name} was removed here, but could not be told. To end the hub's access, remove the hub there under Settings → Devices.`);
  };

  /** Also ends this browser's terminals and streams on all machines. */
  const signOut = async () => {
    const unsaved = await Promise.all((hub?.machines ?? []).filter(({ id }) => pages[id]).map(async ({ id, name }) => await isUnsaved(id) ? name : null));
    const names = unsaved.filter((name) => name !== null);
    if (names.length && !ask(() => window.confirm(`Sign out of the hub? There may be unsaved changes, which would be lost: ${names.join(", ")}.`), false)) { backToPage(); return; }
    try {
      const { response } = await fetchJsonWithTimeout("/api/auth/logout", { method: "POST" });
      if (!response.ok) throw new Error();
      setIsSignedOut(true);
    } catch { setNotice("The hub could not sign you out. Try again."); }
  };
  // Once the pages are gone, so that the browser does not ask about them again.
  useEffect(() => { if (isSignedOut) window.location.assign("/login"); }, [isSignedOut]);

  if (isSignedOut) return <main className="hub-shell"><p className="hub-page-loading" role="status">Signed out</p></main>;
  if (!hub) return <main className="hub-shell"><p className="hub-page-loading" role="status">{live ? "Opening the hub…" : "Not connected to the hub. Trying again…"}</p></main>;
  const { machines, bar } = hub;
  return <main className="hub-shell">
    <div className="hub-pages">
      {machines.length === 0 && <div className="hub-page-cover"><section className="hub-card">
        <MachineLinkForm onDone={onConnected} />
        <div className="hub-card-footer"><button type="button" onClick={() => void signOut()}>Sign out of the hub</button></div>
      </section></div>}
      {/* Always in the same order: a frame that moves in the document loads again. */}
      {[...shell.frames].sort().map((id) => {
        const machine = machines.find((candidate) => candidate.id === id);
        return machine && <MachineFrame key={id} machine={machine} visible={id === currentId} page={pages[id]} onFrame={onFrame} onLoad={onLoad} onTimeout={onTimeout} onRetry={retry} onOpenDialog={setDialog} onSwitch={isMobile ? openSwitcher : null} />;
      })}
    </div>
    {!live && <p className="hub-notice" role="status">Not connected to the hub. Trying again…</p>}
    {notice && <p className="hub-notice" role="alert"><span>{notice}</span><button type="button" aria-label="Dismiss" title="Dismiss" onClick={() => { setNotice(null); backToPage(); }}><X size={13} /></button></p>}
    {machines.length > 0 && !isMobile && <div className="hub-bar">
      <MachineMenu machines={machines} currentId={currentId} live={live} onSelect={openMachine} onAdd={() => setDialog({ view: "add" })} onManage={() => setDialog({ view: "manage" })} onSignOut={() => void signOut()} />
      {bar.length ? <BottomBarTabs tabs={hubBarTabs(hub, live)} activeKey={activeKey(shell)}
        onSelect={(key) => openEntry(bar.find((entry) => entry.key === key))}
        onRemove={(key) => { orNotice(changeBar({ action: "remove", key })); backToPage(); }}
        onMove={(key, targetKey, position) => { orNotice(changeBar({ action: "move", key, targetKey, position })); backToPage(); }} />
        : <p className="hub-bar-empty">Right-click a project in the rail and choose “Add to bottom bar” to keep it here.</p>}
    </div>}
    {isSwitcherOpen && machines.length > 0 && <HubSwitcher tabs={hubBarTabs(hub, live)} activeKey={activeKey(shell)} machines={machines} currentId={currentId} live={live}
      onSelect={fromSwitcher((key: string) => openEntry(bar.find((entry) => entry.key === key)))} onSelectMachine={fromSwitcher(openMachine)}
      onAllProjects={currentId && !isCovered && pages[currentId] === "ready" ? fromSwitcher(() => post(currentId, { type: "open-project-menu" })) : null}
      onAdd={fromSwitcher(() => setDialog({ view: "add" }))} onManage={fromSwitcher(() => setDialog({ view: "manage" }))} onSignOut={fromSwitcher(() => void signOut())} onClose={closeSwitcher} />}
    {dialog && <MachineDialog view={dialog} machines={machines} onView={setDialog} onRetry={retry} onRemove={removeMachine} onClose={closeDialog} onConnected={onConnected} />}
  </main>;
}

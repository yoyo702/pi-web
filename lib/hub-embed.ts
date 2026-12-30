import { workspaceService, standalone } from "@/lib/workspace-scope";
import { chatStorageFor } from "@/lib/chat-storage";
/**
 * pi-web inside one of the hub's frames: what the hub said, and how to answer.
 *
 * The hub's origin comes from this machine's own server, which takes it from a
 * request with a hub session. Only the parent window at exactly that origin is
 * listened to, and only it can receive what is sent.
 *
 * Outside such a frame nothing here does anything, and nothing is changed.
 */

import { setConfirmHandler, setPromptHandler } from "@/lib/confirm-action";
import { MAX_HUB_TEXT, hubMessage, parseToMachine, type ToHub, type ToMachine } from "@/lib/hub-protocol";

export interface HubEmbedState {
  embedded: boolean;
  machineName?: string;
  /** Project roots of this machine in the hub's bottom bar. */
  barProjects: string[];
  /** Whether the bar has no room, counting all machines. */
  barFull: boolean;
}

export type OpenProjectMessage = Extract<ToMachine, { type: "open-project" }>;

export const NOT_EMBEDDED: HubEmbedState = { embedded: false, barProjects: [], barFull: false };

const shorten = (text: string) => text.length > MAX_HUB_TEXT ? `${text.slice(0, MAX_HUB_TEXT - 1)}…` : text;

/**
 * Makes `document` tell the truth about a frame the hub hides: browsers call it
 * visible as long as the tab is. Everything that polls, reconnects or marks
 * something as read already asks `document`. Hidden until the hub says otherwise.
 */
function overrideVisibility() {
  const native = Object.getPrototypeOf(document) as Document;
  const browserVisible = () => Reflect.get(native, "visibilityState", document) === "visible";
  let shown = false;
  const isVisible = () => shown && browserVisible();
  /** What listeners know. */
  let announced = browserVisible();
  // The window's capturing listeners run before any listener of the document,
  // whenever that was added. A change that makes no difference ends here.
  const filter = (event: Event) => {
    if (isVisible() === announced) event.stopImmediatePropagation();
    else announced = isVisible();
  };
  window.addEventListener("visibilitychange", filter, true);
  Object.defineProperties(document, {
    visibilityState: { configurable: true, get: () => isVisible() ? "visible" : "hidden" },
    hidden: { configurable: true, get: () => !isVisible() },
    hasFocus: { configurable: true, value: () => isVisible() && native.hasFocus.call(document) },
  });
  const show = (visible: boolean) => {
    shown = visible;
    if (isVisible() !== announced) document.dispatchEvent(new Event("visibilitychange", { bubbles: true }));
  };
  show(false);
  return {
    isVisible,
    show,
    restore() {
      window.removeEventListener("visibilitychange", filter, true);
      for (const name of ["visibilityState", "hidden", "hasFocus"]) Reflect.deleteProperty(document, name);
    },
  };
}

/** The dialogs the hub shows for this page. confirm-action.ts asks for one at a time. */
function createDialogs(send: (message: ToHub) => void, isVisible: () => boolean) {
  // Not from 1: an answer meant for this frame's previous page must not match.
  let lastId = Math.floor(Math.random() * 2 ** 40);
  let open: { requestId: number; type: "confirm-result" | "prompt-result"; resolve: (answer: boolean | string | null) => void } | null = null;
  const settle = (answer: boolean | string | null) => {
    open?.resolve(answer);
    open = null;
  };
  const ask = (type: "confirm-result" | "prompt-result", request: (requestId: number) => ToHub) => new Promise<boolean | string | null>((resolve) => {
    // It would cover another machine's page, and the user would answer for that one.
    if (!isVisible()) { resolve(null); return; }
    const requestId = ++lastId;
    open = { requestId, type, resolve };
    send(request(requestId));
  });
  setConfirmHandler(async (message, language) => await ask("confirm-result", (requestId) => ({ type: "confirm", requestId, ...(language && { language }), message: shorten(message) })) === true);
  setPromptHandler(async (message, value, language) => await ask("prompt-result", (requestId) => ({ type: "prompt", requestId, ...(language && { language }), message: shorten(message), value })) as string | null);
  return {
    answer(type: "confirm-result" | "prompt-result", requestId: number, answer: boolean | string | null) {
      if (open?.type === type && open.requestId === requestId) settle(answer);
    },
    // The user may think for minutes, so there is no timeout. This is for when no answer can come any more.
    cancel: () => settle(null),
    restore() {
      settle(null);
      setConfirmHandler(null);
      setPromptHandler(null);
    },
  };
}

export const hubEmbedFor = workspaceService(scope => {
  const { hasUnwrittenChat } = chatStorageFor(scope);
  let state = NOT_EMBEDDED;

  const listeners = new Set<() => void>();

  let post: ((message: ToHub) => void) | null = null;

  let openProject: ((message: OpenProjectMessage) => void) | null = null;

  let waitingProject: OpenProjectMessage | null = null;

  let openProjectMenu: (() => void) | null = null;

  function setState(next: HubEmbedState): void {
    state = next;
    for (const listener of listeners) listener();
  }

  const hubEmbedSnapshot = (): HubEmbedState => state;

  function subscribeHubEmbed(listener: () => void): () => void {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  }

  /** Does nothing outside the hub. */
  function sendToHub(message: ToHub): void {
    post?.(message);
  }

  /** Registers what opens a project. A request that arrived before is delivered now. */
  function onOpenProject(handler: (message: OpenProjectMessage) => void): () => void {
    openProject = handler;
    const waiting = waitingProject;
    waitingProject = null;
    if (waiting) handler(waiting);
    return () => { if (openProject === handler) openProject = null; };
  }

  function onProjectMenu(handler: () => void): () => void {
    openProjectMenu = handler;
    return () => { if (openProjectMenu === handler) openProjectMenu = null; };
  }

  /**
   * Whether dropping this page would lose something. First asked the way a browser
   * does. `data-unsaved` marks input that a closing tab never asked about, but
   * which must not disappear without the user doing anything. An attribute, as it
   * also counts in the chats of other projects, whose effects do not run.
   */
  function hasUnsavedContent(): boolean {
    const event = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(event);
    return event.defaultPrevented || document.querySelector("[data-unsaved]") !== null || hasUnwrittenChat();
  }

  /** Starts working with the hub at `hubOrigin`, unless this page is not in a frame. Returns what undoes it. */
  function startHubEmbed(hubOrigin: string, version: string): () => void {
    const hub = window.parent;
    if (hub === window) return () => {};
    const send = (message: ToHub) => {
      const reason = message.type === "open-result" && message.reason !== undefined ? { reason: shorten(message.reason) } : {};
      hub.postMessage(hubMessage({ ...message, ...reason } as ToHub), hubOrigin);
    };
    const visibility = overrideVisibility();
    // The hub's page leaves the safe areas free, see app/globals.css.
    document.documentElement.classList.add("in-hub");
    const dialogs = createDialogs(send, visibility.isVisible);

    const receive = (message: ToMachine) => {
      switch (message.type) {
        case "init":
          // The hub's page started over, so its dialog is gone.
          dialogs.cancel();
          setState({ embedded: true, barProjects: message.barProjects, barFull: message.barFull, ...(message.machineName && { machineName: message.machineName }) });
          visibility.show(message.visible);
          break;
        case "visibility":
          if (!message.visible) dialogs.cancel();
          visibility.show(message.visible);
          break;
        case "bar":
          setState({ embedded: true, barProjects: message.barProjects, barFull: message.barFull, ...(message.machineName && { machineName: message.machineName }) });
          break;
        case "open-project":
          if (openProject) { openProject(message); break; }
          if (waitingProject) send({ type: "open-result", requestId: waitingProject.requestId, ok: false, reason: "superseded" });
          waitingProject = message;
          break;
        case "confirm-result":
          dialogs.answer(message.type, message.requestId, message.ok);
          break;
        case "prompt-result":
          dialogs.answer(message.type, message.requestId, message.value);
          break;
        case "can-unload":
          send({ type: "unload-state", requestId: message.requestId, dirty: hasUnsavedContent() });
          break;
        case "open-project-menu":
          openProjectMenu?.();
          break;
      }
    };
    const onMessage = (event: MessageEvent) => {
      if (event.source !== hub || event.origin !== hubOrigin) return;
      const message = parseToMachine(event.data);
      if (message) receive(message);
    };
    window.addEventListener("message", onMessage);
    window.addEventListener("pagehide", dialogs.cancel);
    post = send;
    setState({ ...NOT_EMBEDDED, embedded: true });
    send({ type: "ready", version });

    return () => {
      window.removeEventListener("message", onMessage);
      window.removeEventListener("pagehide", dialogs.cancel);
      post = null;
      waitingProject = null;
      dialogs.restore();
      visibility.restore();
      document.documentElement.classList.remove("in-hub");
      setState(NOT_EMBEDDED);
    };
  }

  // The native Hub workspace lives in the same React tree. There is no synthetic
  // visibility, cross-window message transport or dialog forwarding here.
  function connectWorkspace(send: (message: ToHub) => void, bar: Omit<HubEmbedState, "embedded">) {
    post = send;
    setState({ embedded: true, ...bar });
    return () => {
      if (post !== send) return;
      post = null;
      waitingProject = null;
      setState(NOT_EMBEDDED);
    };
  }

  function deliverWorkspace(message: ToMachine) {
    if (message.type === "open-project") {
      if (openProject) openProject(message);
      else waitingProject = message;
    } else if (message.type === "open-project-menu") openProjectMenu?.();
    else if (message.type === "bar") {
      const { barProjects, barFull, machineName } = message;
      setState({ embedded: true, barProjects, barFull, machineName });
    }
  }

  return { hubEmbedSnapshot, subscribeHubEmbed, sendToHub, onOpenProject, onProjectMenu, hasUnsavedContent, startHubEmbed, connectWorkspace, deliverWorkspace };
});

export const { hubEmbedSnapshot, subscribeHubEmbed, sendToHub, onOpenProject, onProjectMenu, hasUnsavedContent, startHubEmbed, connectWorkspace, deliverWorkspace } = hubEmbedFor(standalone);

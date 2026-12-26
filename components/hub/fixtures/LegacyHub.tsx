"use client";

// Only loaded by dev integration fixtures which exercise historical machine ports.
import { useRef, useCallback, useEffect } from "react";
import { useIsPhone } from "@/hooks/useIsMobile";
import { HUB_PROTOCOL, HUB_SOURCE, hubMessage, parseToHub, type ToMachine } from "@/lib/hub-protocol";
import { forgetPage, framesToEvict, type ShellState } from "@/lib/hub-shell";
import { HubLayout, type PageContext, type PageDriver } from "../HubShell";
import type { PageStatus } from "../MachinePage";
import { MachineFrame, machineOrigin } from "./MachineFrame";

const PAGE_LIMIT = { desktop: 3, phone: 1 };
const UNLOAD_TIMEOUT_MS = 1_000;

const DIALOG_CLOSED = "pi-web-hub-dialog-closed";

export function LegacyHub() {
  return <HubLayout usePages={useLegacyPages} afterDialog={() => window.postMessage(DIALOG_CLOSED, location.origin)} />;
}
function useLegacyPages({ hubRef, shellRef, told, wantsFocus, isAsking, currentId, pages, setPage, update, receiver, blocked }: PageContext): PageDriver {
  const frames = useRef(new Map<string, HTMLIFrameElement>());
  const questions = useRef(new Map<string, (dirty: boolean) => void>());
  const lastQuestion = useRef(0);
  const post = useCallback((machineId: string, message: ToMachine) => {
    const machine = hubRef.current?.machines.find(({ id }) => id === machineId);
    if (machine) frames.current.get(machineId)?.contentWindow?.postMessage(hubMessage(message), machineOrigin(machine));
  }, [hubRef]);

  const isUnsaved = useCallback((machineId: string) => new Promise<boolean>((resolve) => {
    if (!told.current.has(machineId)) { resolve(false); return; }
    const requestId = ++lastQuestion.current;
    const question = `${machineId} ${requestId}`;
    const answer = (dirty: boolean) => { clearTimeout(timer); questions.current.delete(question); resolve(dirty); };
    const timer = setTimeout(() => answer(true), UNLOAD_TIMEOUT_MS);
    questions.current.set(question, answer);
    post(machineId, { type: "can-unload", requestId });
  }), [post, told]);

  const giveFocus = useCallback(() => {
    const frame = frames.current.get(shellRef.current.current?.machineId ?? "");
    if (!wantsFocus.current || !frame || blocked) return;
    wantsFocus.current = false;
    frame.focus();
    // Safari leaves the frame the active element when a button here is clicked, so that the line above changes nothing.
    frame.contentWindow?.focus();
  }, [blocked, shellRef, wantsFocus]);

  const onFrame = useCallback((machineId: string, frame: HTMLIFrameElement | null) => {
    if (frame) frames.current.set(machineId, frame);
    else { frames.current.delete(machineId); told.current.delete(machineId); }
    setPage(machineId, frame ? "loading" : null);
  }, [setPage, told]);

  // Another document may be in the frame now, such as an error page after the page reloaded itself. pi-web answers.
  const onLoad = useCallback((machineId: string) => {
    if (!told.current.has(machineId)) return;
    setPage(machineId, "loading");
    void isUnsaved(machineId);
  }, [isUnsaved, setPage, told]);
  const onTimeout = useCallback((machineId: string) => setPage(machineId, "failed"), [setPage]);

  // Over the limit, a page goes only after it said, while hidden, that it has nothing to lose. Whatever changes meanwhile starts this over:
  // another machine on screen, so that no answer is older than the user's last visit, and a page that has started, as it was not asked before.
  const pageLimit = useRef(PAGE_LIMIT.desktop);
  // Not a reason to start by itself: a window made smaller drops nothing before the next change.
  pageLimit.current = useIsPhone() ? PAGE_LIMIT.phone : PAGE_LIMIT.desktop;
  const kept = JSON.stringify(shellRef.current.frames.filter((id) => pages[id]).map((id) => [id, pages[id]]));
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
  }, [currentId, isUnsaved, kept, update, shellRef, told]);

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const hub = hubRef.current;
      if (event.source === window && event.data === DIALOG_CLOSED) { isAsking.current = false; return; }
      const machine = hub?.machines.find(({ id }) => event.source !== null && frames.current.get(id)?.contentWindow === event.source);
      if (!hub || !machine || event.origin !== machineOrigin(machine)) return;
      if (event.data?.source === HUB_SOURCE && event.data.protocol !== HUB_PROTOCOL) {
        told.current.delete(machine.id);
        setPage(machine.id, "incompatible");
        return;
      }
      const message = parseToHub(event.data);
      if (message) receiver.current(machine, message, hub);
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [hubRef, isAsking, receiver, setPage, told]);
  return { post, isUnsaved, giveFocus, ids: [...shellRef.current.frames].sort(),
    unloaded: (id, requestId, dirty) => questions.current.get(id + " " + requestId)?.(dirty),
    render: props => <MachineFrame key={props.machine.id} {...props} onFrame={onFrame} onLoad={onLoad} onTimeout={onTimeout} /> };
}

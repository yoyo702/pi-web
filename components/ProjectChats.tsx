"use client";

import { Activity, useState, type ComponentProps } from "react";
import type { ProjectWorkspace } from "@/lib/project-workspaces";
import type { SessionInfo } from "@/lib/types";
import { ChatWindow } from "./ChatWindow";

interface Slot {
  key: number;
  session: SessionInfo;
  project: string;
}

type Props = ComponentProps<typeof ChatWindow> & {
  revision: number;
  workspaces: ProjectWorkspace[];
  mobile: boolean;
};

// Activity detaches effects and refs while hidden, so the retained DOM does
// not keep an EventSource, task poller or keyboard handler alive.
export function ProjectChats({ revision, workspaces, mobile, ...chat }: Props) {
  const { session } = chat;
  const project = session?.projectRoot ?? session?.cwd;
  const [cache, setCache] = useState({ revision, key: revision, recent: [] as Slot[] });
  const { recent } = cache;
  let { key } = cache;
  if (revision !== cache.revision) {
    // A same-project remount (e.g. plugin reload) must still reset the chat.
    const previous = recent.find(slot => slot.project === project &&
      slot.session.id === session?.id && slot.session.cwd === session.cwd);
    key = previous && previous.key !== cache.key ? previous.key : revision;
  }
  const retained = mobile ? [] : recent.filter(slot =>
    slot.key !== key && slot.project !== project && slot.session.id !== session?.id &&
    workspaces.some(w => w.id === slot.project && w.sessionId === slot.session.id && w.cwd === slot.session.cwd)
  ).slice(0, 2);
  const next = !mobile && session && project ? [{ key, session, project }, ...retained] : retained;
  // Track the last committed selection without waiting for an effect or
  // changing the key when a new draft is promoted to a persisted session.
  if (revision !== cache.revision || next.length !== recent.length ||
      next.some((slot, i) => slot.key !== recent[i].key || slot.session !== recent[i].session)) {
    setCache({ revision, key, recent: next });
  }
  // Keep visible and hidden keys in the same sibling list across switches.
  return [{ key, session }, ...retained].map(slot => {
    const visible = slot.key === key;
    return (
      <Activity key={slot.key} mode={visible ? "visible" : "hidden"}>
        <ChatWindow {...chat} session={slot.session} newSessionCwd={visible ? chat.newSessionCwd : null} active={visible && chat.active} />
      </Activity>
    );
  });
}

"use client";

import { hubEmbedFor } from "@/lib/hub-embed";
import { useWorkspaceScope } from "@/hooks/useWorkspaceScope";
import { useCallback, useEffect, useState, type RefObject } from "react";
import { useHubEmbed, useHubShortcuts } from "@/hooks/useHubEmbed";
import { bottomBarWorkspace } from "@/lib/bottom-bar";
import { type OpenProjectMessage } from "@/lib/hub-embed";
import type { HubConversation } from "@/lib/hub-protocol";
import type { ActivationResult, ProjectWorkspace } from "@/lib/project-workspaces";

/** What the hub has asked this page to open. Apart from `useHubProjects`, as it also decides what the page restores by itself, before anything can be opened. */
export function useHubChoice() {
  // A project the hub asks for replaces what this page would restore by itself.
  const [chosenByHub, setChosenByHub] = useState(false);
  const [requestId, setRequestId] = useState<number | null>(null);
  const begin = useCallback((id: number) => { setChosenByHub(true); setRequestId(id); }, []);
  const end = useCallback((id: number) => setRequestId((current) => current === id ? null : current), []);
  return { chosenByHub, isOpening: requestId !== null, begin, end };
}

interface Options {
  choice: ReturnType<typeof useHubChoice>;
  /** Null until this browser's projects are loaded: a request waits for them. */
  workspaces: ProjectWorkspace[] | null;
  /** Null while nothing is open. */
  shown: ProjectWorkspace | null;
  isDark: boolean;
  /** The conversation on screen; null while it has no id, or is of another project. */
  chat: HubConversation | null;
  activate: (workspace: ProjectWorkspace, onActivated: (activation: { token: number; cwd: string }) => void) => Promise<ActivationResult>;
  /** The same workspace with the chat it opens in, or null when another one was chosen meanwhile. */
  resume: (workspace: ProjectWorkspace) => Promise<ProjectWorkspace | null>;
  /** The hub's project takes the place of the conversation in the page's address. */
  onChosen: () => void;
  onConversation: (conversation: NonNullable<OpenProjectMessage["conversation"]>, projectRoot: string, activation: { token: number; cwd: string }) => void;
  /** Ids of file tabs with unsaved changes, also those not shown. */
  unsavedFiles: RefObject<Set<string>>;
}

/** The project side of a page in the hub's frame: opens what the hub asks for and tells it what is open. Does nothing outside the hub. */
export function useHubProjects({ choice: { begin, end }, workspaces, shown, isDark, chat, activate, resume, onChosen, onConversation, unsavedFiles }: Options) {
  const scope = useWorkspaceScope();
  const { sendToHub, onOpenProject } = hubEmbedFor(scope);

  const { embedded } = useHubEmbed();

  const open = useCallback(async ({ requestId, projectRoot, cwd, label, conversation }: OpenProjectMessage) => {
    begin(requestId);
    onChosen();
    const opened = (activation: { token: number; cwd: string }) => {
      if (conversation) onConversation(conversation, projectRoot, activation);
      sendToHub({ type: "open-result", requestId, ok: true });
    };
    const { workspace } = bottomBarWorkspace({ id: projectRoot, projectRoot, cwd, label }, workspaces ?? []);
    const target = conversation ? { ...workspace, cwd, sessionId: null } : await resume(workspace);
    let result: ActivationResult = target ? await activate(target, opened) : { ok: false, reason: "superseded" };
    // A worktree that was removed: its conversations are listed under the project.
    if (!result.ok && result.folderMissing && (target ?? workspace).cwd !== projectRoot) {
      result = await activate({ ...workspace, cwd: projectRoot, sessionId: null }, opened);
    }
    if (!result.ok) {
      const reason = result.reason === "unavailable" ? result.message ?? "The project could not be opened. Check the connection to the machine and try again." : result.reason;
      sendToHub({ type: "open-result", requestId, ok: false, reason });
    }
    end(requestId);
  }, [activate, begin, end, onChosen, onConversation, resume, sendToHub, workspaces]);
  const isLoaded = workspaces !== null;
  useEffect(() => isLoaded ? onOpenProject(open) : undefined, [isLoaded, onOpenProject, open]);

  useHubShortcuts(embedded);

  const { projectRoot = null, cwd = null, label = null } = shown ?? {};
  const { kind, id, title = "" } = chat ?? {};
  useEffect(() => {
    if (embedded) sendToHub({ type: "active", projectRoot, cwd, label, dark: isDark, ...(kind && id && { conversation: { kind, id, title: title.slice(0, 200) } }) });
  }, [cwd, embedded, id, isDark, kind, label, projectRoot, sendToHub, title]);

  useEffect(() => {
    if (!embedded) return;
    // The hub drops pages that report nothing unsaved, and only a file shown right now reports for itself.
    const onBeforeUnload = (event: Event) => { if (unsavedFiles.current.size > 0) event.preventDefault(); };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [embedded, unsavedFiles]);
}

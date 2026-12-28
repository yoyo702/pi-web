"use client";

import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import type { BotPageId } from "@/components/bots/BotPage";
import type { BotPanelTab } from "@/components/bots/BotPanel";
import { useWorkspaceScope } from "@/hooks/useWorkspaceScope";
import { notificationTarget } from "@/lib/activity-notifications";
import { botIdOfWorkspace, type BotChat, type BotView } from "@/lib/bot-types";
import { confirmAction } from "@/lib/confirm-action";
import { draftStoreFor } from "@/lib/draft-store";
import { fetchJsonFor } from "@/lib/fetch-json";
import type { ActivationResult, ProjectWorkspace } from "@/lib/project-workspaces";
import type { ActivityTarget } from "@/lib/rail-activity";
import { randomId } from "@/lib/random-id";
import type { CenterAction } from "@/lib/workspace/panel-state";
import { claudeChatTabId, codexChatTabId } from "@/lib/workspace/tabs";

type Activated = (activation: { token: number; cwd: string }) => void;
/** What to open in a Bot once its tabs are loaded: a chat, or an empty one. */
interface Opening { workspace: string; chat: BotChat | null; draft?: string }

/**
 * What is there of a Bot besides its chats: its settings, which take the whole area beside the rail, and its
 * panel beside the chats. Whatever the user opens elsewhere leaves the settings first (`afterBotPage`, `goTo`);
 * what moves by itself, such as the project restored at the start, does not close them.
 */
export function useBotView(activeFileTabId: string | null) {
  const [botPage, setPage] = useState<{ id: string; page: BotPageId } | null>(null);
  const isOpen = useRef(false), dirty = useRef(false);
  const showBotPage = useCallback((next: { id: string; page: BotPageId } | null) => { isOpen.current = !!next; if (!next) dirty.current = false; setPage(next); }, []);
  const noteBotPageDirty = useCallback((next: boolean) => { dirty.current = next; }, []);
  /** False when the user stays for what is not saved. */
  const leaveBotPage = useCallback(async () => {
    if (dirty.current && !await confirmAction("You have changes to this Bot that are not saved. Discard them?")) return false;
    showBotPage(null);
    return true;
  }, [showBotPage]);
  /** For what opens something under the settings, which would hide it. */
  const afterBotPage = useCallback((go: () => void) => { if (!isOpen.current) go(); else void leaveBotPage().then((left) => { if (left) go(); }); }, [leaveBotPage]);

  const [botPanel, setBotPanel] = useState<BotPanelTab | null>("tasks");
  // A file opened from it takes its place.
  useEffect(() => { if (activeFileTabId) setBotPanel(null); }, [activeFileTabId]);
  return { botPage, showBotPage, noteBotPageDirty, leaveBotPage, afterBotPage, botPanel, setBotPanel };
}

interface Options {
  view: ReturnType<typeof useBotView>;
  bots: BotView[];
  workspaces: ProjectWorkspace[];
  activeId: string | null;
  activeCwd: string | null;
  activeFileTabId: string | null;
  /** The folder and the project whose saved tabs are restored. */
  centerReady: string | null;
  sideReady: string | null;
  isMobile: boolean;
  switchToken: RefObject<number>;
  activate(workspace: ProjectWorkspace, onActivated?: Activated): Promise<ActivationResult>;
  openItem(workspace: ProjectWorkspace, item: ActivityTarget): void;
  newPiChat(cwd: string): void;
  dispatchCenter(action: CenterAction): void;
  setRightPanelOpen(open: boolean): void;
}

/** Going to a Bot, and to projects from its settings. */
export function useBotPlaces({ view, bots, workspaces, activeId, activeCwd, activeFileTabId, centerReady, sideReady, isMobile, switchToken, activate, openItem, newPiChat, dispatchCenter, setRightPanelOpen }: Options) {
  const scope = useWorkspaceScope(), { workspaceStorage } = scope;
  const { fetchJsonWithTimeout } = fetchJsonFor(scope), { getDraft, setDraft } = draftStoreFor(scope);
  const { leaveBotPage, botPanel, setBotPanel } = view;
  const botHere = bots.find((bot) => bot.workspace === activeCwd);
  const [opening, setOpening] = useState<Opening | null>(null);
  /** Counts what was chosen: finding a Bot's latest chat takes a moment, in which another can be. */
  const chosen = useRef(0);

  /** A Bot opens where this browser left it, else in its latest chat on any agent; null when another place was chosen meanwhile. */
  const withLatestChat = useCallback(async (workspace: ProjectWorkspace): Promise<ProjectWorkspace | null> => {
    const choice = ++chosen.current, bot = botIdOfWorkspace(workspace.id);
    if (!bot || workspace.sessionId || workspaces.some((item) => item.id === workspace.id)) return workspace;
    const token = switchToken.current;
    const chats = await fetchJsonWithTimeout<{ chats?: BotChat[] }>(`/api/bots/chats?id=${encodeURIComponent(bot)}`, { cache: "no-store" }, 10_000).then(({ response, body }) => response.ok ? body.chats ?? [] : [], () => []);
    if (choice !== chosen.current || token !== switchToken.current) return null;
    const [latest] = chats;
    if (latest?.engine === "pi") return { ...workspace, sessionId: latest.id };
    setOpening({ workspace: workspace.id, chat: latest ?? null });
    return workspace;
  }, [fetchJsonWithTimeout, switchToken, workspaces]);
  /** Activates it once the settings are left. */
  const goTo = useCallback(async (workspace: ProjectWorkspace, onActivated?: Activated): Promise<ActivationResult> => {
    if (!await leaveBotPage()) return { ok: false, reason: "cancelled" };
    const choice = chosen.current, result = await activate(workspace, onActivated);
    // It must not open when its Bot is chosen the next time.
    if (!result.ok && choice === chosen.current) setOpening(null);
    return result;
  }, [activate, leaveBotPage]);
  const openWorkspace = useCallback((workspace: ProjectWorkspace) => {
    void leaveBotPage().then((left) => left ? withLatestChat(workspace) : null).then((target) => { if (target) void goTo(target); });
  }, [goTo, leaveBotPage, withLatestChat]);
  const openInBot = useCallback((bot: BotView, chat: BotChat | null, draft?: string) => {
    chosen.current++;
    setOpening({ workspace: bot.workspace, chat, ...(draft && { draft }) });
    if (bot.workspace === activeCwd) return;
    void goTo({ id: bot.workspace, projectRoot: bot.workspace, cwd: bot.workspace, label: bot.name, lastActive: Date.now(), ...workspaces.find((item) => item.id === bot.workspace), sessionId: null });
  }, [activeCwd, goTo, workspaces]);
  // Its saved tabs are restored first, which would replace what is opened before.
  useEffect(() => {
    if (!opening || !botHere || opening.workspace !== botHere.workspace || centerReady !== botHere.workspace) return;
    const { chat, draft } = opening, { agent, workspace: cwd } = botHere, model = agent.model?.modelId;
    const start = randomId(), id = agent.engine === "claude" ? claudeChatTabId(`new-${start}`) : codexChatTabId(`new-${start}`), key = agent.engine === "pi" ? `new:${cwd}` : `${agent.engine}:${id}`;
    if (draft && !chat) { const previous = getDraft(key); setDraft(key, { value: [draft, previous?.value].filter((part) => part?.trim()).join("\n\n"), images: previous?.images ?? [] }); }
    setOpening(null);
    if (chat) openItem({ id: cwd, projectRoot: cwd, cwd, label: botHere.name, sessionId: null, lastActive: Date.now() }, notificationTarget({ kind: chat.engine, targetId: chat.id, title: chat.title, projectRoot: cwd, cwd }));
    else if (agent.engine === "claude") dispatchCenter({ type: "open", tab: { id, label: "New chat", kind: "claude-chat", cwd, newChat: true, permissionMode: "default", ...(model && { model }) } });
    else if (agent.engine === "codex") dispatchCenter({ type: "open", tab: { id, label: "New chat", kind: "codex-chat", cwd, newChat: true, approvalPolicy: "on-request", ...(model && { model }), ...(agent.effort && { reasoningEffort: agent.effort }) } });
    else newPiChat(cwd);
  }, [botHere, centerReady, dispatchCenter, getDraft, newPiChat, openItem, opening, setDraft]);

  // The panel opens with a Bot until it is closed there.
  const panelKey = botHere && `tianforge:bot-panel-closed:${botHere.id}`;
  useEffect(() => {
    if (!panelKey || isMobile || sideReady !== activeId) return;
    setBotPanel((current) => current ?? "tasks");
    try { if (workspaceStorage.getItem(panelKey) !== "1") setRightPanelOpen(true); } catch { setRightPanelOpen(true); }
  }, [activeId, isMobile, panelKey, setBotPanel, setRightPanelOpen, sideReady, workspaceStorage]);
  const closeBotPanel = () => { setRightPanelOpen(false); try { if (panelKey && !isMobile) workspaceStorage.setItem(panelKey, "1"); } catch { /* It opens again next time. */ } };
  const botPanelTab = botHere && (botPanel ?? (activeFileTabId ? null : "tasks" as const));
  return { botHere, withLatestChat, goTo, openWorkspace, openInBot, botPanelTab, closeBotPanel };
}

import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { botDir, botWorkspace, requireBot, writePrivate } from "./bot-store";
import { botChats, startBotChat } from "./bot-chats";
import { readProjectSession } from "./bot-sessions";
import { badRequest, conflict } from "./http-error";
import type { BotTopic } from "./bot-types";

const path = (id: string) => join(botDir(id), "topics.json");
export function topics(id: string): BotTopic[] {
  return existsSync(path(id)) ? JSON.parse(readFileSync(path(id), "utf8")) : [];
}
function save(id: string, topic: BotTopic) {
  const all = topics(id).filter((t) => t.id !== topic.id);
  writePrivate(path(id), JSON.stringify([topic, ...all].slice(0, 100)));
  return topic;
}
export async function splitTopic(id: string, source: string, title: string, summary: string) {
  const chat = (await botChats(id, false, {find:source})).find((c) => c.id === source);
  if (!chat || !title.trim()) throw badRequest("Choose a chat and a title");
  const cwd = botWorkspace(id);
  const context = summary.trim() || (await readProjectSession(chat.engine, source, cwd, 4, 500)).map(m => m.role + " · " + m.text).join("\n");
  if (!context) throw badRequest("Write a summary");
  return save(id, { id: randomUUID(), title: title.trim().slice(0, 120), summary: context.slice(0, 6000), from: { cwd, title: chat.title, engine: chat.engine, sessionId: chat.id } });
}
const starting = new Map<string, Promise<BotTopic>>();
export async function startTopic(id: string, key: string, summary?: string) {
  const topic = topics(id).find((t) => t.id === key);
  if (!topic || requireBot(id).paused) throw conflict("Topic unavailable");
  if (topic.chat) return topic;
  const pending = starting.get(key);
  if (pending) return pending;
  if (summary?.trim()) topic.summary = summary.trim().slice(0, 6000);
  const message = [topic.title, "来源对话 · " + topic.from.title, "以下是话题摘要", topic.summary].join("\n\n");
  const task = startBotChat(id, topic.title, message).then(chat => save(id, { ...topic, chat })).finally(() => starting.delete(key));
  starting.set(key, task);
  return task;
}

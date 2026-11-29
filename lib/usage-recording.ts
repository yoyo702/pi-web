import type { InlineExtension } from "@earendil-works/pi-coding-agent";
import { estimateModelContextTokens } from "./context-token-estimate";

/** Measure request elapsed time at SDK events, before the completed message is persisted. */
export function createUsageRecordingExtension(now = () => performance.now()): InlineExtension {
  return {
    name: "tianforge-usage-recording",
    hidden: true,
    factory: (pi) => {
      let pending: { start: number; timestamp: number | null; contextWindow: number | null } | null = null;
      const clear = () => { pending = null; };
      pi.on("turn_start", (_event, ctx) => {
        pending = { start: now(), timestamp: null, contextWindow: ctx.model?.contextWindow ?? null };
      });
      pi.on("message_start", (event) => {
        if (event.message.role !== "assistant") return;
        if (pending) pending.timestamp = event.message.timestamp;
      });
      pi.on("message_end", (event) => {
        if (event.message.role !== "assistant") return;
        const started = pending;
        clear();
        if (!started || started.timestamp !== event.message.timestamp) return;
        const requestMs = Math.max(0, Math.round(now() - started.start));
        if (!Number.isFinite(requestMs)) return;
        return { message: { ...event.message, piWebUsage: { version: 1, requestMs, contextWindow: started.contextWindow } } };
      });
      pi.on("agent_end", clear);
      pi.on("session_start", clear);
      pi.on("session_before_compact", clear);
      pi.on("session_shutdown", clear);
      pi.on("session_compact", (event, ctx) => {
        // Store only numeric metadata; custom entries never enter model context.
        const branch = ctx.sessionManager.getBranch();
        const latest = branch.findLast((entry) => entry.type === "compaction");
        if (!latest || latest.id !== event.compactionEntry.id) return;
        const messages = ctx.sessionManager.buildSessionProjection().messages;
        const estimatedTokensAfter = estimateModelContextTokens(messages);
        if (Number.isFinite(estimatedTokensAfter)) pi.appendEntry("pi-web-compaction-usage", { version: 1, compactionId: latest.id, estimatedTokensAfter });
      });
    },
  };
}

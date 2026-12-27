/* TianForge's service worker makes the HTTPS app installable and shows
 * activity notifications sent with Web Push (server/web-push.cjs).
 * Requests intentionally stay network-first: caching Next.js development
 * assets here would make HMR and upgrades unreliable. */
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));
self.addEventListener("fetch", () => {});

// Payload: { id, title, body, tag }. A newer message with the same tag (the
// same chat, session or terminal) replaces the one still on screen.
self.addEventListener("push", (event) => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch { /* show the fallback */ }
  event.waitUntil(displayOnce(data));
});

async function acknowledge(deliveryId, status, channel) {
  if (!deliveryId) return;
  try {
    const sub = await self.registration.pushManager.getSubscription();
    if (sub) await fetch("/api/push/receipt", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ endpoint: sub.endpoint, deliveryId, status, channel }) });
  } catch { /* A lost receipt must never prevent navigation or display. */ }
}

const displaying = new Map();
function displayOnce(data, channel = "Web Push") {
  const id = data.deliveryId;
  if (!id) return display(data, channel);
  if (!displaying.has(id)) displaying.set(id, display(data, channel).finally(() => displaying.delete(id)));
  return displaying.get(id);
}

// Older Hubs put the event label first even with lock screen previews enabled.
function soundEvent(data) {
  if (data.event) return data.event;
  const label = (data.body || "").split(" · ");
  if (label[0] === "Session reminder" || label[1] === "Needs input") return "approval";
  if (label[1] === "Failed") return "failed";
  if (label[1] === "No progress for 10 min") return "stalled";
  return data.tag?.startsWith("hub:machine:") ? "connection" : "completed";
}

async function display(data, channel) {
  let cache, key;
  if (data.deliveryId) {
    try {
      cache = await self.caches.open("hub-receipts-v1");
      key = self.location.origin + "/__hub-receipts/" + encodeURIComponent(data.deliveryId);
      if (await cache.match(key)) return acknowledge(data.deliveryId, "shown");
    } catch { cache = null; }
  }
  // macOS can silently update an existing Chrome notification even with
  // renotify. Give each Hub delivery a new OS identity, keeping retries stable.
  const group = data.hub && data.deliveryId && data.tag;
  const tag = group ? "hub:delivery:" + data.deliveryId : data.tag;
  let previous = [];
  if (group) {
    try {
      previous = (await self.registration.getNotifications()).filter(n =>
        n.tag !== tag && (n.tag === group || n.data?.hubGroup === group));
    } catch { /* Listing is optional. */ }
  }
  let shown = true;
  let denied = false;
  try {
    await self.registration.showNotification(data.title || "TianForge pi", {
      body: data.body || "",
      tag: tag || undefined,
      renotify: !group && Boolean(tag),
      ...(data.requireInteraction === true && { requireInteraction: true }),
      ...(data.silent === true && { silent: true }),
      icon: "/instance-icon/192.png",
      badge: "/instance-icon/192.png",
      data: { ...(group && { hubGroup: group }), id: data.id || null, hub: data.hub === true, ...(data.deliveryId && { deliveryId: data.deliveryId }), ...(data.testId && { testId: data.testId }) },
    });
  } catch (error) {
    shown = false;
    denied = error?.name === "NotAllowedError" || self.Notification?.permission === "denied";
    if (!data.hub) throw error;
  }
  if (shown) {
    for (const old of previous) {
      try { old.close(); } catch { /* Never turn successful delivery into a retry. */ }
    }
  }
  if (shown && cache) {
    try {
      await cache.put(key, new Response("1"));
      const keys = await cache.keys();
      if (keys.length > 512) await Promise.all(keys.slice(0, -512).map(k => cache.delete(k)));
    } catch { /* Storage may be unavailable in private browsing. */ }
  }
  const receipt = acknowledge(data.deliveryId, shown ? "shown" : denied ? "denied" : "failed", channel);
  if (data.hub !== true) return receipt;
  const test = data.tag === "hub:test:device";
  if (!test && (!shown || data.silent || !data.deliveryId)) return receipt;
  // A dismissed notification may already be absent from getNotifications().
  const report = async (shown) => {
    const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const client of windows) {
      const url = new URL(client.url);
      if (url.origin === self.location.origin && url.pathname === "/hub") {
        client.postMessage(test
          ? { type: "hub:test-receipt", shown, ...(data.testId && { testId: data.testId }) }
          : { type: "hub:system-tone", id: data.deliveryId, event: soundEvent(data), machine: data.tag?.split(":")[2], project: data.project, at: Date.now() });
      }
    }
  };
  await Promise.all([report(shown), receipt]);
}

// Opens the entry in an open TianForge window (AppShell listens for the
// message), or in a new one through `/?notification=<id>`. The focused or a
// visible window is preferred; one showing another page (login) loads the
// app instead. A window still loading misses the message, so it is kept until
// the window says it received it, or sent again when the window reports ready.
let pendingOpen = null;
self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  if (event.notification.data?.deliveryId) event.waitUntil(acknowledge(event.notification.data.deliveryId, "clicked"));
  const id = event.notification.data?.id;
  const hub = event.notification.data?.hub === true;
  const target = hub ? id ? "/hub#alert=" + encodeURIComponent(id) : "/hub" : id ? `/?notification=${encodeURIComponent(id)}` : "/";
  event.waitUntil((async () => {
    const windows = (await self.clients.matchAll({ type: "window", includeUncontrolled: true }))
      .filter((candidate) => new URL(candidate.url).origin === self.location.origin);
    const client = windows.find((candidate) => candidate.focused) ?? windows.find((candidate) => candidate.visibilityState === "visible") ?? windows[0];
    if (!client) { await self.clients.openWindow(target); return; }
    await client.focus().catch(() => undefined);
    if (!id) return;
    if (hub && new URL(client.url).pathname === "/hub") {
      pendingOpen = { clientId: client.id, id, hub: true, at: Date.now() };
      client.postMessage({ type: "hub:open-alert", id });
      return;
    }
    if (hub || new URL(client.url).pathname !== "/") {
      // navigate() only works for windows this worker controls.
      const navigated = await client.navigate(target).catch(() => null);
      if (!navigated) await self.clients.openWindow(target);
      return;
    }
    pendingOpen = { clientId: client.id, id, at: Date.now() };
    client.postMessage({ type: "pi-web:open-notification", id });
  })());
});

self.addEventListener("message", (event) => {
  const data = event.data || {};
  if (data.type === "hub:deliver" && event.origin === self.location.origin && data.payload?.hub && data.payload.deliveryId) {
    event.waitUntil(displayOnce(data.payload, "Live"));
    return;
  }
  if (!pendingOpen || event.source?.id !== pendingOpen.clientId) return;
  if (pendingOpen.hub) {
    if (data.type === "hub:alert-received" && data.id === pendingOpen.id) pendingOpen = null;
    else if (data.type === "hub:ready") {
      if (Date.now() - pendingOpen.at < 30_000) event.source.postMessage({ type: "hub:open-alert", id: pendingOpen.id });
      pendingOpen = null;
    }
    return;
  }
  if (data.type === "pi-web:notification-received" && data.id === pendingOpen.id) pendingOpen = null;
  if (data.type === "pi-web:ready") {
    if (Date.now() - pendingOpen.at < 30_000) event.source.postMessage({ type: "pi-web:open-notification", id: pendingOpen.id });
    pendingOpen = null;
  }
});

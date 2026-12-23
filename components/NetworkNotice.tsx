"use client";

import { useEffect, useState } from "react";
import { readMetrics, subscribeMetrics } from "@/lib/network-metrics";

// No extra traffic. Alert only on repeated slow history loads or browser offline.
export function NetworkNotice({ onOpen }: { onOpen: () => void }) {
  const [notice, setNotice] = useState("");
  useEffect(() => {
    let last = 0;
    let timer: ReturnType<typeof setTimeout>;
    const show = (message: string) => {
      clearTimeout(timer);
      setNotice(message);
      timer = setTimeout(() => setNotice(""), 10000);
    };
    const offline = () => show("当前设备已离线");
    const online = () => setNotice("");
    const unsubscribe = subscribeMetrics(() => {
      const now = Date.now();
      if (document.hidden || now - last < 120000) return;
      const history = readMetrics().recent.filter(r => r.kind === "会话历史" && now - r.at < 90000);
      if (history.length < 2 || !history.slice(0, 2).every(r => r.ms >= 5000)) return;
      last = now;
      show("最近两次会话加载均超过 5 秒");
    });
    window.addEventListener("offline", offline);
    window.addEventListener("online", online);
    return () => {
      clearTimeout(timer);
      unsubscribe();
      window.removeEventListener("offline", offline);
      window.removeEventListener("online", online);
    };
  }, []);
  if (!notice) return null;
  return <div role="status" className="network-notice">
    <span>{notice}</span>
    <button type="button" onClick={() => { setNotice(""); onOpen(); }}>网络诊断</button>
    <button type="button" aria-label="关闭网络提示" onClick={() => setNotice("")}>×</button>
  </div>;
}

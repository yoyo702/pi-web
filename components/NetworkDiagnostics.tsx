"use client";

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Activity, Square } from "lucide-react";
import { readMetrics, slowMs, subscribeMetrics } from "@/lib/network-metrics";
import { describeProbe, probeNetwork, type ProbeResult } from "@/lib/network-probe";
import { historyPageSize } from "@/lib/session-network";
import { readSessionJson } from "@/lib/session-read";
import { CopyTextButton } from "./CopyTextButton";

function ms(value?: number) { return value == null ? "—" : `${value} ms`; }
function time(at: number) { return new Date(at).toLocaleTimeString("zh-CN", { hour12: false }); }

export function NetworkDiagnostics({ sessionId }: { sessionId: string | null }) {
  const metrics = useSyncExternalStore(subscribeMetrics, readMetrics, readMetrics);
  const [rows, setRows] = useState<ProbeResult[]>([]);
  const [path, setPath] = useState("待检测");
  const [slow, setSlow] = useState(false);
  const [state, setState] = useState<"idle" | "running" | "done" | "stopped">("idle");
  const run = useRef<AbortController | null>(null);
  const running = state === "running";
  useEffect(() => () => run.current?.abort(), []);
  const test = async () => {
    if (run.current) {
      run.current.abort();
      run.current = null;
      setPath("未核实");
      setState("stopped");
      return;
    }
    const controller = new AbortController();
    run.current = controller;
    setRows([]);
    setState("running");
    const limit = historyPageSize();
    setPath("检测中");
    const route = readSessionJson<{ path: string; reason?: string }>("/api/network-path", controller.signal, 12000)
      .then(result => {
        const label = result.path === "direct" ? "Tailscale Direct" : result.path === "derp" ? "Tailscale DERP"
          : result.path === "peer-relay" ? "Tailscale Peer Relay" : "未核实";
        const reason = result.reason === "not-tailnet" ? "未收到设备的 Tailscale 地址"
          : result.reason === "unavailable" ? "宿主机查询服务不可用"
          : result.reason === "unsigned" ? "当前访问没有登录会话" : "设备无活动线路记录";
        if (!controller.signal.aborted) setPath(label === "未核实" ? "未核实 · " + reason : label);
      }).catch(error => {
        if (!controller.signal.aborted) setPath(String(error).includes("timed out") ? "未核实 · 查询超过 12 秒" : "未核实 · 请求失败");
      });
    await probeNetwork(sessionId, limit, controller.signal, row => setRows(prev => [...prev, row]));
    await route;
    if (run.current === controller) {
      run.current = null;
      setState("done");
    }
  };
  const { median, speed, alerts } = describeProbe(rows);
  const requests = slow ? metrics.slow : metrics.recent;
  const host = window.location.hostname;
  const access = host.endsWith(".ts.net") ? "Tailscale 域名" : window.location.protocol === "https:" ? "HTTPS" : "HTTP";
  const report = JSON.stringify({ capturedAt: new Date().toISOString(), access, path, state, medianMs: median,
    downloadKBps: speed, probes: rows, alerts, ...metrics }, null, 2);
  return <div className="network-check">
    <div className="settings-title"><h2>网络与性能诊断</h2>
      <p>仅测试当前 pi-web。下载 128 KiB 样本，读取会话列表{sessionId ? "和当前 Pi 会话历史" : ""}，不发送消息。</p>
    </div>
    <div className="nc-actions">
      <button type="button" className="nc-test" onClick={test}>{running ? <Square size={13}/> : <Activity size={15}/>}{running ? "停止测试" : "一键测速"}</button>
      <CopyTextButton text={report} label="复制诊断报告" />
      <span role="status">{running ? `已完成 ${rows.length}/${sessionId ? 6 : 5}` : state === "done" ? "测试结束" : state === "stopped" ? "已停止" : ""}</span>
    </div>
    <div className="nc-grid">
      <div><small>HTTP 往返中位数</small><strong>{ms(median)}</strong></div>
      <div><small>样本下载速度</small><strong>{speed == null ? "—" : speed + " KB/s"}</strong></div>
    </div>
    {alerts.length > 0 && <p role="alert" className="nc-warning">{alerts.join(" ")}</p>}
    {rows.length > 0 && <table><thead><tr><th>本次测试</th><th>服务端</th><th>总耗时</th></tr></thead>
      <tbody>{rows.map(r => <tr key={r.label}><td>{r.label}{r.bodyMs != null && <small>响应头 {ms(r.headersMs)} · 读取 {ms(r.bodyMs)}</small>}</td><td>{ms(r.serverMs)}</td><td>{r.error || ms(r.ms)}</td></tr>)}</tbody></table>}
    <p>最近一次会话渲染约 <b>{ms(metrics.render?.ms)}</b> {metrics.render && " · " + time(metrics.render.at)}<br/>
      统计历史解析完成到界面更新后下一帧。服务端耗时包含在总耗时内，未测得的值显示为 —。</p>
    <details><summary>连接方式 · {path}</summary>
      <p>访问入口为 {access}。Direct 表示 Tailscale 未使用中继，底层仍可能经过代理。OpenClash 节点需在路由器核对。测速包含浏览器排队与服务响应时间。</p>
    </details>
    <section className="settings-section">
      <div className="nc-actions">{[false,true].map(flag => <button key={String(flag)} aria-pressed={flag === slow} type="button" onClick={() => setSlow(flag)}>{flag ? "慢请求 ≥ 2 秒" : "最近请求"}</button>)}</div>
      <p>仅本标签页，每类最多 20 条。发送前包含排队、连接建立等耗时。报告不含网址、会话 ID 或消息正文。</p>
      {requests.length ? <table><thead><tr><th>时间 / 请求</th><th>服务端</th><th>总耗时</th></tr></thead>
        <tbody>{requests.map((r,i) => <tr key={i}><td>{r.kind} {r.status && r.status >= 400 ? r.status : ""}<small>{time(r.at)}{r.bytes ? " · " + Math.ceil(r.bytes / 1024) + " KiB" : ""}</small>
          {r.firstByteMs != null && <small>发送前 {ms(r.beforeRequestMs)} · 等首字节 {ms(r.firstByteMs)} · 下载 {ms(r.downloadMs)}</small>}</td>
          <td>{ms(r.serverMs)}</td><td className={r.ms >= slowMs ? "nc-warning" : ""}>{ms(r.ms)}</td></tr>)}</tbody></table> : <p>{slow ? "还没有慢请求。" : "暂无记录，请打开会话或运行测速。"}</p>}
    </section>
  </div>;
}

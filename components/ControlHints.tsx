"use client";

import { useEffect } from "react";

// One listener set per document, including Hub machine frames and portaled dialogs.
function control(target: EventTarget | null) {
  const button = target instanceof Element ? target.closest<HTMLElement>(
    "button, [role=button], [data-hint], a[aria-label], a[title], span[aria-label][title]"
  ) : null;
  if (!button || button.closest('[data-hint=""]') || button.matches('[draggable=true], .project-rail-tab')) return null;
  if (button.hasAttribute("data-hint") || button.hasAttribute("data-dock-item")) return button;
  if (!button.title && !button.hasAttribute("aria-label")) return null;
  // Leave labels, transcript text, file rows and their long-press menus alone.
  if (button.matches(".pi-message-actions button, .pi-session-tools button")) return button;
  const text = button.textContent?.trim() ?? "";
  return !/[\p{L}]/u.test(text) || (text.length <= 4 && button.querySelector("svg")) ? button : null;
}

export function ControlHints() {
  useEffect(() => {
    const lifetime = new AbortController();
    const opts = { capture: true, signal: lifetime.signal };
    const tip = document.createElement("div");
    tip.className = "control-hint";
    tip.setAttribute("role", "tooltip");
    tip.popover = "manual";
    let anchor: HTMLElement | null = null;
    let press: { id: number; x: number; y: number } | null = null;
    let blocked: HTMLElement | null = null;
    let unblock: number | undefined;
    let timer: number | undefined;
    let title = "";
    const observer = new ResizeObserver(() => {
      if (!anchor?.getClientRects().length) hide();
    });

    function hide() {
      clearTimeout(timer);
      observer.disconnect();
      tip.remove();
      if (anchor && title && anchor.title === "") anchor.title = title;
      title = "";
      anchor = null;
      press = null;
    }

    function show(button: HTMLElement, touch: boolean) {
      const label = button.dataset.hint || button.title || button.getAttribute("aria-label");
      if (!label || !button.getClientRects().length) return hide();
      if (touch) blocked = button;
      // Avoid a second native tooltip, preserving title-only accessible names.
      if (!touch && button.title && button.hasAttribute("aria-label")) {
        title = button.title;
        button.title = "";
      }
      tip.textContent = label;
      (button.closest("dialog") ?? document.body).append(tip);
      tip.showPopover?.();
      position(button, touch);
      observer.observe(button);
    }

    function position(button: HTMLElement, touch: boolean) {
      const rect = button.getBoundingClientRect();
      const view = window.visualViewport;
      const left = (view?.offsetLeft ?? 0) + 8;
      const top = (view?.offsetTop ?? 0) + 8;
      const right = left + (view?.width ?? innerWidth) - 16;
      const bottom = top + (view?.height ?? innerHeight) - 16;
      tip.style.left = left + "px";
      tip.style.maxWidth = Math.min(300, right - left) + "px";
      tip.style.maxHeight = Math.max(0, bottom - top) + "px";
      const { width, height } = tip.getBoundingClientRect();
      const gap = touch ? 18 : 8;
      const above = rect.top - height - gap;
      tip.style.left = Math.max(left, Math.min(right - width, rect.left + (rect.width - width) / 2)) + "px";
      tip.style.top = Math.max(top, Math.min(bottom - height, above >= top ? above : rect.bottom + gap)) + "px";
    }

    function schedule(button: HTMLElement, touch: boolean) {
      anchor = button;
      timer = window.setTimeout(() => show(button, touch), touch ? 480 : 350);
    }

    document.addEventListener("pointerover", event => {
      if (event.pointerType !== "mouse" || event.buttons || press) return;
      const button = control(event.target);
      if (!button || anchor === button || button.hasAttribute("data-dock-item")) return;
      hide();
      // A native title on a button with no separate accessible name already handles hover.
      if (!button.title || button.hasAttribute("aria-label")) schedule(button, false);
    }, opts);
    document.addEventListener("pointerout", event => {
      if (event.pointerType === "mouse" && anchor && !press && (!(event.relatedTarget instanceof Node) || !anchor.contains(event.relatedTarget))) hide();
    }, opts);
    document.addEventListener("focusin", event => {
      const button = control(event.target);
      if (button && !press && button.matches(":focus-visible") && !button.hasAttribute("data-dock-item")) {
        hide();
        anchor = button;
        show(button, false);
      }
    }, opts);
    document.addEventListener("focusout", event => { if (event.target === anchor && !press) hide(); }, opts);
    document.addEventListener("pointerdown", event => {
      hide();
      clearTimeout(unblock);
      blocked = null;
      if (!event.isPrimary || event.pointerType === "mouse" || event.button !== 0) return;
      const button = control(event.target);
      if (!button) return;
      press = { id: event.pointerId, x: event.clientX, y: event.clientY };
      schedule(button, true);
    }, opts);
    document.addEventListener("pointermove", event => {
      if (press?.id === event.pointerId && Math.hypot(event.clientX - press.x, event.clientY - press.y) > 10) hide();
    }, opts);
    document.addEventListener("pointercancel", hide, opts);
    document.addEventListener("pointerup", event => {
      if (press?.id !== event.pointerId) return;
      if (!blocked) return hide();
      unblock = window.setTimeout(() => { blocked = null; }, 900);
      press = null;
      timer = window.setTimeout(hide, 1600);
    }, opts);
    document.addEventListener("contextmenu", event => {
      if (press && control(event.target) === anchor) event.preventDefault();
    }, opts);
    // The following real pointerdown or keydown always starts a fresh action.
    window.addEventListener("click", event => {
      if (!blocked || !blocked.contains(event.target as Node)) return;
      blocked = null;
      event.preventDefault();
      event.stopImmediatePropagation();
    }, opts);
    document.addEventListener("keydown", event => {
      blocked = null;
      if (event.key === "Escape" && tip.isConnected) {
        event.preventDefault();
        event.stopPropagation();
      }
      hide();
    }, opts);
    document.addEventListener("scroll", hide, opts);
    document.addEventListener("visibilitychange", hide, opts);
    window.addEventListener("blur", hide, opts);
    window.addEventListener("resize", hide, opts);
    window.visualViewport?.addEventListener("resize", hide, opts);
    return () => { lifetime.abort(); clearTimeout(unblock); hide(); };
  }, []);
  return null;
}

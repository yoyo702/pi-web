"use client";

import { createContext, useContext, useRef, useState, type ReactNode, type TouchEvent } from "react";
import { House, type LucideIcon } from "lucide-react";
import type { Direction } from "@/lib/hub-trail";

/** What the Hub adds to the phone's navigation: its home page, and the chats of all machines to go back and forth between. */
export interface PhoneHome {
  open: boolean;
  content: ReactNode;
  waiting: number;
  setOpen(open: boolean): void;
  /** The chat a swipe would lead to. */
  peek(direction: Direction): string | null;
  step(direction: Direction): void;
}
export const PhoneHomeContext = createContext<PhoneHome | null>(null);

export interface NavItem {
  label: string;
  hint: string;
  icon: LucideIcon;
  pressed: boolean;
  disabled?: boolean;
  /** Says what the dot on it means. */
  dot?: string;
  onPress(): void;
}

/** Left to the system's own gestures at both sides. */
const EDGE = 24;
const SHOW = 18, SWITCH = 56;

/** The buttons at the bottom of a phone. The first one leads to the chat, or in the Hub to its home page. */
export function MobileNav({ workspace, items, hidden, onHome }: { workspace: NavItem; items: NavItem[]; /** Something else has the whole screen. */ hidden: boolean; onHome(): void }) {
  const home = useContext(PhoneHomeContext);
  const start = useRef<{ x: number; y: number } | null>(null), swiped = useRef(false);
  const [swipe, setSwipe] = useState<{ direction: Direction; ready: boolean; title: string | null } | null>(null);
  if (hidden && !home?.open) return null;

  const first: NavItem = home ? {
    label: "Home", hint: "Home · Bots, projects and what waits for you", icon: House, pressed: home.open,
    ...(home.waiting > 0 && { dot: `${home.waiting} waiting for you` }),
    onPress: () => { if (!home.open) onHome(); home.setOpen(!home.open); },
  } : workspace;
  const end = () => { start.current = null; setSwipe(null); };
  const gestures = home && !home.open ? {
    onTouchStart(event: TouchEvent) {
      const { clientX: x, clientY: y } = event.touches[0];
      swiped.current = false;
      start.current = event.touches.length === 1 && x > EDGE && x < innerWidth - EDGE ? { x, y } : null;
    },
    onTouchMove(event: TouchEvent) {
      if (!start.current) return;
      const { clientX, clientY } = event.touches[0], dx = clientX - start.current.x;
      if (event.touches.length > 1 || Math.abs(clientY - start.current.y) > 60) return end();
      if (Math.abs(dx) < SHOW) return setSwipe(null);
      swiped.current = true;
      const direction = dx > 0 ? "older" : "newer", ready = Math.abs(dx) >= SWITCH;
      if (swipe?.direction !== direction || swipe.ready !== ready) setSwipe({ direction, ready, title: home.peek(direction) });
    },
    onTouchEnd() {
      if (swipe?.ready && swipe.title !== null) home.step(swipe.direction);
      end();
    },
    onTouchCancel: end,
    // The finger that swiped does not press the button under it.
    onClickCapture(event: React.MouseEvent) { if (swiped.current) { event.preventDefault(); event.stopPropagation(); swiped.current = false; } },
  } : {};

  return <>
    {home?.open && <div className="phone-home">{home.content}</div>}
    {swipe && <div className="phone-swipe" role="status" data-ready={swipe.ready && swipe.title !== null || undefined}>
      {swipe.direction === "older" && <span aria-hidden="true">‹</span>}<strong>{swipe.title ?? (swipe.direction === "older" ? "No earlier chat" : "This is the latest chat")}</strong>{swipe.direction === "newer" && <span aria-hidden="true">›</span>}
    </div>}
    <nav className="mobile-main-nav" aria-label="Mobile navigation" {...gestures}>
      {[first, ...items].map(({ label, hint, icon: Icon, pressed, disabled, dot, onPress }, index) =>
        <button key={label} type="button" aria-label={label} title={label} data-hint={hint} disabled={disabled} aria-pressed={index && home?.open ? false : pressed}
          onClick={() => { if (index) home?.setOpen(false); onPress(); }}>
          <Icon size={20} aria-hidden="true" />
          {dot && <i className="mobile-nav-dot" role="img" aria-label={dot} />}
        </button>)}
    </nav>
  </>;
}

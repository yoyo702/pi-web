"use client";
import { useEffect, useRef, useState } from "react";

type Recognition = {
  lang: string;
  start(): void;
  stop(): void;
  abort(): void;
  onstart: () => void;
  onresult: (event: { resultIndex?: number; results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void;
  onerror: (event: { error?: string }) => void;
  onend: () => void;
};
type SpeechWindow = { SpeechRecognition?: new () => Recognition; webkitSpeechRecognition?: new () => Recognition };
function explain(code?: string) {
  switch (code) {
    case "NotAllowedError":
    case "SecurityError":
    case "not-allowed":
      return "Dictation blocked. Allow microphone access for this site and browser in system settings, then retry.";
    case "service-not-allowed":
      return "The browser blocked its speech service. Check speech recognition settings or use keyboard dictation.";
    case "audio-capture":
    case "NotFoundError":
      return "Cannot capture audio. Check the selected microphone and its connection.";
    case "network":
      return "Cannot reach the browser’s speech service. Check your connection or use keyboard dictation.";
    case "language-not-supported":
      return "This dictation language is unavailable. Try another language.";
    case "no-speech":
      return "No speech detected. Start again and speak after Listening appears.";
    case "aborted":
      return "Dictation interrupted. Start again to retry.";
    default:
      return "Dictation failed. Try again or use keyboard dictation.";
  }
}

export function useSpeechRecognition(onStart: () => void, onResult: (transcript: string) => void) {
  const browser = window as SpeechWindow;
  const Engine = browser.SpeechRecognition ?? browser.webkitSpeechRecognition;
  const ref = useRef<Recognition | null>(null);
  const [lang, choose] = useState("zh-CN");
  const [phase, change] = useState<"idle" | "starting" | "listening" | "stopping">("idle");
  const [error, fail] = useState("");
  const active = phase !== "idle";
  const unavailable = !window.isSecureContext
    ? "Open this site over HTTPS for microphone access."
    : !Engine
      ? "This browser does not offer speech recognition."
      : "";
  useEffect(
    () => () => {
      const current = ref.current;
      ref.current = null;
      current?.abort();
    },
    [],
  );
  useEffect(() => {
    if (phase !== "starting" && phase !== "stopping") return;
    const timer = setTimeout(() => {
      const current = ref.current;
      if (!current) return;
      ref.current = null;
      change("idle");
      fail("Speech service timed out. Retry or use keyboard dictation.");
      current.abort();
    }, 15000);
    return () => clearTimeout(timer);
  }, [phase]);

  function toggle() {
    if (!Engine || unavailable) return;
    try {
      if (ref.current) {
        change("stopping");
        ref.current.stop();
        return;
      }
      onStart();
      const reader = (ref.current = new Engine());
      reader.lang = lang;
      let captured = false;
      reader.onstart = () => {
        if (ref.current === reader) change((p) => (p === "starting" ? "listening" : p));
      };
      reader.onresult = (e) => {
        if (ref.current !== reader) return;
        const transcript = Array.from(e.results, (r) => r[0]?.transcript)
          .slice(e.resultIndex ?? 0)
          .join(" ")
          .trim();
        if (!transcript) return;
        captured = true;
        onResult(transcript);
      };
      reader.onerror = (event) => {
        if (ref.current !== reader) return;
        ref.current = null;
        change("idle");
        fail(explain(event.error));
      };
      reader.onend = () => {
        if (ref.current !== reader) return;
        ref.current = null;
        change("idle");
        if (!captured) fail(explain("no-speech"));
      };
      fail("");
      change("starting");
      reader.start();
    } catch (cause) {
      ref.current = null;
      change("idle");
      fail(explain(cause instanceof Error ? cause.name : undefined));
    }
  }

  function abort() {
    const current = ref.current;
    ref.current = null;
    change("idle");
    current?.abort();
    fail("");
  }
  return { active, lang, choose, phase, toggle, abort, unavailable, error };
}

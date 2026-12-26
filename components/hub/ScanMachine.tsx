"use client";

import { useRef, useState } from "react";

/** Native camera capture also works in browsers without BarcodeDetector. No image upload. */
export function ScanMachine({ onLink, disabled }: { onLink: (link: string) => void; disabled: boolean }) {
  const input = useRef<HTMLInputElement>(null);
  const [message, setMessage] = useState("");
  const [reading, setReading] = useState(false);
  const read = async (file: File) => {
    setReading(true);
    setMessage("");
    try {
      const { default: decode } = await import("jsqr");
      const image = await createImageBitmap(file);
      const canvas = document.createElement("canvas");
      const scale = Math.min(1, 1600 / Math.max(image.width, image.height));
      canvas.width = Math.round(image.width * scale);
      canvas.height = Math.round(image.height * scale);
      const ctx = canvas.getContext("2d")!;
      try { ctx.drawImage(image, 0, 0, canvas.width, canvas.height); } finally { image.close(); }
      const result = decode(ctx.getImageData(0, 0, canvas.width, canvas.height).data, canvas.width, canvas.height);
      const link = new URL(result?.data || "");
      if (!/^https?:$/.test(link.protocol) || link.username || link.password || link.search || link.pathname !== "/hub-link" || !/^#token=pair_[\w-]{32}$/.test(link.hash)) throw new Error();
      onLink(link.href);
      setMessage("Check the machine address before connecting.");
    } catch { setMessage("Could not read a machine pairing code. Try a clearer photo or paste the pairing link."); }
    finally { setReading(false); }
  };
  return <>
    <input hidden type="file" ref={input} accept="image/*" capture="environment" aria-label="Machine QR image"
      onChange={event => { const file = event.target.files?.[0]; event.target.value = ""; if (file) void read(file); }} />
    <button type="button" className="hub-scan" disabled={disabled || reading} onClick={() => input.current?.click()}>{reading ? "Reading…" : "Scan QR code"}</button>
    {message && <p role="status">{message}</p>}
  </>;
}

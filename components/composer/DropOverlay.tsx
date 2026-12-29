import { ImagePlus } from "lucide-react";

/** Over a chat while files are dragged above it. */
export function DropOverlay({ disabled }: { disabled?: string }) {
  return <div className="drop-overlay" data-disabled={disabled ? "" : undefined}><span><ImagePlus size={20} aria-hidden="true" />{disabled ?? "Drop images or text files to add them"}</span></div>;
}

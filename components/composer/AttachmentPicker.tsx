import { useWorkspaceScope } from "@/hooks/useWorkspaceScope";
import { useRef, useState } from "react";
import { Camera, FilePlus2, ImagePlus } from "lucide-react";
import { buildAtMentionText } from "@/lib/file-fuzzy";
import { encodeFilePathForApi } from "@/lib/file-paths";

export function useAttachmentPicker({ cwd, onImages, imagesDisabled, onInsert, close, confirmUpload, setError }: {
  cwd?: string | null; onImages: (files: File[]) => Promise<void>; imagesDisabled?: boolean;
  onInsert: (text: string) => void; close: () => void; confirmUpload: () => void; setError: (error: string) => void;
}) {
  const scope = useWorkspaceScope();
  const { fetch } = scope;

  const picker = useRef<HTMLInputElement>(null);
  const [pending, setPending] = useState(false);
  const [uploads, setUploads] = useState<File[]>([]);
  function pick(kind: "camera" | "photo" | "file") {
    const input = picker.current!;
    input.accept = kind === "file" ? "" : "image/*";
    input.multiple = kind !== "camera";
    if (kind === "camera") input.setAttribute("capture", "environment");
    else input.removeAttribute("capture");
    input.click();
  }

  async function attach(files: File[]) {
    if (!files.length) return;
    setPending(true); setError("");
    try {
      const images = files.filter(file => file.type.startsWith("image/"));
      const others = files.filter(file => !file.type.startsWith("image/"));
      if (images.length && imagesDisabled) throw new Error("Wait for the current turn to finish before attaching images.");
      const blocks: string[] = [];
      const binary: File[] = [];
      let remaining = 1024 * 1024;
      for (const file of others) {
        if (file.size > remaining || file.type === "application/pdf") { binary.push(file); continue; }
        try {
          const text = new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer());
          if (text.includes("\0")) { binary.push(file); continue; }
          remaining -= file.size;
          blocks.push(`<file name=${JSON.stringify(file.name)}>\n${text}\n</file>`);
        } catch { binary.push(file); }
      }
      if (!picker.current) return;
      if (images.length) await onImages(images);
      if (!picker.current) return;
      if (blocks.length) onInsert(blocks.join("\n\n"));
      if (binary.length) { setUploads(binary); confirmUpload(); }
      else close();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not read the selected files.");
    } finally { setPending(false); }
  }

  async function upload() {
    if (!cwd || pending) return;
    setPending(true); setError("");
    try {
      const body = new FormData();
      uploads.forEach(file => body.append("files", file, file.name));
      const response = await fetch(`/api/files/${encodeFilePathForApi(cwd)}?type=upload&conflict=error`, { method: "POST", body });
      const result = await response.json();
      if (!picker.current) return;
      if (!response.ok || !Array.isArray(result.uploaded)) throw new Error(result.error || "Upload failed.");
      const names: string[] = result.uploaded;
      if (names.length) onInsert(names.map(name => buildAtMentionText(name, false)).join(""));
      const failed = uploads.filter(file => !names.includes(file.name));
      if (!failed.length) close();
      else { setUploads(failed); setError("Some files were not uploaded. Check for name conflicts."); }
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Upload failed."); }
    finally { setPending(false); }
  }

  return {
    pending, reset: () => setUploads([]),
    input: (
      <input hidden type="file" accept="image/*" multiple ref={picker} onChange={event => {
        const files = Array.from(event.target.files ?? []);
        event.target.value = "";
        void attach(files);
      }} />
    ),
    media: (
      <div className="composer-actions-media">
        <button type="button" disabled={pending || imagesDisabled} onClick={() => pick("camera")}><Camera />Take photo</button>
        <button type="button" disabled={pending || imagesDisabled} onClick={() => pick("photo")}><ImagePlus />Photos</button>
        <button type="button" disabled={pending} onClick={() => pick("file")}><FilePlus2 />Choose files</button>
      </div>
    ),
    confirmation: (<>
      <p>Binary or large files need a project copy. Upload to <b>{cwd}</b> and insert references? Existing files will be kept.</p>
      <div className="composer-actions-results">{uploads.map((file, index) => <p key={index}>{file.name}</p>)}</div>
      <button type="button" className="composer-actions-primary" disabled={pending || !cwd} onClick={upload}>Upload and reference</button>
    </>),
  };
}

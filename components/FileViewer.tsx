"use client";

import { FileDraftChanges } from "@/components/FileDraftChanges";
import { captureOutput,firstConflict } from "@/lib/workbench-files";
import { editDraft, newDraft, type DraftAction } from "@/lib/file-draft";
import { useWorkspaceScope } from "@/hooks/useWorkspaceScope";
import { workspaceService } from "@/lib/workspace-scope";
import { useEffectEvent, useEffect, useState, useRef, useCallback, useMemo, type MouseEvent } from "react";
import {
  PrismAsyncLight as SyntaxHighlighter,
  createElement as renderSyntaxNode,
  type SyntaxHighlighterProps,
} from "react-syntax-highlighter";
import vs from "react-syntax-highlighter/dist/esm/styles/prism/vs";
import vscDarkPlus from "react-syntax-highlighter/dist/esm/styles/prism/vsc-dark-plus";
import { prismLanguage } from "@/lib/code-language";
import ReactMarkdown from "react-markdown";
import { useTheme } from "@/hooks/useTheme";
import {
  DOCX_PREVIEW_MAX_BYTES,
  getFileExt,
  isAudioPath,
  isDocumentPreviewPath,
  isImagePath,
} from "@/lib/file-types";
import { encodeFilePathForApi, getFileDirectory, getFileName, getRelativeFilePath } from "@/lib/file-paths";
import { resolveLocalFileHref } from "@/lib/file-links";
import { markdownRemarkPlugins, normalizeDisplayMath } from "@/lib/markdown";
import { useMarkdownRehypePlugins } from "@/hooks/useMarkdownRehypePlugins";
import { CodeBlock, MermaidBlock } from "./MermaidBlock";
import { DiffView, FILE_CODE_STYLE, FILE_LINE_NUMBER_STYLE } from "./DiffView";
import { Star } from "lucide-react";
import { isFavoriteFile, useFavoriteFiles } from "@/hooks/useFavoriteFiles";
import { FAVORITE_COLOR } from "./FavoriteButton";
import type { GitFileDiffResponse } from "@/lib/git-types";
import { confirmAction } from "@/lib/confirm-action";

interface Props {
  filePath: string;
  cwd?: string;
  sourceSessionId?: string | null;
  onOpenFile?: (filePath: string) => void;
  onMentionLines?: (relativePath: string, startLine: number, endLine: number) => void;
  gitRefreshKey?: number;
  onDirtyChange?: (filePath: string, dirty: boolean) => void;
  /** Stars or unstars the file; without it the viewer shows no star. */
  onToggleFavorite?: () => void;
}

// Textareas normalize CRLF/CR line endings to LF as soon as the DOM's .value
// getter is read, so draft content is always LF-only. Comparisons against the
// last-loaded (possibly CRLF) file content must normalize the same way, or
// every CRLF file would look permanently dirty.
function normalizeLineEndings(text: string): string {
  return text.replace(/\r\n/g, "\n");
}

/** The line ending to write back on save: CRLF if the file uses it anywhere. */
function detectLineEnding(text: string): "\r\n" | "\n" {
  return text.includes("\r\n") ? "\r\n" : "\n";
}

interface FileData {
  content: string;
  language: string;
  size: number;
  mtimeMs: number;
  binary?: boolean;
  truncated?: boolean;
  /** False when the server won't accept a save (not UTF-8, truncated, outside the workspace). */
  editable?: boolean;
  notEditableReason?: string;
}

type DisplayMode = "source" | "preview" | "diff";

const DISPLAY_MODE_LABELS: Record<DisplayMode, string> = {
  source: "Source",
  preview: "Preview",
  diff: "Diff",
};

type SourceCodeRendererProps = Parameters<NonNullable<SyntaxHighlighterProps["renderer"]>>[0] & {
  wrapLines: boolean;
};

interface SelectedLineRange {
  startLine: number;
  endLine: number;
}

function MentionIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="4" />
      <path d="M16 8v5a3 3 0 0 0 6 0v-1a10 10 0 1 0-4 8" />
    </svg>
  );
}

function closestSourceLine(node: Node): HTMLElement | null {
  const element = node.nodeType === Node.ELEMENT_NODE
    ? node as Element
    : node.parentElement;
  return element?.closest<HTMLElement>(".file-source-line[data-line-number]") ?? null;
}

function getSelectedSourceLineRange(root: HTMLElement, selection: Selection | null): SelectedLineRange | null {
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return null;

  const range = selection.getRangeAt(0);
  if (!root.contains(range.startContainer) || !root.contains(range.endContainer)) return null;

  let startElement = closestSourceLine(range.startContainer);
  let endElement = closestSourceLine(range.endContainer);
  if (!startElement || !endElement || !root.contains(startElement) || !root.contains(endElement)) return null;

  let startLine = Number(startElement.dataset.lineNumber);
  let endLine = Number(endElement.dataset.lineNumber);
  if (!Number.isInteger(startLine) || !Number.isInteger(endLine)) return null;

  if (startLine < endLine) {
    // Browser ranges can start at the end of the preceding line or end at the
    // start of the following line. Exclude either boundary line when none of
    // its source text is actually selected.
    const startContent = startElement.querySelector<HTMLElement>(".file-source-line-content");
    if (startContent?.contains(range.startContainer)) {
      const selectedSuffix = document.createRange();
      selectedSuffix.selectNodeContents(startContent);
      selectedSuffix.setStart(range.startContainer, range.startOffset);
      if (selectedSuffix.toString().length === 0) {
        const nextLine = startElement.nextElementSibling;
        if (nextLine instanceof HTMLElement && nextLine.matches(".file-source-line[data-line-number]")) {
          startElement = nextLine;
          startLine = Number(startElement.dataset.lineNumber);
        }
      }
    }

    const endContent = endElement.querySelector<HTMLElement>(".file-source-line-content");
    if (endContent?.contains(range.endContainer)) {
      const selectedPrefix = document.createRange();
      selectedPrefix.selectNodeContents(endContent);
      selectedPrefix.setEnd(range.endContainer, range.endOffset);
      if (selectedPrefix.toString().length === 0) {
        const previousLine = endElement.previousElementSibling;
        if (previousLine instanceof HTMLElement && previousLine.matches(".file-source-line[data-line-number]")) {
          endElement = previousLine;
          endLine = Number(endElement.dataset.lineNumber);
        }
      }
    }
  }

  if (startLine > endLine) return null;
  return { startLine, endLine };
}

function SourceCodeRenderer({ rows, stylesheet, useInlineStyles, wrapLines }: SourceCodeRendererProps) {
  return rows.map((row, lineIndex) => {
    const children = row.children ?? [];
    const firstChildClasses = children[0]?.properties?.className;
    const hasLineNumber = Array.isArray(firstChildClasses)
      && firstChildClasses.includes("react-syntax-highlighter-line-number");
    const lineNumberNode = hasLineNumber ? children[0] : null;
    const contentNodes = hasLineNumber ? children.slice(1) : children;

    return (
      <span
        className="file-source-line"
        data-line-number={lineIndex + 1}
        key={`source-line-${lineIndex}`}
        style={{ display: "flex", minWidth: "100%" }}
      >
        {lineNumberNode && renderSyntaxNode({
          node: lineNumberNode,
          stylesheet,
          useInlineStyles,
          key: `source-line-number-${lineIndex}`,
        })}
        <span
          className="file-source-line-content"
          style={{
            flex: "1 1 auto",
            minWidth: 0,
            overflowWrap: wrapLines ? "anywhere" : "normal",
            whiteSpace: wrapLines ? "pre-wrap" : "pre",
          }}
        >
          {contentNodes.map((node, tokenIndex) => renderSyntaxNode({
            node,
            stylesheet,
            useInlineStyles,
            key: `source-token-${lineIndex}-${tokenIndex}`,
          }))}
        </span>
      </span>
    );
  });
}

function FavoriteFileButton({ filePath, onToggle }: { filePath: string; onToggle?: () => void }) {
  const starred = isFavoriteFile(useFavoriteFiles(), filePath);
  if (!onToggle) return null;
  return (
    <button
      type="button"
      onClick={onToggle}
      aria-pressed={starred}
      title={starred ? "Remove from favorites" : "Add to favorites"}
      aria-label={starred ? "Remove file from favorites" : "Add file to favorites"}
      className="file-viewer-icon-button"
      style={starred ? { color: FAVORITE_COLOR } : undefined}
    >
      <Star size={14} aria-hidden="true" fill={starred ? "currentColor" : "none"} />
    </button>
  );
}

function DownloadLink({ filePath, sourceSessionId }: { filePath: string; sourceSessionId?: string | null }) {
  const scope = useWorkspaceScope();
  const { getFileApiUrl } = fileViewerFor(scope);

  return (
    <a
      href={getFileApiUrl(filePath, "download", sourceSessionId)}
      download={getFileName(filePath)}
      title="Download file"
      aria-label="Download file"
      className="file-viewer-icon-button"
    >
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
        <polyline points="7 10 12 15 17 10" />
        <line x1="12" y1="15" x2="12" y2="3" />
      </svg>
    </a>
  );
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function ImageViewer({ filePath, cwd, sourceSessionId, onToggleFavorite }: Props) {
  const scope = useWorkspaceScope();
  const { getFileApiUrl } = fileViewerFor(scope);

  const [watching, setWatching] = useState(false);
  const [bust, setBust] = useState(0);
  const [size, setSize] = useState<number | null>(null);
  const [naturalSize, setNaturalSize] = useState<{ w: number; h: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const esRef = useRef<EventSource | null>(null);

  const ext = getFileName(filePath).toLowerCase().split(".").pop() ?? "";

  useEffect(() => {
    setBust(0);
    setSize(null);
    setNaturalSize(null);
    setError(null);
    setWatching(false);

    if (esRef.current) {
      esRef.current.close();
      esRef.current = null;
    }

    const es = new EventSource(getFileApiUrl(filePath, "watch", sourceSessionId));
    esRef.current = es;

    es.addEventListener("connected", () => setWatching(true));
    es.addEventListener("change", (e) => {
      try {
        const d = JSON.parse((e as MessageEvent).data) as { size?: number };
        if (typeof d.size === "number") setSize(d.size);
      } catch { /* ignore */ }
      setBust((b) => b + 1);
    });
    es.addEventListener("error", () => setWatching(false));
    es.onerror = () => setWatching(false);

    return () => {
      es.close();
      esRef.current = null;
    };
  }, [filePath, getFileApiUrl, sourceSessionId]);

  const src = getFileApiUrl(filePath, "read", sourceSessionId, bust ? { v: bust } : undefined);

  const formatSizeStr = size != null ? formatSize(size) : null;

  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100%", overflow: "hidden" }}>
      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: 12,
          padding: "4px 16px",
          borderBottom: "1px solid var(--border)",
          fontSize: 11,
          color: "var(--text-dim)",
          background: "var(--bg)",
          flexShrink: 0,
        }}
      >
        <span style={{ fontFamily: "var(--font-mono)" }} title={filePath}>
          {getRelativeFilePath(filePath, cwd)}
        </span>
        <span style={{ marginLeft: "auto" }}>{ext || "image"}</span>
        {naturalSize && <span>{naturalSize.w} × {naturalSize.h}</span>}
        {formatSizeStr && <span>{formatSizeStr}</span>}
        <span
          title={watching ? "Live sync active" : "Not watching"}
          style={{ display: "flex", alignItems: "center", gap: 4, color: watching ? "#4ade80" : "var(--text-dim)" }}
        >
          <span
            style={{
              width: 7,
              height: 7,
              borderRadius: "50%",
              background: watching ? "#4ade80" : "var(--border)",
              display: "inline-block",
              boxShadow: watching ? "0 0 4px #4ade80" : "none",
            }}
          />
          {watching ? "live" : "static"}
        </span>
        <FavoriteFileButton filePath={filePath} onToggle={onToggleFavorite} />
        <DownloadLink filePath={filePath} sourceSessionId={sourceSessionId} />
      </div>
      <div
        style={{
          flex: 1,
          overflow: "auto",
          background: "var(--bg-panel)",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          padding: 16,
          backgroundImage:
            "linear-gradient(45deg, var(--bg) 25%, transparent 25%), linear-gradient(-45deg, var(--bg) 25%, transparent 25%), linear-gradient(45deg, transparent 75%, var(--bg) 75%), linear-gradient(-45deg, transparent 75%, var(--bg) 75%)",
          backgroundSize: "16px 16px",
          backgroundPosition: "0 0, 0 8px, 8px -8px, -8px 0px",
        }}
      >
        {error ? (
          <div style={{ color: "#f87171", fontSize: 13 }}>{error}</div>
        ) : (
          // eslint-disable-next-line @next/next/no-img-element
          <img
            src={src}
            alt={filePath}
            onLoad={(e) => {
              const img = e.currentTarget;
              setNaturalSize({ w: img.naturalWidth, h: img.naturalHeight });
            }}
            onError={() => setError("Failed to load image")}
            style={{
              maxWidth: "100%",
              maxHeight: "100%",
              objectFit: "contain",
              boxShadow: "0 2px 8px rgba(0,0,0,0.15)",
            }}
          />
        )}
      </div>
    </div>
  );
}

function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds)) return "";
  const totalSeconds = Math.round(seconds);
  const mins = Math.floor(totalSeconds / 60);
  const secs = totalSeconds % 60;
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

function AudioViewer({ filePath, cwd, sourceSessionId, onToggleFavorite }: Props) {
  const scope = useWorkspaceScope();
  const { getFileApiUrl } = fileViewerFor(scope);

  const [watching, setWatching] = useState(false);
  const [bust, setBust] = useState(0);
  const [size, setSize] = useState<number | null>(null);
  const [duration, setDuration] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const esRef = useRef<EventSource | null>(null);

  const ext = getFileName(filePath).toLowerCase().split(".").pop() ?? "";

  useEffect(() => {
    setBust(0);
    setSize(null);
    setDuration(null);
    setError(null);
    setWatching(false);

    if (esRef.current) {
      esRef.current.close();
      esRef.current = null;
    }

    const es = new EventSource(getFileApiUrl(filePath, "watch", sourceSessionId));
    esRef.current = es;

    es.addEventListener("connected", () => setWatching(true));
    es.addEventListener("change", (e) => {
      try {
        const d = JSON.parse((e as MessageEvent).data) as { size?: number };
        if (typeof d.size === "number") setSize(d.size);
      } catch { /* ignore */ }
      setDuration(null);
      setError(null);
      setBust((b) => b + 1);
    });
    es.addEventListener("error", () => setWatching(false));
    es.onerror = () => setWatching(false);

    return () => {
      es.close();
      esRef.current = null;
    };
  }, [filePath, getFileApiUrl, sourceSessionId]);

  const src = getFileApiUrl(filePath, "read", sourceSessionId, bust ? { v: bust } : undefined);

  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100%", overflow: "hidden" }}>
      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: 12,
          padding: "4px 16px",
          borderBottom: "1px solid var(--border)",
          fontSize: 11,
          color: "var(--text-dim)",
          background: "var(--bg)",
          flexShrink: 0,
        }}
      >
        <span style={{ fontFamily: "var(--font-mono)" }} title={filePath}>
          {getRelativeFilePath(filePath, cwd)}
        </span>
        <span style={{ marginLeft: "auto" }}>{ext || "audio"}</span>
        {duration != null && <span>{formatDuration(duration)}</span>}
        {size != null && <span>{formatSize(size)}</span>}
        <span
          title={watching ? "Live sync active" : "Not watching"}
          style={{ display: "flex", alignItems: "center", gap: 4, color: watching ? "#4ade80" : "var(--text-dim)" }}
        >
          <span
            style={{
              width: 7,
              height: 7,
              borderRadius: "50%",
              background: watching ? "#4ade80" : "var(--border)",
              display: "inline-block",
              boxShadow: watching ? "0 0 4px #4ade80" : "none",
            }}
          />
          {watching ? "live" : "static"}
        </span>
        <FavoriteFileButton filePath={filePath} onToggle={onToggleFavorite} />
        <DownloadLink filePath={filePath} sourceSessionId={sourceSessionId} />
      </div>
      <div
        style={{
          flex: 1,
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          padding: 24,
          background: "var(--bg-panel)",
        }}
      >
        <div style={{ width: "min(680px, 100%)" }}>
          {error && (
            <div style={{ color: "#f87171", fontSize: 13, marginBottom: 12, textAlign: "center" }}>
              {error}
            </div>
          )}
          <audio
            key={src}
            controls
            preload="metadata"
            src={src}
            onLoadedMetadata={(e) => setDuration(e.currentTarget.duration)}
            onError={() => setError("Failed to load audio")}
            style={{ width: "100%" }}
          />
        </div>
      </div>
    </div>
  );
}

function DocumentViewer({ filePath, cwd, sourceSessionId, onToggleFavorite }: Props) {
  const scope = useWorkspaceScope();
  const { getFileApiUrl } = fileViewerFor(scope);
  const { fetch } = scope;

  const [watching, setWatching] = useState(false);
  const [bust, setBust] = useState(0);
  const [size, setSize] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const esRef = useRef<EventSource | null>(null);

  const ext = getFileExt(filePath);
  const isPdf = ext === "pdf";
  const previewUrl = isPdf
    ? getFileApiUrl(filePath, "read", sourceSessionId, bust ? { v: bust } : undefined)
    : getFileApiUrl(filePath, "preview", sourceSessionId, bust ? { v: bust } : undefined);

  useEffect(() => {
    setBust(0);
    setSize(null);
    setError(null);
    setWatching(false);

    if (esRef.current) {
      esRef.current.close();
      esRef.current = null;
    }

    fetch(getFileApiUrl(filePath, "meta", sourceSessionId))
      .then((r) => r.json())
      .then((d: { size?: number; error?: string }) => {
        if (d.error) setError(d.error);
        if (typeof d.size === "number") {
          setSize(d.size);
          if (!isPdf && d.size > DOCX_PREVIEW_MAX_BYTES) {
            setError("DOCX too large for preview (>10MB)");
          }
        }
      })
      .catch((e) => setError(String(e)));

    const es = new EventSource(getFileApiUrl(filePath, "watch", sourceSessionId));
    esRef.current = es;

    es.addEventListener("connected", () => setWatching(true));
    es.addEventListener("change", (e) => {
      try {
        const d = JSON.parse((e as MessageEvent).data) as { size?: number };
        if (typeof d.size === "number") {
          setSize(d.size);
          if (!isPdf && d.size > DOCX_PREVIEW_MAX_BYTES) {
            setError("DOCX too large for preview (>10MB)");
            return;
          }
        }
      } catch { /* ignore */ }
      setError(null);
      setBust((b) => b + 1);
    });
    es.addEventListener("error", () => setWatching(false));
    es.onerror = () => setWatching(false);

    return () => {
      es.close();
      esRef.current = null;
    };
  }, [fetch, filePath, getFileApiUrl, isPdf, sourceSessionId]);

  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100%", overflow: "hidden" }}>
      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: 12,
          padding: "4px 16px",
          borderBottom: "1px solid var(--border)",
          fontSize: 11,
          color: "var(--text-dim)",
          background: "var(--bg)",
          flexShrink: 0,
        }}
      >
        <span style={{ fontFamily: "var(--font-mono)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={filePath}>
          {getRelativeFilePath(filePath, cwd)}
        </span>
        <span style={{ marginLeft: "auto" }}>{ext === "docx" ? "docx preview" : "pdf"}</span>
        {size != null && <span>{formatSize(size)}</span>}
        <FavoriteFileButton filePath={filePath} onToggle={onToggleFavorite} />
        <DownloadLink filePath={filePath} sourceSessionId={sourceSessionId} />
        <span
          title={watching ? "Live sync active" : "Not watching"}
          style={{ display: "flex", alignItems: "center", gap: 4, color: watching ? "#4ade80" : "var(--text-dim)", flexShrink: 0 }}
        >
          <span
            style={{
              width: 7,
              height: 7,
              borderRadius: "50%",
              background: watching ? "#4ade80" : "var(--border)",
              display: "inline-block",
              boxShadow: watching ? "0 0 4px #4ade80" : "none",
            }}
          />
          {watching ? "live" : "static"}
        </span>
      </div>
      <div style={{ flex: 1, minHeight: 0, background: "var(--bg-panel)" }}>
        {error ? (
          <div style={{ height: "100%", display: "flex", alignItems: "center", justifyContent: "center", padding: 24, color: "#f87171", fontSize: 13, textAlign: "center" }}>
            {error}
          </div>
        ) : (
          <iframe
            key={previewUrl}
            src={previewUrl}
            sandbox={isPdf ? undefined : ""}
            title={`Preview ${getFileName(filePath)}`}
            style={{ width: "100%", height: "100%", border: "none", background: isPdf ? "var(--bg)" : "#eef1f5" }}
          />
        )}
      </div>
    </div>
  );
}

export function FileViewer({ filePath, cwd, sourceSessionId, onOpenFile, onMentionLines, gitRefreshKey, onDirtyChange, onToggleFavorite }: Props) {
  if (isImagePath(filePath)) {
    return <ImageViewer filePath={filePath} cwd={cwd} sourceSessionId={sourceSessionId} onToggleFavorite={onToggleFavorite} />;
  }
  if (isAudioPath(filePath)) {
    return <AudioViewer filePath={filePath} cwd={cwd} sourceSessionId={sourceSessionId} onToggleFavorite={onToggleFavorite} />;
  }
  if (isDocumentPreviewPath(filePath)) {
    return <DocumentViewer filePath={filePath} cwd={cwd} sourceSessionId={sourceSessionId} onToggleFavorite={onToggleFavorite} />;
  }
  return <TextFileViewer key={filePath} filePath={filePath} cwd={cwd} sourceSessionId={sourceSessionId} onOpenFile={onOpenFile} onMentionLines={onMentionLines} gitRefreshKey={gitRefreshKey} onDirtyChange={onDirtyChange} onToggleFavorite={onToggleFavorite} />;
}

function TextFileViewer({ filePath, cwd, sourceSessionId, onOpenFile, onMentionLines, gitRefreshKey, onDirtyChange, onToggleFavorite }: Props) {
  const scope = useWorkspaceScope();
  const { fetch } = scope;
  const { getFileApiUrl } = fileViewerFor(scope);

  const { isDark } = useTheme();
  const [data, setData] = useState<FileData | null>(null);
  const [gitDiff, setGitDiff] = useState<GitFileDiffResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [oversized, setOversized] = useState<{ size: number } | null>(null);
  const [truncating, setTruncating] = useState(false);
  const [displayMode, setDisplayMode] = useState<DisplayMode>("source");
  const [wrapLines, setWrapLines] = useState(false);
  const [watching, setWatching] = useState(false);
  const esRef = useRef<EventSource | null>(null);
  const gitDiffRequestRef = useRef(0);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const [selectedLineRange, setSelectedLineRange] = useState<SelectedLineRange | null>(null);
  const [editBase, setEditBase] = useState<FileData | null>(null);
  const editing = editBase !== null;
  const [snapshotError,setSnapshotError]=useState<string>();
  const [follow,setFollow]=useState(false);
  useEffect(()=>{setFollow(false);},[filePath,editing,displayMode]);
  useEffect(()=>{
    if(!follow || editing) return;
    const frame=requestAnimationFrame(()=>{
      const el=contentRef.current;
      if(el)el.scrollTop=el.scrollHeight;
    });
    return ()=>cancelAnimationFrame(frame);
  },[follow,editing,data]);
  const readGeneration = useRef(0);
  const pendingRead = useRef(false);
  const [draft, setDraft] = useState(() => newDraft(""));
  const draftContent = draft.text;
  const original = useMemo(() => normalizeLineEndings(editBase?.content ?? ""), [editBase]);
  const conflict=useMemo(()=>editing?firstConflict(draftContent):undefined,[editing,draftContent]);
  const dirty = editing && data !== null && draftContent !== original;
  const [reviewing, setReviewing] = useState(false);
  const editor = useRef<HTMLTextAreaElement>(null);
  const [savedEdit, setSavedEdit] = useState<{ path: string; before: string; after: string }>();
  const resetDraft = useCallback((text: string) => {
    setDraft(newDraft(text));
    setReviewing(false);
  }, []);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [externalChangeWhileEditing, setExternalChangeWhileEditing] = useState(false);
  const editingRef = useRef(false);
  editingRef.current = editing;
  // Read through a ref so a chat link that only changes the tab's
  // sourceSessionId doesn't recreate fetchContent and reset the viewer
  // (which would throw away an unsaved draft).
  const sourceSessionIdRef = useRef(sourceSessionId);
  sourceSessionIdRef.current = sourceSessionId;

  const fetchContent = useCallback((filePath: string, options: { truncate?: boolean; reload?: boolean } = {}) => {
    const generation = ++readGeneration.current;
    pendingRead.current = true;
    return fetch(getFileApiUrl(filePath, "read", sourceSessionIdRef.current, options.truncate ? { truncate: 1 } : {}))
      .then(async (r) => {
        const raw = await r.json() as Partial<FileData> & { error?: string; canTruncate?: boolean; size?: number };
        if (generation !== readGeneration.current) return null;
        if (options.reload && (!r.ok || raw.binary || raw.truncated || raw.editable === false)) {
          setSaveError("File changed on disk. Reload failed. " + (raw.error ?? raw.notEditableReason ?? ""));
          return null;
        }
        if (!r.ok) {
          setError(raw.error ?? `Failed to load file (${r.status})`);
          setOversized(raw.canTruncate ? { size: raw.size ?? 0 } : null);
          return null;
        }
        const next: FileData = {
          content: raw.content ?? "",
          language: raw.language ?? "text",
          size: raw.size ?? 0,
          mtimeMs: raw.mtimeMs ?? 0,
          binary: raw.binary,
          truncated: raw.truncated,
          editable: raw.editable,
          notEditableReason: raw.notEditableReason,
        };
        setError(null);
        setOversized(null);
        setSnapshotError(!raw.binary&&!raw.truncated&&typeof raw.content==="string"?captureOutput(scope.workspaceStorage,cwd,filePath,raw.content):undefined);
        setData(next);
        return next;
      })
      .catch((e) => {
        if (generation !== readGeneration.current) return null;
        if (options.reload) {
          setSaveError("File changed on disk. Reload failed. " + String(e));
          return null;
        }
        setError(String(e));
        setOversized(null);
        return null;
      }).finally(() => {
        if (generation === readGeneration.current) pendingRead.current = false;
      });
  }, [fetch, getFileApiUrl,scope,cwd]);

  const fetchGitDiff = useCallback(async (targetPath: string) => {
    const requestId = ++gitDiffRequestRef.current;
    if (!cwd) {
      setGitDiff(null);
      return;
    }

    try {
      const params = new URLSearchParams({ cwd, path: targetPath });
      const response = await fetch(`/api/git/diff?${params.toString()}`);
      const next = await response.json() as GitFileDiffResponse & { error?: string };
      if (requestId !== gitDiffRequestRef.current) return;
      setGitDiff(response.ok && next.supported && typeof next.patch === "string" ? next : null);
    } catch {
      if (requestId === gitDiffRequestRef.current) setGitDiff(null);
    }
  }, [cwd, fetch]);

  const startEditing = useCallback((restore?: string) => {
    if (!data || data.binary || data.truncated || data.editable === false) return;
    // Preview and Diff don't show the editor; editing always happens in Source.
    setDisplayMode("source");
    // A disk refresh already in flight must never replace the edit snapshot.
    readGeneration.current++;
    editingRef.current = true;
    const initial = newDraft(normalizeLineEndings(data.content));
    setDraft(restore === undefined ? initial : editDraft(initial, { kind: "edit", text: restore, cursor: 0, input: "restore", time: Date.now() }));
    setReviewing(restore !== undefined);
    setSavedEdit(undefined);
    setSaveError(null);
    setExternalChangeWhileEditing(pendingRead.current);
    pendingRead.current = false;
    setEditBase(data);
  }, [data]);

  const cancelEditing = useCallback(async () => {
    if (dirty && !await confirmAction("Discard unsaved changes to " + getFileName(filePath) + "?")) return;
    resetDraft("");
    setEditBase(null);
    setSaveError(null);
    // The view was left stale while editing masked an external change
    // notification (see the SSE "change" handler below) — catch it up now.
    if (externalChangeWhileEditing) {
      setExternalChangeWhileEditing(false);
      void fetchContent(filePath);
    }
  }, [dirty, externalChangeWhileEditing, fetchContent, filePath, resetDraft]);

  const saveEdits = useCallback(async () => {
    if (!editBase || saving || !dirty) return;
    setSaving(true);
    setSaveError(null);
    const contentToSave = detectLineEnding(editBase.content) === "\r\n" ? draftContent.replace(/\n/g, "\r\n") : draftContent;
    try {
      const response = await fetch(getFileApiUrl(filePath, "write", sourceSessionId), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: contentToSave, mtimeMs: editBase.mtimeMs, size: editBase.size }),
      });
      const next = await response.json() as { error?: string; size?: number; mtimeMs?: number };
      if (!response.ok) {
        setSaveError(next.error ?? `Could not save (${response.status})`);
        return;
      }
      setSavedEdit({ path: filePath, before: original, after: contentToSave });
      resetDraft("");
      void fetchGitDiff(filePath);
      setSnapshotError(captureOutput(scope.workspaceStorage,cwd,filePath,contentToSave));
      setData({ ...editBase, content: contentToSave, size: next.size ?? contentToSave.length, mtimeMs: next.mtimeMs ?? editBase.mtimeMs });
      setEditBase(null);
      setExternalChangeWhileEditing(false);
    } catch (e) {
      setSaveError(String(e));
    } finally {
      setSaving(false);
    }
  }, [scope,cwd,editBase, dirty, saving, draftContent, fetch, fetchGitDiff, filePath, getFileApiUrl, original, resetDraft, sourceSessionId]);

  function applyEdit(action: DraftAction) {
    if (saving) return;
    const next = editDraft(draft, action);
    if (next === draft) return;
    setDraft(next);
    if (action.kind === "edit" && action.input !== "restore") return;
    if (next.text === original) setReviewing(false);
    if (!reviewing || next.text === original) {
      requestAnimationFrame(() => {
        editor.current?.focus({ preventScroll: true });
        editor.current?.setSelectionRange(next.cursor, next.cursor);
      });
    }
  }

  const handleHistory = useEffectEvent((event: InputEvent) => {
    if (!event.cancelable || (event.inputType !== "historyUndo" && event.inputType !== "historyRedo")) return;
    event.preventDefault();
    applyEdit({ kind: event.inputType === "historyUndo" ? "undo" : "redo" });
  });
  useEffect(() => {
    const field = editor.current;
    if (!editing || !field) return;
    const beforeInput = (event: InputEvent) => handleHistory(event);
    field.addEventListener("beforeinput", beforeInput);
    return () => field.removeEventListener("beforeinput", beforeInput);
  }, [editing]);

  // Unsaved edits should never vanish silently. `dirty` drives two things:
  // (1) a warning before the browser tab is closed or reloaded, below, and
  // (2) onDirtyChange, which reports this same flag upward so the workspace
  // shell (AppShell) can confirm before discarding it — e.g. before switching
  // to another file/Git tab or closing this file's tab. Both are needed:
  // side-panel tabs are not kept mounted the way center-workspace tabs are,
  // so switching away reuses (or unmounts) this component outright.


  useEffect(() => {
    onDirtyChange?.(filePath, dirty);
    return () => {
      onDirtyChange?.(filePath, false);
    };
  }, [onDirtyChange, filePath, dirty]);

  useEffect(() => {
    if (!dirty) return;
    const handleBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", handleBeforeUnload);
    return () => window.removeEventListener("beforeunload", handleBeforeUnload);
  }, [dirty]);

  // Initial load; resets the viewer (and any draft) only when the path changes.
  useEffect(() => {
    setLoading(true);
    setError(null);
    setOversized(null);
    setTruncating(false);
    setData(null);
    setGitDiff(null);
    setDisplayMode("source");
    setWrapLines(false);
    setWatching(false);
    setEditBase(null);
    resetDraft("");
    setSavedEdit(undefined);
    setSaveError(null);
    setExternalChangeWhileEditing(false);

    fetchContent(filePath).then((d) => {
      if (d?.language === "markdown") setDisplayMode("preview");
    }).finally(() => setLoading(false));
  }, [filePath, fetchContent, resetDraft]);

  // SSE watch. Kept separate from the load/reset effect above: re-subscribing
  // with a new sourceSessionId must not reset the viewer or the draft.
  useEffect(() => {
    if (esRef.current) {
      esRef.current.close();
      esRef.current = null;
    }
    const es = new EventSource(getFileApiUrl(filePath, "watch", sourceSessionId));
    esRef.current = es;

    es.addEventListener("connected", () => {
      setWatching(true);
    });

    es.addEventListener("change", () => {
      if (editingRef.current) {
        setExternalChangeWhileEditing(true);
        return;
      }
      void fetchContent(filePath);
      void fetchGitDiff(filePath);
    });

    es.addEventListener("error", () => {
      setWatching(false);
    });

    es.onerror = () => {
      setWatching(false);
    };

    return () => {
      es.close();
      esRef.current = null;
    };
  }, [filePath, fetchContent, fetchGitDiff, sourceSessionId, getFileApiUrl]);

  useEffect(() => {
    void fetchGitDiff(filePath);
  }, [fetchGitDiff, filePath, gitRefreshKey]);

  const hasGitDiff = gitDiff?.supported === true && typeof gitDiff.patch === "string";

  useEffect(() => {
    if (!hasGitDiff && displayMode === "diff") setDisplayMode("source");
  }, [displayMode, hasGitDiff]);

  const markdownPreview = useMemo(
    () => (data?.language === "markdown" ? normalizeDisplayMath(data.content) : ""),
    [data],
  );
  const markdownPreviewRehypePlugins = useMarkdownRehypePlugins(markdownPreview);

  // Tokenizing a large file is the most expensive part of this view. Reusing
  // the element lets unrelated re-renders (toolbar state, line selection)
  // skip re-highlighting entirely.
  const sourceContent = data?.content;
  const sourceLanguage = data?.language;
  const sourceView = useMemo(() => sourceContent === undefined ? null : (
    <SyntaxHighlighter
      className={wrapLines ? "file-source-view is-wrapped" : "file-source-view"}
      language={prismLanguage(sourceLanguage)}
      style={isDark ? vscDarkPlus : vs}
      showLineNumbers
      lineNumberStyle={FILE_LINE_NUMBER_STYLE}
      customStyle={{
        margin: 0,
        padding: 0,
        border: 0,
        background: "var(--bg)",
        ...FILE_CODE_STYLE,
        width: wrapLines ? "100%" : "max-content",
        minWidth: "100%",
        minHeight: "100%",
        overflow: "visible",
      }}
      codeTagProps={{
        style: {
          fontFamily: "var(--font-mono)",
          overflowWrap: wrapLines ? "anywhere" : "normal",
        },
      }}
      renderer={(rendererProps) => (
        <SourceCodeRenderer {...rendererProps} wrapLines={wrapLines} />
      )}
      wrapLongLines={wrapLines}
    >
      {sourceContent}
    </SyntaxHighlighter>
  ), [sourceContent, sourceLanguage, isDark, wrapLines]);

  useEffect(() => {
    const updateSelectedLineRange = () => {
      const root = contentRef.current;
      const next = onMentionLines && displayMode === "source" && root
        ? getSelectedSourceLineRange(root, window.getSelection())
        : null;
      // selectionchange fires continuously while dragging. Keep the previous
      // object when the line range is unchanged so the viewer does not
      // re-render (and re-highlight the whole file) on every event.
      setSelectedLineRange((current) => (
        current?.startLine === next?.startLine && current?.endLine === next?.endLine ? current : next
      ));
    };

    updateSelectedLineRange();
    if (!onMentionLines || displayMode !== "source") return;

    document.addEventListener("selectionchange", updateSelectedLineRange);
    return () => document.removeEventListener("selectionchange", updateSelectedLineRange);
  }, [data?.content, displayMode, onMentionLines]);

  const mentionLineRange = useCallback((lineRange: SelectedLineRange | null) => {
    if (!onMentionLines || !lineRange) return;
    onMentionLines(
      getRelativeFilePath(filePath, cwd),
      lineRange.startLine,
      lineRange.endLine,
    );
  }, [cwd, filePath, onMentionLines]);

  const handleMentionSelectedLines = useCallback(() => {
    mentionLineRange(selectedLineRange);
  }, [mentionLineRange, selectedLineRange]);

  useEffect(() => {
    if (!onMentionLines || displayMode !== "source") return;

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.repeat || event.key.toLowerCase() !== "i" || (!event.metaKey && !event.ctrlKey) || event.altKey || event.shiftKey) return;

      const target = event.target;
      if (target instanceof Element && target.closest("input, textarea, [contenteditable='true']")) return;

      const root = contentRef.current;
      const lineRange = root ? getSelectedSourceLineRange(root, window.getSelection()) : null;
      if (!lineRange) return;

      event.preventDefault();
      mentionLineRange(lineRange);
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [displayMode, mentionLineRange, onMentionLines]);

  if (loading) {
    return (
      <div style={{ height: "100%", display: "flex", alignItems: "center", justifyContent: "center", color: "var(--text-muted)", fontSize: 13 }}>
        Loading...
      </div>
    );
  }

  if (error) {
    return (
      <div style={{ height: "100%", display: "flex", alignItems: "center", justifyContent: "center", color: "#f87171", fontSize: 13 }}>
        {error}
      </div>
    );
  }

  if (oversized) {
    return (
      <div style={{ height: "100%", display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 10, padding: 24, color: "var(--text-muted)", fontSize: 13, textAlign: "center" }}>
        <div>This file is {formatSize(oversized.size)}, over the 256 KB preview limit.</div>
        <button
          type="button"
          disabled={truncating}
          onClick={() => {
            setTruncating(true);
            void fetchContent(filePath, { truncate: true }).finally(() => setTruncating(false));
          }}
          style={{ border: "1px solid var(--border)", borderRadius: 4, padding: "6px 14px", fontSize: 12, fontWeight: 600, cursor: truncating ? "default" : "pointer", background: "var(--bg-panel)", color: "var(--accent)", opacity: truncating ? 0.6 : 1 }}
        >
          {truncating ? "Loading…" : "Show first 256 KB"}
        </button>
      </div>
    );
  }

  if (!data) return null;

  if (data.binary) {
    return (
      <div className="file-viewer-shell" style={{ display: "flex", flexDirection: "column", height: "100%", overflow: "hidden" }}>
        <div
          className="file-viewer-toolbar"
          style={{ display: "flex", alignItems: "center", gap: 8, padding: "5px 12px", borderBottom: "1px solid var(--border)", fontSize: 11, color: "var(--text-dim)", background: "var(--bg)", flexShrink: 0 }}
        >
          <span className="file-viewer-path" style={{ fontFamily: "var(--font-mono)" }} title={filePath}>
            {getRelativeFilePath(filePath, cwd)}
          </span>
          <span className="file-viewer-meta">{formatSize(data.size)}</span>
          <div className="file-viewer-controls">
            <FavoriteFileButton filePath={filePath} onToggle={onToggleFavorite} />
            <DownloadLink filePath={filePath} sourceSessionId={sourceSessionId} />
          </div>
        </div>
        <div style={{ flex: 1, display: "flex", alignItems: "center", justifyContent: "center", color: "var(--text-muted)", fontSize: 13 }}>
          Binary file — preview isn&apos;t available. Use Download to save a copy.
        </div>
      </div>
    );
  }

  const isHtml = data.language === "html";
  const isMarkdown = data.language === "markdown";
  const hasPreview = isHtml || isMarkdown;
  const markdownDirectory = getFileDirectory(filePath);
  const lines = data.content.split("\n");
  const displayModes: DisplayMode[] = [
    "source",
    ...(hasPreview ? ["preview" as const] : []),
    ...(hasGitDiff ? ["diff" as const] : []),
  ];
  const metadata = `${data.language} · ${lines.length} lines · ${formatSize(data.size)}`;

  return (
    <div className="file-viewer-shell" style={{ display: "flex", flexDirection: "column", height: "100%", overflow: "hidden" }}>
      <div className="file-viewer-toolbar file-viewer-text-toolbar">
        <div className="file-viewer-info">
          <span className="file-viewer-path" style={{ fontFamily: "var(--font-mono)" }} title={filePath}>
            {getRelativeFilePath(filePath, cwd)}
          </span>

          <span className="file-viewer-meta" title={metadata}>{metadata}</span>
          {data.truncated && (
            <span className="file-viewer-warning" title="Only the first 256 KB is shown. Editing is disabled for truncated files.">
              Truncated
            </span>
          )}
          {!data.truncated && data.editable === false && (
            <span data-testid="file-read-only-reason" className="file-viewer-warning" title={`Editing is disabled: ${data.notEditableReason ?? "this file can't be saved here"}`}>
              Read-only{data.notEditableReason ? ` · ${data.notEditableReason}` : ""}
            </span>
          )}
          <span
            title={watching ? "Live sync active" : "Not watching"}
            aria-label={watching ? "Live sync active" : "Not watching"}
            className="file-viewer-live-indicator"
            style={{
              background: watching ? "#4ade80" : "var(--border)",
              boxShadow: watching ? "0 0 4px #4ade80" : "none",
            }}
          />
        </div>
        {!editing && displayMode==="source" && <button type="button" className="file-viewer-mode-button" title="Follow the end of this file on live updates. Scroll to pause." aria-pressed={follow} onClick={()=>setFollow(!follow)}>{follow?"Following":"Follow"}</button>}
        {displayModes.length > 1 && (
          <div className="file-viewer-mode-switch" aria-label="File view mode">
            {displayModes.map((mode) => {
              const active = displayMode === mode;
              return (
                <button
                  key={mode}
                  type="button"
                  onClick={() => setDisplayMode(mode)}
                  disabled={editing && mode !== "source"}
                  title={editing && mode !== "source" ? "Save or cancel your edits to switch views" : mode === "diff" ? "Compare working tree with HEAD" : undefined}
                  aria-pressed={active}
                  className="file-viewer-mode-button"
                  style={{
                    background: active ? "var(--bg-selected)" : "transparent",
                    color: active ? "var(--text)" : "var(--text-muted)",
                  }}
                >
                  {DISPLAY_MODE_LABELS[mode]}
                </button>
              );
            })}
          </div>
        )}

        <div className="file-viewer-controls">
          <div className="file-viewer-actions">
            {displayMode === "source" && (
              <>
                <button
                  type="button"
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={handleMentionSelectedLines}
                  title="Mention selected lines"
                  aria-label="Mention selected lines"
                  disabled={!selectedLineRange}
                  className="file-viewer-icon-button"
                >
                  <MentionIcon />
                </button>
                <button
                  type="button"
                  onClick={() => setWrapLines((value) => !value)}
                  title={wrapLines ? "Disable word wrap" : "Enable word wrap"}
                  aria-label={wrapLines ? "Disable word wrap" : "Enable word wrap"}
                  aria-pressed={wrapLines}
                  className="file-viewer-icon-button"
                  style={{
                    background: wrapLines ? "var(--bg-selected)" : "transparent",
                    color: wrapLines ? "var(--text)" : "var(--text-muted)",
                  }}
                >
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M3 6h18" />
                    <path d="M3 12h15a3 3 0 1 1 0 6h-4" />
                    <path d="m16 16-2 2 2 2" />
                    <path d="M3 18h7" />
                  </svg>
                </button>
              </>
            )}
            {!data.binary && !data.truncated && (
              editing ? (
                <>
                  <button type="button" onClick={() => void saveEdits()} disabled={saving || !dirty} title="Save changes" aria-label="Save changes" className="file-viewer-text-button is-primary">
                    {saving ? "Saving…" : "Save"}
                  </button>
                  <button type="button" onClick={cancelEditing} disabled={saving} title="Discard edits" aria-label="Discard edits" className="file-viewer-text-button">
                    Cancel
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  onClick={() => startEditing()}
                  disabled={data.editable === false}
                  title={data.editable === false ? `Editing is disabled: ${data.notEditableReason ?? "this file can't be saved here"}` : "Edit file"}
                  aria-label="Edit file"
                  className="file-viewer-text-button"
                >
                  Edit
                </button>
              )
            )}
          </div>

          <FavoriteFileButton filePath={filePath} onToggle={onToggleFavorite} />
          <DownloadLink filePath={filePath} sourceSessionId={sourceSessionId} />
        </div>
      </div>

      {saveError && (
        <div role="alert" style={{ padding: "6px 12px", color: "#f87171", fontSize: 11.5, borderBottom: "1px solid var(--border)" }}>
          {saveError}
          {saveError.includes("changed on disk") && (
            <button
              type="button"
              disabled={saving}
              onClick={async () => {
                if (!await confirmAction("Discard your unsaved changes and reload the file from disk?")) return;
                setSaving(true);
                setExternalChangeWhileEditing(false);
                try {
                  const d = await fetchContent(filePath, { reload: true });
                  if (!d) return;
                  setSaveError(null);
                  setEditBase(d);
                  resetDraft(normalizeLineEndings(d.content));
                } finally {
                  setSaving(false);
                }
              }}
              style={{ marginLeft: 8, textDecoration: "underline", background: "none", border: "none", color: "inherit", cursor: "pointer", font: "inherit" }}
            >
              Reload
            </button>
          )}
        </div>
      )}
      {externalChangeWhileEditing && (
        <div role="status" style={{ padding: "6px 12px", color: "var(--text-dim)", fontSize: 11.5, borderBottom: "1px solid var(--border)" }}>
          This file changed on disk while you were editing. Saving will be refused unless you reload first.
        </div>
      )}

      {snapshotError&&<div role="alert">{snapshotError}</div>}
      {conflict&&<details style={{maxHeight:"30%",overflow:"auto",padding:"4px 12px"}}>
       <summary>Resolve conflict at line {draftContent.slice(0,conflict.start).split("\n").length} · edit draft</summary>
       <pre>Current{"\n"}{conflict.current}</pre><pre>Incoming{"\n"}{conflict.incoming}</pre>
       {Object.entries({Current:conflict.current,Incoming:conflict.incoming,Both:conflict.current+conflict.incoming}).map(([label,value])=><button key={label} disabled={saving} className="file-viewer-mode-button" onClick={()=>applyEdit({kind:"edit",input:"restore",time:Date.now(),text:conflict.replace(value),cursor:conflict.start})}>Keep {label}</button>)}
      </details>}
      {editing && <FileDraftChanges original={original} draft={draftContent} saving={saving}
        undo={draft.past.length ? () => applyEdit({ kind: "undo" }) : undefined}
        redo={draft.future.length ? () => applyEdit({ kind: "redo" }) : undefined}
        reviewing={reviewing} onReview={setReviewing}
        onRestore={(text, cursor) => applyEdit({ kind: "edit", input: "restore", time: Date.now(), text, cursor })} />}
      {!editing && savedEdit?.path === filePath && data.content === savedEdit.after &&
        <div className="file-draft-bar">
          <span role="status">Saved</span>
          <div>
            <button type="button" title="Review the previous version as a draft before saving" onClick={() => startEditing(savedEdit.before)}>Undo save</button>
            <button type="button" aria-label="Dismiss saved notice" onClick={() => setSavedEdit(undefined)}>×</button>
          </div>
        </div>}
      {/* Content area */}
      <div hidden={dirty && reviewing} ref={contentRef} onWheel={()=>setFollow(false)} onPointerDown={()=>setFollow(false)} onKeyDown={()=>setFollow(false)} className="file-viewer-content" style={{ flex: 1, overflow: "auto", background: "var(--bg)" }}>
        {editing ? (
          <textarea
            ref={editor}
            value={draftContent}
            onChange={event => applyEdit({ kind: "edit", input: (event.nativeEvent as InputEvent).inputType,
              text: event.target.value, cursor: event.target.selectionStart, time: Date.now() })}
            onKeyDown={event => {
              if (event.nativeEvent.isComposing || event.altKey || !(event.metaKey || event.ctrlKey)) return;
              const key = event.key.toLowerCase();
              if (key !== "z" && key !== "y" && key !== "s") return;
              event.preventDefault();
              event.stopPropagation();
              if (key === "s") void saveEdits();
              else applyEdit({ kind: key === "y" || event.shiftKey ? "redo" : "undo" });
            }}
            readOnly={saving}
            spellCheck={false}
            aria-label={`Edit ${getRelativeFilePath(filePath, cwd)}`}
            style={{
              width: "100%",
              height: "100%",
              border: "none",
              outline: "none",
              resize: "none",
              boxSizing: "border-box",
              padding: "8px 12px",
              background: "var(--bg)",
              color: "var(--text)",
              fontFamily: "var(--font-mono)",
              fontSize: 13,
              lineHeight: 1.6,
            }}
          />
        ) : displayMode === "diff" && hasGitDiff ? (
          <DiffView patch={gitDiff.patch!} />
        ) : isHtml && displayMode === "preview" ? (
          <iframe
            srcDoc={data.content}
            sandbox="allow-scripts"
            style={{ width: "100%", height: "100%", border: "none", background: "var(--bg)" }}
            title="HTML preview"
          />
        ) : isMarkdown && displayMode === "preview" ? (
          <div
            className="markdown-body markdown-file-preview"
            style={{ padding: "24px 32px" }}
          >
            <ReactMarkdown
              remarkPlugins={markdownRemarkPlugins}
              rehypePlugins={markdownPreviewRehypePlugins}
              components={{
                code({ className, children, ...props }) {
                  const lang = className?.replace("language-", "").toLowerCase() ?? "";
                  const raw = String(children);
                  const isBlock = className?.includes("language-") || raw.includes("\n");
                  if (isBlock) {
                    if (lang === "mermaid") {
                      return <MermaidBlock code={raw.replace(/\n$/, "")} defaultPreview />;
                    }
                    return <CodeBlock code={raw.replace(/\n$/, "")} lang={lang} />;
                  }
                  return (
                    <code className={className} {...props}>
                      {children}
                    </code>
                  );
                },
                pre({ children }) {
                  // Render the code block directly — CodeBlock provides its own wrapping.
                  // For non-mermaid blocks, pass through to default pre rendering.
                  return <>{children}</>;
                },
                a({ href, children, ...props }) {
                  delete props.node;
                  const linkedFile = onOpenFile
                    ? resolveLocalFileHref(href, markdownDirectory, cwd ?? markdownDirectory)
                    : null;
                  if (!linkedFile || !onOpenFile) {
                    return <a href={href} {...props}>{children}</a>;
                  }

                  const handleClick = (event: MouseEvent<HTMLAnchorElement>) => {
                    if (event.defaultPrevented || event.button !== 0) return;
                    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
                    event.preventDefault();
                    onOpenFile(linkedFile);
                  };

                  return <a href={href} {...props} onClick={handleClick}>{children}</a>;
                },
                img({ src, alt, ...props }) {
                  delete props.node;
                  const imagePath = typeof src === "string"
                    ? resolveLocalFileHref(src, markdownDirectory, cwd ?? markdownDirectory)
                    : null;
                  const imageSrc = imagePath
                    ? getFileApiUrl(imagePath, "read", sourceSessionId)
                    : src;
                  // Dynamic local paths are served directly by the file API.
                  // eslint-disable-next-line @next/next/no-img-element
                  return <img src={imageSrc} alt={alt ?? ""} loading="lazy" {...props} />;
                },
              }}
            >
              {markdownPreview}
            </ReactMarkdown>
          </div>
        ) : sourceView}
      </div>
    </div>
  );
}

const fileViewerFor = workspaceService(scope => {
  const { workspaceApi } = scope;
  function getFileApiUrl(
    filePath: string,
    type: "read" | "write" | "download" | "meta" | "preview" | "watch",
    sourceSessionId?: string | null,
    params: Record<string, string | number | undefined> = {},
  ): string {
    const encoded = encodeFilePathForApi(filePath);
    const searchParams = new URLSearchParams({ type });
    if (sourceSessionId) searchParams.set("sessionId", sourceSessionId);
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined) searchParams.set(key, String(value));
    }
    return workspaceApi(`/api/files/${encoded}?${searchParams.toString()}`);
  }

  return { getFileApiUrl };
});

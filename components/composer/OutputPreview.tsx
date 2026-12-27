import { useEffect, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { PanelRightOpen } from "lucide-react";
import { useWorkspaceScope } from "@/hooks/useWorkspaceScope";
import { encodeFilePathForApi, getRelativeFilePath } from "@/lib/file-paths";

type Preview = { text: string; markdown: boolean; truncated: boolean } | { error: string } | { image: string };

export function OutputPreview({
  path,
  cwd,
  sessionId,
  onOpen,
}: {
  path: string;
  cwd: string;
  sessionId?: string;
  onOpen: () => void;
}) {
  const { fetch } = useWorkspaceScope();
  const [data, setData] = useState<Preview>();
  const [attempt, retry] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    let image = "";
    async function load() {
      const query = new URLSearchParams({ type: "read", truncate: "1" });
      if (sessionId) query.set("sessionId", sessionId);
      const result = await fetch("/api/files/" + encodeFilePathForApi(path) + "?" + query, {
        cache: "no-store",
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]),
      });
      if (!result.ok) {
        setData({
          error:
            result.status === 404
              ? "File not found in this workspace."
              : result.status === 403
                ? "This file is outside the allowed workspace."
                : "Cannot read this file. Check the connection or open it in the file panel.",
        });
        return;
      }
      const type = result.headers.get("content-type") ?? "";
      if (/^image\/(png|jpeg|gif|webp|avif|bmp)(;|$)/i.test(type)) {
        const blob = await result.blob();
        if (!controller.signal.aborted) {
          image = URL.createObjectURL(blob);
          setData({ image });
        }
        return;
      }
      if (!type.includes("application/json")) {
        setData({ error: "Use the file panel to view this format." });
        return;
      }
      const file = await result.json();
      if (controller.signal.aborted) return;
      if (file.binary || typeof file.content !== "string") {
        setData({ error: "Use the file panel to view this format." });
        return;
      }
      const limit = 80000;
      setData({
        text: file.content.slice(0, limit),
        markdown: file.language === "markdown" || /\.md$/i.test(path),
        truncated: file.truncated || file.content.length > limit,
      });
    }
    void load().catch(() => {
      if (!controller.signal.aborted) setData({ error: "Could not load the preview." });
    });
    return () => {
      controller.abort();
      if (image) URL.revokeObjectURL(image);
    };
  }, [path, sessionId, fetch, attempt]);
  const name = getRelativeFilePath(path, cwd);
  return (
    <section className="output-preview" aria-label="File preview">
      <div className="output-preview-bar">
        <strong title={name}>{name}</strong>
        <button type="button" onClick={onOpen}>
          <PanelRightOpen />
          Open in panel
        </button>
      </div>
      <div className="output-preview-body" tabIndex={0}>
        {!data ? (
          <p role="status">Loading preview…</p>
        ) : "error" in data ? (
          <>
            <p role="alert">{data.error}</p>
            <button
              onClick={() => {
                setData(undefined);
                retry((n) => n + 1);
              }}
            >
              Retry
            </button>
          </>
        ) : "image" in data ? (
          // Browser-local blob URLs cannot be read by the Next.js image optimizer.
          // eslint-disable-next-line @next/next/no-img-element
          <img alt={name} src={data.image} />
        ) : (
          <>
            {data.truncated && <p role="status">Partial preview · Open in panel for more</p>}
            {!data.text ? (
              <p>Empty file</p>
            ) : data.markdown ? (
              <div className="markdown-body">
                <ReactMarkdown
                  skipHtml
                  remarkPlugins={[remarkGfm]}
                  components={{
                    img: ({ alt }) => <span>{alt || "[image]"}</span>,
                    a: ({ children }) => <span>{children}</span>,
                  }}
                >
                  {data.text}
                </ReactMarkdown>
              </div>
            ) : (
              <pre>{data.text}</pre>
            )}
          </>
        )}
      </div>
    </section>
  );
}

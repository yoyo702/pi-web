"use client";

import { useWorkspaceScope } from "@/hooks/useWorkspaceScope";
import { memo, useMemo, type MouseEvent } from "react";
import type { Root, Element } from "hast";
import ReactMarkdown, { type Components } from "react-markdown";
import { useProjectFileLookup } from "./ProjectFileLookup";
import { isPathInside, resolveLocalFileHref } from "@/lib/file-links";
import { encodeFilePathForApi } from "@/lib/file-paths";
import { markdownRemarkPlugins, normalizeDisplayMath } from "@/lib/markdown";
import { useMarkdownRehypePlugins } from "@/hooks/useMarkdownRehypePlugins";
import { splitMarkdownBlocks } from "@/lib/markdown-blocks";
import { MermaidBlock, CodeBlock } from "./MermaidBlock";

// Convert only standalone inline file references. Existing links and fenced
// examples keep their own semantics. The normal link renderer owns navigation.
function inlineFileLinks(cwd: string) {
  return () => (tree: Root) => {
    function visit(parent: Root | Element) {
      parent.children.forEach((node, index) => {
        if (node.type !== "element" || node.tagName === "a" || node.tagName === "pre") return;
        if (node.tagName !== "code") return visit(node);
        const [text] = node.children;
        if (node.properties.className || node.children.length !== 1 || text.type !== "text") return;
        const raw = text.value;
        if (raw.length > 4096 || !/^[\p{L}\p{N}._@+\/-]+\.[a-zA-Z][\w-]{0,12}(?::\d+(?::\d+)?|#L\d+(?:-L\d+)?)?$/u.test(raw)) return;
        const href = raw.replace(/:\d+(?::\d+)?$/, "");
        // Bare identifiers like object.property and host names are common in code.
        if (!href.includes("/") && !/\.(?:mdx?|txt|log|jsonc?|ya?ml|toml|csv|html?|pdf|png|jpe?g|webp|svg|tsx?|jsx?|css|py|sh|go|rs|java|kt|swift|cpp|c|h|vue|sql)(?:#.*)?$/i.test(href)) return;
        const path = resolveLocalFileHref(href, cwd);
        if (!path || href.split("/").includes("..") || !isPathInside(path, cwd)) return;
        const bare = !href.includes("/");
        parent.children[index] = { type: "element", tagName: "a", properties: { href, title: bare ? href : path, ...(bare && { "data-output-name": href.split("#")[0] }) }, children: [node] };
      });
    }
    visit(tree);
  };
}

interface MarkdownBodyProps {
  children: string;
  className?: string;
  isStreaming?: boolean;
  cwd?: string;
  onOpenFile?: (filePath: string) => void;
}

export function MarkdownBody({ children, className, isStreaming, cwd, onOpenFile }: MarkdownBodyProps) {
  const { find, picker } = useProjectFileLookup();
  const { workspaceApi } = useWorkspaceScope();
  const normalizedMarkdown = useMemo(() => normalizeDisplayMath(children), [children]);
  const plugins = useMarkdownRehypePlugins(normalizedMarkdown);
  const allowFiles = !!onOpenFile;
  const rehypePlugins = useMemo(() => cwd && allowFiles ? [...plugins, inlineFileLinks(cwd)] : plugins, [plugins, cwd, allowFiles]);
  // react-markdown uses these functions as element types, so a fresh object on
  // every render would unmount and remount code/Mermaid blocks (losing their
  // local state such as Mermaid preview mode) on each streaming update.
  const components = useMemo<Components>(() => ({
          code({ className, children, ...props }) {
            delete props.node;
            const lang = className?.replace("language-", "").toLowerCase() ?? "";
            const raw = String(children);
            const isBlock = className?.includes("language-") || raw.includes("\n");
            if (isBlock) {
              if (lang === "mermaid") {
                return <MermaidBlock code={raw.replace(/\n$/, "")} isStreaming={isStreaming} />;
              }
              return <CodeBlock code={raw.replace(/\n$/, "")} lang={lang} />;
            }
            return (
              <code
                className="markdown-inline-code"
                {...props}
              >
                {children}
              </code>
            );
          },
          pre({ children }) {
            return <>{children}</>;
          },
          a({ href, children, ...props }) {
            // `node` is react-markdown metadata, not a DOM attribute.
            delete props.node;
            const filePath = onOpenFile ? resolveLocalFileHref(href, cwd) : null;
            const openFile = onOpenFile;
            if (!filePath || !openFile) {
              return (
                <a href={href} {...props} target="_blank" rel="noopener noreferrer">
                  {children}
                </a>
              );
            }

            const handleClick = (event: MouseEvent<HTMLAnchorElement>) => {
              if (event.defaultPrevented || event.button !== 0) return;
              if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
              const target = event.currentTarget.getAttribute("target");
              if (target && target !== "_self") return;
              event.preventDefault();
              const name = event.currentTarget.dataset.outputName;
              if (name && cwd) find({ cwd, name, source: event.currentTarget, open: openFile });
              else openFile(filePath);
            };

            return (
              <a href={href} data-output-path={filePath} {...props} onClick={handleClick}>
                {children}
              </a>
            );
          },
          img({ src, alt, ...props }) {
            delete props.node;
            const filePath = typeof src === "string" ? resolveLocalFileHref(src, cwd) : null;
            const imageSrc = filePath
              ? workspaceApi(`/api/files/${encodeFilePathForApi(filePath)}?type=read`)
              : src;
            // Dynamic local paths are served directly by the file API.
            // eslint-disable-next-line @next/next/no-img-element
            return <img data-output-path={filePath ?? undefined} src={imageSrc} alt={alt ?? ""} loading="lazy" {...props} />;
          },
          table({ children }) {
            return (
              <div className="markdown-table-wrap">
                <table>{children}</table>
              </div>
            );
          },
  }), [cwd, isStreaming, onOpenFile, workspaceApi, find]);
  // While streaming, parse block by block: finished blocks keep identical
  // text, so their memoized chunks skip re-parsing and only the growing last
  // block is re-rendered. The final message renders as one document.
  const streamingBlocks = useMemo(
    () => (isStreaming ? splitMarkdownBlocks(normalizedMarkdown) : null),
    [isStreaming, normalizedMarkdown],
  );

  return (
    <div className={["markdown-body", className].filter(Boolean).join(" ")}>
      {picker}
      {streamingBlocks
        ? streamingBlocks.map((block, index) => <MarkdownChunk key={index} markdown={block} components={components} rehypePlugins={rehypePlugins} />)
        : <MarkdownChunk markdown={normalizedMarkdown} components={components} rehypePlugins={rehypePlugins} />}
    </div>
  );
}

const MarkdownChunk = memo(function MarkdownChunk({ markdown, components, rehypePlugins }: {
  markdown: string;
  components: Components;
  rehypePlugins: ReturnType<typeof useMarkdownRehypePlugins>;
}) {
  return (
    <ReactMarkdown
      remarkPlugins={markdownRemarkPlugins}
      rehypePlugins={rehypePlugins}
      components={components}
    >
      {markdown}
    </ReactMarkdown>
  );
});

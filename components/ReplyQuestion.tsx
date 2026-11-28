"use client";

import ReactMarkdown, { type Components } from "react-markdown";

const components: Components = {
  code: ({ children }) => <code className="markdown-inline-code">{children}</code>,
};
const allowedElements = ["p", "strong", "em", "code", "ol", "ul", "li", "del", "br"];

/** A compact Markdown preview without links, media, or embedded controls inside clickable rows. */
export function ReplyQuestion({ text }: { text: string }) {
  // Older notification summaries collapsed newlines, including ordered lists.
  const markdown = /^\s*\d+\.\s/.test(text)
    ? text.replace(/([?？。!！])\s+(\d+\.\s+(?:\*\*|要不要|是否))/g, "$1\n\n$2")
    : text;
  return (
    <div className="markdown-body reply-question">
      <ReactMarkdown components={components} allowedElements={allowedElements} unwrapDisallowed>
        {markdown}
      </ReactMarkdown>
    </div>
  );
}

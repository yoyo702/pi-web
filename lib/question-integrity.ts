import type { InlineExtension } from "@earendil-works/pi-coding-agent";
import { invalidQuestionText } from "./extension-question";

export function createQuestionIntegrityExtension(): InlineExtension {
  return {
    name: "tianforge-question-integrity",
    hidden: true,
    factory: (pi) => {
      pi.on("tool_call", (event) => {
        if (event.toolName !== "ask_user_question") return;
        const field = invalidQuestionText(event.input);
        if (field) return {
          block: true,
          reason: `Question text contains Unicode replacement characters in ${field}. Regenerate the questions with readable text and the original option order before asking the user.`,
        };
      });
    },
  };
}

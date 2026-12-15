// A reviewer sub-agent hands in its verdict through a tool call instead of a JSON object at the end of its prose.
// Models writing a rich review kept answering in Markdown (three tests reviews in a row, all substantive, none in
// the required JSON), so the server found no verdict. A tool call is structured by construction: the arguments
// are validated by the tool's schema and the runtime keeps them as the job's `submitted` text, which the verdict
// parser reads like the JSON it used to look for at the end of the reply.
import type { InlineExtension } from "@earendil-works/pi-coding-agent";

export const SUBMIT_REVIEW_TOOL = "dev_task_submit_review";
export type VerdictKind = "tests" | "code" | "final";

const ISSUES = {
  type: "array", maxItems: 100,
  items: { type: "object", properties: {
    id: { type: "string", maxLength: 80 }, severity: { type: "string", enum: ["critical", "important", "minor"] },
    text: { type: "string", maxLength: 2000 }, file: { type: "string", maxLength: 300 }, line: { type: "integer", minimum: 1 },
  }, required: ["id", "severity", "text"], additionalProperties: false },
} as const;

const SCHEMAS: Record<VerdictKind, { description: string; properties: Record<string, unknown>; required: string[] }> = {
  tests: { description: "Submit the test review: pass true only when every test case is covered by a real test that fails for the right reason.",
    properties: { pass: { type: "boolean" }, issues: ISSUES }, required: ["pass", "issues"] },
  code: { description: "Submit the code review: specAxis (does it deliver the spec, no more and no less; unknown when you cannot tell) and standardsAxis (project standards and code quality).",
    properties: { specAxis: { type: "string", enum: ["pass", "fail", "unknown"] }, standardsAxis: { type: "string", enum: ["pass", "fail"] }, issues: ISSUES }, required: ["specAxis", "standardsAxis", "issues"] },
  final: { description: "Submit the whole-task review: can_complete, cannot_complete or fix_then_complete.",
    properties: { verdict: { type: "string", enum: ["can_complete", "cannot_complete", "fix_then_complete"] }, issues: ISSUES }, required: ["verdict", "issues"] },
};

/** Child-only extension: the one tool a reviewer must end with. The runtime records its arguments (see PiSubagentRuntime). */
export function createSubmitReviewExtension(kind: VerdictKind): InlineExtension {
  const schema = SCHEMAS[kind];
  return { name: "tianforge-submit-review", hidden: true, factory(pi) {
    pi.registerTool({ name: SUBMIT_REVIEW_TOOL, label: "Submit review",
      description: `${schema.description} Call it once, as your last action after reading everything you need; put the reasoning in the issues. A review that is not submitted this way counts for nothing.`,
      promptGuidelines: ["Finish a review by calling dev_task_submit_review with your verdict and every issue you found, one per issue. Do not end with a free-form report instead."],
      parameters: { type: "object", properties: schema.properties, required: schema.required, additionalProperties: false },
      async execute() { return { content: [{ type: "text" as const, text: "审查结论已提交。可以结束了：最后一条回复用一两句话说明即可。" }], details: {} }; },
    });
  } };
}

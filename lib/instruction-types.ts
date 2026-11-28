export const INSTRUCTION_ENGINES = ["pi", "claude", "codex"] as const;
export type InstructionEngine = typeof INSTRUCTION_ENGINES[number];
export type InstructionScope = "global" | "project";
export const PI_INSTRUCTION_NAMES = ["AGENTS.override.md", "AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD"] as const;

export interface InstructionDocument {
  path: string;
  targetPath: string;
  exists: boolean;
  content: string;
  version: string;
}

export interface InstructionSource {
  path: string;
  scope: InstructionScope;
  kind: "instructions" | "system" | "append";
}

export interface InstructionsSnapshot {
  engine: InstructionEngine;
  cwd: string | null;
  documents: { global: InstructionDocument; project: InstructionDocument | null };
  sources: InstructionSource[];
  runtime?: {
    state: "not-loaded" | "other-project" | "tools-disabled" | "pending" | "loaded" | "restart-required";
    sources: string[];
  };
}

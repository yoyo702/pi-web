"use client";

import { createContext, useContext } from "react";
import { standalone } from "@/lib/workspace-scope";

export const WorkspaceContext = createContext(standalone);
export function useWorkspaceScope() { return useContext(WorkspaceContext); }

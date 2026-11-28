import type { ProjectWorkspace } from "./project-workspaces";

export interface ProjectGroup {
  id: string;
  name: string;
  projectRoots: string[];
  revision: number;
  /** Missing on older groups; retain alphabetical order until explicitly moved. */
  order?: number;
}
export const PROJECT_GROUP_NAME_MAX = 60;
export const UNGROUPED_PROJECTS = "ungrouped";
export function sortProjectGroups(groups: readonly ProjectGroup[]): ProjectGroup[] {
  return [...groups].sort((a, b) => (a.order ?? Infinity) - (b.order ?? Infinity) || a.name.localeCompare(b.name));
}
export function groupedProjects(workspaces: readonly ProjectWorkspace[], groups: readonly ProjectGroup[]) {
  const assigned = new Set<string>();
  const sections: Array<{ id: string; name: string; group?: ProjectGroup; projects: ProjectWorkspace[] }> = sortProjectGroups(groups).map((group) => {
    const members = new Set(group.projectRoots);
    const projects = workspaces.filter((workspace) => members.has(workspace.projectRoot) && !assigned.has(workspace.projectRoot));
    projects.forEach((workspace) => assigned.add(workspace.projectRoot));
    return { id: group.id, name: group.name, group, projects };
  });
  const ungrouped = workspaces.filter((workspace) => !assigned.has(workspace.projectRoot));
  if (ungrouped.length) sections.push({ id: UNGROUPED_PROJECTS, name: "Ungrouped", projects: ungrouped });
  return sections;
}

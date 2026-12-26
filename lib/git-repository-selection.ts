import { workspaceService, standalone } from "@/lib/workspace-scope";

/** Which repository Git Review shows for a project folder holding several. */
export function selectedRepositoryStorageKey(workspaceCwd: string): string {
  return `pi-web:git-repository:${encodeURIComponent(workspaceCwd)}`;
}

export const SELECT_GIT_REPOSITORY_EVENT = "pi-web:select-git-repository";

export interface SelectGitRepositoryDetail {
  workspaceCwd: string;
  repositoryPath: string;
}

export const gitRepositorySelectionFor = workspaceService(scope => {
  const { workspaceStorage } = scope;
  /**
   * Makes Git Review show `repositoryPath` for the project at `workspaceCwd`:
   * remembered for a panel that mounts later, and announced to one already open.
   */
  function selectGitRepository(workspaceCwd: string, repositoryPath: string) {
    try { workspaceStorage.setItem(selectedRepositoryStorageKey(workspaceCwd), repositoryPath); } catch { /* storage can be unavailable */ }
    window.dispatchEvent(new CustomEvent<SelectGitRepositoryDetail>(SELECT_GIT_REPOSITORY_EVENT, { detail: { workspaceCwd, repositoryPath } }));
  }

  return { selectGitRepository };
});

export const { selectGitRepository } = gitRepositorySelectionFor(standalone);

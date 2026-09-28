/** Which repository Git Review shows for a project folder holding several. */
export function selectedRepositoryStorageKey(workspaceCwd: string): string {
  return `pi-web:git-repository:${encodeURIComponent(workspaceCwd)}`;
}

export const SELECT_GIT_REPOSITORY_EVENT = "pi-web:select-git-repository";

export interface SelectGitRepositoryDetail {
  workspaceCwd: string;
  repositoryPath: string;
}

/**
 * Makes Git Review show `repositoryPath` for the project at `workspaceCwd`:
 * remembered for a panel that mounts later, and announced to one already open.
 */
export function selectGitRepository(workspaceCwd: string, repositoryPath: string) {
  try { localStorage.setItem(selectedRepositoryStorageKey(workspaceCwd), repositoryPath); } catch { /* storage can be unavailable */ }
  window.dispatchEvent(new CustomEvent<SelectGitRepositoryDetail>(SELECT_GIT_REPOSITORY_EVENT, { detail: { workspaceCwd, repositoryPath } }));
}

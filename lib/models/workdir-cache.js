/** @babel */
/**
 * Cache Git discovery for paths that the repository registry could not resolve.
 */
export default class WorkdirCache {
  constructor(repositories, maxSize = 1000) {
    this.repositories = repositories;
    this.maxSize = maxSize;
    this.known = new Map();
  }

  async find(startPath) {
    const known = this.known;
    if (known.has(startPath)) return known.get(startPath);

    const result = await this.repositories.discoverGitRepository(startPath);
    // A blocked result carries a worker-issued token tied to the current path
    // identities. A subsequent lookup should obtain it from current discovery.
    if (result.status === "untrusted") return result;

    const repository = result.status === "present" ? result : null;
    if (!repository && lumine.config.get("git-panel.reportCannotLocateWorkspaceError")) {
      console.error(`Unable to locate Git workspace root for ${startPath}.`);
    }
    if (known === this.known) {
      if (known.size >= this.maxSize) known.clear();
      known.set(startPath, repository);
    }
    return repository;
  }

  invalidate() {
    this.known = new Map();
  }
}

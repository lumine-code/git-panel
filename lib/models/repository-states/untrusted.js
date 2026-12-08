/** @babel */
import State from "./state.js";

export default class Untrusted extends State {
  constructor(repository, { trustCandidate, confirmRepositoryTrust }) {
    super(repository);
    const displayPath = trustCandidate.repositoryPath.replace(
      /[\p{Cc}\p{Cf}]/gu,
      (character) => `\\u{${character.codePointAt(0).toString(16)}}`,
    );
    this.trustCandidate = Object.freeze({ ...trustCandidate, displayPath });
    this.confirmRepositoryTrust = confirmRepositoryTrust;
  }

  getTrustCandidate() {
    return this.trustCandidate;
  }

  requestTrust() {
    return this.confirmRepositoryTrust(this.repository);
  }

  getConfig() {
    return Promise.resolve(null);
  }
}

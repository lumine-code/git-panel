/** @babel */
/** @jsx h */
import { View, h } from "../etch/view.js";

import RefHolder from "../models/ref-holder.js";
import GitTabContainer from "../containers/git-tab-container.js";
import dockItemLocation from "./dock-item-location.js";
import gitDockItem from "./git-dock-item.js";

const { location, allowedLocations } = dockItemLocation;

export default class GitTabItem extends View {
  static uriPattern = gitDockItem.GIT_TAB_URI;

  static buildURI() {
    return this.uriPattern;
  }

  constructor(props, children) {
    super(props, children);

    this.refController = new RefHolder();

    this.initialize();
  }

  render() {
    return h(
      "span",
      { style: { display: "contents" } },
      <GitTabContainer controllerRef={this.refController} {...this.props} />,
    );
  }

  serialize() {
    return {
      deserializer: "GitDockItem",
      uri: this.getURI(),
    };
  }

  getTitle() {
    return "Git";
  }

  getIconName() {
    return "git-panel-logo";
  }

  getDefaultLocation() {
    return location;
  }

  getAllowedLocations() {
    return allowedLocations;
  }

  getPreferredWidth() {
    return 400;
  }

  getURI() {
    return this.constructor.uriPattern;
  }

  getWorkingDirectory() {
    return this.props.repository.getWorkingDirectoryPath();
  }

  // Forwarded to the controller instance when one is present

  rememberLastFocus(...args) {
    return this.refController.map((c) => c.rememberLastFocus(...args));
  }

  restoreFocus(...args) {
    return this.refController.map((c) => c.restoreFocus(...args));
  }

  hasFocus(...args) {
    return this.refController.map((c) => c.hasFocus(...args));
  }

  focus() {
    return this.refController.map((c) => c.restoreFocus());
  }

  focusAndSelectStagingItem(...args) {
    return this.refController.map((c) => c.focusAndSelectStagingItem(...args));
  }

  focusAndSelectPatches(document) {
    return this.refController
      .map((controller) => controller.focusAndSelectPatches(document))
      .getOr(null);
  }

  focusAndSelectCommitPreviewButton() {
    return this.refController.map((c) => c.focusAndSelectCommitPreviewButton());
  }

  quietlySelectItem(...args) {
    return this.refController.map((c) => c.quietlySelectItem(...args));
  }

  focusAndSelectRecentCommit() {
    return this.refController.map((c) => c.focusAndSelectRecentCommit());
  }
}

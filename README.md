# git-panel

A forge-agnostic Git integration panel.

Derived from Pulsar's [`github`](https://github.com/pulsar-edit/github) package, with hosting-provider features removed.

## Features

- **Staging area**: stage, unstage, and discard changes per file, hunk, or selected line.
- **Commits**: compose and amend commits, or undo the last commit while keeping its changes staged.
- **Diff viewer**: inspect changes with hunk, line, and word-level highlighting; preview old and new PNG, JPEG, GIF, WebP, BMP, ICO, and AVIF images by dragging a divider in the unified layout or using two previews in the side-by-side layout; fit images to the pane up to 100% zoom; middle-click a unified image to switch between its old and new versions; copy a hunk or selected lines as a diff; switch between unified and side-by-side layouts with aligned soft wrapping, keeping the same diff location and selection.
- **Patch navigation**: browse files and hunks in Navigation Panel, including collapsed diffs, and follow file and hunk markers on the scrollbar in both layouts.
- **Shared rendering**: provide native diff layouts to other packages through the git-panel.diff service.
- **Conflict resolution**: resolve merge conflicts with in-editor controls.
- **Repository context**: follow the selected repository and offer repository setup through Git Center.

The pending diff tab is shared by staged and unstaged files, all staged changes, and commits across repositories. Opening another patch replaces its document in place, keeping the native editors and layout and starting at the new document's first hunk. The current diff remains visible while the next one loads, and a newer selection supersedes an earlier load. Empty patches keep the same renderer ready for the next document; promoting the tab keeps it open separately.

Conflict bodies, retained patch buffers, side-by-side projections and commit drafts keep immutable text snapshots. Large conflict analysis yields between bounded parsing steps and publishes markers only for the current revision; disk marker checks scan the complete text stream, including markers beyond the first eight megabytes. Conflict labels show a bounded preview while resolution and undo preserve the exact full text. Git diff and blob previews use a 256 MiB input budget, including untracked files and files that grow during reading; patch string publication checks a 256 Mi UTF-16 transport budget before formatting. Commit submission and automatic template/merge-message reads use separate 32 Mi budgets; oversized drafts remain editable. Repository URL, path, reference and identity fields are limited to 64 Ki UTF-16 units before string reads. Rejected operations report the limit without truncating file content.

![Review an unstaged patch beside the Git staging panel.](.github/demo.png)

![Drag the divider between old and new image versions in the unified patch view.](.github/demo-images.png)

![Inspect old and new image versions side by side.](.github/demo-images-side-by-side.png)

![Review staged and unstaged files together with independent file and hunk actions.](.github/demo-selection.png)

## Installation

To install `git-panel` search for it in the Install pane of the Lumine settings, or run the command `lumine --install lumine-code/git-panel`.

## Reviewing changes

Use Reveal File in Tree View on an unstaged or staged change to locate it in the project tree. When several rows are selected, the context menu reveals the file you right-clicked and keeps the Git selection intact.

Click a file in Unstaged Changes or Staged Changes to preview its diff. Double-click to stage or unstage it. The two sections share one selection. Shift-click selects a range, Ctrl-click (Cmd-click on macOS) toggles individual files, and combining both modifiers adds a range. Shift+Up and Shift+Down extend or shrink the selection across sections. Ctrl+A (Cmd+A on macOS) selects both sections and leaves merge conflicts separate.

Switching editor tabs selects the active file in the Git panel and scrolls it into view if needed. For a partially staged file, the panel selects both its Unstaged and Staged rows. Closing the last tab or opening a file without changes in the current repository clears the automatic selection. Switching tabs preserves a manual selection of multiple rows. Files outside the current repository leave the selection untouched.

Drag any selected row into the editor to open the whole selection in one permanent diff tab. Drop on a pane edge to open it in a new split, or on the tab bar to choose its position. Right-click a selected file and choose Show Diff, or press Shift+Left to preview the selection. Left moves focus into the diff.

Drop files from the same repository on the top bar of an open diff to append them to that tab. The bar highlights over the title and layout buttons. An extended preview stays open as a permanent tab. Each path appears at most once per staging status. Extending the all-staged preview turns the displayed files and the new entries into a fixed selection.

The combined diff follows list order. Its counters track distinct files and the changes currently visible on each side of the index. A partially staged file can appear twice. Use × on a file header to remove just that entry from the view. This leaves the working tree and index untouched. Removing the penultimate entry returns the tab to a single-file diff.

File headers scroll with their changes. The diff toolbar stays at the top. Click the arrow, filename or empty title area to fold or unfold a file. Expand All also loads deferred diffs. Collapse All leaves just the file headers. Use Stop to interrupt a large batch. Both layouts share these controls.

Copy Diff copies the complete text diff for that file and staging status, even when folded. Discard File removes only that file’s unstaged changes. Use Undo Last Discard in the Git panel to restore them. The angle brackets jump to the file, and × removes a section from the view.

Click a hunk header to select the whole hunk without scrolling. Buttons on any selected hunk act on the entire selection, including changes in other files. Buttons on an unselected hunk act only on that hunk. You can copy a mixed selection as a diff. Staging and unstaging require all selected changes to be on the same side of the index.

Drag over line numbers to select a range. Selections can include rows from both columns in Side by Side. Removing the last range clears the selection. Folding a file drops its selected rows and keeps the selected parts of other files. Newly loaded changes stay outside the selection. After staging a hunk, navigate to the next or previous hunk to continue from its former position.

Use the trash icon on a selected hunk to discard the entire selection. This action is available when every selected change is unstaged. In a combined diff, Undo restores the whole operation if all affected files belong to that tab’s unstaged entries. You can also use Undo Last Discard in the Git panel.

Enter stages or unstages the selection when all selected rows belong to one section. A mixed selection disables Enter and Discard Changes in Selected Files. Stage All and Unstage All still apply to their entire sections.

Drag selected rows onto Staged Changes to stage them or onto Unstaged Changes to unstage them. You can drop on a section header or an empty list. With a mixed selection, only rows from the opposite section change.

## Commands

Commands available in `lumine-workspace`:

- `git-panel:toggle-focus`: open and focus the Git tab, or return focus to editor if already focused,
- `git-panel:toggle-git-tab`: toggle Git tab visibility,
- `git-panel:commit`: commit staged changes,
- `git-panel:amend-last-commit`: amend the last commit,
- `git-panel:toggle-co-authors`: toggle the co-authors editor,
- `git-panel:toggle-expanded-commit-message-editor`: toggle expanded editor,
- `git-panel:stage-all-changes`: stage all unstaged changes,
- `git-panel:unstage-all-changes`: unstage all staged changes,
- `git-panel:discard-all-changes`: discard all unstaged changes,
- `git-panel:undo-last-discard-in-git-tab`: undo last discard,
- `git-panel:open-commit`: open commit by SHA dialog,
- `git-panel:toggle-commit-preview`: toggle commit preview pane,
- `git-panel:view-unstaged-changes-for-current-file`: show unstaged diff for current file,
- `git-panel:view-staged-changes-for-current-file`: show staged diff for current file,
- `git-panel:close-all-diff-views`: close all open diff views,
- `git-panel:close-empty-diff-views`: close empty diff views.

Commands available in `lumine-text-editor` (conflict resolution):

- `git-panel:resolve-as-ours`: resolve conflict as ours,
- `git-panel:resolve-as-theirs`: resolve conflict as theirs,
- `git-panel:resolve-as-base`: resolve conflict as base,
- `git-panel:resolve-as-current`: resolve as current side,
- `git-panel:resolve-as-ours-then-theirs`: resolve as ours then theirs,
- `git-panel:resolve-as-theirs-then-ours`: resolve as theirs then ours,
- `git-panel:revert-conflict-modifications`: revert all conflict modifications,
- `git-panel:dismiss-conflict`: dismiss current conflict.

Commands available in `.git-panel-Git`:

- `git-panel:focus-project`: focus project selector,
- `git-panel:focus-unstaged`: focus unstaged changes,
- `git-panel:focus-staged`: focus staged changes,
- `git-panel:focus-commit`: focus commit message,
- `git-panel:focus-recent-commits`: focus recent commits.

Commands available in `.git-panel-StagingView`:

- `git-panel:jump-to-file`: open file in editor,
- `git-panel:reveal-file`: reveal the current file in the project tree,
- `git-panel:jump-to-file-in-next-pane`: open selected files in the next pane, splitting right if needed,
- `git-panel:split-up`: open selected working-tree files in a new pane above,
- `git-panel:split-down`: open selected working-tree files in a new pane below,
- `git-panel:split-left`: open selected working-tree files in a new pane to the left,
- `git-panel:split-right`: open selected working-tree files in a new pane to the right,
- `git-panel:discard-changes-in-selected-files`: discard changes in selected files,
- `git-panel:show-diff-view`: preview the selected changes together,
- `git-panel:focus-diff-view`: show and focus the diff of the selected changes,
- `git-panel:activate-next-list`: move focus to next file list,
- `git-panel:activate-previous-list`: move focus to previous file list,
- `git-panel:resolve-file-as-ours`: resolve selected file as ours,
- `git-panel:resolve-file-as-theirs`: resolve selected file as theirs.

The split commands open all selected files together in one new pane.

Commands available in `.git-panel-CommitView-coAuthorEditor`:

- `git-panel:co-author-exclude`: exclude co-author from list.

Commands available in `.git-panel-RecentCommits`:

- `git-panel:dive`: open commit detail view,
- `git-panel:undo-last-commit`: undo the last commit,
- `git-panel:copy-commit-sha`: copy commit SHA to clipboard,
- `git-panel:copy-commit-subject`: copy commit subject to clipboard,
- `git-panel:checkout-to-commit`: check out the commit.

Commands available in the diff view:

- `git-panel:surface`: return to the list that opened the diff,
- `git-panel:copy-selected-diff`: copy the selected changes as a unified diff,
- `git-panel:toggle-diff-view`: switch between Unified and Side by Side,
- `git-panel:expand-all`: expand all available file sections, including deferred changes,
- `git-panel:collapse-all`: collapse the file sections and keep their headers visible.

Commands available in `.git-panel-FilePatchView`:

- `git-panel:select-next-hunk`: move the selection to the next hunk of the diff,
- `git-panel:select-previous-hunk`: move the selection to the previous hunk of the diff,
- `git-panel:toggle-patch-selection-mode`: select by hunk instead of by line, or back again,
- `git-panel:jump-to-file`: open the source file at the selected line,
- `git-panel:jump-to-file-in-next-pane`: open the source file at the selected line in the next pane, splitting right if needed,
- `git-panel:discard-selected-lines`: discard the selected changed lines,
- `git-panel:stage-file-mode-change`: stage the change to a file's permission bits,
- `git-panel:unstage-file-mode-change`: unstage the change to a file's permission bits,
- `git-panel:stage-symlink-change`: stage a change between a symlink and a regular file,
- `git-panel:unstage-symlink-change`: unstage a change between a symlink and a regular file.

## Customization

Override the package custom properties in your `styles.css` to adjust its accent and conflict colors:

```css
:root {
  --git-panel-color-blue: var(--accent-indicator-color);
  --git-panel-conflict-ours: var(--syntax-color-added);
  --git-panel-conflict-base: var(--syntax-color-modified);
}
```

## Services

- `background-tips.provider`: provided to teach the package's headline workflow on the empty workspace.
- [`git-panel`](docs/git-panel.md): provided to navigate to the Git tab.
- `git-center.repository-setup`: consumed to open initialization and cloning from the empty panel.
- `tree-view.selection`: consumed to reveal staged and unstaged files in the project tree.
- `tree-view.sorting`: consumed to order Unstaged and Staged separately like an expanded project tree. Without Tree View, each list sorts by full relative path.
- [`git-panel.diff`](docs/git-panel.diff.md): provided to build patch snapshots and render shared native diff layouts.
- `navigation.adapter`: provided to outline the current patch's files and hunks in Navigation Panel.
- `scrollmap.widget`: consumed to mark file and hunk headers on the scrollbar.
- `git.commit-links`: consumed to resolve a pushed commit's optional forge URL.
- `busy-signal`: consumed to report staging, discard, and undo operations on the busy indicator.
- `linter.editors`: consumed to register the commit message editor for linting, so spell checking reaches it.
- `autocomplete.watch-editor`: consumed to register the commit message editor for completions, so the suggestion overlay reaches it.

## Contributing

Got ideas to make this package better, found a bug, or want to help add new features? Just drop your thoughts on GitHub. Any feedback is welcome!

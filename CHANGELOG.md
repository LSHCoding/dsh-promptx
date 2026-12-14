# Changelog

## 0.1.9 — 2026-12-14

- Support DeepSeek Harness 0.3.0-rc.1 and later 0.3.x releases. DeepSeek Harness 0.2.x is no longer supported; stay on PromptX 0.1.8 there.
- Show "the trash record is locked; try again later" again when another dsh profile is holding the trash record, instead of the raw `FILE_LOCK_TIMEOUT` code.
- Explain a save, edit, move, delete, or restore that times out waiting for another dsh profile to finish writing the same library as "another dsh is writing to this library; try again later", instead of showing a raw error code.
- Open dsh web in the browser again from Open in DeepSeek Harness in the About section of PromptX settings when no dsh page is open.
- Build the plugin page and the companion window with React 19.3.1, the version DeepSeek Harness 0.3 provides to plugins.
- Take the companion window's theme variables from DeepSeek Harness 0.3.
- Building from source needs Node.js ^24.22.3 or >=26.13.1, the same range as DeepSeek Harness 0.3.

## 0.1.8 — 2026-11-26

- Highlight Markdown source in the main Prompt editor for light and dark themes. Headings, list markers, and links are blue; bold text and custom tags such as `<context>` are violet, with tags shown as soft chips. Markdown punctuation is dimmed but stays visible, inline code and code blocks get a subtle background, and blockquotes get a side rule. Copying returns the original text.
- Toggle Markdown bold in the main Prompt editor with Command+B on macOS or Ctrl+B on Windows and Linux.
- Type `/` or `、` at the start of a line to insert level 1–3 headings, custom tags, code blocks, or blockquotes. A unique command prefix such as `/co` selects the matching item for Enter. Each item has an icon, moving the pointer over an item selects it, and the custom tag form previews the tags before inserting them.

## 0.1.7 — 2026-11-15

- Prepare the first public distribution on GitHub and npm with an MIT license, package metadata, and desktop installation instructions in English and Chinese.
- Use the PromptX P monogram as the plugin and menu bar / tray icon, including warning and error states.
- Rebuild the plugin before packing so npm packages and release tarballs include the Host, Client, companion window, icons, and styles.
- Include the changelog, project license, and complete bundled-library copyright notices in the installable package.
- Allow the isolated local end-to-end check to install a release tarball with `--package`.
- Refresh Windows library entries after edits that preserve file timestamps and size.
- Read the inherited stdin descriptor on Windows so Electron keeps its connection to dsh.

## 0.1.6 — 2026-11-13

- Open PromptX settings in a window of their own from the toolbar gear, the Settings shortcut, the library's Open settings button, and Settings… in the menu bar or tray, instead of switching to the plugin page in dsh. Shortcuts, Editor, Prompt library, Optimize, and About sections cover every setting, and each change takes effect immediately.
- Record shortcuts by pressing the keys, with conflicts reported before they are saved. Choose the library folder with the system folder picker and open it in the file manager. Start a custom rewrite instruction from the default text.
- Trim the plugin page in dsh to what must work while the window isn't running: the window status, Show window and Restart window, runtime download and deletion, the download source, and the global shortcut. Open PromptX settings on that page opens the settings window, and the About section of the settings window links back to the plugin page.
- Both places edit the same configuration, and the last saved change to a setting wins. The settings window shows the saved value as soon as the change is written.

## 0.1.5 — 2026-11-12

- Align the headers and footers of the library, editor, and chat columns, and let the empty space in each header move the window. Put the library toggle at the left of the toolbar and Settings and Chat at the right. Keep the hide-window button in the window's top-right corner, in the chat header while the chat panel is open.
- Show the library preview only after you select a prompt. Close it with the × at the right of the preview title, or with Hide preview in that prompt's More menu or the More menu below the list. Keep Insert at cursor and More in a fixed row below the list. Delete a folder from the button on its row or from its context menu. Fix a horizontal scrollbar that appeared in the list when hovering over or selecting a prompt.
- Color each tag automatically from its name with a muted palette that has separate light and dark versions, so a tag keeps the same color everywhere.
- Increase the editor line height to 1.6 and show the copy shortcut inside the Copy and hide button.
- Add an empty state to the chat panel with a button that rewrites the editor content. Put Send inside the chat box, show each rewrite in a card with Copy and Apply in its header, and collapse the first prompt to four lines.
- Show a single editable title in the entry editor, with the folder and tags on one row. Align dialog fields, and note when the model suggested the title and tags.

## 0.1.4 — 2026-11-12

- Place the toolbar above the editor and make each toolbar shortcut configurable in PromptX settings.
- Keep the Chat button visible and start with the chat panel closed. Send a prompt directly from the empty chat panel to start a rewrite. Clearing the conversation leaves the panel open.
- Create folders, move folders to the library trash, and choose a destination when saving a prompt. New prompts default to Uncategorized. Saving changes to an existing prompt can move it to another folder.
- Restore the editor width on restart when the chat panel was open at shutdown.

## 0.1.3 — 2026-11-11

- Generate a title and tags with the default dsh model when saving a new prompt. Review or edit the suggestions before saving, or enter metadata manually if generation fails.
- Edit a saved prompt's title, tags, and body in its separate editor. Keep multi-word tags and recover unfinished metadata edits with the entry draft.

## 0.1.2 — 2026-11-11

- Keep the floating editor visible when it loses focus, including on profiles that previously enabled automatic hiding. Pressing the global shortcut again hides the window even when another app has focus.
- Show both library columns on first launch. Keep the editor width when toggling the library where display space permits.
- Replace the toolbar's Settings icon with a gear.

## 0.1.1 — 2026-11-10

- Insert library entries at the editor cursor by double-clicking a row, preserving selection replacement, undo, and editor focus.
- Add independently configurable Chinese-input conversions for `·` to backticks/code blocks and `¥` / `￥` to dollar signs/display math blocks.
- Make Save and the save shortcut in the main window always create a new library entry. Restore older drafts without retaining their file-update binding.
- Open existing library entries in a separate editor window, where Save changes updates that entry. Keep the main draft intact, confirm unsaved closes and switches, and store unfinished entry edits in a separate recovery draft.

Manual macOS input-method and desktop-interaction acceptance, and cross-platform CI verification, remain pending.

## 0.1.0 — 2026-11-09

Initial version for local installation in DeepSeek Harness.

- Open a floating prompt editor with a configurable global shortcut; copy the prompt, hide the window, and return focus to the previous app.
- Edit Markdown with list continuation and indentation, and keep drafts across companion and dsh restarts.
- Search, insert, open, save, rename, tag, and favorite prompts in a local Markdown library; restore deleted prompts from the trash.
- Stream rewrites from the model configured in dsh, continue the conversation, and apply or copy the result.
- Download and verify the companion's Electron runtime, and manage the companion from the dsh plugin settings.

macOS is supported. Windows and Linux are previews; cross-platform CI verification and manual testing on those platforms are pending.

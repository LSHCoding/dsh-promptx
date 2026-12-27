# dsh-promptx

English | [中文](README.zh.md)

PromptX is a [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (dsh) plugin with a small companion window that keeps running after dsh quits. Press a global shortcut in any app and a prompt editor floats above it. Write a prompt, reuse one from your Markdown prompt library, or let the model configured in dsh rewrite it. Press ⌘↩ to copy the whole prompt; the window hides and focus returns to the app you were using, ready to paste.

> [PromptX v0.1.10](https://github.com/LSHCoding/dsh-promptx/releases/tag/v0.1.10) supports DeepSeek Harness 0.3.x and 0.4.x. macOS is supported. Windows and Linux are previews pending manual verification.

## What it does

- **Global shortcut and floating window.** The default is ⌃P on macOS and Ctrl+Alt+P on Windows and Linux. The window stays above other apps when you click elsewhere. Press the global shortcut again or copy and hide to dismiss it.
- **Editor**: edit and copy Markdown source with syntax highlighting for light and dark themes. The editor supports list continuation, Tab indentation, and optional Chinese-input conversions for backticks/code blocks and dollar signs/math blocks. Toggle bold with ⌘B on macOS or Ctrl+B on Windows and Linux. At the start of a line, type `/` or `、` to open Insert. Use `h1`, `h2`, or `h3` for headings, `tag` for a custom tag, `code` for a code block, or `quote` for a blockquote. Enter confirms the selected item.
- **Prompt library**: a normal folder of Markdown files with YAML front matter (title, tags, favorite). Search, filter, insert at the cursor, open, save, rename, tag, favorite, delete to a trash folder and restore. Files you have not edited in PromptX are never modified.
- **Rewrite with your dsh model**: a side panel streams a rewrite from the default model configured in dsh (dsh must be running), with follow-up requests, apply (one undo restores the original), and copy.
- **Drafts are kept**: hiding the window, restarting the window, or quitting or restarting dsh keeps your draft.

## Running without dsh

PromptX keeps running after dsh quits. Without dsh you can still open the window, edit and copy, use drafts, the prompt library (folders and trash included), and settings. Rewriting, and generating titles and tags on save, need dsh. When dsh is not open, PromptX says so, and you enter the title and tags yourself. Quit PromptX with **Quit PromptX** in the menu bar or tray icon menu. Disabling or uninstalling the plugin does not stop it.

On macOS, open PromptX without dsh from Spotlight as **PromptX for dsh**. The entry is `~/Applications/PromptX for dsh.app`, which dsh creates when it starts PromptX. To start PromptX at login, turn on **Launch at login** in **Settings > About**. It is off by default. On Windows and Linux, PromptX keeps running after dsh quits, but there is no separate entry to start it again. dsh is still needed once after installation, to download the Electron runtime.

## Requirements

- DeepSeek Harness 0.3.0-rc.1 or a later 0.3.x release, or 0.4.0-rc.1 or a later 0.4.x release (desktop app or `dsh web`). If you use 0.2.2-rc.1 or a later 0.2.x release, install [`dsh-promptx@0.1.8`](https://github.com/LSHCoding/dsh-promptx/releases/tag/v0.1.8).
- macOS 13 or later (Apple silicon or Intel). Windows 10/11 and Linux are previews.
- Network access on first run: the companion window runs on Electron 44.10.2 (about 125–160 MB), which PromptX downloads once into the dsh data directory and verifies against SHA-256 checksums shipped with the plugin. The download uses a mirror in mainland China first and falls back to GitHub; you can choose the source in PromptX settings or on the plugin page in dsh.

## Install

Install PromptX from the Plugins page in DeepSeek Harness Desktop.

1. Open **Plugins** and select **Add plugin**. The dropdown also has **Install a third-party plugin**.
2. Enter `dsh-promptx@0.1.10` in the package input. `dsh-promptx` without a version also works, but shortly after a release it can resolve to an older version, which dsh 0.4 rejects as incompatible.
3. Select **Install**, then **Enable now**. Restart dsh if prompted.
4. Open the PromptX plugin page to see the companion runtime download progress. When the status shows the global shortcut is active, press ⌃P on macOS or Ctrl+Alt+P on Windows and Linux.

dsh installs the built plugin. PromptX downloads and verifies the companion runtime on first launch, and that download needs dsh to be running. Configure dsh's default model to use prompt rewriting and model-generated titles and tags.

For a CLI installation of dsh, use the profile you normally run.

```bash
dsh plugin --profile <your-profile> add dsh-promptx@0.1.10
```

Restart that dsh instance after installation. Desktop users can manage their installation through its Plugins page.

### Install a release tarball

Download `dsh-promptx-0.1.10.tgz` and `SHA256SUMS` from the [v0.1.10 release](https://github.com/LSHCoding/dsh-promptx/releases/tag/v0.1.10). On macOS, run `shasum -a 256 -c SHA256SUMS` in the download folder. Once the checksum matches, enter the tarball's absolute path in dsh's **Add plugin** dialog, install it, and enable PromptX. CLI users can install the same file with the following command.

```bash
dsh plugin --profile <your-profile> add /absolute/path/to/dsh-promptx-0.1.10.tgz
```

Use the plugin page's update action when offered. If your dsh version requires reinstalling third-party plugins to update them, remove PromptX and install the desired version. Your library, drafts, and settings are kept. The running window restarts once after dsh starts with the new version.

## Using it

| Action | macOS default | Windows / Linux default |
| --- | --- | --- |
| Show or hide the window | ⌃P (configurable) | Ctrl+Alt+P (configurable) |
| Copy everything and hide | ⌘↩ | Ctrl+Enter |
| Save to the library | ⌘S | Ctrl+S |
| Show or hide the library | ⌘L | Ctrl+L |
| Rewrite with the model / stop | ⇧⌘O | Shift+Ctrl+O |
| Hide the window | Esc | Esc |

Clear, Chat, and Settings start without a shortcut. Leave any toolbar shortcut field blank to disable that binding.

On first launch, the folder and prompt columns are visible on the left. Select a prompt to preview it below the list. To close the preview, click **×** at the right of its title or choose **Hide preview** from **More**. Each tag gets a color from its name, so it looks the same everywhere. Toggling the library adjusts the window width to preserve the editor width within display and window size limits.

The toolbar sits above the editor, with the library toggle on the left and **Chat** on the right. **Chat** shows or hides the panel on the right, which starts closed. The button that hides the window stays in the window's top-right corner, in the chat header while the panel is open. In an empty chat panel, select **Optimize editor content**, or enter a prompt in the chat box and select **Send** to start a rewrite, then use the same box for follow-up requests. The toolbar's rewrite button and **Optimize editor content** use the main editor draft. Each rewrite appears in its own card. Select **Apply** on the card to update that draft. Without dsh, these actions show a notice that dsh must be open first, and your draft stays as it is. Clearing the conversation leaves the panel open. PromptX restores the editor width on restart within the available screen space.

Double-click a library entry to insert its body at the editor's cursor, replacing any selected text. **Save** and the Save shortcut in the main window start a new library entry. The default dsh model suggests a title and tags. Review or edit them, choose a folder (default **Uncategorized**), and select **Save**. If the model can't suggest a unique title, you can enter the title and tags yourself. When dsh is not open, the dialog says so and you enter the title and tags by hand. Use the folder column to create folders. Hover over a folder and select its delete button, or right-click it, to move the folder and its contents to the library trash. Restore deleted folders from the trash.

Use **Open in editor** on a library entry to edit its body, title, tags, and folder in a separate window above PromptX. Separate tags with commas to keep phrases like `Code Review` together. **Save changes** and ⌘S / Ctrl+S update the selected entry and move it if you chose a different folder. Closing or switching away from unsaved edits asks whether to save, discard, or cancel. Unfinished entry edits have their own recovery draft.

With input conversions enabled, typing two `·` characters produces two backticks; a third creates a code block. Two `¥` or `￥` characters produce `$$`; a third creates a display math block. Single characters and pasted text are preserved. Each conversion can be undone, and each feature has its own switch in PromptX settings.

The menu bar (macOS) or tray icon has Show/Hide, Reset window position, Settings…, Restart window, and Quit PromptX. The gear in the editor toolbar and Settings… open the PromptX settings window above the editor, without switching to dsh. Settings work whether or not dsh is open. Change the global shortcut and the seven toolbar shortcuts by recording a key combination, choose the library folder with the system folder picker, and adjust delete confirmation, input conversions, and the rewrite instruction. Each change takes effect immediately. The About section shows whether dsh is connected, and on macOS it has the Launch at login switch. The PromptX plugin page in dsh shows the window status, Show window, Restart window, runtime download and deletion, and the download source. Its global shortcut field is disabled while dsh is not connected to the window. Its Open PromptX settings button opens the settings window, and the settings window's About section links back to the plugin page.

## Where data lives

All paths are under the dsh data directory (`~/.dsh` unless `DSH_HOME` is set):

| What | Where |
| --- | --- |
| Prompt library (default) | `promptx/library/` — any folder you choose in settings |
| Deleted prompts and folders | `_trash/` inside the library folder |
| Draft | `promptx/drafts/main.json` |
| Entry-editor recovery draft | `promptx/drafts/entry.json` |
| Settings | `promptx/settings.json` |
| Window program (installed copies) | `promptx/app/` |
| Companion runtime | `promptx/runtime/` |
| Local socket and connection file | `promptx/run/` |
| macOS launch entry | `~/Applications/PromptX for dsh.app` when the data directory is `~/.dsh`, otherwise `promptx/PromptX for dsh.app` |
| Window position and panel state | `promptx/prefs.json` |
| Companion logs (no prompt text) | `promptx/logs/` |

Drafts and settings from earlier versions were kept in `storages/` and in each profile's dsh configuration. The first start of this version imports them and leaves the old files where they are. All dsh profiles now share one window, one draft, and one set of settings. Only the draft and settings of the first profile that starts are imported.

PromptX stores your library and drafts locally. When you save a new prompt or request a rewrite, dsh sends the prompt text to your configured model. PromptX and dsh talk over a local socket (a named pipe on Windows). Both sides prove who they are with a shared secret, and PromptX opens no network port.

## Uninstall

Disabling or removing the plugin does not stop PromptX. If you turned on **Launch at login**, turn it off in **Settings > About** first. After removing the plugin, choose **Quit PromptX** in the menu bar or tray icon menu. On macOS, then delete `~/Applications/PromptX for dsh.app`.

In dsh, open **Plugins**, select PromptX, and choose **Uninstall**. In dsh 0.4 it is in the **More** menu. For a CLI installation, use the same profile as during installation.

```bash
dsh plugin --profile <your-profile> remove dsh-promptx
```

Removing the plugin keeps your library, draft, and settings. To reclaim disk space, delete the runtime from the PromptX plugin page in dsh before removing the plugin, or quit PromptX and delete `promptx/runtime/` and `promptx/app/` in the dsh data directory afterwards.

## Development

Use Node.js ^24.22.3 or >=26.13.1 (the same range as DeepSeek Harness 0.3 and 0.4) and the pnpm version declared in `package.json`.

```bash
pnpm install --frozen-lockfile
pnpm typecheck
pnpm lint
pnpm test        # unit tests
pnpm smoke       # builds, downloads Electron, starts the companion and checks the handshake
```

To try a local checkout, run `pnpm build`, then enter the checkout's absolute path in dsh's **Add plugin** dialog. For development, use a dedicated dsh profile such as `promptx-dev`. Restart that dsh instance after rebuilding Host or companion code. dsh replaces a running PromptX with the new build.

`pnpm pack` runs the build and produces `dsh-promptx-0.1.10.tgz` from this checkout. Check the built package in an isolated temporary dsh profile with the following command. The script uses dsh 0.4.0-rc.1 and removes its temporary profile on exit. Add `--dsh 0.3.0-rc.1` to check another dsh version, or `--keep` to retain the profile for diagnosis.

```bash
node scripts/e2e-local.mjs --package /absolute/path/to/dsh-promptx-0.1.10.tgz
```

## License

PromptX is released under the MIT license. The project license and notices for adapted code and bundled libraries are included in the installable package. See [LICENSE](LICENSE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

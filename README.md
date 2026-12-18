# Clasp for VS Code

Manage Google Apps Script projects with [`clasp`](https://github.com/google/clasp) from a visual sidebar — clone, pull, push, watch and deploy with buttons instead of the terminal.

## Features

| Button / command | What it does |
| --- | --- |
| ☁ **Sidebar tree** | Lists every Apps Script project in the workspace (`.clasp.json` at folder roots and one level deep) and its local files — plus a **"Your Google projects"** section from `clasp list`; click any remote project to clone it |
| **Pull** (view title) | `clasp pull` — overwrite local files with the remote script |
| **Push** (view title + editor title) | `clasp push` — upload local files, with a modal confirmation |
| **Refresh** (view title) | Re-scan the workspace for projects |
| **Clone Project** | Pick from your projects (`clasp list`) or paste a script ID, choose a folder, then `clasp clone` |
| **Create Project** | Wizard for `clasp create` (standalone, sheets, docs, slides, forms, webapp, api) |
| **Toggle Push Watch** | Start/stop `clasp push --watch` — every save is pushed automatically |
| **Open in Browser** | Pick IDE, container, or deployed web app (`open-script` / `open-container` / `open-web-app`) |
| **Create Deployment** | `clasp deploy -d "description"` |
| **List Deployments** | Shows deployments in a Quick Pick; select one to remove it (`clasp undeploy`) |
| **Show Recent Logs** | `clasp logs` into the output channel |
| **Login / Logout** | Runs `clasp login` / `clasp logout` in an integrated terminal (needs your browser) |
| **Status bar** | Shows the active script name; click for quick actions |

Errors are classified so you get targeted fixes: if clasp isn't installed you can jump straight to `npm install -g @google/clasp`; if your session expired you're offered one-click login.

## Requirements

- [Node.js](https://nodejs.org) 18+
- clasp installed globally: `npm install -g @google/clasp`
- Google account authorized once via `clasp login` (or run **Clasp: Login**)

## Extension settings

| Setting | Default | Description |
| --- | --- | --- |
| `clasp.executablePath` | `clasp` | Path to the clasp executable if it isn't on your `PATH` |
| `clasp.confirmPush` | `true` | Confirm before pushing |
| `clasp.confirmPull` | `true` | Confirm before pulling (destructive to local files) |
| `clasp.allowSymlinks` | `false` | Pass `--allow-symlinks` to every clasp command (needed on Windows when folders contain junctions/symlinks) |

## Troubleshooting

- **"User has not enabled the Apps Script API"** — enable it at [script.google.com/home/usersettings](https://script.google.com/home/usersettings); the extension offers a one-click link when clasp reports this
- **"Security Error: Content directory is a symlink"** — root cause found: VS Code dialogs hand the extension a lowercase drive letter (`d:\…`) and clasp v3's path guard treats it as a mismatched symlink. The extension normalizes the drive letter before spawning clasp; `clasp.allowSymlinks` remains as an escape hatch for genuinely symlinked folders
- **`clasp list` shows nothing but you have projects** — only *standalone* scripts appear; scripts bound to Sheets/Docs are never listed, clone those by script ID. Also note clasp v3 exits 0 with "No script files found." when the Apps Script API is disabled — another reason the error toast links to the settings page

## Development

```bash
npm install
npm run watch     # or: npm run build
```

Press **F5** in VS Code to launch an Extension Development Host with the extension loaded. Test it inside any folder containing a `.clasp.json`.

Package a `.vsix` with `npm run package`.

## Known limitations / roadmap

- **No "script container" option** (deprecated) — clasp v3 stopped recording `parentId` when cloning, so `clasp open-container` fails with "Parent ID not set" on v3-cloned projects. If you ever need it: add `"parentId": "<Drive ID from the doc's URL>"` to `.clasp.json` and run `clasp open-container` in a terminal
- **Multi-project workspaces** — with 2+ projects, palette commands ask which one to use; better yet, hover a project row in the sidebar for inline **Pull / Push** buttons targeting that project, and the editor-title Push button resolves whichever project contains the file being edited
- Deployment and project listing parse clasp's human-readable output (best effort; format may change between clasp versions)
- The tree is one level deep and doesn't show remote-only or dirty file states
- No SCM-style diff preview before push/pull
- Multi-root workspaces are detected but the status bar shows only the first project

import os from 'os';
import * as vscode from 'vscode';
import {
  basename,
  classifyRunError,
  findProjects,
  parseDeploymentIds,
  type ClaspProject,
  type ClaspRunner,
  type RunResult,
} from './clasp';
import { ProjectNode } from './tree';
import type { ClaspStatusBar } from './statusbar';

export interface CommandDeps {
  runner: ClaspRunner;
  output: vscode.OutputChannel;
  status: ClaspStatusBar;
  /** Re-scan the workspace and refresh tree + status bar. */
  refresh: () => Promise<void>;
}

interface WatchHandle {
  kill(): void;
}

interface CommandState {
  watch?: WatchHandle;
}

type QuickAction = vscode.QuickPickItem & { id: string };

const CREATE_TYPES: QuickAction[] = [
  { label: 'standalone', description: 'Standalone Apps Script project', id: 'standalone' },
  { label: 'sheets', description: 'Bound to a Google Sheet', id: 'sheets' },
  { label: 'docs', description: 'Bound to a Google Doc', id: 'docs' },
  { label: 'slides', description: 'Bound to a Google Slides deck', id: 'slides' },
  { label: 'forms', description: 'Bound to a Google Form', id: 'forms' },
  { label: 'webapp', description: 'Deployable web app', id: 'webapp' },
  { label: 'api', description: 'API executable', id: 'api' },
];

export function registerCommands(context: vscode.ExtensionContext, deps: CommandDeps): vscode.Disposable[] {
  const state: CommandState = {};

  const command = (name: string, fn: (arg?: unknown) => Promise<void>): vscode.Disposable =>
    vscode.commands.registerCommand(name, async (arg?: unknown) => {
      try {
        await fn(arg);
      } catch (error) {
        vscode.window.showErrorMessage(`Clasp: ${error instanceof Error ? error.message : String(error)}`);
      }
    });

  async function push(arg?: unknown): Promise<void> {
    const project = (await resolveProjectFromArg(arg)) ?? (await requireProject());
    if (!project) {
      return;
    }
    if (confirmEnabled('clasp.confirmPush')) {
      const proceed = await vscode.window.showWarningMessage(
        `Push local files to Apps Script for “${project.name}”?`,
        { modal: true },
        'Push',
      );
      if (proceed !== 'Push') {
        return;
      }
    }
    await runToCompletion(['push'], project.folder, 'Clasp: pushing…');
    void vscode.window.showInformationMessage(`Clasp: pushed “${project.name}”.`);
  }

  async function pull(arg?: unknown): Promise<void> {
    const project = (await resolveProjectFromArg(arg)) ?? (await requireProject());
    if (!project) {
      return;
    }
    if (confirmEnabled('clasp.confirmPull')) {
      const proceed = await vscode.window.showWarningMessage(
        `Pulling replaces your local files with the remote versions of “${project.name}”.`,
        { modal: true },
        'Pull',
      );
      if (proceed !== 'Pull') {
        return;
      }
    }
    await runToCompletion(['pull'], project.folder, 'Clasp: pulling…');
    void vscode.window.showInformationMessage(`Clasp: pulled “${project.name}”.`);
  }

  /** Stop the running push watch, if any. */
  function stopWatch(notify = true): void {
    if (!state.watch) {
      return;
    }
    state.watch.kill();
    state.watch = undefined;
    deps.status.setWatch(false);
    if (notify) {
      void vscode.window.showInformationMessage('Clasp: push watch stopped.');
    }
  }

  async function toggleWatch(): Promise<void> {
    if (state.watch) {
      stopWatch();
      return;
    }
    const project = await requireProject();
    if (!project) {
      return;
    }
    state.watch = deps.runner.start(['push', '--watch'], project.folder);
    deps.status.setWatch(true, project.name);
    deps.output.show(true);
    void vscode.window.showInformationMessage(
      `Clasp: watching “${project.name}” — every save is pushed. Run “Clasp: Toggle Push Watch” again to stop.`,
    );
  }

  async function clone(arg?: unknown): Promise<void> {
    // Tree clicks on "Your Google projects" items pass { scriptId } directly;
    // otherwise just ask for the ID (the sidebar already lists your projects).
    const preset = arg as { scriptId?: string } | undefined;
    const scriptId =
      preset?.scriptId ??
      (await vscode.window.showInputBox({
        prompt: 'Apps Script project ID to clone — your projects are listed in the sidebar',
        placeHolder: 'e.g. 1AbCdefGhIjKlMnOpQrStUvWxYz…',
      }));
    if (!scriptId) {
      return;
    }
    const folder = await pickFolder(
      'Select folder to clone into',
      vscode.workspace.workspaceFolders?.[0]?.uri,
    );
    if (!folder) {
      return;
    }
    let result = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `Clasp: cloning into ${basename(folder)}…` },
      () => deps.runner.run(['clone', scriptId], folder),
    );
    if (result.code !== 0 && classifyRunError(result) === 'symlink') {
      const choice = await vscode.window.showErrorMessage(
        `clasp refused “${basename(folder)}” — it contains symlinks/junctions (e.g. node_modules). Enable clasp’s --allow-symlinks flag and retry?`,
        'Enable & retry',
        'Show output',
      );
      if (choice === 'Enable & retry') {
        await vscode.workspace
          .getConfiguration('clasp')
          .update('allowSymlinks', true, vscode.ConfigurationTarget.Workspace);
        result = await deps.runner.run(['clone', scriptId], folder);
      } else if (choice === 'Show output') {
        deps.output.show(true);
        return;
      } else {
        return;
      }
    }
    if (result.code !== 0) {
      await reportError(result);
      return;
    }
    await deps.refresh();
    const open = await vscode.window.showInformationMessage(
      `Cloned “${scriptId}” into ${basename(folder)}.`,
      'Open folder',
    );
    if (open === 'Open folder') {
      void vscode.commands.executeCommand('vscode.openFolder', folder);
    }
  }

  async function create(): Promise<void> {
    const type = await vscode.window.showQuickPick(CREATE_TYPES, {
      placeHolder: 'Select the type of Apps Script project',
    });
    if (!type) {
      return;
    }
    const title = await vscode.window.showInputBox({
      prompt: 'Project title (optional)',
      placeHolder: 'My Apps Script project',
    });
    if (title === undefined) {
      return;
    }
    const folder = await pickFolder(
      'Select folder to create the project in',
      vscode.workspace.workspaceFolders?.[0]?.uri,
    );
    if (!folder) {
      return;
    }
    const args = ['create', '--type', type.id];
    if (title) {
      args.push('--title', title);
    }
    const result = await runToCompletion(args, folder, 'Clasp: creating project…');
    if (!result) {
      return;
    }
    await deps.refresh();
    const open = await vscode.window.showInformationMessage(`Created ${type.label} project.`, 'Open folder');
    if (open === 'Open folder') {
      void vscode.commands.executeCommand('vscode.openFolder', folder);
    }
  }

  async function open(): Promise<void> {
    const project = await requireProject();
    if (!project) {
      return;
    }
    const targets: QuickAction[] = [
      { label: '$(code) Apps Script IDE', id: 'open-script' },
      { label: '$(globe) Deployed web app', id: 'open-web-app' },
    ];
    const picked = await vscode.window.showQuickPick(targets, {
      placeHolder: `Open “${project.name}” in the browser`,
    });
    if (!picked) {
      return;
    }
    if (picked.id === 'open-script') {
      // Build the IDE URL directly — instant, and doesn't depend on clasp
      // being able to spawn the OS default browser (which it often can't surface).
      await vscode.env.openExternal(
        vscode.Uri.parse(`https://script.google.com/home/projects/${project.scriptId}/edit`),
      );
      return;
    }
    const result = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: 'Clasp: opening web app…' },
      () => deps.runner.run([picked.id], project.folder),
    );
    if (result.code !== 0) {
      await reportError(result);
      return;
    }
    // clasp prints the URL it tried to open; the tab sometimes opens behind
    // the VS Code window — and sometimes nothing is printed at all, so
    // always surface feedback here.
    const url = /https:\/\/\S+/.exec(result.stdout)?.[0];
    if (url) {
      const choice = await vscode.window.showInformationMessage(
        'Opened in browser — no tab appeared?',
        'Open URL',
        'Copy URL',
      );
      if (choice === 'Open URL' && url) {
        await vscode.env.openExternal(vscode.Uri.parse(url));
      } else if (choice === 'Copy URL' && url) {
        await vscode.env.clipboard.writeText(url);
      }
      return;
    }
    // clasp sometimes exits 0 without opening anything (e.g. "Parent ID not
    // set") — never stay silent, surface what it said.
    const reason = result.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean);
    const choice = await vscode.window.showWarningMessage(
      reason ? `clasp: ${reason}` : 'clasp finished, but opened nothing and printed nothing.',
      'Show output',
    );
    if (choice === 'Show output') {
      deps.output.show(true);
    }
  }

  async function deploy(): Promise<void> {
    const project = await requireProject();
    if (!project) {
      return;
    }
    const description = await vscode.window.showInputBox({
      prompt: 'Deployment description (optional)',
      placeHolder: 'What changed in this version?',
    });
    if (description === undefined) {
      return;
    }
    const args = ['deploy'];
    if (description) {
      args.push('-d', description);
    }
    const result = await runToCompletion(args, project.folder, 'Clasp: deploying…');
    if (result) {
      const id = /Deployment ID:\s*(\S+)/.exec(result.stdout)?.[1];
      const message = id ? `Clasp: deployed “${project.name}” (${id}).` : `Clasp: deployed “${project.name}”.`;
      const choice = await vscode.window.showInformationMessage(message, 'List deployments');
      if (choice === 'List deployments') {
        void vscode.commands.executeCommand('clasp.deployments');
      }
    }
  }

  async function listDeployments(): Promise<void> {
    const project = await requireProject();
    if (!project) {
      return;
    }
    const result = await deps.runner.run(['deployments'], project.folder);
    if (result.code !== 0) {
      await reportError(result);
      return;
    }
    const ids = parseDeploymentIds(result.stdout);
    if (!ids.length) {
      void vscode.window.showInformationMessage(`Clasp: no deployments found for “${project.name}”.`);
      return;
    }
    const picked = await vscode.window.showQuickPick(
      ids.map((id) => ({ label: `$(cloud) ${id}`, id })),
      { placeHolder: 'Deployments — select one to delete it (Esc to cancel)' },
    );
    if (!picked) {
      return;
    }
    const proceed = await vscode.window.showWarningMessage(`Delete deployment ${picked.id}?`, { modal: true }, 'Delete');
    if (proceed !== 'Delete') {
      return;
    }
    const deleteResult = await deps.runner.run(['undeploy', picked.id], project.folder);
    if (deleteResult.code !== 0) {
      await reportError(deleteResult);
    } else {
      void vscode.window.showInformationMessage(`Clasp: deleted deployment ${picked.id}.`);
    }
  }

  async function showLogs(): Promise<void> {
    const project = await requireProject();
    if (!project) {
      return;
    }
    const result = await deps.runner.run(['logs', '--json'], project.folder);
    if (result.code !== 0) {
      // Older clasp versions don't support --json.
      const fallback = await deps.runner.run(['logs'], project.folder);
      if (fallback.code !== 0) {
        await reportError(fallback);
        return;
      }
    }
    deps.output.show(true);
  }

  async function quickActions(): Promise<void> {
    const actions: QuickAction[] = [
      { label: '$(cloud-upload) Push', id: 'clasp.push' },
      { label: '$(cloud-download) Pull', id: 'clasp.pull' },
      { label: '$(eye) Toggle push watch', id: 'clasp.watch' },
      { label: '$(link-external) Open in browser', id: 'clasp.open' },
      { label: '$(rocket) Create deployment', id: 'clasp.deploy' },
      { label: '$(list-unordered) List deployments', id: 'clasp.deployments' },
      { label: '$(output) Show recent logs', id: 'clasp.logs' },
      { label: '$(key) Login to Google', id: 'clasp.login' },
      { label: '$(sign-out) Logout', id: 'clasp.logout' },
      { label: '$(output) Show clasp output', id: 'clasp.showOutput' },
    ];
    const picked = await vscode.window.showQuickPick(actions, { placeHolder: 'Clasp quick actions' });
    if (picked) {
      await vscode.commands.executeCommand(picked.id);
    }
  }

  // -------------------------------------------------------------------------
  // Helpers
  // -------------------------------------------------------------------------

  /**
   * Resolve the target project from a command argument: a tree row click
   * passes the project's node, the editor-title button passes the file's URI
   * (mapped to whichever project contains it). Falls back to the picker.
   */
  async function resolveProjectFromArg(arg: unknown): Promise<ClaspProject | undefined> {
    if (arg instanceof ProjectNode) {
      return arg.project;
    }
    if (arg instanceof vscode.Uri) {
      const candidates = (await findProjects()).filter(
        (project) => arg.path === project.rootDir.path || arg.path.startsWith(project.rootDir.path + '/'),
      );
      if (candidates.length === 1) {
        return candidates[0];
      }
    }
    return undefined;
  }

  /** Run a command against a folder; refresh + report on completion. */
  async function runToCompletion(
    args: string[],
    cwd: vscode.Uri,
    title: string,
  ): Promise<RunResult | undefined> {
    if (!(await ensureNoWatch())) {
      return undefined;
    }
    return vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title }, async () => {
      const result = await deps.runner.run(args, cwd);
      if (result.code !== 0) {
        await reportError(result, () => runToCompletion(args, cwd, title));
        return undefined;
      }
      await deps.refresh();
      return result;
    });
  }

  /**
   * A running `push --watch` races any concurrent clasp command over clasp's
   * auth cache. Ask the user before stopping it; cancel the command otherwise.
   */
  async function ensureNoWatch(): Promise<boolean> {
    if (!state.watch && !deps.runner.hasLongRunning) {
      return true;
    }
    const proceed = await vscode.window.showWarningMessage(
      'A push watch is running — running another clasp command now could conflict with it.',
      { modal: true },
      'Stop watch & continue',
    );
    if (proceed === 'Stop watch & continue') {
      stopWatch(false);
      return true;
    }
    return false;
  }

  async function reportError(result: RunResult, retry?: () => Promise<unknown>): Promise<void> {
    const kind = classifyRunError(result);
    if (kind === 'notInstalled') {
      const choice = await vscode.window.showErrorMessage(
        'The `clasp` CLI was not found on your PATH.',
        'Install clasp',
        'Show output',
      );
      if (choice === 'Install clasp') {
        openTerminal('npm install -g @google/clasp');
      } else if (choice === 'Show output') {
        deps.output.show(true);
      }
      return;
    }
    if (kind === 'apiNotEnabled') {
      const choice = await vscode.window.showErrorMessage(
        'The Apps Script API is not enabled for your Google account.',
        'Open user settings',
        ...(retry ? (['Retry'] as const) : []),
      );
      if (choice === 'Open user settings') {
        await vscode.env.openExternal(vscode.Uri.parse('https://script.google.com/home/usersettings'));
        void vscode.window.showInformationMessage(
          'Enable the “Apps Script API” (and Google Drive API if offered), then click Retry.',
        );
      } else if (choice === 'Retry' && retry) {
        await retry();
      }
      return;
    }
    if (kind === 'symlink') {
      const choice = await vscode.window.showErrorMessage(
        'clasp refused the folder: it contains symlinks/junctions (common with node_modules). Enable clasp’s --allow-symlinks flag?',
        'Enable & retry',
        'Show output',
      );
      if (choice === 'Enable & retry') {
        await vscode.workspace
          .getConfiguration('clasp')
          .update('allowSymlinks', true, vscode.ConfigurationTarget.Workspace);
        if (retry) {
          await retry();
        }
      } else if (choice === 'Show output') {
        deps.output.show(true);
      }
      return;
    }
    if (kind === 'notLoggedIn') {
      const choice = await vscode.window.showErrorMessage('You are not logged in to clasp.', 'Login');
      if (choice === 'Login') {
        await vscode.commands.executeCommand('clasp.login');
      }
      return;
    }
    const choice = await vscode.window.showErrorMessage(
      'The clasp command failed — see the output channel for details.',
      'Show output',
    );
    if (choice === 'Show output') {
      deps.output.show(true);
    }
  }

  /** Pick one of the workspace's projects, or offer clone/create when there is none. */
  async function requireProject(): Promise<ClaspProject | undefined> {
    const projects = await findProjects();
    if (!projects.length) {
      const choice = await vscode.window.showInformationMessage(
        'No Apps Script project (.clasp.json) found in this workspace.',
        'Clone…',
        'Create…',
      );
      if (choice === 'Clone…') {
        void vscode.commands.executeCommand('clasp.clone');
      } else if (choice === 'Create…') {
        void vscode.commands.executeCommand('clasp.create');
      }
      return undefined;
    }
    if (projects.length === 1) {
      return projects[0];
    }
    const picked = await vscode.window.showQuickPick(
      projects.map((project) => ({ label: project.name, description: project.scriptId, project })),
      { placeHolder: 'Select an Apps Script project' },
    );
    return picked?.project;
  }

  function confirmEnabled(setting: string): boolean {
    return vscode.workspace.getConfiguration('clasp').get<boolean>(setting, true);
  }

  function openTerminal(commandLine: string): void {
    const terminal = vscode.window.createTerminal({ name: 'clasp' });
    terminal.sendText(commandLine, true);
    terminal.show();
  }

  function executablePath(): string {
    return vscode.workspace.getConfiguration('clasp').get<string>('executablePath', 'clasp');
  }

  return [
    command('clasp.clone', clone),
    command('clasp.create', create),
    command('clasp.push', push),
    command('clasp.pull', pull),
    command('clasp.watch', toggleWatch),
    command('clasp.open', open),
    command('clasp.deploy', deploy),
    command('clasp.deployments', listDeployments),
    command('clasp.logs', showLogs),
    command('clasp.login', async () => openTerminal(`${executablePath()} login`)),
    command('clasp.logout', async () => {
      const cwd = vscode.workspace.workspaceFolders?.[0]?.uri ?? vscode.Uri.file(os.homedir());
      const result = await deps.runner.run(['logout'], cwd);
      if (result.code !== 0) {
        await reportError(result);
        return;
      }
      await deps.refresh();
      void vscode.window.showInformationMessage('Logged out of clasp — Google credentials cleared.');
    }),
    command('clasp.refresh', async () => deps.refresh()),
    command('clasp.showOutput', async () => deps.output.show(true)),
    command('clasp.actions', quickActions),
    // Stop the watch process when the extension shuts down.
    vscode.Disposable.from({
      dispose: () => {
        state.watch?.kill();
        state.watch = undefined;
      },
    }),
  ];
}

async function pickFolder(openLabel: string, defaultUri?: vscode.Uri): Promise<vscode.Uri | undefined> {
  const picks = await vscode.window.showOpenDialog({
    openLabel,
    defaultUri,
    canSelectFiles: false,
    canSelectFolders: true,
    canSelectMany: false,
  });
  return picks?.[0];
}

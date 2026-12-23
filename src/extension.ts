import * as vscode from 'vscode';
import { ClaspRunner, findProjects } from './clasp';
import { registerCommands } from './commands';
import { ClaspStatusBar } from './statusbar';
import { ClaspTreeProvider } from './tree';

export function activate(context: vscode.ExtensionContext): void {
  const output = vscode.window.createOutputChannel('clasp');
  const runner = new ClaspRunner(output);
  const tree = new ClaspTreeProvider(runner);
  const status = new ClaspStatusBar();

  /** Projects found in the last scan, used to scope the editor-title button. */
  let currentProjects: Awaited<ReturnType<typeof findProjects>> = [];

  /** Enable the `clasp.activeInProject` context key only for files inside a project's rootDir. */
  const updateActiveContext = async (): Promise<void> => {
    const editor = vscode.window.activeTextEditor;
    const path = editor?.document.uri.path;
    const inProject =
      path !== undefined &&
      currentProjects.some(
        (project) => path === project.rootDir.path || path.startsWith(`${project.rootDir.path}/`),
      );
    await vscode.commands.executeCommand('setContext', 'clasp.activeInProject', inProject);
  };

  /** Re-scan the workspace for clasp projects and update all UI. */
  const refresh = async (): Promise<void> => {
    currentProjects = await findProjects();
    tree.invalidateRemote();
    tree.update(currentProjects);
    status.update(currentProjects);
    await updateActiveContext();
  };

  const watcher = vscode.workspace.createFileSystemWatcher('**/{.clasp.json,appsscript.json}');
  const onChanged = () => void refresh();
  watcher.onDidCreate(onChanged);
  watcher.onDidDelete(onChanged);
  watcher.onDidChange(onChanged);

  context.subscriptions.push(
    output,
    status,
    watcher,
    vscode.window.registerTreeDataProvider('claspScripts', tree),
    vscode.window.onDidChangeActiveTextEditor(() => void updateActiveContext()),
    ...registerCommands(context, { runner, output, status, refresh }),
    // Kill any long-running clasp process (e.g. `push --watch`) on shutdown.
    vscode.Disposable.from({ dispose: () => runner.stopLongRunning() }),
  );

  void refresh();
}

export function deactivate(): void {}

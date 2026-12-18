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

  /** Re-scan the workspace for clasp projects and update all UI. */
  const refresh = async (): Promise<void> => {
    const projects = await findProjects();
    tree.invalidateRemote();
    tree.update(projects);
    status.update(projects);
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
    ...registerCommands(context, { runner, output, refresh }),
    // Kill any long-running clasp process (e.g. `push --watch`) on shutdown.
    vscode.Disposable.from({ dispose: () => runner.stopLongRunning() }),
  );

  void refresh();
}

export function deactivate(): void {}

import * as vscode from 'vscode';
import type { ClaspProject } from './clasp';

/** Status bar entry showing the current script; clicking it opens quick actions. */
export class ClaspStatusBar {
  private readonly item: vscode.StatusBarItem;
  private projects: ClaspProject[] = [];
  private watch: { name?: string } | undefined;

  constructor() {
    this.item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 90);
    this.item.name = 'Apps Script (clasp)';
    this.item.command = 'clasp.actions';
  }

  update(projects: ClaspProject[]): void {
    this.projects = projects;
    this.render();
  }

  /** Show/hide the "push watch running" state in the status bar. */
  setWatch(active: boolean, name?: string): void {
    this.watch = active ? { name } : undefined;
    this.render();
  }

  private render(): void {
    if (!this.projects.length) {
      this.item.hide();
      return;
    }
    const base =
      this.projects.length === 1
        ? this.projects[0].name
        : `${this.projects.length} Apps Script projects`;
    if (this.watch) {
      const label = this.watch.name ?? base;
      this.item.text = `$(sync~spin) watching ${label}`;
      this.item.tooltip = new vscode.MarkdownString(
        `\`clasp push --watch\` is running for **${label}** — every save is pushed.\n\n\nRun “Clasp: Toggle Push Watch” to stop.`,
      );
    } else if (this.projects.length === 1) {
      const project = this.projects[0];
      this.item.text = `$(cloud) ${project.name}`;
      this.item.tooltip = new vscode.MarkdownString(
        `**${project.name}**\n\nScript ID: \`${project.scriptId}\`\n\nRoot: \`${project.rootDir.fsPath}\`\n\n\nClick for quick actions.`,
      );
    } else {
      this.item.text = `$(cloud) ${base}`;
      this.item.tooltip = new vscode.MarkdownString(
        `${this.projects.map((project) => `**${project.name}** — \`${project.scriptId}\``).join('\n\n')}\n\n\nCommands will ask which project to use — or hover a project in the sidebar to act on it directly.`,
      );
    }
    this.item.show();
  }

  dispose(): void {
    this.item.dispose();
  }
}

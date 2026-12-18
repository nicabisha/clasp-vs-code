import * as vscode from 'vscode';
import type { ClaspProject } from './clasp';

/** Status bar entry showing the current script; clicking it opens quick actions. */
export class ClaspStatusBar {
  private readonly item: vscode.StatusBarItem;

  constructor() {
    this.item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 90);
    this.item.name = 'Apps Script (clasp)';
    this.item.command = 'clasp.actions';
  }

  update(projects: ClaspProject[]): void {
    if (!projects.length) {
      this.item.hide();
      return;
    }
    if (projects.length === 1) {
      const project = projects[0];
      this.item.text = `$(cloud) ${project.name}`;
      this.item.tooltip = new vscode.MarkdownString(
        `**${project.name}**\n\nScript ID: \`${project.scriptId}\`\n\nRoot: \`${project.rootDir.fsPath}\`\n\n\nClick for quick actions.`,
      );
    } else {
      this.item.text = `$(cloud) ${projects.length} Apps Script projects`;
      this.item.tooltip = new vscode.MarkdownString(
        `${projects.map((project) => `**${project.name}** — \`${project.scriptId}\``).join('\n\n')}\n\n\nCommands will ask which project to use — or hover a project in the sidebar to act on it directly.`,
      );
    }
    this.item.show();
  }

  dispose(): void {
    this.item.dispose();
  }
}

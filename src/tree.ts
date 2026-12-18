import * as vscode from 'vscode';
import {
  CLASP_JSON,
  SCRIPT_EXTENSIONS,
  basename,
  classifyRunError,
  parseAuthorizedUser,
  parseJsonScriptList,
  parseScriptList,
  type ClaspProject,
  type ClaspRunner,
} from './clasp';

const MANIFEST = 'appsscript.json';

export type TreeNode =
  | WorkspaceNode
  | ProjectNode
  | FileNode
  | MessageNode
  | GoogleProjectsNode
  | RemoteProjectNode;

export class ProjectNode {
  constructor(readonly project: ClaspProject) {}
}

export class FileNode {
  constructor(readonly uri: vscode.Uri, readonly project: ClaspProject) {}
}

export class MessageNode {
  constructor(
    readonly label: string,
    readonly command?: vscode.Command,
    readonly icon?: string,
    readonly warning = false,
  ) {}
}

/** Section header for the current workspace's local clasp projects. */
export class WorkspaceNode {}

/** Section header for projects that exist on Google but aren't in the workspace. */
export class GoogleProjectsNode {}

/** A remote project from `clasp list`; clicking it clones it. */
export class RemoteProjectNode {
  constructor(readonly name: string, readonly id: string) {}
}

export class ClaspTreeProvider implements vscode.TreeDataProvider<TreeNode> {
  private readonly _onDidChangeTreeData = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this._onDidChangeTreeData.event;

  private projects: ClaspProject[] = [];
  private multipleProjects = false;
  private remoteCache: { at: number; items: TreeNode[] } | undefined;
  private remoteFetch: Promise<TreeNode[]> | undefined;
  /** `undefined` = unknown, `null` = checked and not signed in. */
  private account: { email?: string } | null | undefined;

  constructor(private readonly runner: ClaspRunner) {}

  update(projects: ClaspProject[]): void {
    this.projects = projects;
    this.multipleProjects = projects.length > 1;
    this._onDidChangeTreeData.fire();
  }

  /** Drop the cached `clasp list` results so the next expansion re-fetches. */
  invalidateRemote(): void {
    this.remoteCache = undefined;
    this.account = undefined;
  }

  getTreeItem(node: TreeNode): vscode.TreeItem {
    if (node instanceof MessageNode) {
      const item = new vscode.TreeItem(node.label);
      item.command = node.command;
      item.contextValue = 'claspMessage';
      if (node.icon) {
        item.iconPath = new vscode.ThemeIcon(node.icon);
      } else if (node.warning) {
        item.iconPath = new vscode.ThemeIcon('warning');
      }
      return item;
    }

    if (node instanceof WorkspaceNode) {
      const item = new vscode.TreeItem('Workspace projects', vscode.TreeItemCollapsibleState.Expanded);
      item.description = this.projects.length
        ? `${this.projects.length} project${this.projects.length === 1 ? '' : 's'}`
        : 'no projects';
      item.contextValue = 'claspWorkspaceSection';
      item.iconPath = new vscode.ThemeIcon('folder');
      return item;
    }

    if (node instanceof ProjectNode) {
      const item = new vscode.TreeItem(node.project.name, vscode.TreeItemCollapsibleState.Expanded);
      item.description = node.project.scriptId;
      item.tooltip = new vscode.MarkdownString(
        `**${node.project.name}**\n\nScript ID: \`${node.project.scriptId}\`\n\nRoot: \`${node.project.rootDir.fsPath}\``,
      );
      item.contextValue = 'claspProject';
      item.iconPath = new vscode.ThemeIcon('cloud');
      return item;
    }

    if (node instanceof GoogleProjectsNode) {
      const item = new vscode.TreeItem('Your Google projects', vscode.TreeItemCollapsibleState.Expanded);
      item.description =
        this.account?.email !== undefined
          ? `signed in as ${this.account.email}`
          : this.account === null
            ? 'not signed in'
            : 'clasp list';
      item.contextValue = 'claspRemoteSection';
      item.iconPath = new vscode.ThemeIcon(this.account === null ? 'cloud-off' : 'cloud');
      return item;
    }

    if (node instanceof RemoteProjectNode) {
      const item = new vscode.TreeItem(node.name, vscode.TreeItemCollapsibleState.None);
      item.description = node.id;
      item.iconPath = new vscode.ThemeIcon('cloud-download');
      item.contextValue = 'claspRemoteProject';
      item.tooltip = new vscode.MarkdownString(`**${node.name}**\n\nClick to clone \`${node.id}\` into this workspace.`);
      item.command = { command: 'clasp.clone', title: 'Clone', arguments: [{ scriptId: node.id }] };
      return item;
    }

    // FileNode
    const item = new vscode.TreeItem(node.uri, vscode.TreeItemCollapsibleState.None);
    item.command = { command: 'vscode.open', title: 'Open', arguments: [node.uri] };
    item.contextValue = 'claspFile';
    item.iconPath = new vscode.ThemeIcon(iconForFile(node.uri));
    if (this.multipleProjects) {
      item.description = basename(node.project.folder);
    }
    return item;
  }

  async getChildren(element?: TreeNode): Promise<TreeNode[]> {
    if (!element) {
      return this.getRoots();
    }
    if (element instanceof WorkspaceNode) {
      return this.getWorkspaceChildren();
    }
    if (element instanceof ProjectNode) {
      return this.getFiles(element.project);
    }
    if (element instanceof GoogleProjectsNode) {
      return this.getGoogleProjects();
    }
    return [];
  }

  private getRoots(): TreeNode[] {
    if (!vscode.workspace.workspaceFolders?.length) {
      return [new MessageNode('Open a folder to get started', undefined, 'info')];
    }
    return [new WorkspaceNode(), new GoogleProjectsNode()];
  }

  private getWorkspaceChildren(): TreeNode[] {
    if (this.projects.length) {
      return this.projects.map((project) => new ProjectNode(project));
    }
    return [
      new MessageNode('Clone a project…', { command: 'clasp.clone', title: 'Clone Project' }, 'cloud-download'),
      new MessageNode('Create a project…', { command: 'clasp.create', title: 'Create Project' }, 'add'),
    ];
  }

  /** Remote project list with a short cache + single-flight fetch. */
  private getGoogleProjects(): Promise<TreeNode[]> {
    if (this.remoteCache && Date.now() - this.remoteCache.at < 60_000) {
      return Promise.resolve(this.remoteCache.items);
    }
    if (!this.remoteFetch) {
      this.remoteFetch = this.fetchRemote().finally(() => {
        this.remoteFetch = undefined;
      });
    }
    return this.remoteFetch;
  }

  private async fetchRemote(): Promise<TreeNode[]> {
    const root = vscode.workspace.workspaceFolders?.[0]?.uri;
    if (!root) {
      return [new MessageNode('Open a folder first', undefined, 'info')];
    }

    // Who are we signed in as? (`clasp show-authorized-user --json`, v3+)
    const userResult = await this.runner.run(['show-authorized-user', '--json'], root);
    const user = parseAuthorizedUser(userResult.stdout);
    if (user) {
      this.account = user.loggedIn ? { email: user.email } : null;
    } else if (classifyRunError(userResult) === 'notLoggedIn') {
      this.account = null;
    } else {
      this.account = undefined; // couldn't tell — don't claim anything
    }
    if (this.account === null) {
      return [new MessageNode('Not signed in to Google', { command: 'clasp.login', title: 'Login' }, 'key')];
    }

    const result = await this.runner.run(['list', '--json'], root);
    if (result.code !== 0) {
      if (classifyRunError(result) === 'notLoggedIn') {
        this.account = null;
        return [new MessageNode('Not signed in to Google', { command: 'clasp.login', title: 'Login' }, 'key')];
      }
      return [new MessageNode('Could not list projects — see clasp output', undefined, undefined, true)];
    }
    const entries = parseJsonScriptList(result.stdout) ?? parseScriptList(result.stdout);
    if (!entries.length) {
      return [
        new MessageNode('No standalone scripts found (bound scripts live in their docs)', undefined, 'info'),
      ];
    }
    const items = entries.map((entry) => new RemoteProjectNode(entry.name || entry.id, entry.id));
    this.remoteCache = { at: Date.now(), items };
    return items;
  }

  private async getFiles(project: ClaspProject): Promise<TreeNode[]> {
    try {
      const entries = await vscode.workspace.fs.readDirectory(project.rootDir);
      const names = entries
        .filter(
          ([name, type]) =>
            type === vscode.FileType.File &&
            name !== CLASP_JSON &&
            SCRIPT_EXTENSIONS.some((ext) => name.toLowerCase().endsWith(ext)),
        )
        .map(([name]) => name)
        .sort((a, b) => (a === MANIFEST ? -1 : b === MANIFEST ? 1 : a.localeCompare(b)));
      return names.map((name) => new FileNode(vscode.Uri.joinPath(project.rootDir, name), project));
    } catch {
      return [new MessageNode('Could not read project files', undefined, undefined, true)];
    }
  }
}

function iconForFile(uri: vscode.Uri): string {
  const name = uri.path.toLowerCase();
  if (name === `/${MANIFEST}` || name.endsWith(`/${MANIFEST}`)) {
    return 'json';
  }
  if (name.endsWith('.json')) {
    return 'json';
  }
  if (name.endsWith('.html')) {
    return 'html';
  }
  return 'file-code';
}

import * as vscode from 'vscode';
import { spawn, type ChildProcess } from 'child_process';

export const CLASP_JSON = '.clasp.json';
export const SCRIPT_EXTENSIONS = ['.gs', '.js', '.ts', '.html', '.json'];

export interface ClaspProject {
  /** Workspace folder (or subfolder) that contains `.clasp.json`. */
  folder: vscode.Uri;
  scriptId: string;
  /** Directory clasp pushes/pulls from (`.clasp.json` → `rootDir`, default `.`). */
  rootDir: vscode.Uri;
  /** Human-friendly label (folder name). */
  name: string;
  /** Drive ID of the bound container (Sheet/Doc/Form), if recorded in `.clasp.json`. */
  parentId?: string;
}

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

const NOT_INSTALLED = /is not recognized|command not found|enoent/i;
const NOT_LOGGED_IN = /not logged in|please (re-)?login|re-?auth/i;
const API_NOT_ENABLED = /has not enabled the Apps Script API/i;
const SYMLINK_BLOCKED = /is a symlink|possible race attack/i;

export type RunErrorKind =
  | 'notInstalled'
  | 'notLoggedIn'
  | 'apiNotEnabled'
  | 'symlink'
  | 'failed';

/** Classify a failed run so callers can offer targeted fixes (install, login, …). */
export function classifyRunError(result: RunResult): RunErrorKind {
  const text = `${result.stderr}\n${result.stdout}`;
  if (result.code === -1 || NOT_INSTALLED.test(text)) {
    return 'notInstalled';
  }
  if (API_NOT_ENABLED.test(text)) {
    return 'apiNotEnabled';
  }
  if (SYMLINK_BLOCKED.test(text)) {
    return 'symlink';
  }
  if (NOT_LOGGED_IN.test(text)) {
    return 'notLoggedIn';
  }
  return 'failed';
}

export class ClaspRunner {
  private tail: Promise<unknown> = Promise.resolve();
  private readonly longRunning = new Set<{ kill(): void }>();

  constructor(readonly output: vscode.OutputChannel) {}

  /**
   * Run a clasp command to completion. Calls are serialized so concurrent
   * invocations don't race over clasp's auth cache.
   */
  run(args: string[], cwd: vscode.Uri): Promise<RunResult> {
    const finalArgs = this.withGlobalFlags(args);
    const next = () => this.exec(finalArgs, cwd);
    const result = this.tail.then(next, next);
    this.tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  /**
   * Start a long-running command (e.g. `push --watch`) that streams to the output channel.
   * The spawn is routed through the same queue as {@link run} so a watch can't
   * start while another clasp command is mid-flight (auth-cache race).
   */
  start(args: string[], cwd: vscode.Uri): { kill(): void } {
    const finalArgs = this.withGlobalFlags(args);
    let child: ChildProcess | undefined;
    let killed = false;
    const handle = {
      kill: () => {
        killed = true;
        if (child) {
          killProcessTree(child);
        }
      },
    };
    const spawned = this.tail.then(() => {
      if (killed) {
        return; // killed before it ever started
      }
      child = this.spawn(finalArgs, cwd);
      this.output.appendLine(`▶ ${this.commandLine(finalArgs)} (long-running)  (cwd: ${cwd.fsPath})`);
      child.stdout?.on('data', (chunk) => this.output.append(String(chunk)));
      child.stderr?.on('data', (chunk) => this.output.append(String(chunk)));
      this.longRunning.add(handle);
      child.on('close', (code) => {
        this.longRunning.delete(handle);
        this.output.appendLine(`■ exited (code ${code ?? 'signal'})`);
      });
    });
    this.tail = spawned;
    return handle;
  }

  /** Whether any long-running command (e.g. `push --watch`) is active. */
  get hasLongRunning(): boolean {
    return this.longRunning.size > 0;
  }

  /** Kill every long-running command (called on extension shutdown). */
  stopLongRunning(): void {
    for (const handle of [...this.longRunning]) {
      handle.kill();
    }
    this.longRunning.clear();
  }

  private executablePath(): string {
    return vscode.workspace.getConfiguration('clasp').get<string>('executablePath', 'clasp');
  }

  /** Prepend global flags based on settings (must come before the subcommand). */
  private withGlobalFlags(args: string[]): string[] {
    const allowSymlinks = vscode.workspace.getConfiguration('clasp').get<boolean>('allowSymlinks', false);
    return allowSymlinks ? ['--allow-symlinks', ...args] : args;
  }

  private commandLine(args: string[]): string {
    return `${this.executablePath()} ${args.join(' ')}`;
  }

  private spawn(args: string[], cwd: vscode.Uri): ChildProcess {
    const exe = this.executablePath();
    // On Windows `clasp` is a .cmd shim, which requires a shell to spawn.
    const shell = process.platform === 'win32';
    // The path may contain spaces; args are quoted too (see quoteForShell) so
    // cmd metacharacters can't break out.
    const command = shell ? `"${exe}"` : exe;
    return spawn(command, shell ? args.map(quoteForShell) : args, {
      cwd: normalizeDrive(cwd.fsPath),
      shell,
    });
  }

  private exec(args: string[], cwd: vscode.Uri): Promise<RunResult> {
    this.output.appendLine(`▶ ${this.commandLine(args)}  (cwd: ${cwd.fsPath})`);
    return new Promise((resolve) => {
      const child = this.spawn(args, cwd);
      let stdout = '';
      let stderr = '';
      child.stdout?.on('data', (chunk) => {
        const text = String(chunk);
        stdout += text;
        this.output.append(text);
      });
      child.stderr?.on('data', (chunk) => {
        const text = String(chunk);
        stderr += text;
        this.output.append(text);
      });
      child.on('error', (error) => {
        this.output.appendLine(`■ failed: ${error.message}`);
        resolve({ code: -1, stdout, stderr: `${stderr}\n${error.message}` });
      });
      child.on('close', (code) => {
        this.output.appendLine(`■ exited (code ${code ?? 'signal'})`);
        resolve({ code: code ?? -1, stdout, stderr });
      });
    });
  }
}

// ---------------------------------------------------------------------------
// Project discovery
// ---------------------------------------------------------------------------

/**
 * Find clasp projects in the workspace: a `.clasp.json` at each workspace
 * folder root, plus one level of subfolders (a common monorepo layout).
 */
export async function findProjects(): Promise<ClaspProject[]> {
  const projects: ClaspProject[] = [];
  for (const folder of vscode.workspace.workspaceFolders ?? []) {
    const candidates = [vscode.Uri.joinPath(folder.uri, CLASP_JSON)];
    try {
      const entries = await vscode.workspace.fs.readDirectory(folder.uri);
      for (const [name, type] of entries) {
        if (type === vscode.FileType.Directory && !name.startsWith('.') && name !== 'node_modules') {
          candidates.push(vscode.Uri.joinPath(folder.uri, name, CLASP_JSON));
        }
      }
    } catch {
      // Unreadable workspace folder — the root check above still runs.
    }
    for (const candidate of candidates) {
      const project = await readProject(candidate);
      if (project) {
        projects.push(project);
      }
    }
  }
  return projects;
}

async function readProject(claspJsonUri: vscode.Uri): Promise<ClaspProject | undefined> {
  let raw: Uint8Array;
  try {
    raw = await vscode.workspace.fs.readFile(claspJsonUri);
  } catch {
    return undefined; // no `.clasp.json` here
  }
  let parsed: { scriptId?: string; rootDir?: string; parentId?: string };
  try {
    parsed = JSON.parse(new TextDecoder().decode(raw));
  } catch {
    return undefined; // malformed — ignore
  }
  if (!parsed?.scriptId) {
    return undefined;
  }
  const folder = vscode.Uri.joinPath(claspJsonUri, '..');
  const rootDir = parsed.rootDir ? vscode.Uri.joinPath(folder, parsed.rootDir) : folder;
  return { folder, scriptId: parsed.scriptId, rootDir, name: basename(folder), parentId: parsed.parentId };
}

export function basename(uri: vscode.Uri): string {
  const path = uri.path.replace(/\/$/, '');
  const index = path.lastIndexOf('/');
  return index >= 0 ? path.slice(index + 1) : path;
}

// ---------------------------------------------------------------------------
// Output parsers (clasp's human-readable output is best-effort parsed)
// ---------------------------------------------------------------------------

/** Parse `clasp list` output into `{ name, id }` entries. */
export function parseScriptList(stdout: string): Array<{ name: string; id: string }> {
  const entries: Array<{ name: string; id: string }> = [];
  for (const line of stdout.split(/\r?\n/)) {
    // clasp v3 format: `name - https://script.google.com/d/<id>/edit`
    const urlMatch = /script\.google\.com\/d\/([A-Za-z0-9_-]{20,})/.exec(line);
    if (urlMatch) {
      entries.push({ name: line.slice(0, urlMatch.index).replace(/[\s-]+$/, '').trim(), id: urlMatch[1] });
      continue;
    }
    // clasp v2 format: `name (id)`
    const match = /^(.+?)[\s(-]*(?:ID:\s*)?([A-Za-z0-9_-]{20,})\)?\s*$/.exec(line.trim());
    if (match) {
      entries.push({ name: match[1].replace(/[\s(-]+$/, '').trim(), id: match[2] });
    }
  }
  return entries;
}

/** Parse `clasp list --json` output (clasp v3+); returns undefined if it isn't JSON. */
export function parseJsonScriptList(stdout: string): Array<{ name: string; id: string }> | undefined {
  try {
    const parsed: unknown = JSON.parse(stdout.trim());
    if (!Array.isArray(parsed)) {
      return undefined;
    }
    const entries: Array<{ name: string; id: string }> = [];
    for (const item of parsed) {
      if (typeof item !== 'object' || item === null) {
        continue;
      }
      const record = item as Record<string, unknown>;
      if (typeof record.id !== 'string') {
        continue;
      }
      entries.push({ id: record.id, name: typeof record.name === 'string' ? record.name : '' });
    }
    return entries;
  } catch {
    return undefined;
  }
}

/** Parse `clasp show-authorized-user --json` output (clasp v3+). */
export interface AuthorizedUser {
  loggedIn: boolean;
  email?: string;
}

export function parseAuthorizedUser(stdout: string): AuthorizedUser | undefined {
  try {
    const parsed: unknown = JSON.parse(stdout.trim());
    if (typeof parsed !== 'object' || parsed === null) {
      return undefined;
    }
    const record = parsed as Record<string, unknown>;
    if (typeof record.loggedIn !== 'boolean') {
      return undefined;
    }
    return {
      loggedIn: record.loggedIn,
      email: typeof record.email === 'string' ? record.email : undefined,
    };
  } catch {
    return undefined;
  }
}

/** Parse `clasp deployments` output into deployment IDs (lines like `- <id> @2`). */
export function parseDeploymentIds(stdout: string): string[] {
  const ids: string[] = [];
  for (const match of stdout.matchAll(/^\s*[-*]\s+([A-Za-z0-9_-]{8,})\s+@/gm)) {
    ids.push(match[1]);
  }
  return ids;
}

// ---------------------------------------------------------------------------
// Process helpers
// ---------------------------------------------------------------------------

/**
 * Quote an argument for cmd.exe. Metacharacters (`& | < > ^`) are literal
 * inside double quotes; embedded quotes are escaped by doubling them. The old
 * behavior (quote only when the arg had whitespace, strip embedded quotes) was
 * unsafe: an unquoted arg like `a&calc` would be interpreted by the shell.
 */
function quoteForShell(arg: string): string {
  return `"${arg.replace(/"/g, '""')}"`;
}

/**
 * VS Code dialogs return paths with a lowercase drive letter (`d:\…`), and
 * clasp's race-attack guard compares the cwd against its resolved real path —
 * `d:\` ≠ `D:\` reads as a "symlink" to it. Uppercase the drive so clasp
 * never sees the mismatch.
 */
function normalizeDrive(fsPath: string): string {
  return /^[a-z]:/.test(fsPath) ? fsPath[0].toUpperCase() + fsPath.slice(1) : fsPath;
}

function killProcessTree(child: ChildProcess): void {
  if (child.pid === undefined) {
    return;
  }
  if (process.platform === 'win32') {
    // `child.pid` is the shell's PID on Windows; /T takes down the whole tree.
    spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
  } else {
    child.kill('SIGTERM');
  }
}

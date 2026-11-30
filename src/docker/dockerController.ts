import * as vscode from 'vscode';
import * as os from 'os';
import * as path from 'path';
import * as fs from 'fs';
import { spawn, ChildProcess } from 'child_process';
import { shouldUseWSL, shaiPathToUri, windowsToWSLPath, wslCommand } from '../platform/wsl';
import {
  DockerDaemonCheck,
  LINUX_START_DOCKER_SCRIPT,
  classifyDockerInfo,
  dockerNotRunningMessage,
  interactiveScript,
} from './dockerDaemon';
import { PublishedPort, countRunningContainers, parseComposePsPorts, resolveComposeVars } from './dockerPorts';
import {
  ComposeFileInfo,
  ComposeServiceInfo,
  DeploymentStatus,
  DeployOptions,
  DeployResult,
  StopResult,
  IDockerController,
} from './types';

const COMPOSE_FILE_PATTERNS = [
  'docker-compose.yml',
  'docker-compose.yaml',
  'compose.yml',
  'compose.yaml',
];

/** Timeout of the `docker info` daemon check */
const DAEMON_CHECK_TIMEOUT = 20_000;

/** A way to start the Docker engine, offered to the user. */
export interface DockerStartOption {
  /** Button label shown to the user */
  label: string;
  /** Starts the engine (opens a terminal or launches Docker Desktop) */
  run: () => void;
}

/** 10-minute timeout for deploy processes */
const DEPLOY_TIMEOUT = 600_000;

/**
 * Sanitize a service name to only allow alphanumeric, dash, and underscore characters.
 */
export function sanitizeServiceName(name: string): string {
  return name.replace(/[^a-zA-Z0-9_-]/g, '');
}

export class DockerController implements IDockerController {
  private readonly context: vscode.ExtensionContext;
  private readonly statusMap = new Map<string, DeploymentStatus>();
  private readonly processes = new Map<string, ChildProcess>();

  constructor(context: vscode.ExtensionContext) {
    this.context = context;
  }

  /**
   * Determine whether Docker commands should be routed through WSL.
   * Reads the `shai-vscode.useWSL` setting: when null/undefined, defaults
   * to true on Windows and false elsewhere. Users can explicitly set it
   * to false to run Docker natively on Windows.
   */
  private shouldUseWSL(): boolean {
    return shouldUseWSL();
  }

  /**
   * Convert a Windows path to a WSL path.
   *
   * Handles two cases:
   * 1. WSL UNC paths (\\wsl.localhost\Distro\home\user\...) → /home/user/...
   *    These are already native Linux paths accessed via the UNC share.
   * 2. Standard Windows paths (C:\Users\foo) → /mnt/c/Users/foo
   */
  private windowsToWSLPath(windowsPath: string): string {
    return windowsToWSLPath(windowsPath);
  }

  private static escapeShellArg(arg: string): string {
    return "'" + arg.replace(/'/g, "'\\''") + "'";
  }

  /**
   * Spawn a docker compose command, routing through WSL on Windows by default.
   * Returns the spawned ChildProcess.
   *
   * When using WSL the command becomes:
   *   wsl bash -c 'cd <wslCwd> && docker compose -f <wslFile> <subcommand> [flags...]'
   *
   * When running natively:
   *   docker compose -f <file> <subcommand> [flags...]
   */
  private spawnDockerCommand(
    dockerArgs: string[],
    workspaceRoot: string,
    resolvedFilePath: string
  ): ChildProcess {
    const useWSL = this.shouldUseWSL();

    if (useWSL) {
      const wslCwd = os.platform() === 'win32'
        ? this.windowsToWSLPath(workspaceRoot)
        : workspaceRoot;
      const wslFile = os.platform() === 'win32'
        ? this.windowsToWSLPath(resolvedFilePath)
        : resolvedFilePath;

      // Rebuild args with the WSL file path
      const wslDockerArgs = dockerArgs.map(a => a === resolvedFilePath ? wslFile : a);
      const fullCmd = `cd ${DockerController.escapeShellArg(wslCwd)} && docker ${wslDockerArgs.join(' ')}`;

      const { command, args } = wslCommand(fullCmd);
      return spawn(command, args, {
        shell: false,
      });
    }

    // Native: spawn docker directly
    return spawn('docker', dockerArgs, {
      cwd: workspaceRoot,
      shell: false,
    });
  }

  private getWorkspaceRoot(): string | undefined {
    const folders = vscode.workspace.workspaceFolders;
    if (!folders || folders.length === 0) {
      return undefined;
    }
    return folders[0].uri.fsPath;
  }

  async discoverComposeFiles(): Promise<ComposeFileInfo[]> {
    const workspaceFolders = vscode.workspace.workspaceFolders;
    if (!workspaceFolders || workspaceFolders.length === 0) {
      return [];
    }

    const rootUri = workspaceFolders[0].uri;
    const results: ComposeFileInfo[] = [];

    for (const pattern of COMPOSE_FILE_PATTERNS) {
      const fileUri = vscode.Uri.joinPath(rootUri, pattern);
      try {
        await vscode.workspace.fs.stat(fileUri);
        results.push({
          filePath: fileUri.fsPath,
          fileName: pattern,
          relativePath: pattern,
        });
      } catch {
        // File does not exist, skip
      }
    }

    return results;
  }

  /**
   * Parse a docker-compose YAML file and extract service names and their port mappings.
   * Uses a simple line-based parser to avoid adding a YAML dependency.
   */
  async parseComposeServices(filePath: string): Promise<ComposeServiceInfo[]> {
    try {
      // filePath is an fsPath; map it back to the workspace's scheme (remote/WSL aware)
      const fileUri = shaiPathToUri(filePath);
      const content = (await vscode.workspace.fs.readFile(fileUri)).toString();
      // Show "${HTTP_PORT:-5000}:5000" as "5000:5000"
      return DockerController.extractServices(content).map(s => ({
        ...s,
        ports: s.ports.map(p => resolveComposeVars(p)),
      }));
    } catch {
      return [];
    }
  }

  /**
   * Extract services and their ports from docker-compose YAML content.
   * Handles both short syntax ("8080:80") and long syntax (target/published).
   */
  static extractServices(content: string): ComposeServiceInfo[] {
    const lines = content.split('\n');
    const services: ComposeServiceInfo[] = [];

    // Find the top-level "services:" key
    let servicesLineIdx = -1;
    for (let i = 0; i < lines.length; i++) {
      if (/^services\s*:/.test(lines[i])) {
        servicesLineIdx = i;
        break;
      }
    }
    if (servicesLineIdx === -1) {
      return [];
    }

    // Parse service blocks under "services:"
    let currentService: ComposeServiceInfo | null = null;
    let inPorts = false;
    let inLongPort = false;
    let longPortTarget = '';
    let longPortPublished = '';
    const serviceIndent = DockerController.indentLevel(lines[servicesLineIdx]);

    for (let i = servicesLineIdx + 1; i < lines.length; i++) {
      const line = lines[i];
      const trimmed = line.trim();

      // Skip blank lines and comments
      if (trimmed === '' || /^\s*#/.test(trimmed)) {
        continue;
      }

      const indent = DockerController.indentLevel(line);

      // If we're back at or before the services indent, we've left the services block
      if (indent <= serviceIndent) {
        break;
      }

      const expectedServiceIndent = serviceIndent + 2;

      // Service-level key (indent == serviceIndent + 2)
      if (indent === expectedServiceIndent && /^\s+[\w][\w.-]*\s*:/.test(line)) {
        // Flush any pending long-form port
        if (inLongPort && currentService && longPortTarget) {
          const portStr = longPortPublished ? `${longPortPublished}:${longPortTarget}` : longPortTarget;
          currentService.ports.push(portStr);
        }
        inLongPort = false;
        inPorts = false;

        const match = trimmed.match(/^([\w][\w.-]*)\s*:/);
        if (match) {
          currentService = { name: match[1], ports: [] };
          services.push(currentService);
        }
        continue;
      }

      if (!currentService) {
        continue;
      }

      // Detect "ports:" key under a service
      if (indent === expectedServiceIndent + 2 && /^\s+ports\s*:/.test(line)) {
        inPorts = true;
        inLongPort = false;
        continue;
      }

      // Any other service-level property resets ports context
      if (indent === expectedServiceIndent + 2 && /^\s+[\w][\w.-]*\s*:/.test(line) && !/^\s+ports\s*:/.test(line)) {
        // Flush pending long-form port
        if (inLongPort && longPortTarget) {
          const portStr = longPortPublished ? `${longPortPublished}:${longPortTarget}` : longPortTarget;
          currentService.ports.push(portStr);
        }
        inPorts = false;
        inLongPort = false;
        continue;
      }

      // Parse port entries
      if (inPorts && indent >= expectedServiceIndent + 4) {
        // Long syntax: - target: <port> (list item starting a long-form entry)
        const longTargetMatch = trimmed.match(/^-\s*target\s*:\s*(\S+)/);
        if (longTargetMatch) {
          // Flush any previous pending long-form port
          if (inLongPort && longPortTarget) {
            const portStr = longPortPublished ? `${longPortPublished}:${longPortTarget}` : longPortTarget;
            currentService.ports.push(portStr);
          }
          inLongPort = true;
          longPortTarget = longTargetMatch[1].replace(/["']/g, '');
          longPortPublished = '';
          continue;
        }

        // Long syntax continuation: published: <port>
        const publishedMatch = trimmed.match(/^published\s*:\s*(\S+)/);
        if (publishedMatch && inLongPort) {
          longPortPublished = publishedMatch[1].replace(/["']/g, '');
          continue;
        }

        // Short syntax: - "8080:80" or - 8080:80
        const shortMatch = trimmed.match(/^-\s*"?([^"]+)"?\s*$/);
        if (shortMatch) {
          // Flush any pending long-form port first
          if (inLongPort && longPortTarget) {
            const portStr = longPortPublished ? `${longPortPublished}:${longPortTarget}` : longPortTarget;
            currentService.ports.push(portStr);
            inLongPort = false;
          }
          currentService.ports.push(shortMatch[1].trim());
          continue;
        }

        // Long syntax: target: <port> (without leading dash, for alternate formatting)
        const targetMatch = trimmed.match(/^target\s*:\s*(\S+)/);
        if (targetMatch) {
          if (inLongPort && longPortTarget) {
            const portStr = longPortPublished ? `${longPortPublished}:${longPortTarget}` : longPortTarget;
            currentService.ports.push(portStr);
          }
          inLongPort = true;
          longPortTarget = targetMatch[1].replace(/["']/g, '');
          longPortPublished = '';
          continue;
        }
      }
    }

    // Flush last pending long-form port
    if (inLongPort && currentService && longPortTarget) {
      const portStr = longPortPublished ? `${longPortPublished}:${longPortTarget}` : longPortTarget;
      currentService.ports.push(portStr);
    }

    return services;
  }

  private static indentLevel(line: string): number {
    const match = line.match(/^(\s*)/);
    return match ? match[1].length : 0;
  }

  async deploy(
    filePath: string,
    options?: DeployOptions,
    onOutput?: (chunk: string) => void
  ): Promise<DeployResult> {
    const workspaceRoot = this.getWorkspaceRoot();
    if (!workspaceRoot) {
      return { success: false, exitCode: -1, output: 'No workspace folder is open.' };
    }

    // Path traversal prevention: resolve and verify within workspace root
    const resolvedPath = path.resolve(workspaceRoot, filePath);
    const normalizedRoot = path.resolve(workspaceRoot);
    if (!resolvedPath.startsWith(normalizedRoot + path.sep) && resolvedPath !== normalizedRoot) {
      return {
        success: false,
        exitCode: -1,
        output: 'File path is outside the workspace root.',
      };
    }

    // Concurrent deploy prevention
    if (this.statusMap.get(filePath) === 'deploying') {
      return {
        success: false,
        exitCode: -1,
        output: 'A deployment is already in progress for this file.',
      };
    }

    // Transition to deploying
    this.statusMap.set(filePath, 'deploying');

    // Build command arguments
    const args = ['compose', '-f', resolvedPath, 'up'];

    const detached = options?.detached !== false; // default true
    if (detached) {
      args.push('-d');
    }

    const build = options?.build !== false; // default true
    if (build) {
      args.push('--build');
    }

    // Sanitize and append service names
    if (options?.services && options.services.length > 0) {
      for (const service of options.services) {
        const sanitized = sanitizeServiceName(service);
        if (sanitized.length > 0) {
          args.push(sanitized);
        }
      }
    }

    return new Promise<DeployResult>((resolve) => {
      let output = '';
      let settled = false;
      let timeoutId: NodeJS.Timeout | undefined;

      const settle = (result: DeployResult) => {
        if (settled) {
          return;
        }
        settled = true;
        if (timeoutId) {
          clearTimeout(timeoutId);
        }
        this.processes.delete(filePath);
        resolve(result);
      };

      let child: ChildProcess;
      try {
        child = this.spawnDockerCommand(args, workspaceRoot, resolvedPath);
      } catch (err: unknown) {
        this.statusMap.set(filePath, 'error');
        const message = err instanceof Error ? err.message : String(err);
        settle({ success: false, exitCode: -1, output: message });
        return;
      }

      this.processes.set(filePath, child);

      // Handle ENOENT (docker/wsl not found)
      child.on('error', (err: NodeJS.ErrnoException) => {
        if (err.code === 'ENOENT') {
          this.statusMap.set(filePath, 'error');
          const useWSL = this.shouldUseWSL();
          const hint = useWSL
            ? 'WSL is not installed or not found on the system PATH. Please install WSL or set shai-vscode.useWSL to false to use Docker natively.'
            : 'Docker is not installed or not found on the system PATH. Please install Docker and ensure it is available.';
          settle({ success: false, exitCode: -1, output: hint });
        } else {
          this.statusMap.set(filePath, 'error');
          settle({ success: false, exitCode: -1, output: err.message });
        }
      });

      // Stream stdout
      child.stdout?.on('data', (data: Buffer) => {
        const chunk = data.toString();
        output += chunk;
        onOutput?.(chunk);
      });

      // Stream stderr
      child.stderr?.on('data', (data: Buffer) => {
        const chunk = data.toString();
        output += chunk;
        onOutput?.(chunk);
      });

      // Handle process exit
      child.on('close', (exitCode: number | null) => {
        const code = exitCode ?? -1;
        if (code === 0) {
          this.statusMap.set(filePath, 'running');
          settle({ success: true, exitCode: 0, output });
        } else {
          this.statusMap.set(filePath, 'error');
          settle({ success: false, exitCode: code, output });
        }
      });

      // 10-minute timeout
      timeoutId = setTimeout(() => {
        if (!settled) {
          try {
            child.kill('SIGTERM');
          } catch {
            // Process may have already exited
          }
          this.statusMap.set(filePath, 'error');
          settle({
            success: false,
            exitCode: -1,
            output: output + '\nDeployment timed out after 10 minutes.',
          });
        }
      }, DEPLOY_TIMEOUT);
    });
  }

  /**
   * Run `docker compose -f <file> ps --format json` and return its stdout,
   * or undefined when the state could not be read (docker missing, daemon
   * down, non-zero exit, timeout).
   */
  private runComposePs(filePath: string): Promise<string | undefined> {
    const workspaceRoot = this.getWorkspaceRoot();
    if (!workspaceRoot) {
      return Promise.resolve(undefined);
    }
    const resolvedPath = path.resolve(workspaceRoot, filePath);
    const normalizedRoot = path.resolve(workspaceRoot);
    if (!resolvedPath.startsWith(normalizedRoot + path.sep) && resolvedPath !== normalizedRoot) {
      return Promise.resolve(undefined);
    }

    const args = ['compose', '-f', resolvedPath, 'ps', '--format', 'json'];
    return new Promise<string | undefined>((resolve) => {
      let stdout = '';
      let settled = false;
      let timer: NodeJS.Timeout | undefined;
      const settle = (out: string | undefined) => {
        if (!settled) {
          settled = true;
          if (timer) { clearTimeout(timer); }
          resolve(out);
        }
      };
      let child: ChildProcess;
      try {
        child = this.spawnDockerCommand(args, workspaceRoot, resolvedPath);
      } catch {
        settle(undefined);
        return;
      }
      timer = setTimeout(() => {
        try { child.kill('SIGTERM'); } catch { /* already exited */ }
        settle(undefined);
      }, DAEMON_CHECK_TIMEOUT);
      child.stdout?.on('data', (d: Buffer) => { stdout += d.toString(); });
      child.on('error', () => settle(undefined));
      child.on('close', (code: number | null) => settle(code === 0 ? stdout : undefined));
    });
  }

  /**
   * Ports actually published on the host by the running containers of a
   * compose file (`docker compose ps --format json`).
   */
  async getPublishedPorts(filePath: string): Promise<PublishedPort[]> {
    return parseComposePsPorts((await this.runComposePs(filePath)) ?? '');
  }

  /**
   * Ask Docker whether the compose project of `filePath` is running, and
   * sync the in-memory status with the answer. This catches deployments
   * started outside the panel (terminal, Shai, before VS Code was opened)
   * and survives a reload of the panel.
   *
   * - an operation in progress (deploying / stopping) is left untouched;
   * - at least one running container  -> 'running';
   * - none running                     -> 'idle' (a previous 'error' is kept);
   * - state unreadable (daemon down)   -> status left as it is.
   */
  async refreshStatus(filePath: string): Promise<{ status: DeploymentStatus; ports: PublishedPort[] }> {
    const current = this.getStatus(filePath);
    if (current === 'deploying' || current === 'stopping') {
      return { status: current, ports: [] };
    }
    const out = await this.runComposePs(filePath);
    if (out === undefined) {
      return { status: current, ports: [] };
    }
    // An operation may have started while `ps` was running
    const now = this.getStatus(filePath);
    if (now === 'deploying' || now === 'stopping') {
      return { status: now, ports: [] };
    }
    let status: DeploymentStatus;
    if (countRunningContainers(out) > 0) {
      status = 'running';
    } else {
      status = now === 'error' ? 'error' : 'idle';
    }
    this.statusMap.set(filePath, status);
    return { status, ports: status === 'running' ? parseComposePsPorts(out) : [] };
  }

  async stop(filePath: string): Promise<StopResult> {
    const workspaceRoot = this.getWorkspaceRoot();
    if (!workspaceRoot) {
      return { success: false, exitCode: -1 };
    }

    // Path traversal prevention
    const resolvedPath = path.resolve(workspaceRoot, filePath);
    const normalizedRoot = path.resolve(workspaceRoot);
    if (!resolvedPath.startsWith(normalizedRoot + path.sep) && resolvedPath !== normalizedRoot) {
      return { success: false, exitCode: -1 };
    }

    // Kill any running child process for this file path
    const existingProcess = this.processes.get(filePath);
    if (existingProcess) {
      try {
        existingProcess.kill('SIGTERM');
      } catch {
        // Process may have already exited
      }
      this.processes.delete(filePath);
    }

    // Transition to stopping
    this.statusMap.set(filePath, 'stopping');

    const args = ['compose', '-f', resolvedPath, 'down'];

    return new Promise<StopResult>((resolve) => {
      let settled = false;

      const settle = (result: StopResult) => {
        if (settled) {
          return;
        }
        settled = true;
        this.processes.delete(filePath);
        resolve(result);
      };

      let child: ChildProcess;
      try {
        child = this.spawnDockerCommand(args, workspaceRoot, resolvedPath);
      } catch (err: unknown) {
        this.statusMap.set(filePath, 'error');
        settle({ success: false, exitCode: -1 });
        return;
      }

      this.processes.set(filePath, child);

      // Handle ENOENT (docker/wsl not found)
      child.on('error', (err: NodeJS.ErrnoException) => {
        this.statusMap.set(filePath, 'error');
        settle({ success: false, exitCode: -1 });
      });

      // Handle process exit
      child.on('close', (exitCode: number | null) => {
        const code = exitCode ?? -1;
        if (code === 0) {
          this.statusMap.set(filePath, 'idle');
          settle({ success: true, exitCode: 0 });
        } else {
          this.statusMap.set(filePath, 'error');
          settle({ success: false, exitCode: code });
        }
      });
    });
  }

  /**
   * Check whether the Docker daemon is reachable (`docker info`), through
   * WSL when docker commands are routed there.
   */
  async checkDaemon(): Promise<DockerDaemonCheck> {
    const useWSL = this.shouldUseWSL();
    let command: string;
    let args: string[];
    if (useWSL) {
      ({ command, args } = wslCommand('docker info --format "{{.ServerVersion}}"'));
    } else {
      command = 'docker';
      args = ['info', '--format', '{{.ServerVersion}}'];
    }

    return new Promise<DockerDaemonCheck>((resolve) => {
      let output = '';
      let settled = false;
      const settle = (r: DockerDaemonCheck) => {
        if (!settled) {
          settled = true;
          if (timer) { clearTimeout(timer); }
          resolve(r);
        }
      };
      let timer: NodeJS.Timeout | undefined;

      let child: ChildProcess;
      try {
        child = spawn(command, args, { shell: false, windowsHide: true });
      } catch (err: unknown) {
        settle({ state: 'unknown', output: err instanceof Error ? err.message : String(err) });
        return;
      }
      timer = setTimeout(() => {
        try { child.kill('SIGTERM'); } catch { /* already exited */ }
        settle({ state: 'unknown', output: output + '\nDocker check timed out.' });
      }, DAEMON_CHECK_TIMEOUT);
      child.stdout?.on('data', (d: Buffer) => { output += d.toString(); });
      child.stderr?.on('data', (d: Buffer) => { output += d.toString(); });
      child.on('error', (err: NodeJS.ErrnoException) => {
        settle({
          state: err.code === 'ENOENT' && !useWSL ? 'not-installed' : 'unknown',
          output: err.message,
        });
      });
      child.on('close', (code: number | null) => {
        settle({ state: classifyDockerInfo(code ?? -1, output), output });
      });
    });
  }

  /** Poll `docker info` until the daemon answers or `timeoutMs` elapses. */
  async waitForDaemon(timeoutMs = 120_000, intervalMs = 3_000, isCancelled?: () => boolean): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (isCancelled?.()) {
        return false;
      }
      if ((await this.checkDaemon()).state === 'running') {
        return true;
      }
      await new Promise(r => setTimeout(r, intervalMs));
    }
    return false;
  }

  /** Path of Docker Desktop's executable, if installed (Windows host or WSL). */
  private findDockerDesktop(): string | undefined {
    const candidates: string[] = [];
    if (os.platform() === 'win32') {
      const pf = process.env['ProgramFiles'] || 'C:\\Program Files';
      candidates.push(path.win32.join(pf, 'Docker', 'Docker', 'Docker Desktop.exe'));
    } else if (os.platform() === 'linux' && process.env['WSL_DISTRO_NAME']) {
      candidates.push('/mnt/c/Program Files/Docker/Docker/Docker Desktop.exe');
    }
    return candidates.find(p => {
      try { return fs.existsSync(p); } catch { return false; }
    });
  }

  /** Explanation of how to start Docker in the environment docker runs in. */
  getNotRunningMessage(): string {
    if (this.shouldUseWSL() || (os.platform() === 'linux' && process.env['WSL_DISTRO_NAME'])) {
      return dockerNotRunningMessage('wsl');
    }
    if (os.platform() === 'darwin') { return dockerNotRunningMessage('darwin'); }
    if (os.platform() === 'win32') { return dockerNotRunningMessage('windows'); }
    return dockerNotRunningMessage('linux');
  }

  /**
   * The ways to start Docker that make sense on this machine, best first.
   */
  getStartOptions(): DockerStartOption[] {
    const options: DockerStartOption[] = [];
    const useWSL = this.shouldUseWSL();
    const desktop = this.findDockerDesktop();

    if (desktop) {
      options.push({
        label: 'Start Docker Desktop',
        run: () => {
          const child = spawn(desktop, [], { detached: true, stdio: 'ignore', shell: false });
          child.on('error', (err) => {
            vscode.window.showErrorMessage(`Could not start Docker Desktop: ${err.message}`);
          });
          child.unref();
        },
      });
    }

    if (os.platform() === 'darwin' && !useWSL) {
      options.push({
        label: 'Start Docker Desktop',
        run: () => {
          spawn('open', ['-a', 'Docker'], { detached: true, stdio: 'ignore' }).unref();
        },
      });
    } else if (useWSL || os.platform() === 'linux') {
      options.push({
        label: useWSL ? 'Start Docker service (WSL)' : 'Start Docker service',
        run: () => {
          const script = interactiveScript(LINUX_START_DOCKER_SCRIPT);
          let shellPath: string;
          let shellArgs: string[];
          if (useWSL && os.platform() === 'win32') {
            ({ command: shellPath, args: shellArgs } = wslCommand(script));
          } else {
            shellPath = 'bash';
            shellArgs = ['-lc', script];
          }
          const terminal = vscode.window.createTerminal({ name: 'Start Docker', shellPath, shellArgs });
          terminal.show();
        },
      });
    }

    return options;
  }

  getStatus(filePath: string): DeploymentStatus {
    return this.statusMap.get(filePath) ?? 'idle';
  }

  dispose(): void {
    for (const [, child] of this.processes) {
      try {
        child.kill('SIGTERM');
      } catch {
        // Process may have already exited
      }
    }
    this.processes.clear();
    this.statusMap.clear();
  }
}

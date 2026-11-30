/**
 * Pure helpers (no `vscode` import) to diagnose the Docker daemon state from
 * the output of `docker info` / `docker compose`, and to build the command
 * that starts it.
 */

export type DockerDaemonState = 'running' | 'not-running' | 'not-installed' | 'unknown';

export interface DockerDaemonCheck {
  state: DockerDaemonState;
  /** Raw output of the check command (for logs). */
  output: string;
}

const NOT_RUNNING_PATTERNS: RegExp[] = [
  /cannot connect to the docker daemon/i,
  /failed to connect to the docker api/i,
  /is the docker daemon running/i,
  /check if the path is correct and if the daemon is running/i,
  /docker\.sock.*(no such file or directory|connection refused)/i,
  /error during connect/i,
  /dockerDesktopLinuxEngine.*(cannot find|system cannot find)/i,
  /open \/\/\.\/pipe\/docker_engine/i,
];

const NOT_INSTALLED_PATTERNS: RegExp[] = [
  /docker: command not found/i,
  /command 'docker' could not be found/i,
  /docker: not found/i,
  /'docker' is not recognized/i,
];

/** True when a docker output says the CLI is present but the daemon is unreachable. */
export function isDaemonUnavailableOutput(output: string): boolean {
  return NOT_RUNNING_PATTERNS.some(re => re.test(output));
}

/** True when a docker output says the docker CLI itself is missing. */
export function isDockerMissingOutput(output: string): boolean {
  return NOT_INSTALLED_PATTERNS.some(re => re.test(output));
}

/**
 * Classify the result of `docker info --format …`.
 *
 * The output patterns are checked before the exit code on purpose: with a
 * custom `--format`, `docker info` prints the "cannot connect" error on
 * stderr but still exits 0 when the daemon is down.
 */
export function classifyDockerInfo(exitCode: number, output: string): DockerDaemonState {
  if (isDockerMissingOutput(output) || exitCode === 127) {
    return 'not-installed';
  }
  if (isDaemonUnavailableOutput(output)) {
    return 'not-running';
  }
  if (exitCode === 0 && output.trim() !== '') {
    return 'running';
  }
  return 'unknown';
}

/**
 * Human explanation of how to start the Docker engine, tailored to the
 * environment docker commands run in.
 */
export function dockerNotRunningMessage(env: 'wsl' | 'linux' | 'darwin' | 'windows'): string {
  const base = 'Docker is not running: the Docker engine (daemon) must be started before the application can be deployed.';
  switch (env) {
    case 'wsl':
      return `${base} Start the Docker service in your WSL environment (in a WSL bash terminal: "sudo service docker start", `
        + 'or "sudo systemctl start docker" if systemd is enabled), or start Docker Desktop if you use its WSL integration.';
    case 'linux':
      return `${base} Start the Docker service in a bash terminal ("sudo systemctl start docker" or "sudo service docker start").`;
    case 'darwin':
      return `${base} Start Docker Desktop.`;
    case 'windows':
      return `${base} Start Docker Desktop.`;
  }
}

/**
 * Bash command starting the Docker engine on Linux / WSL (needs sudo, so it
 * must run in an interactive terminal). Uses systemd when it is PID 1,
 * otherwise the SysV `service` wrapper (WSL without systemd).
 */
export const LINUX_START_DOCKER_SCRIPT =
  'if [ -d /run/systemd/system ] && command -v systemctl >/dev/null 2>&1; then ' +
  'sudo systemctl start docker; else sudo service docker start; fi';

/** Wraps a script so the terminal stays open and shows the outcome. */
export function interactiveScript(script: string): string {
  return `echo 'Starting Docker...'; ${script}; rc=$?; echo; ` +
    `if [ $rc -eq 0 ]; then echo 'Docker start command finished.'; else echo "Docker start command failed (exit $rc)."; fi; ` +
    `read -r -p 'Press Enter to close this terminal...' _`;
}

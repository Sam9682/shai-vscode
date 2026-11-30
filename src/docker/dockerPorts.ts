/**
 * Pure helpers (no `vscode` import) to find the ports published by a
 * deployed compose project, from `docker compose ps --format json`.
 */

export interface PublishedPort {
  service: string;
  container: string;
  /** Host port the service listens on */
  publishedPort: number;
  /** Port inside the container */
  targetPort: number;
  protocol: string;
  /** Browsable URL guess, e.g. http://localhost:5000 */
  url: string;
}

interface PsPublisher {
  URL?: string;
  TargetPort?: number;
  PublishedPort?: number;
  Protocol?: string;
}

interface PsEntry {
  Service?: string;
  Name?: string;
  /** Container state: "running", "exited", "restarting", ... */
  State?: string;
  Publishers?: PsPublisher[] | null;
}

const HTTPS_TARGET_PORTS = new Set([443, 8443]);

/**
 * Parse `docker compose ps --format json` output into its entries. Older
 * Compose versions print one JSON array, newer ones print one JSON object per
 * line: both are handled. Non-JSON lines (warnings) are ignored.
 */
function parseComposePsEntries(output: string): PsEntry[] {
  const entries: PsEntry[] = [];
  const trimmed = output.trim();
  if (!trimmed) {
    return [];
  }
  const pushParsed = (text: string) => {
    try {
      const v = JSON.parse(text);
      if (Array.isArray(v)) {
        entries.push(...v);
      } else if (v && typeof v === 'object') {
        entries.push(v);
      }
    } catch {
      // not JSON (warning line, etc.): ignore
    }
  };
  if (trimmed.startsWith('[')) {
    pushParsed(trimmed);
  } else {
    for (const line of trimmed.split(/\r?\n/)) {
      if (line.trim().startsWith('{')) {
        pushParsed(line.trim());
      }
    }
  }
  return entries;
}

/**
 * Number of containers of a compose project that are running, from
 * `docker compose ps --format json` output.
 */
export function countRunningContainers(output: string): number {
  return parseComposePsEntries(output)
    .filter(e => (e.State ?? '').toLowerCase() === 'running')
    .length;
}

/**
 * Parse `docker compose ps --format json` output into the ports published on
 * the host. Ports bound on both IPv4 and IPv6 are reported once.
 */
export function parseComposePsPorts(output: string): PublishedPort[] {
  const entries = parseComposePsEntries(output);

  const seen = new Set<string>();
  const ports: PublishedPort[] = [];
  for (const e of entries) {
    for (const p of e.Publishers ?? []) {
      if (!p.PublishedPort) {
        continue; // exposed but not published on the host
      }
      const protocol = p.Protocol || 'tcp';
      const key = `${e.Name}|${p.PublishedPort}|${p.TargetPort}|${protocol}`;
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      const target = p.TargetPort ?? p.PublishedPort;
      const scheme = HTTPS_TARGET_PORTS.has(target) ? 'https' : 'http';
      ports.push({
        service: e.Service || e.Name || '?',
        container: e.Name || '',
        publishedPort: p.PublishedPort,
        targetPort: target,
        protocol,
        url: protocol === 'tcp' ? `${scheme}://localhost:${p.PublishedPort}` : `localhost:${p.PublishedPort}/${protocol}`,
      });
    }
  }
  return ports.sort((a, b) => a.publishedPort - b.publishedPort);
}

/** Human-readable lines for the deployment log. */
export function formatPortsLog(ports: PublishedPort[]): string {
  if (ports.length === 0) {
    return 'Ports: no port is published on the host by this deployment.\n';
  }
  const width = Math.max(...ports.map(p => p.service.length));
  const lines = ports.map(p =>
    `  ${p.service.padEnd(width)}  ${p.url}  (host ${p.publishedPort} -> container ${p.targetPort}/${p.protocol})`);
  return `Ports listening:\n${lines.join('\n')}\n`;
}

/**
 * Resolve `${VAR:-default}` / `${VAR-default}` / `${VAR}` in a compose value,
 * using `env` then the default (for display of static port mappings).
 */
export function resolveComposeVars(value: string, env: Record<string, string | undefined> = {}): string {
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::?-([^}]*))?\}/g, (_m, name: string, def?: string) => {
    const v = env[name];
    return v !== undefined && v !== '' ? v : (def ?? '');
  });
}

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/** Aligné sur `shai-core` / `ShaiConfig` (ovh/shai). */
export interface ProviderConfig {
    provider: string;
    env_vars: Record<string, string>;
    model: string;
    tool_method: 'FunctionCall' | 'Auto' | 'FunctionCallRequired' | 'StructuredOutput' | 'Parsing';
}

export interface ShaiAuthConfig {
    providers: ProviderConfig[];
    selected_provider: number;
    mcp_configs?: Record<string, unknown>;
}

export type EnvField = {
    key: string;
    label: string;
    secret?: boolean;
    optional?: boolean;
    placeholder?: string;
    /** One-line inline explanation of what this field expects. (Req 1.1, 1.2) */
    help?: string;
    /** Realistic sample value used as the input placeholder. (Req 1.1, 1.3) */
    example?: string;
};

/** Champs attendus par `LlmClient::create_provider` (shai-llm). */
export const PROVIDER_ENV_FIELDS: Record<string, EnvField[]> = {
    anthropic: [
        {
            key: 'ANTHROPIC_API_KEY',
            label: 'ANTHROPIC_API_KEY',
            secret: true,
            help: 'Your Anthropic API key. Create one in the Anthropic Console.',
            example: 'sk-ant-api03-...',
        },
    ],
    openai: [
        {
            key: 'OPENAI_API_KEY',
            label: 'OPENAI_API_KEY',
            secret: true,
            help: 'Your OpenAI API key. Create one in the OpenAI platform dashboard.',
            example: 'sk-...',
        },
    ],
    mistral: [
        {
            key: 'MISTRAL_API_KEY',
            label: 'MISTRAL_API_KEY',
            secret: true,
            help: 'Your Mistral API key. Create one in the Mistral console.',
            example: 'your-mistral-api-key',
        },
    ],
    openrouter: [
        {
            key: 'OPENROUTER_API_KEY',
            label: 'OPENROUTER_API_KEY',
            secret: true,
            help: 'Your OpenRouter API key. Create one in the OpenRouter dashboard.',
            example: 'sk-or-v1-...',
        },
    ],
    ollama: [
        {
            key: 'OLLAMA_BASE_URL',
            label: 'OLLAMA_BASE_URL',
            optional: true,
            placeholder: 'http://localhost:11434/v1',
            help: 'Base URL of your local Ollama server (OpenAI-compatible endpoint).',
            example: 'http://localhost:11434/v1',
        },
    ],
    ovhcloud: [
        {
            key: 'OVH_API_KEY',
            label: 'OVH_API_KEY',
            optional: true,
            secret: true,
            help: 'Your OVHcloud AI Endpoints API key.',
            example: 'your-ovh-api-key',
        },
        {
            key: 'OVH_BASE_URL',
            label: 'OVH_BASE_URL',
            optional: true,
            placeholder: 'https://…/v1',
            help: 'Base URL of your OVHcloud AI Endpoints (OpenAI-compatible endpoint).',
            example: 'https://oai.endpoints.kepler.ai.cloud.ovh.net/v1',
        },
    ],
    openai_compatible: [
        {
            key: 'OPENAI_COMPATIBLE_API_KEY',
            label: 'OPENAI_COMPATIBLE_API_KEY',
            secret: true,
            help: 'API key for your OpenAI-compatible provider.',
            example: 'your-api-key',
        },
        {
            key: 'OPENAI_COMPATIBLE_BASE_URL',
            label: 'OPENAI_COMPATIBLE_BASE_URL',
            help: 'Base URL of your OpenAI-compatible provider endpoint.',
            example: 'https://api.example.com/v1',
        },
    ],
};

/** Per-provider guidance for the model field. (Req 2.1, 2.2) */
export const MODEL_HELP: Record<string, string> = {
    anthropic: 'Enter a Claude model id, e.g. claude-sonnet-4-20250514.',
    openai: 'Enter an OpenAI model id, e.g. gpt-4o.',
    mistral: 'Enter a Mistral model id, e.g. mistral-large-latest.',
    openrouter: 'Enter an OpenRouter model id, e.g. anthropic/claude-3.5-sonnet.',
    ollama: 'Enter the name of a model you have pulled locally, e.g. llama3.1.',
    ovhcloud:
        'Choose a model from the list (loaded from the OVHcloud AI Endpoints API), or select "Other…" to enter a custom model identifier.',
    openai_compatible:
        'Enter the model identifier expected by your OpenAI-compatible provider, e.g. gpt-4o.',
};

/** Safe accessor for model-field guidance: never returns undefined. (Req 2.1) */
export function getModelHelp(providerId: string): string {
    return MODEL_HELP[providerId] ?? 'Enter the model identifier expected by this provider.';
}

/**
 * Modèles courants pour OVHcloud AI Endpoints (Kepler / OpenAI-compatible).
 * Ajoutez des IDs si votre endpoint en expose d’autres.
 */
export const OVHCLOUD_MODEL_OPTIONS: string[] = [
    'Qwen3-32B',
    'Qwen3-32B-Instruct',
    'Qwen2.5-72B-Instruct',
    'Qwen2.5-32B-Instruct',
    'Qwen2.5-14B-Instruct',
    'Meta-Llama-3.1-70B-Instruct',
    'Mistral-Nemo-Instruct-2407',
];

/** Default OVHcloud AI Endpoints base URL (OpenAI-compatible). */
export const OVHCLOUD_DEFAULT_BASE_URL = 'https://oai.endpoints.kepler.ai.cloud.ovh.net/v1';

/**
 * Extract usable chat model ids from an OpenAI-compatible `/v1/models` payload
 * returned by OVHcloud AI Endpoints. Non-chat models (speech, TTS, image,
 * embeddings — reported with `context_length` 0 or embedding names) are dropped.
 * Result is de-duplicated and sorted case-insensitively.
 */
export function parseOvhcloudModelList(payload: unknown): string[] {
    const data = (payload as { data?: unknown })?.data;
    if (!Array.isArray(data)) {
        throw new Error('Unexpected response from OVHcloud models API.');
    }
    const ids = new Set<string>();
    for (const item of data) {
        if (!item || typeof item !== 'object') {
            continue;
        }
        const m = item as { id?: unknown; context_length?: unknown };
        if (typeof m.id !== 'string' || !m.id.trim()) {
            continue;
        }
        if (typeof m.context_length === 'number' && m.context_length <= 0) {
            continue;
        }
        if (/embed|^bge-/i.test(m.id)) {
            continue;
        }
        ids.add(m.id.trim());
    }
    return [...ids].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
}

/**
 * Fetch the model list from the OVHcloud AI Endpoints web API (`GET {baseUrl}/models`).
 * The API key is optional (anonymous access is rate-limited but allowed).
 */
export function fetchOvhcloudModels(
    baseUrl?: string,
    apiKey?: string,
    timeoutMs = 10000
): Promise<string[]> {
    const base = (baseUrl || '').trim() || OVHCLOUD_DEFAULT_BASE_URL;
    let url: URL;
    try {
        url = new URL(base.replace(/\/+$/, '') + '/models');
    } catch {
        return Promise.reject(new Error(`Invalid OVH_BASE_URL: ${base}`));
    }
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const client: typeof import('https') = url.protocol === 'http:' ? require('http') : require('https');
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (apiKey && apiKey.trim()) {
        headers.Authorization = `Bearer ${apiKey.trim()}`;
    }
    return new Promise((resolve, reject) => {
        const req = client.get(url, { headers, timeout: timeoutMs }, (res) => {
            let body = '';
            res.setEncoding('utf8');
            res.on('data', (chunk: string) => (body += chunk));
            res.on('end', () => {
                if (!res.statusCode || res.statusCode < 200 || res.statusCode >= 300) {
                    reject(new Error(`OVHcloud models API returned HTTP ${res.statusCode}.`));
                    return;
                }
                try {
                    resolve(parseOvhcloudModelList(JSON.parse(body)));
                } catch (e) {
                    reject(e instanceof Error ? e : new Error(String(e)));
                }
            });
        });
        req.on('timeout', () => req.destroy(new Error('OVHcloud models API timed out.')));
        req.on('error', reject);
    });
}

export const PROVIDER_LABELS: { id: string; label: string }[] = [
    { id: 'anthropic', label: 'Anthropic (Claude)' },
    { id: 'openai', label: 'OpenAI' },
    { id: 'mistral', label: 'Mistral' },
    { id: 'openrouter', label: 'OpenRouter' },
    { id: 'ollama', label: 'Ollama' },
    { id: 'ovhcloud', label: 'OVHcloud AI Endpoints' },
    { id: 'openai_compatible', label: 'OpenAI-compatible (custom URL)' },
];

/** File name of the shai auth configuration (in `~/.config/shai`). */
export const AUTH_CONFIG_FILENAME = 'auth.config.json';
/** Former file name, only read as a fallback when `auth.config.json` is absent. */
export const LEGACY_AUTH_CONFIG_FILENAME = 'auth.config';

/** Directory holding the shai configuration (`${XDG_CONFIG_HOME:-~/.config}/shai`). */
function getShaiConfigDir(): string {
    // On Windows shai runs inside WSL: edit the config file it actually reads
    // (\\wsl.localhost\<distro>\home\<user>\.config\shai\auth.config.json).
    // Loaded lazily so this module stays importable without `vscode` (tests).
    if (os.platform() === 'win32') {
        try {
            // eslint-disable-next-line @typescript-eslint/no-var-requires
            const wsl = require('../platform/wsl') as typeof import('../platform/wsl');
            if (wsl.shouldUseWSL()) {
                const dir = wsl.getWSLShaiConfigDir();
                if (dir) {
                    return dir;
                }
            }
        } catch {
            // fall back to the local path below
        }
    }
    const xdg = process.env.XDG_CONFIG_HOME;
    return xdg ? path.join(xdg, 'shai') : path.join(os.homedir(), '.config', 'shai');
}

/** Path of the auth configuration: `~/.config/shai/auth.config.json`. */
export function getAuthConfigPath(): string {
    return path.join(getShaiConfigDir(), AUTH_CONFIG_FILENAME);
}

export function loadAuthConfig(): ShaiAuthConfig {
    let p = getAuthConfigPath();
    if (!fs.existsSync(p)) {
        // Migration: profiles saved by older versions under `auth.config` are
        // read once; the next save writes them to `auth.config.json`.
        const legacy = path.join(path.dirname(p), LEGACY_AUTH_CONFIG_FILENAME);
        if (!fs.existsSync(legacy)) {
            return { providers: [], selected_provider: 0, mcp_configs: {} };
        }
        p = legacy;
    }
    const raw = fs.readFileSync(p, 'utf8');
    let data: ShaiAuthConfig;
    try {
        data = JSON.parse(raw) as ShaiAuthConfig;
    } catch {
        throw new Error(`Invalid ${path.basename(p)} (JSON).`);
    }
    if (!Array.isArray(data.providers)) {
        data.providers = [];
    }
    if (typeof data.selected_provider !== 'number' || data.selected_provider < 0) {
        data.selected_provider = 0;
    }
    if (!data.mcp_configs) {
        data.mcp_configs = {};
    }
    return data;
}

/** What the chat header shows about the profile shai CLI will use. No secrets. */
export interface ActiveProfileInfo {
    /** 0-based index in `providers` */
    index: number;
    /** Number of profiles */
    total: number;
    /** Short display name, e.g. "#2 · OVHcloud AI Endpoints" */
    name: string;
    /** Provider id, e.g. "ovhcloud" */
    provider: string;
    /** Provider display label, e.g. "OVHcloud AI Endpoints" */
    providerLabel: string;
    /** Model id, e.g. "Qwen3-32B" */
    model: string;
    /** Base URL of the endpoint, when the profile sets one (*_BASE_URL) */
    endpoint?: string;
}

/**
 * Describe the active profile (`providers[selected_provider]`), i.e. the LLM
 * shai CLI uses. An out-of-range selection falls back to the first profile.
 * Returns undefined when no profile is configured. Never exposes API keys.
 */
export function describeActiveProfile(config: ShaiAuthConfig): ActiveProfileInfo | undefined {
    const providers = Array.isArray(config?.providers) ? config.providers : [];
    const total = providers.length;
    if (total === 0) {
        return undefined;
    }
    const sel = config.selected_provider;
    const index = Number.isInteger(sel) && sel >= 0 && sel < total ? sel : 0;
    const p = providers[index] ?? ({} as ProviderConfig);
    const provider = (p.provider || '').trim() || 'unknown';
    const providerLabel = PROVIDER_LABELS.find(l => l.id === provider)?.label ?? provider;
    const env = p.env_vars && typeof p.env_vars === 'object' ? p.env_vars : {};
    const endpointKey = Object.keys(env).find(k => /_BASE_URL$/.test(k) && String(env[k] ?? '').trim());
    return {
        index,
        total,
        name: `#${index + 1} · ${providerLabel}`,
        provider,
        providerLabel,
        model: (p.model || '').trim(),
        endpoint: endpointKey ? String(env[endpointKey]).trim() : undefined,
    };
}

export function saveAuthConfig(config: ShaiAuthConfig): void {
    const p = getAuthConfigPath();
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, JSON.stringify(config, null, 2), 'utf8');
    try {
        fs.chmodSync(p, 0o600);
    } catch {
        /* Windows ou FS sans chmod */
    }
}

/**
 * Build an actionable required-field error that names the field and states the
 * action needed to fix it. (Req 6.1, design §3)
 */
export function describeRequiredFieldError(label: string): string {
    return `Field "${label}" is required. Enter a value for ${label} before saving.`;
}

export function validateNewProvider(
    providerId: string,
    envVars: Record<string, string>,
    model: string
): string | null {
    const m = model.trim();
    if (!m) {
        return 'A model name is required. Enter the model identifier for the selected provider.';
    }
    const fields = PROVIDER_ENV_FIELDS[providerId];
    if (!fields) {
        return 'Unknown provider.';
    }
    for (const f of fields) {
        if (f.optional) {
            continue;
        }
        const v = (envVars[f.key] || '').trim();
        if (!v) {
            return describeRequiredFieldError(f.label);
        }
    }
    return null;
}

/** Same rules as `ShaiConfig::remove_provider` in shai-core (cannot remove the last profile). */
export function removeProviderAt(config: ShaiAuthConfig, index: number): string | null {
    if (config.providers.length <= 1) {
        return 'Cannot remove the last profile.';
    }
    if (index < 0 || index >= config.providers.length) {
        return 'Invalid profile index.';
    }
    config.providers.splice(index, 1);
    if (config.selected_provider >= config.providers.length) {
        config.selected_provider = config.providers.length - 1;
    } else if (config.selected_provider > index) {
        config.selected_provider -= 1;
    }
    return null;
}

/**
 * Write edited values into an existing provider entry.
 * Validation mirrors saveNew (validateNewProvider). The entry's tool_method
 * and the config's selected_provider are preserved. Returns an error string
 * on failure (config left untouched), or null on success.
 */
export function updateProviderAt(
    config: ShaiAuthConfig,
    index: number,
    providerId: string,
    envVars: Record<string, string>,
    model: string
): string | null {
    if (!Number.isInteger(index) || index < 0 || index >= config.providers.length) {
        return 'Invalid profile index.';
    }
    const provider = (providerId || '').trim();
    const m = (model || '').trim();
    const err = validateNewProvider(provider, envVars, m);
    if (err) {
        return err;
    }
    const existing = config.providers[index];
    config.providers[index] = {
        provider,
        env_vars: { ...envVars },
        model: m,
        tool_method: existing.tool_method, // preserved; no UI control (Req 2.8)
    };
    // selected_provider intentionally left unchanged (Req 5.1)
    return null;
}

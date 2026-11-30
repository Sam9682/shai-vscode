import * as assert from 'assert';
import { describeActiveProfile, ShaiAuthConfig } from './authConfig';

const cfg = (selected: number): ShaiAuthConfig => ({
    selected_provider: selected,
    providers: [
        { provider: 'openai', env_vars: { OPENAI_API_KEY: 'sk-secret' }, model: 'gpt-4o', tool_method: 'FunctionCall' },
        {
            provider: 'ovhcloud',
            env_vars: { OVH_API_KEY: 'ovh-secret', OVH_BASE_URL: 'https://oai.endpoints.example/v1' },
            model: 'Qwen3-32B',
            tool_method: 'FunctionCall',
        },
    ],
});

describe('describeActiveProfile', () => {
    it('describes the selected profile with its provider label, model and endpoint', () => {
        const info = describeActiveProfile(cfg(1))!;
        assert.strictEqual(info.index, 1);
        assert.strictEqual(info.total, 2);
        assert.strictEqual(info.name, '#2 · OVHcloud AI Endpoints');
        assert.strictEqual(info.provider, 'ovhcloud');
        assert.strictEqual(info.model, 'Qwen3-32B');
        assert.strictEqual(info.endpoint, 'https://oai.endpoints.example/v1');
    });

    it('never exposes API keys', () => {
        const text = JSON.stringify([describeActiveProfile(cfg(0)), describeActiveProfile(cfg(1))]);
        assert.ok(!text.includes('secret'), text);
    });

    it('has no endpoint when the profile sets no *_BASE_URL', () => {
        assert.strictEqual(describeActiveProfile(cfg(0))!.endpoint, undefined);
    });

    it('falls back to the first profile when the selection is out of range', () => {
        assert.strictEqual(describeActiveProfile(cfg(7))!.index, 0);
        assert.strictEqual(describeActiveProfile(cfg(-1))!.index, 0);
    });

    it('returns undefined when no profile is configured', () => {
        assert.strictEqual(describeActiveProfile({ providers: [], selected_provider: 0 }), undefined);
    });

    it('uses the raw provider id when it has no known label', () => {
        const info = describeActiveProfile({
            selected_provider: 0,
            providers: [{ provider: 'acme', env_vars: {}, model: 'm1', tool_method: 'Auto' }],
        })!;
        assert.strictEqual(info.name, '#1 · acme');
    });
});

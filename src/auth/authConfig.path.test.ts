/**
 * The auth configuration lives in `${XDG_CONFIG_HOME:-~/.config}/shai/auth.config.json`.
 * A legacy `auth.config` file is only read when `auth.config.json` is absent,
 * and saves always go to `auth.config.json`.
 */
import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { getAuthConfigPath, loadAuthConfig, saveAuthConfig } from './authConfig';

describe('auth config file location', function () {
    let tmpDir: string;
    let prevXdg: string | undefined;

    beforeEach(function () {
        if (process.platform === 'win32') {
            this.skip();
        }
        prevXdg = process.env.XDG_CONFIG_HOME;
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shai-auth-path-'));
        process.env.XDG_CONFIG_HOME = tmpDir;
    });

    afterEach(function () {
        if (prevXdg === undefined) {
            delete process.env.XDG_CONFIG_HOME;
        } else {
            process.env.XDG_CONFIG_HOME = prevXdg;
        }
        if (tmpDir) {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    it('resolves to shai/auth.config.json', function () {
        assert.strictEqual(getAuthConfigPath(), path.join(tmpDir, 'shai', 'auth.config.json'));
    });

    it('saves to auth.config.json and reads it back', function () {
        const cfg = { providers: [{ provider: 'ollama', env_vars: {}, model: 'm' }], selected_provider: 0, mcp_configs: {} } as any;
        saveAuthConfig(cfg);
        assert.ok(fs.existsSync(path.join(tmpDir, 'shai', 'auth.config.json')));
        assert.ok(!fs.existsSync(path.join(tmpDir, 'shai', 'auth.config')));
        assert.strictEqual(loadAuthConfig().providers[0].model, 'm');
    });

    it('falls back to a legacy auth.config only when auth.config.json is absent', function () {
        const dir = path.join(tmpDir, 'shai');
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, 'auth.config'),
            JSON.stringify({ providers: [{ provider: 'ollama', env_vars: {}, model: 'legacy' }], selected_provider: 0 }));
        assert.strictEqual(loadAuthConfig().providers[0].model, 'legacy');

        fs.writeFileSync(path.join(dir, 'auth.config.json'),
            JSON.stringify({ providers: [{ provider: 'ollama', env_vars: {}, model: 'current' }], selected_provider: 0 }));
        assert.strictEqual(loadAuthConfig().providers[0].model, 'current');
    });
});

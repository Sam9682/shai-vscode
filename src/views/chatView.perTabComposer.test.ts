import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import { JSDOM } from 'jsdom';

/**
 * Each chat tab owns its own request area (draft, running state, answers),
 * and the header shows the active profile / LLM. Runs the real webview
 * script from chatView.ts in jsdom.
 */

const CHAT_VIEW_SRC = path.resolve(process.cwd(), 'src', 'views', 'chatView.ts');

function extractWebviewHtml(): string {
    const source = fs.readFileSync(CHAT_VIEW_SRC, 'utf8');
    const start = source.indexOf('<!DOCTYPE html>');
    const end = source.indexOf('</html>');
    assert.ok(start !== -1 && end > start, 'webview HTML template not found');
    // eslint-disable-next-line no-new-func
    return new Function('return `' + source.slice(start, end + '</html>'.length) + '`;')() as string;
}

interface Posted { type: string; [k: string]: any }

function load(): { dom: JSDOM; posted: Posted[] } {
    const posted: Posted[] = [];
    const dom = new JSDOM(extractWebviewHtml(), {
        runScripts: 'dangerously',
        beforeParse(window) {
            (window as any).acquireVsCodeApi = () => ({
                postMessage: (m: Posted) => posted.push(m),
                getState: () => undefined,
                setState: () => undefined,
            });
            (window as any).AudioContext = undefined;
        },
    });
    return { dom, posted };
}

/** Deliver a host message and let the listener run. */
function hostSays(dom: JSDOM, msg: any): Promise<void> {
    dom.window.postMessage(msg, '*');
    return new Promise(r => setTimeout(r, 20));
}

const $ = (dom: JSDOM, id: string) => dom.window.document.getElementById(id) as any;

function send(dom: JSDOM, text: string): void {
    $(dom, 'prompt').value = text;
    $(dom, 'send').dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
}

function tabEls(dom: JSDOM): HTMLElement[] {
    return Array.from(dom.window.document.querySelectorAll('#tab-bar .tab'));
}

describe('chat webview — one request area per chat tab', () => {
    it('keeps a separate draft per tab', async () => {
        const { dom } = load();
        $(dom, 'prompt').value = 'draft of chat 1';
        $(dom, 'prompt').dispatchEvent(new dom.window.Event('input'));
        await hostSays(dom, { type: 'addTab' });
        assert.strictEqual($(dom, 'prompt').value, '', 'a new tab starts with an empty request area');
        $(dom, 'prompt').value = 'draft of chat 2';
        tabEls(dom)[0].click();
        assert.strictEqual($(dom, 'prompt').value, 'draft of chat 1');
        tabEls(dom)[1].click();
        assert.strictEqual($(dom, 'prompt').value, 'draft of chat 2');
        dom.window.close();
    });

    it('a running tab does not block sending from another tab', async () => {
        const { dom, posted } = load();
        send(dom, 'question 1');
        assert.ok($(dom, 'send').classList.contains('running'), 'tab 1 shows STOP while running');
        await hostSays(dom, { type: 'addTab' });
        assert.ok(!$(dom, 'send').classList.contains('running'), 'tab 2 shows SEND');
        send(dom, 'question 2');
        const prompts = posted.filter(m => m.type === 'chat-prompt');
        assert.strictEqual(prompts.length, 2);
        assert.notStrictEqual(prompts[0].tabId, prompts[1].tabId, 'each request names its own tab');
        dom.window.close();
    });

    it('routes an answer to the tab that asked, even when another tab is shown', async () => {
        const { dom, posted } = load();
        send(dom, 'question 1');
        const tab1 = posted.find(m => m.type === 'chat-prompt')!.tabId;
        await hostSays(dom, { type: 'addTab' });
        await hostSays(dom, { type: 'complete', data: 'answer for chat 1', tabId: tab1 });
        const messages = $(dom, 'messages') as HTMLElement;
        assert.ok(!messages.textContent!.includes('answer for chat 1'), 'not shown in chat 2');
        tabEls(dom)[0].click();
        assert.ok(messages.textContent!.includes('question 1'));
        assert.ok(messages.textContent!.includes('answer for chat 1'), 'shown in chat 1');
        assert.ok(!$(dom, 'send').classList.contains('running'), 'chat 1 is no longer running');
        dom.window.close();
    });

    it('STOP only stops the active tab', async () => {
        const { dom, posted } = load();
        send(dom, 'question 1');
        const tab1 = posted.find(m => m.type === 'chat-prompt')!.tabId;
        $(dom, 'send').click(); // acts as STOP
        const stop = posted.find(m => m.type === 'stop');
        assert.ok(stop && stop.tabId === tab1);
        dom.window.close();
    });
});

describe('chat webview — active profile / LLM header', () => {
    it('shows the profile name and model', async () => {
        const { dom } = load();
        await hostSays(dom, {
            type: 'activeProfile',
            configPath: '/home/u/.config/shai/auth.config.json',
            profile: { index: 1, total: 2, name: '#2 · OVHcloud AI Endpoints', provider: 'ovhcloud',
                providerLabel: 'OVHcloud AI Endpoints', model: 'Qwen3-32B', endpoint: 'https://x/v1' },
        });
        assert.strictEqual($(dom, 'llm-profile').textContent, '#2 · OVHcloud AI Endpoints');
        assert.strictEqual($(dom, 'llm-model').textContent, 'Qwen3-32B');
        assert.match($(dom, 'llm-bar').title, /Endpoint: https:\/\/x\/v1/);
        dom.window.close();
    });

    it('flags a missing profile and opens the profile manager on click', async () => {
        const { dom, posted } = load();
        await hostSays(dom, { type: 'activeProfile', error: 'No profile is configured.' });
        assert.ok($(dom, 'llm-bar').classList.contains('llm-missing'));
        $(dom, 'llm-bar').click();
        assert.ok(posted.some(m => m.type === 'shai-auth'));
        dom.window.close();
    });
});

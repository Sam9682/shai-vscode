import * as vscode from 'vscode';
import { DockerController } from '../docker/dockerController';
import { isDaemonUnavailableOutput } from '../docker/dockerDaemon';
import { formatPortsLog } from '../docker/dockerPorts';
import { ChatController } from '../chat/controller';
import { buildPrompt } from '../context/promptBuilder';

export class DeploymentsViewProvider implements vscode.WebviewViewProvider {
    public static readonly viewType = 'shai-deployments-view';
    private _view?: vscode.WebviewView;
    private readonly _extensionUri: vscode.Uri;
    private readonly _dockerController: DockerController;
    private _chatController?: ChatController;

    constructor(extensionUri: vscode.Uri, dockerController: DockerController, chatController?: ChatController) {
        this._extensionUri = extensionUri;
        this._dockerController = dockerController;
        this._chatController = chatController;
    }

    resolveWebviewView(webviewView: vscode.WebviewView): void {
        this._view = webviewView;

        webviewView.webview.options = {
            enableScripts: true,
            localResourceRoots: [this._extensionUri],
        };

        webviewView.webview.html = this.getHtmlContent(webviewView.webview);

        // Re-read the real Docker state each time the view is shown again
        webviewView.onDidChangeVisibility(() => {
            if (webviewView.visible) {
                void this.handleReady(webviewView.webview);
            }
        });

        webviewView.webview.onDidReceiveMessage(async (message) => {
            if (!this._view) {
                return;
            }
            const webview = this._view.webview;

            switch (message.type) {
                case 'ready': {
                    await this.handleReady(webview);
                    break;
                }
                case 'deploy': {
                    await this.handleDeploy(message.file, webview);
                    break;
                }
                case 'stop': {
                    await this.handleStop(message.file, webview);
                    break;
                }
                case 'refresh': {
                    await this.handleReady(webview);
                    break;
                }
            }
        });
    }

    private async handleReady(webview: vscode.Webview): Promise<void> {
        const files = await this._dockerController.discoverComposeFiles();
        // Enrich each file with its parsed services and ports
        for (const file of files) {
            file.services = await this._dockerController.parseComposeServices(file.filePath);
        }
        webview.postMessage({ type: 'composeFiles', files });

        // The status shown must reflect what Docker actually runs, not only
        // what this panel remembers: ask Docker for each compose file.
        await Promise.all(files.map(f => this.postRealStatus(f.filePath, webview)));
    }

    /** Ask Docker for the real state of a compose file and send it to the webview. */
    private async postRealStatus(filePath: string, webview: vscode.Webview): Promise<void> {
        const { status, ports } = await this._dockerController.refreshStatus(filePath);
        webview.postMessage({ type: 'status', file: filePath, status, ports });
    }

    private async handleDeploy(filePath: string, webview: vscode.Webview): Promise<void> {
        if (!filePath) {
            return;
        }

        // Check for concurrent deploy — Req 6.2
        const currentStatus = this._dockerController.getStatus(filePath);
        if (currentStatus === 'deploying') {
            webview.postMessage({
                type: 'warning',
                message: 'A deployment is already in progress for this file.',
            });
            return;
        }

        // Make sure the Docker engine is up before involving Shai or compose
        if (!(await this.ensureDockerRunning(webview))) {
            webview.postMessage({ type: 'deployResult', file: filePath, success: false, exitCode: -1 });
            return;
        }

        // Ask Shai to deploy the docker application
        const folder = this.extractFolder(filePath);
        await this.askShaiWithDockerComposeContext(
            `Start the application that is defined by the current docker-compose yaml file located in the folder ${folder}`,
            webview
        );

        const onOutput = (chunk: string) => {
            webview.postMessage({ type: 'log', data: chunk });
        };

        const result = await this._dockerController.deploy(filePath, { detached: true, build: true }, onOutput);

        // Docker/WSL not found — Req 7.3
        if (!result.success && (result.output.includes('not installed or not found') || result.output.includes('WSL is not installed'))) {
            webview.postMessage({
                type: 'error',
                message: result.output,
            });
        }

        // Timeout notification — Req 9.3
        if (!result.success && result.output.includes('timed out after')) {
            webview.postMessage({
                type: 'warning',
                message: 'Deployment timed out after 10 minutes.',
            });
        }

        // Docker daemon went away between the check and the deploy
        if (!result.success && isDaemonUnavailableOutput(result.output)) {
            void this.offerToStartDocker(webview, false);
        }

        webview.postMessage({
            type: 'deployResult',
            file: filePath,
            success: result.success,
            exitCode: result.exitCode,
        });

        // Whatever `up` returned, show what Docker actually runs (e.g. the
        // containers may already have been started by Shai or a terminal).
        const real = await this._dockerController.refreshStatus(filePath);
        webview.postMessage({ type: 'status', file: filePath, status: real.status, ports: real.ports });
        if (real.status === 'running') {
            webview.postMessage({ type: 'log', data: `\n${formatPortsLog(real.ports)}` });
        }
    }

    /**
     * Check that the Docker daemon is reachable. When it is not, explain why
     * the deployment cannot run and offer to start Docker; if the user
     * accepts, wait for the daemon to come up.
     * Returns true when deployment can proceed.
     */
    private async ensureDockerRunning(webview: vscode.Webview): Promise<boolean> {
        webview.postMessage({ type: 'log', data: 'Checking that Docker is running\u2026\n' });
        const check = await this._dockerController.checkDaemon();

        switch (check.state) {
            case 'running':
                return true;
            case 'not-installed': {
                const msg = 'Docker is not installed (or not on the PATH) in the environment used for deployments. '
                    + 'Install Docker (or enable the WSL integration in Docker Desktop settings) and try again.';
                webview.postMessage({ type: 'log', data: `${check.output.trim()}\n` });
                webview.postMessage({ type: 'error', message: msg });
                vscode.window.showErrorMessage(msg);
                return false;
            }
            case 'unknown':
                // Could not tell for sure: let the deployment try and report its own errors
                webview.postMessage({ type: 'log', data: `Could not verify the Docker engine state:\n${check.output.trim()}\n` });
                return true;
            case 'not-running':
                webview.postMessage({ type: 'log', data: `${check.output.trim()}\n` });
                return this.offerToStartDocker(webview, true);
        }
    }

    /**
     * Tell the user the Docker engine is not running and propose to start it.
     * When `waitForIt` is true, waits until the daemon answers and returns
     * whether it did.
     */
    private async offerToStartDocker(webview: vscode.Webview, waitForIt: boolean): Promise<boolean> {
        const explanation = this._dockerController.getNotRunningMessage();
        webview.postMessage({ type: 'error', message: explanation });
        webview.postMessage({ type: 'log', data: `\n[Docker] ${explanation}\n` });

        const options = this._dockerController.getStartOptions();
        if (options.length === 0) {
            vscode.window.showErrorMessage(`${explanation} Then deploy again.`);
            return false;
        }

        const choice = await vscode.window.showWarningMessage(
            `${explanation} Do you want to start Docker now?`,
            ...options.map(o => o.label),
        );
        const option = options.find(o => o.label === choice);
        if (!option) {
            webview.postMessage({ type: 'log', data: 'Deployment cancelled: Docker is not running.\n' });
            return false;
        }

        option.run();
        if (!waitForIt) {
            webview.postMessage({ type: 'log', data: 'Docker is starting. Click Deploy again once it is ready.\n' });
            return false;
        }

        webview.postMessage({
            type: 'log',
            data: 'Waiting for Docker to start (enter your password in the "Start Docker" terminal if asked)\u2026\n',
        });
        const ready = await vscode.window.withProgress(
            { location: vscode.ProgressLocation.Notification, title: 'Waiting for Docker to start\u2026', cancellable: true },
            (_progress, token) => this._dockerController.waitForDaemon(120_000, 3_000, () => token.isCancellationRequested),
        );

        if (ready) {
            webview.postMessage({ type: 'log', data: 'Docker is running. Deploying\u2026\n' });
            return true;
        }
        const msg = 'Docker did not start in time. Check the "Start Docker" terminal, then click Deploy again.';
        webview.postMessage({ type: 'error', message: msg });
        vscode.window.showErrorMessage(msg);
        return false;
    }

    /**
     * Send a Deploy/Stop request to Shai using the "docker-compose" context.
     * To fit small-context LLMs the prompt is kept minimal: the context's
     * system prompt + the action message only. No conversation history
     * (summary / recent turns), no ALWAYS_PRE_CONTEXT, and the system prompt
     * is not repeated in the user message.
     */
    private async askShaiWithDockerComposeContext(actionMessage: string, webview: vscode.Webview): Promise<void> {
        if (!this._chatController) {
            return;
        }

        const dockerComposeCtx = this._chatController.getContextManager('docker-compose');

        // The system prompt persisted in the docker-compose context (which the
        // user may have customised)
        const systemPrompt = dockerComposeCtx.getSystemPrompt();

        try {
            const enrichedMessage = buildPrompt(
                '',
                [],
                actionMessage,
                systemPrompt,
                undefined,
                { includePreContext: false }
            );

            const onProgress = (progress: any) => {
                if (progress.type === 'complete') {
                    const answer = (progress.data || '').trim();
                    // Keep a trace in the docker-compose context, but only a
                    // short answer so that its chat history stays small.
                    dockerComposeCtx.addTurn('user', actionMessage);
                    dockerComposeCtx.addTurn('assistant', DeploymentsViewProvider.shorten(answer));
                    webview.postMessage({ type: 'log', data: `[Shai] ${answer}\n` });
                } else if (progress.type === 'progress') {
                    webview.postMessage({ type: 'log', data: progress.data || '' });
                }
            };

            await this._chatController
                .getStreamingSession('docker-compose')
                .executeCommandWithStreaming(enrichedMessage, onProgress, this._chatController.getInteractionMode('docker-compose'));
        } catch (err: any) {
            const raw = err?.message || String(err);
            const hint = /E2BIG/.test(raw)
                ? ' (the request sent to Shai was too long for the command line; the deployment continues without Shai)'
                : ' (the deployment continues without Shai)';
            webview.postMessage({
                type: 'log',
                data: `[Shai Error] ${raw}${hint}\n`,
            });
        }
    }

    /** Max length of a Shai answer stored in the docker-compose context. */
    private static readonly MAX_STORED_ANSWER = 500;

    /** Truncate a Shai answer before storing it in the context history. */
    private static shorten(answer: string): string {
        const max = DeploymentsViewProvider.MAX_STORED_ANSWER;
        return answer.length <= max ? answer : `${answer.slice(0, max)}… [truncated]`;
    }

    /** Extract the parent folder from a file path for display. */
    private extractFolder(filePath: string): string {
        const parts = filePath.replace(/\\/g, '/').split('/');
        parts.pop(); // remove filename
        return parts.join('/') || '.';
    }

    private async handleStop(filePath: string, webview: vscode.Webview): Promise<void> {
        if (!filePath) {
            return;
        }

        // Ask Shai to stop the docker application
        const folder = this.extractFolder(filePath);
        await this.askShaiWithDockerComposeContext(
            `Stop the application that is defined by the current docker-compose yaml file located in the folder ${folder}`,
            webview
        );

        const result = await this._dockerController.stop(filePath);

        webview.postMessage({
            type: 'stopResult',
            file: filePath,
            success: result.success,
        });

        // Show what Docker actually runs after the stop
        await this.postRealStatus(filePath, webview);
    }

    public static openPanel(extensionUri: vscode.Uri, dockerController: DockerController, chatController?: ChatController) {
        const panel = vscode.window.createWebviewPanel(
            DeploymentsViewProvider.viewType,
            'Docker Deployment by AI Agent',
            vscode.ViewColumn.One,
            { enableScripts: true, localResourceRoots: [extensionUri] }
        );
        const provider = new DeploymentsViewProvider(extensionUri, dockerController, chatController);
        panel.webview.html = provider.getHtmlContent(panel.webview);
        // Re-read the real Docker state each time the panel is shown again
        panel.onDidChangeViewState(e => {
            if (e.webviewPanel.visible) {
                void provider.handleReady(panel.webview);
            }
        });
        panel.webview.onDidReceiveMessage(async (message) => {
            const webview = panel.webview;
            switch (message.type) {
                case 'ready': {
                    await provider.handleReady(webview);
                    break;
                }
                case 'deploy': {
                    await provider.handleDeploy(message.file, webview);
                    break;
                }
                case 'stop': {
                    await provider.handleStop(message.file, webview);
                    break;
                }
                case 'refresh': {
                    await provider.handleReady(webview);
                    break;
                }
            }
        });
        return panel;
    }

    private getHtmlContent(_webview: vscode.Webview): string {
        return `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>Docker Deployment by AI Agent</title>
    <style>
        body {
            margin: 0;
            padding: 8px;
            font-family: var(--vscode-font-family);
            font-size: var(--vscode-font-size);
            color: var(--vscode-foreground);
            background-color: var(--vscode-editor-background);
        }

        .toolbar {
            display: flex;
            justify-content: flex-end;
            margin-bottom: 8px;
        }

        .toolbar button {
            background: var(--vscode-button-secondaryBackground);
            color: var(--vscode-button-secondaryForeground);
            border: none;
            padding: 4px 10px;
            cursor: pointer;
            border-radius: 2px;
            font-size: var(--vscode-font-size);
        }

        .toolbar button:hover {
            background: var(--vscode-button-secondaryHoverBackground);
        }

        .placeholder {
            opacity: 0.7;
            text-align: center;
            margin-top: 40px;
        }

        .file-list {
            list-style: none;
            margin: 0;
            padding: 0;
        }

        .file-item {
            display: flex;
            align-items: center;
            gap: 8px;
            padding: 6px 4px;
            border-bottom: 1px solid var(--vscode-widget-border, rgba(128,128,128,0.2));
        }

        .file-name {
            flex: 1;
            overflow: hidden;
            text-overflow: ellipsis;
            white-space: nowrap;
        }

        .status-badge {
            font-size: 0.85em;
            padding: 1px 6px;
            border-radius: 3px;
            white-space: nowrap;
        }

        /* idle = not running: orange, so it does not look like a healthy state */
        .status-idle       { background: #d9822b; color: #fff; }
        .status-deploying   { background: var(--vscode-progressBar-background, #0e70c0); color: #fff; }
        .status-running     { background: var(--vscode-testing-iconPassed, #388a34); color: #fff; }
        .status-stopping    { background: var(--vscode-editorWarning-foreground, #cca700); color: #000; }
        .status-error       { background: var(--vscode-errorForeground, #f44747); color: #fff; }

        /* Work in progress (deploying / stopping): same cues as the Shai chat panel —
           a blinking dot and a spinning ring on the badge, a pulsing row. */
        .status-badge.busy {
            position: relative;
            display: inline-flex;
            align-items: center;
            gap: 5px;
        }
        .status-badge.busy .dot {
            width: 6px; height: 6px; border-radius: 50%;
            background: currentColor;
            animation: shai-blink 1s ease-in-out infinite;
        }
        .status-badge.busy::after {
            content: ''; position: absolute; inset: -3px; border-radius: 5px;
            border: 2px solid transparent;
            border-top-color: var(--vscode-progressBar-background, #0e70c0);
            border-right-color: var(--vscode-progressBar-background, #0e70c0);
            animation: shai-spin .9s linear infinite; pointer-events: none;
        }
        .file-item.busy { animation: shai-pulse 1.6s ease-in-out infinite; border-radius: 4px; }
        @keyframes shai-spin { to { transform: rotate(360deg); } }
        @keyframes shai-blink { 0%,100% { opacity: .25; } 50% { opacity: 1; } }
        @keyframes shai-pulse {
            0%,100% { box-shadow: 0 0 0 0 rgba(14,112,192,0); }
            50% { box-shadow: 0 0 0 2px rgba(14,112,192,.45); }
        }
        @media (prefers-reduced-motion: reduce) {
            .status-badge.busy .dot, .status-badge.busy::after, .file-item.busy { animation: none; }
        }

        .file-actions button {
            background: var(--vscode-button-background);
            color: var(--vscode-button-foreground);
            border: none;
            padding: 3px 8px;
            cursor: pointer;
            border-radius: 2px;
            font-size: var(--vscode-font-size);
        }

        .file-actions button:hover:not(:disabled) {
            background: var(--vscode-button-hoverBackground);
        }

        .file-actions button:disabled {
            opacity: 0.5;
            cursor: default;
        }

        .file-actions {
            display: flex;
            gap: 4px;
        }

        .services-list {
            list-style: none;
            margin: 2px 0 0 16px;
            padding: 0;
            width: 100%;
        }

        .service-item {
            display: flex;
            align-items: center;
            gap: 6px;
            padding: 2px 4px;
            font-size: 0.9em;
            opacity: 0.85;
        }

        .service-name {
            font-weight: 600;
        }

        .service-ports {
            font-family: var(--vscode-editor-font-family, monospace);
            font-size: 0.85em;
            color: var(--vscode-descriptionForeground, rgba(200,200,200,0.7));
        }

        #messages {
            margin-top: 8px;
        }

        .msg {
            padding: 6px 8px;
            margin-bottom: 4px;
            border-radius: 3px;
            font-size: 0.9em;
        }

        .msg-warning {
            background: var(--vscode-inputValidation-warningBackground, rgba(204,167,0,0.15));
            border: 1px solid var(--vscode-editorWarning-foreground, #cca700);
        }

        .msg-error {
            background: var(--vscode-inputValidation-errorBackground, rgba(244,71,71,0.15));
            border: 1px solid var(--vscode-errorForeground, #f44747);
        }

        #log-area {
            margin-top: 8px;
        }

        #log-area summary {
            cursor: pointer;
            user-select: none;
            font-weight: 600;
            margin-bottom: 4px;
        }

        #log-output {
            background: var(--vscode-terminal-background, var(--vscode-editor-background));
            color: var(--vscode-terminal-foreground, var(--vscode-foreground));
            border: 1px solid var(--vscode-widget-border, rgba(128,128,128,0.2));
            border-radius: 3px;
            padding: 6px;
            font-family: var(--vscode-editor-font-family, monospace);
            font-size: 0.85em;
            max-height: 300px;
            overflow-y: auto;
            white-space: pre-wrap;
            word-break: break-all;
        }
    </style>
</head>
<body>
    <div class="toolbar">
        <button id="refresh-btn" title="Refresh compose file list">Refresh</button>
    </div>
    <div id="file-list-container">
        <div class="placeholder" id="placeholder">Loading deployments\u2026</div>
        <ul class="file-list" id="file-list" style="display:none;"></ul>
    </div>
    <div id="messages"></div>
    <details id="log-area" open>
        <summary>Logs <button id="clean-log-btn" title="Clear logs" style="margin-left:8px;background:var(--vscode-button-secondaryBackground);color:var(--vscode-button-secondaryForeground);border:none;padding:2px 8px;cursor:pointer;border-radius:2px;font-size:var(--vscode-font-size);">Clean</button></summary>
        <pre id="log-output"></pre>
    </details>
    <script>
    (function() {
        const vscode = acquireVsCodeApi();
        const fileListEl = document.getElementById('file-list');
        const placeholderEl = document.getElementById('placeholder');
        const messagesEl = document.getElementById('messages');
        const logOutput = document.getElementById('log-output');
        const refreshBtn = document.getElementById('refresh-btn');
        const cleanLogBtn = document.getElementById('clean-log-btn');

        let currentFiles = [];
        let fileStatuses = {};
        let runtimePorts = {};

        function escapeHtml(text) {
            const d = document.createElement('div');
            d.textContent = text;
            return d.innerHTML;
        }

        function renderFiles(files) {
            currentFiles = files || [];
            if (currentFiles.length === 0) {
                placeholderEl.textContent = 'No docker-compose.yml found in workspace root.';
                placeholderEl.style.display = '';
                fileListEl.style.display = 'none';
                return;
            }
            placeholderEl.style.display = 'none';
            fileListEl.style.display = '';
            fileListEl.innerHTML = '';

            currentFiles.forEach(function(f) {
                var status = fileStatuses[f.filePath] || 'idle';
                var li = document.createElement('li');
                li.className = 'file-item';
                li.setAttribute('data-filepath', f.filePath);
                li.style.flexWrap = 'wrap';

                var nameSpan = document.createElement('span');
                nameSpan.className = 'file-name';
                nameSpan.textContent = f.fileName;
                nameSpan.title = f.relativePath;

                var busy = (status === 'deploying' || status === 'stopping');
                if (busy) { li.className += ' busy'; }

                var badge = document.createElement('span');
                badge.className = 'status-badge status-' + status + (busy ? ' busy' : '');
                if (busy) {
                    var dot = document.createElement('span');
                    dot.className = 'dot';
                    badge.appendChild(dot);
                    badge.appendChild(document.createTextNode(status + '…'));
                    badge.title = status === 'deploying'
                        ? 'Deployment in progress (see Logs)'
                        : 'Stopping in progress (see Logs)';
                } else {
                    badge.textContent = status;
                }

                var actions = document.createElement('span');
                actions.className = 'file-actions';

                var deployBtn = document.createElement('button');
                deployBtn.textContent = 'Deploy';
                // Already running (or busy): deploying again is not allowed — Stop first
                deployBtn.disabled = busy || status === 'running';
                deployBtn.title = status === 'running'
                    ? 'The application is already running. Stop it before deploying again.'
                    : '';
                deployBtn.addEventListener('click', function() {
                    vscode.postMessage({ type: 'deploy', file: f.filePath });
                    setStatus(f.filePath, 'deploying');
                });

                var stopBtn = document.createElement('button');
                stopBtn.textContent = 'Stop';
                stopBtn.disabled = !(status === 'running' || status === 'deploying');
                stopBtn.addEventListener('click', function() {
                    vscode.postMessage({ type: 'stop', file: f.filePath });
                    setStatus(f.filePath, 'stopping');
                });

                actions.appendChild(deployBtn);
                actions.appendChild(stopBtn);

                li.appendChild(nameSpan);
                li.appendChild(badge);
                li.appendChild(actions);

                // Render services and ports
                if (f.services && f.services.length > 0) {
                    var svcList = document.createElement('ul');
                    svcList.className = 'services-list';
                    f.services.forEach(function(svc) {
                        var svcItem = document.createElement('li');
                        svcItem.className = 'service-item';

                        var svcName = document.createElement('span');
                        svcName.className = 'service-name';
                        svcName.textContent = svc.name;
                        svcItem.appendChild(svcName);

                        if (svc.ports && svc.ports.length > 0) {
                            var svcPorts = document.createElement('span');
                            svcPorts.className = 'service-ports';
                            svcPorts.textContent = svc.ports.join(', ');
                            svcItem.appendChild(svcPorts);
                        } else {
                            var noPorts = document.createElement('span');
                            noPorts.className = 'service-ports';
                            noPorts.textContent = '(no ports)';
                            svcItem.appendChild(noPorts);
                        }

                        svcList.appendChild(svcItem);
                    });
                    li.appendChild(svcList);
                }

                // Ports actually listening after a deployment
                var live = runtimePorts[f.filePath];
                if (live && (status === 'running')) {
                    var portsDiv = document.createElement('div');
                    portsDiv.className = 'live-ports';
                    portsDiv.style.width = '100%';
                    portsDiv.style.marginTop = '4px';
                    var title = document.createElement('div');
                    title.textContent = live.length ? 'Listening ports:' : 'No port published on the host.';
                    portsDiv.appendChild(title);
                    live.forEach(function(p) {
                        var row = document.createElement('div');
                        row.style.paddingLeft = '12px';
                        row.appendChild(document.createTextNode(p.service + ' → '));
                        var a = document.createElement('a');
                        a.href = p.url;
                        a.textContent = p.url;
                        row.appendChild(a);
                        row.appendChild(document.createTextNode(' (container ' + p.targetPort + '/' + p.protocol + ')'));
                        portsDiv.appendChild(row);
                    });
                    li.appendChild(portsDiv);
                }

                fileListEl.appendChild(li);
            });
        }

        function setStatus(filePath, status) {
            fileStatuses[filePath] = status;
            renderFiles(currentFiles);
        }

        function appendLog(text) {
            logOutput.textContent += text;
            logOutput.scrollTop = logOutput.scrollHeight;
        }

        function showMessage(text, type) {
            var div = document.createElement('div');
            div.className = 'msg msg-' + type;
            div.textContent = text;
            messagesEl.appendChild(div);
            // Auto-remove after 10 seconds
            setTimeout(function() {
                if (div.parentNode) { div.parentNode.removeChild(div); }
            }, 10000);
        }

        refreshBtn.addEventListener('click', function() {
            vscode.postMessage({ type: 'refresh' });
        });

        cleanLogBtn.addEventListener('click', function(e) {
            e.stopPropagation(); // prevent toggling the <details> element
            logOutput.textContent = '';
        });

        window.addEventListener('message', function(event) {
            var msg = event.data;
            if (!msg) { return; }

            switch (msg.type) {
                case 'composeFiles':
                    renderFiles(msg.files);
                    break;
                case 'log':
                    appendLog(msg.data || '');
                    break;
                case 'deployResult':
                    if (msg.file) {
                        setStatus(msg.file, msg.success ? 'running' : 'error');
                    } else {
                        // Older message without file: first file being deployed
                        for (var fp in fileStatuses) {
                            if (fileStatuses[fp] === 'deploying') {
                                setStatus(fp, msg.success ? 'running' : 'error');
                                break;
                            }
                        }
                    }
                    break;
                case 'stopResult':
                    if (msg.file) {
                        setStatus(msg.file, msg.success ? 'idle' : 'error');
                    } else {
                        for (var sp in fileStatuses) {
                            if (fileStatuses[sp] === 'stopping') {
                                setStatus(sp, msg.success ? 'idle' : 'error');
                                break;
                            }
                        }
                    }
                    break;
                case 'status':
                    // Real state read from Docker (docker compose ps)
                    if (msg.file && msg.status) {
                        runtimePorts[msg.file] = msg.ports || [];
                        setStatus(msg.file, msg.status);
                    }
                    break;
                case 'ports':
                    runtimePorts[msg.file] = msg.ports || [];
                    renderFiles(currentFiles);
                    break;
                case 'warning':
                    showMessage(msg.message || 'Warning', 'warning');
                    break;
                case 'error':
                    showMessage(msg.message || 'An error occurred.', 'error');
                    break;
            }
        });

        // Signal ready
        vscode.postMessage({ type: 'ready' });
    })();
    </script>
</body>
</html>`;
    }
}

import * as assert from 'assert';
import { countRunningContainers, formatPortsLog, parseComposePsPorts, resolveComposeVars } from './dockerPorts';

const app = {
  Name: 'opcp-openstack-simulator-app-0-5000',
  Service: 'app',
  Publishers: [
    { URL: '0.0.0.0', TargetPort: 5000, PublishedPort: 5000, Protocol: 'tcp' },
    { URL: '::', TargetPort: 5000, PublishedPort: 5000, Protocol: 'tcp' },
  ],
};
const nginx = {
  Name: 'opcp-openstack-simulator-nginx-0-5001',
  Service: 'nginx',
  Publishers: [
    { URL: '0.0.0.0', TargetPort: 443, PublishedPort: 5001, Protocol: 'tcp' },
    { URL: '', TargetPort: 80, PublishedPort: 0, Protocol: 'tcp' },
  ],
};

describe('compose published ports', () => {
  it('parses NDJSON output (one object per line), dedupes IPv4/IPv6, skips unpublished ports', () => {
    const ports = parseComposePsPorts(`${JSON.stringify(nginx)}\n${JSON.stringify(app)}\n`);
    assert.deepStrictEqual(ports.map(p => [p.service, p.publishedPort, p.targetPort, p.url]), [
      ['app', 5000, 5000, 'http://localhost:5000'],
      ['nginx', 5001, 443, 'https://localhost:5001'],
    ]);
  });

  it('parses the JSON array output of older compose versions', () => {
    assert.strictEqual(parseComposePsPorts(JSON.stringify([app, nginx])).length, 2);
  });

  it('handles empty or non-JSON output', () => {
    assert.deepStrictEqual(parseComposePsPorts(''), []);
    assert.deepStrictEqual(parseComposePsPorts('WARN[0000] something'), []);
    assert.deepStrictEqual(parseComposePsPorts(JSON.stringify({ Name: 'x', Service: 'x', Publishers: null })), []);
  });

  it('counts running containers (NDJSON and array output)', () => {
    const running = { ...app, State: 'running' };
    const runningNginx = { ...nginx, State: 'running' };
    const exited = { Name: 'job', Service: 'job', State: 'exited', Publishers: null };
    assert.strictEqual(countRunningContainers(`${JSON.stringify(running)}\n${JSON.stringify(runningNginx)}\n`), 2);
    assert.strictEqual(countRunningContainers(JSON.stringify([running, exited])), 1);
    assert.strictEqual(countRunningContainers(JSON.stringify([exited])), 0);
    assert.strictEqual(countRunningContainers(''), 0);
    assert.strictEqual(countRunningContainers('WARN[0000] something'), 0);
  });

  it('formats a log block', () => {
    const log = formatPortsLog(parseComposePsPorts(JSON.stringify([app])));
    assert.match(log, /^Ports listening:\n  app  http:\/\/localhost:5000  \(host 5000 -> container 5000\/tcp\)\n$/);
    assert.match(formatPortsLog([]), /no port is published/);
  });

  it('resolves compose variables with defaults', () => {
    assert.strictEqual(resolveComposeVars('${HTTP_PORT:-5000}:5000'), '5000:5000');
    assert.strictEqual(resolveComposeVars('${HTTP_PORT:-5000}:5000', { HTTP_PORT: '8080' }), '8080:5000');
    assert.strictEqual(resolveComposeVars('${P-81}:80'), '81:80');
    assert.strictEqual(resolveComposeVars('8080:80'), '8080:80');
  });
});

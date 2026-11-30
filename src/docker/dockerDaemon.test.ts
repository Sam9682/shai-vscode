import * as assert from 'assert';
import { classifyDockerInfo, isDaemonUnavailableOutput } from './dockerDaemon';

describe('docker daemon diagnosis', () => {
  const wslNoSocket =
    "unable to get image 'nginx:alpine': failed to connect to the docker API at unix:///var/run/docker.sock; " +
    'check if the path is correct and if the daemon is running: dial unix /var/run/docker.sock: connect: no such file or directory';

  it('detects a stopped daemon from compose output', () => {
    assert.ok(isDaemonUnavailableOutput(wslNoSocket));
    assert.ok(isDaemonUnavailableOutput('Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?'));
    assert.ok(isDaemonUnavailableOutput('error during connect: Get "http://%2F%2F.%2Fpipe%2FdockerDesktopLinuxEngine/v1.47/info"'));
  });

  it('does not flag unrelated errors', () => {
    assert.ok(!isDaemonUnavailableOutput('yaml: line 3: mapping values are not allowed in this context'));
  });

  it('classifies docker info results', () => {
    assert.strictEqual(classifyDockerInfo(0, '27.3.1\n'), 'running');
    assert.strictEqual(classifyDockerInfo(1, wslNoSocket), 'not-running');
    assert.strictEqual(classifyDockerInfo(127, 'bash: line 1: docker: command not found'), 'not-installed');
    assert.strictEqual(
      classifyDockerInfo(1, "The command 'docker' could not be found in this WSL 2 distro."),
      'not-installed',
    );
    assert.strictEqual(classifyDockerInfo(1, 'something else'), 'unknown');
    // `docker info --format` exits 0 even when the daemon is unreachable
    assert.strictEqual(
      classifyDockerInfo(0, '\nCannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?\n'),
      'not-running',
    );
    assert.strictEqual(classifyDockerInfo(0, '\n'), 'unknown');
  });
});

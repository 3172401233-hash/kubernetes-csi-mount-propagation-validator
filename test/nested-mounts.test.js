import test from 'node:test';
import assert from 'node:assert/strict';
import { validate } from '../src/validator.js';

const HOST_PATH = '/var/lib/kubelet/pods/uid/volumes/kubernetes.io~csi/vol-n/mount';

function nestedSpec(events) {
  return {
    volumes: [{ id: 'vol-n', hostPath: HOST_PATH, propagation: 'Bidirectional' }],
    pods: [
      { name: 'pod-a', volume: 'vol-n', mountPoint: '/data' },
      { name: 'pod-b', volume: 'vol-n', mountPoint: '/data' },
    ],
    events,
  };
}

test('nested sub-mounts propagate level by level to host and later pods', () => {
  const report = validate(nestedSpec([
    { type: 'podStart', pod: 'pod-a' },
    { type: 'subMount', target: 'pod-a', path: '/data/a', source: 'd1' },
    { type: 'subMount', target: 'pod-a', path: '/data/a/b', source: 'd2' },
    { type: 'subMount', target: 'pod-a', path: '/data/a/b/c', source: 'd3' },
    { type: 'podStart', pod: 'pod-b' },
  ]));

  const hostPaths = report.visibleMounts.host.map((m) => m.path);
  const podBPaths = report.visibleMounts['pod:pod-b'].map((m) => m.path);
  for (const suffix of ['a', 'a/b', 'a/b/c']) {
    assert.ok(hostPaths.includes(`${HOST_PATH}/${suffix}`), `host missing ${suffix}`);
    assert.ok(podBPaths.includes(`/data/${suffix}`), `pod-b missing ${suffix}`);
  }
  assert.equal(report.errorMounts.length, 0);
});

test('nested residuals produce child-first recovery order, pods before host', () => {
  const report = validate(nestedSpec([
    { type: 'podStart', pod: 'pod-a' },
    { type: 'subMount', target: 'pod-a', path: '/data/a', source: 'd1' },
    { type: 'subMount', target: 'pod-a', path: '/data/a/b', source: 'd2' },
    { type: 'unmount', target: 'host', path: `${HOST_PATH}/a`, fails: true },
    { type: 'volumeTeardown', volume: 'vol-n' },
  ]));

  assert.ok(report.leakedPaths.length > 0);
  const steps = report.recoveryOrder;
  const umountSteps = steps.filter((s) => s.action !== 'verify-remount');
  // deeper paths come before their parents
  const idxOf = (ns, p) => umountSteps.findIndex((s) => s.namespace === ns && s.path === p);
  assert.ok(idxOf('host', `${HOST_PATH}/a/b`) < idxOf('host', `${HOST_PATH}/a`));
  // pod namespace residuals are cleaned before host residuals
  const lastPod = Math.max(...umountSteps.map((s, i) => (s.namespace === 'host' ? -1 : i)));
  const firstHost = umountSteps.findIndex((s) => s.namespace === 'host');
  assert.ok(lastPod < firstHost);
  // final step verifies the volume can be remounted
  assert.equal(steps.at(-1).action, 'verify-remount');
});

test('cleanup conditions list every remaining mount under the volume', () => {
  const report = validate(nestedSpec([
    { type: 'podStart', pod: 'pod-a' },
    { type: 'subMount', target: 'pod-a', path: '/data/a', source: 'd1' },
    { type: 'volumeTeardown', volume: 'vol-n' },
  ]));

  const cond = report.cleanupConditions.find((c) => c.volume === 'vol-n');
  assert.equal(cond.clean, false);
  const remaining = cond.remainingMounts.map((m) => `${m.namespace}:${m.path}`);
  assert.ok(remaining.includes(`host:${HOST_PATH}/a`));
  assert.ok(remaining.includes('pod:pod-a:/data/a'));
});

test('clean teardown reports no leaks and empty recovery order', () => {
  const report = validate(nestedSpec([
    { type: 'podStart', pod: 'pod-a' },
    { type: 'subMount', target: 'pod-a', path: '/data/a', source: 'd1' },
    { type: 'unmount', target: 'host', path: `${HOST_PATH}/a` },
    { type: 'podStop', pod: 'pod-a' },
    { type: 'volumeTeardown', volume: 'vol-n' },
  ]));

  assert.equal(report.leakedPaths.length, 0);
  assert.equal(report.recoveryOrder.length, 0);
  assert.equal(report.cleanupConditions[0].clean, true);
});

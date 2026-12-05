import test from 'node:test';
import assert from 'node:assert/strict';
import { validate } from '../src/validator.js';

const HOST_PATH = '/var/lib/kubelet/pods/uid/volumes/kubernetes.io~csi/vol-u/mount';

function spec(propagation, events) {
  return {
    volumes: [{ id: 'vol-u', hostPath: HOST_PATH, propagation }],
    pods: [{ name: 'pod-a', volume: 'vol-u', mountPoint: '/mnt/data' }],
    events,
  };
}

test('failed unmount leaves a residual bind mount reported as leaked path', () => {
  const report = validate(spec('Bidirectional', [
    { type: 'podStart', pod: 'pod-a' },
    { type: 'subMount', target: 'pod-a', path: '/mnt/data/cache', source: 'tmpfs' },
    { type: 'unmount', target: 'host', path: `${HOST_PATH}/cache`, fails: true },
  ]));

  const err = report.errorMounts.find((e) => e.type === 'unmount-failed');
  assert.ok(err);
  assert.equal(err.path, `${HOST_PATH}/cache`);
  const leak = report.leakedPaths.find((l) => l.path === `${HOST_PATH}/cache`);
  assert.ok(leak);
  assert.equal(leak.blocksRemountOf, HOST_PATH);
  // the residual is still visible in the mount table
  assert.ok(report.visibleMounts.host.some((m) => m.path === `${HOST_PATH}/cache`));
});

test('residual sub-mount blocks volume teardown and recovery retries umount first', () => {
  const report = validate(spec('Bidirectional', [
    { type: 'podStart', pod: 'pod-a' },
    { type: 'subMount', target: 'pod-a', path: '/mnt/data/cache', source: 'tmpfs' },
    { type: 'unmount', target: 'host', path: `${HOST_PATH}/cache`, fails: true },
    { type: 'volumeTeardown', volume: 'vol-u' },
  ]));

  const retry = report.recoveryOrder.find((s) => s.path === `${HOST_PATH}/cache`);
  assert.equal(retry.action, 'retry-umount');
  // pod namespace residuals are cleaned before the host residual
  const podStep = report.recoveryOrder.find((s) => s.namespace === 'pod:pod-a');
  assert.ok(podStep.order < retry.order);
  assert.equal(report.recoveryOrder.at(-1).action, 'verify-remount');
  const cond = report.cleanupConditions.find((c) => c.volume === 'vol-u');
  assert.equal(cond.clean, false);
});

test('container restart loses pod-local sub-mounts that never reached the host', () => {
  const report = validate(spec('HostToContainer', [
    { type: 'podStart', pod: 'pod-a' },
    { type: 'subMount', target: 'pod-a', path: '/mnt/data/scratch', source: 'tmpfs' },
    { type: 'containerRestart', pod: 'pod-a' },
  ]));

  const lost = report.errorMounts.find((e) => e.type === 'lost-on-restart');
  assert.ok(lost);
  assert.equal(lost.path, '/mnt/data/scratch');
  // after restart the fresh pod namespace no longer contains the sub-mount
  assert.ok(!report.visibleMounts['pod:pod-a'].some((m) => m.path === '/mnt/data/scratch'));
});

test('container restart keeps bidirectional sub-mounts via the host', () => {
  const report = validate(spec('Bidirectional', [
    { type: 'podStart', pod: 'pod-a' },
    { type: 'subMount', target: 'pod-a', path: '/mnt/data/durable', source: '/dev/sdb1' },
    { type: 'containerRestart', pod: 'pod-a' },
  ]));

  assert.ok(!report.errorMounts.some((e) => e.type === 'lost-on-restart'));
  assert.ok(report.visibleMounts['pod:pod-a'].some((m) => m.path === '/mnt/data/durable'));
});

test('node reboot resets every mount namespace', () => {
  const report = validate(spec('Bidirectional', [
    { type: 'podStart', pod: 'pod-a' },
    { type: 'subMount', target: 'pod-a', path: '/mnt/data/x', source: 'tmpfs' },
    { type: 'nodeEvent', kind: 'node-reboot' },
  ]));

  assert.deepEqual(report.visibleMounts, { host: [] });
});

test('kubelet restart leaves the mount table unchanged', () => {
  const report = validate(spec('Bidirectional', [
    { type: 'podStart', pod: 'pod-a' },
    { type: 'subMount', target: 'pod-a', path: '/mnt/data/x', source: 'tmpfs' },
    { type: 'nodeEvent', kind: 'kubelet-restart' },
  ]));

  assert.ok(report.visibleMounts.host.some((m) => m.path === `${HOST_PATH}/x`));
  assert.ok(report.visibleMounts['pod:pod-a'].some((m) => m.path === '/mnt/data/x'));
});

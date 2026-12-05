import test from 'node:test';
import assert from 'node:assert/strict';
import { validate } from '../src/validator.js';

const HOST_PATH = '/var/lib/kubelet/pods/uid/volumes/kubernetes.io~csi/vol-1/mount';

function spec(propagation, events) {
  return {
    volumes: [{ id: 'vol-1', hostPath: HOST_PATH, propagation }],
    pods: [
      { name: 'pod-a', volume: 'vol-1', mountPoint: '/mnt/data' },
      { name: 'pod-b', volume: 'vol-1', mountPoint: '/mnt/data' },
    ],
    events,
  };
}

test('bidirectional: sub-mount in pod propagates to host and to a pod started later', () => {
  const report = validate(spec('Bidirectional', [
    { type: 'podStart', pod: 'pod-a' },
    { type: 'subMount', target: 'pod-a', path: '/mnt/data/wal', source: '/dev/sdb1' },
    { type: 'podStart', pod: 'pod-b' },
  ]));

  const hostPaths = report.visibleMounts.host.map((m) => m.path);
  const podBPaths = report.visibleMounts['pod:pod-b'].map((m) => m.path);
  assert.ok(hostPaths.includes(`${HOST_PATH}/wal`));
  assert.ok(podBPaths.includes('/mnt/data/wal'));
  assert.equal(report.errorMounts.filter((e) => e.type === 'propagation-missing').length, 0);
});

test('bidirectional: host sub-mount propagates into attached pods', () => {
  const report = validate(spec('Bidirectional', [
    { type: 'podStart', pod: 'pod-a' },
    { type: 'subMount', target: 'host', path: `${HOST_PATH}/snap`, source: '/dev/sdc1' },
  ]));

  const podAPaths = report.visibleMounts['pod:pod-a'].map((m) => m.path);
  assert.ok(podAPaths.includes('/mnt/data/snap'));
});

test('host-to-container: pod sub-mount stays local and is flagged as direction violation', () => {
  const report = validate(spec('HostToContainer', [
    { type: 'podStart', pod: 'pod-a' },
    { type: 'subMount', target: 'pod-a', path: '/mnt/data/local', source: 'tmpfs' },
  ]));

  const hostPaths = report.visibleMounts.host.map((m) => m.path);
  assert.ok(!hostPaths.includes(`${HOST_PATH}/local`));
  const direction = report.errorMounts.find((e) => e.type === 'propagation-direction');
  assert.ok(direction);
  assert.equal(direction.namespace, 'pod:pod-a');
});

test('host-to-container: host sub-mount still propagates down to pods', () => {
  const report = validate(spec('HostToContainer', [
    { type: 'podStart', pod: 'pod-a' },
    { type: 'subMount', target: 'host', path: `${HOST_PATH}/from-host`, source: '/dev/sdd1' },
  ]));

  const podAPaths = report.visibleMounts['pod:pod-a'].map((m) => m.path);
  assert.ok(podAPaths.includes('/mnt/data/from-host'));
});

test('none: no propagation in either direction', () => {
  const report = validate(spec('None', [
    { type: 'podStart', pod: 'pod-a' },
    { type: 'subMount', target: 'host', path: `${HOST_PATH}/h`, source: 'x' },
    { type: 'subMount', target: 'pod-a', path: '/mnt/data/p', source: 'y' },
  ]));

  const hostPaths = report.visibleMounts.host.map((m) => m.path);
  const podAPaths = report.visibleMounts['pod:pod-a'].map((m) => m.path);
  assert.ok(!podAPaths.includes('/mnt/data/h'));
  assert.ok(!hostPaths.includes(`${HOST_PATH}/p`));
});

test('unmount of a shared sub-mount propagates to peers', () => {
  const report = validate(spec('Bidirectional', [
    { type: 'podStart', pod: 'pod-a' },
    { type: 'subMount', target: 'pod-a', path: '/mnt/data/tmp', source: 'tmpfs' },
    { type: 'unmount', target: 'host', path: `${HOST_PATH}/tmp` },
  ]));

  const podAPaths = report.visibleMounts['pod:pod-a'].map((m) => m.path);
  const hostPaths = report.visibleMounts.host.map((m) => m.path);
  assert.ok(!podAPaths.includes('/mnt/data/tmp'));
  assert.ok(!hostPaths.includes(`${HOST_PATH}/tmp`));
});

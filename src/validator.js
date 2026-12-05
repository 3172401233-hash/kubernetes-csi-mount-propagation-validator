import { simulate, HOST_NS, podNs, hostToPodPath } from './simulator.js';
import { isPathPrefix } from './mount-table.js';

function visibleMounts(state) {
  const result = {};
  for (const [ns, mounts] of state.table.namespaces) {
    result[ns] = [...mounts.values()]
      .map((m) => ({
        path: m.path,
        source: m.source,
        propagation: m.propagation,
        peerGroup: m.peerGroup,
        masterGroup: m.masterGroup,
      }))
      .sort((a, b) => a.path.localeCompare(b.path));
  }
  return result;
}

function collectErrorMounts(state) {
  const errors = [];

  for (const exp of state.expectations) {
    const volume = state.volumes.get(exp.volume);
    const namespaces = [HOST_NS];
    for (const pod of state.pods.values()) {
      if (pod.volume === exp.volume && pod.attached) namespaces.push(podNs(pod.name));
    }
    for (const ns of namespaces) {
      const path = ns === HOST_NS
        ? exp.hostPath
        : hostToPodPath(volume, state.pods.get(ns.slice(4)), exp.hostPath);
      if (!state.table.get(ns, path)) {
        errors.push({
          type: 'propagation-missing',
          namespace: ns,
          path,
          volume: exp.volume,
          detail: `expected Bidirectional sub-mount from ${exp.origin} to be visible here`,
        });
      }
    }
  }

  for (const dv of state.directionViolations) {
    errors.push({
      type: 'propagation-direction',
      namespace: dv.namespace,
      path: dv.path,
      volume: dv.volume,
      detail: dv.detail,
    });
  }

  for (const lm of state.lostMounts) {
    errors.push({
      type: 'lost-on-restart',
      namespace: lm.namespace,
      path: lm.path,
      detail: lm.detail,
    });
  }

  for (const f of state.failedMounts) {
    errors.push({ type: 'mount-failed', namespace: f.namespace, path: f.path, detail: f.reason });
  }

  for (const f of state.failedUnmounts) {
    errors.push({
      type: 'unmount-failed',
      namespace: f.namespace,
      path: f.path,
      detail: `umount failed (${f.reason}); residual bind mount remains`,
    });
  }

  return errors;
}

function collectLeakedPaths(state) {
  const leaks = new Map(); // `${ns}${path}` -> leak
  const add = (ns, path, volumeId, blocks, reason) => {
    const key = `${ns}${path}`;
    if (!leaks.has(key)) leaks.set(key, { namespace: ns, path, volume: volumeId, blocksRemountOf: blocks, reason });
  };

  for (const f of state.failedUnmounts) {
    let volume = [...state.volumes.values()].find((v) => isPathPrefix(v.hostPath, f.path));
    if (!volume) {
      const pod = [...state.pods.values()].find(
        (p) => podNs(p.name) === f.namespace && isPathPrefix(p.mountPoint, f.path),
      );
      volume = pod ? state.volumes.get(pod.volume) : null;
    }
    add(f.namespace, f.path, volume?.id ?? null, volume?.hostPath ?? null,
      'unmount failed; residual bind mount still holds the path');
  }

  for (const volume of state.volumes.values()) {
    if (!state.tornDownVolumes.has(volume.id)) continue;
    for (const [ns, mounts] of state.table.namespaces) {
      for (const mount of mounts.values()) {
        const underHost = ns === HOST_NS && isPathPrefix(volume.hostPath, mount.path);
        const pod = [...state.pods.values()].find((p) => podNs(p.name) === ns && p.volume === volume.id);
        const underPod = pod && isPathPrefix(pod.mountPoint, mount.path);
        if (underHost || underPod) {
          add(ns, mount.path, volume.id, volume.hostPath,
            'mount remains after volume teardown; blocks cleanup and remount');
        }
      }
    }
  }

  return [...leaks.values()];
}

function cleanupConditions(state, leakedPaths) {
  const conditions = [];
  for (const volume of state.volumes.values()) {
    const remaining = [];
    for (const [ns, mounts] of state.table.namespaces) {
      for (const mount of mounts.values()) {
        const underHost = ns === HOST_NS && isPathPrefix(volume.hostPath, mount.path);
        const pod = [...state.pods.values()].find((p) => podNs(p.name) === ns && p.volume === volume.id);
        if (underHost || (pod && isPathPrefix(pod.mountPoint, mount.path))) {
          remaining.push({ namespace: ns, path: mount.path });
        }
      }
    }
    remaining.sort((a, b) => a.path.localeCompare(b.path));
    conditions.push({
      volume: volume.id,
      hostPath: volume.hostPath,
      clean: remaining.length === 0,
      remainingMounts: remaining,
      conditions: [
        'no sub-mounts below the volume path in any mount namespace',
        'no residual bind mounts from failed unmount operations',
        'host path refcount is zero before unmount/remount',
      ],
      blockedBy: leakedPaths.filter((l) => l.volume === volume.id),
    });
  }
  return conditions;
}

function recoveryOrder(state, leakedPaths) {
  const steps = [];
  const unique = [...leakedPaths.values()];
  unique.sort((a, b) => {
    // pod namespaces first, host last; deeper paths before their parents
    if ((a.namespace === HOST_NS) !== (b.namespace === HOST_NS)) return a.namespace === HOST_NS ? 1 : -1;
    const depth = (p) => p.split('/').length;
    if (depth(a.path) !== depth(b.path)) return depth(b.path) - depth(a.path);
    return a.path.localeCompare(b.path);
  });

  const failed = new Set(state.failedUnmounts.map((f) => `${f.namespace}${f.path}`));
  let order = 1;
  for (const leak of unique) {
    steps.push({
      order: order++,
      action: failed.has(`${leak.namespace}${leak.path}`) ? 'retry-umount' : 'umount',
      namespace: leak.namespace,
      path: leak.path,
      reason: leak.reason,
    });
  }

  const affectedVolumes = [...new Set(unique.map((l) => l.volume).filter(Boolean))];
  for (const volumeId of affectedVolumes) {
    const volume = state.volumes.get(volumeId);
    steps.push({
      order: order++,
      action: 'verify-remount',
      volume: volumeId,
      hostPath: volume.hostPath,
      reason: 'all residuals cleared; volume teardown/remount may proceed',
    });
  }
  return steps;
}

export function validate(spec) {
  const state = simulate(spec);
  const leakedPaths = collectLeakedPaths(state);
  return {
    visibleMounts: visibleMounts(state),
    errorMounts: collectErrorMounts(state),
    leakedPaths,
    cleanupConditions: cleanupConditions(state, leakedPaths),
    recoveryOrder: recoveryOrder(state, leakedPaths),
    eventLog: state.log,
  };
}

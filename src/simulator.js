import { MountTable, isPathPrefix, resetPeerGroupIds } from './mount-table.js';

export const HOST_NS = 'host';

export function podNs(podName) {
  return `pod:${podName}`;
}

function podToHostPath(volume, pod, path) {
  return volume.hostPath + path.slice(pod.mountPoint.length);
}

function hostToPodPath(volume, pod, path) {
  return pod.mountPoint + path.slice(volume.hostPath.length);
}

function attachVolume(state, pod) {
  const volume = state.volumes.get(pod.volume);
  const ns = podNs(pod.name);
  state.table.addNamespace(ns);

  let hostMount = state.table.get(HOST_NS, volume.hostPath);
  if (!hostMount) {
    const hostPropagation = volume.propagation === 'None' ? 'private' : 'shared';
    hostMount = state.table.mount(HOST_NS, volume.hostPath, volume.id, {
      propagation: hostPropagation,
      propagate: false,
    });
    if (hostPropagation === 'shared') volume.hostPeerGroup = hostMount.peerGroup;
  }

  if (volume.propagation === 'Bidirectional') {
    state.table.mount(ns, pod.mountPoint, volume.id, {
      propagation: 'shared',
      peerGroup: volume.hostPeerGroup,
      propagate: false,
    });
  } else if (volume.propagation === 'HostToContainer') {
    state.table.mount(ns, pod.mountPoint, volume.id, {
      propagation: 'slave',
      masterGroup: volume.hostPeerGroup,
      propagate: false,
    });
  } else {
    state.table.mount(ns, pod.mountPoint, volume.id, {
      propagation: 'private',
      propagate: false,
    });
  }

  // A fresh bind of a shared/slave parent clones the existing subtree,
  // so sub-mounts already present on the host appear in the new pod.
  const descendants = state.table
    .mountsIn(HOST_NS)
    .filter((m) => m.path !== volume.hostPath && isPathPrefix(volume.hostPath, m.path))
    .sort((a, b) => a.path.length - b.path.length);
  for (const sub of descendants) {
    const target = hostToPodPath(volume, pod, sub.path);
    if (state.table.get(ns, target)) continue;
    if (volume.propagation === 'Bidirectional') {
      state.table.mount(ns, target, sub.source, {
        propagation: sub.propagation === 'shared' ? 'shared' : 'private',
        peerGroup: sub.propagation === 'shared' ? sub.peerGroup : null,
        propagate: false,
      });
    } else if (volume.propagation === 'HostToContainer') {
      state.table.mount(ns, target, sub.source, {
        propagation: 'slave',
        masterGroup: sub.peerGroup ?? sub.masterGroup,
        propagate: false,
      });
    } else {
      state.table.mount(ns, target, sub.source, { propagation: 'private', propagate: false });
    }
  }

  pod.attached = true;
  state.log.push({ event: 'attach', pod: pod.name, volume: volume.id });
}

function detachPod(state, pod, reason) {
  const volume = state.volumes.get(pod.volume);
  const ns = podNs(pod.name);
  // Sub-mounts that never reached the host are lost when the mount
  // namespace is destroyed (container restart / pod teardown).
  for (const mount of state.table.mountsIn(ns)) {
    if (mount.path === pod.mountPoint || !isPathPrefix(pod.mountPoint, mount.path)) continue;
    const hostPath = podToHostPath(volume, pod, mount.path);
    if (!state.table.get(HOST_NS, hostPath)) {
      state.lostMounts.push({
        namespace: ns,
        pod: pod.name,
        path: mount.path,
        reason,
        detail: 'sub-mount never propagated to host and is destroyed with the pod mount namespace',
      });
    }
  }
  state.table.removeNamespace(ns);
  pod.attached = false;
  state.log.push({ event: 'detach', pod: pod.name, reason });
}

function applyEvent(state, event) {
  switch (event.type) {
    case 'podStart': {
      attachVolume(state, state.pods.get(event.pod));
      break;
    }
    case 'podStop': {
      detachPod(state, state.pods.get(event.pod), 'pod-stop');
      break;
    }
    case 'containerRestart': {
      const pod = state.pods.get(event.pod);
      detachPod(state, pod, 'container-restart');
      attachVolume(state, pod);
      break;
    }
    case 'subMount': {
      const isHost = event.target === 'host';
      const ns = isHost ? HOST_NS : podNs(event.target);
      const pod = isHost ? null : state.pods.get(event.target);
      const volume = state.volumes.get(event.volume ?? pod?.volume);
      try {
        state.table.mount(ns, event.path, event.source ?? 'submount');
        state.log.push({ event: 'subMount', namespace: ns, path: event.path });
      } catch (err) {
        state.log.push({ event: 'subMount', namespace: ns, path: event.path, error: err.message });
        state.failedMounts.push({ namespace: ns, path: event.path, reason: err.message });
        break;
      }
      if (volume) {
        const hostPath = isHost ? event.path : podToHostPath(volume, pod, event.path);
        if (volume.propagation === 'Bidirectional') {
          state.expectations.push({
            volume: volume.id,
            hostPath,
            origin: ns,
            note: 'Bidirectional sub-mount must be visible on the host and in every attached pod',
          });
        } else if (!isHost) {
          state.directionViolations.push({
            namespace: ns,
            path: event.path,
            volume: volume.id,
            propagation: volume.propagation,
            direction: 'pod->host',
            detail: `${volume.propagation} only propagates host->pod; this sub-mount stays pod-local`,
          });
        }
      }
      break;
    }
    case 'unmount': {
      const ns = event.target === 'host' ? HOST_NS : podNs(event.target);
      const result = state.table.umount(ns, event.path, { fails: event.fails === true });
      if (!result.ok) {
        state.failedUnmounts.push({ namespace: ns, path: event.path, reason: result.reason });
      }
      state.log.push({ event: 'unmount', namespace: ns, path: event.path, ok: result.ok, reason: result.reason });
      break;
    }
    case 'volumeTeardown': {
      const volume = state.volumes.get(event.volume);
      const blockers = state.table
        .mountsIn(HOST_NS)
        .filter((m) => m.path !== volume.hostPath && isPathPrefix(volume.hostPath, m.path))
        .map((m) => m.path);
      if (blockers.length > 0) {
        state.blockedTeardowns.push({ volume: volume.id, hostPath: volume.hostPath, blockers });
        state.tornDownVolumes.add(volume.id);
        state.log.push({ event: 'volumeTeardown', volume: volume.id, ok: false, blockers });
      } else {
        state.table.umount(HOST_NS, volume.hostPath);
        state.tornDownVolumes.add(volume.id);
        state.log.push({ event: 'volumeTeardown', volume: volume.id, ok: true });
      }
      break;
    }
    case 'nodeEvent': {
      if (event.kind === 'node-reboot') {
        for (const pod of state.pods.values()) pod.attached = false;
        state.table = new MountTable();
        state.table.addNamespace(HOST_NS);
        for (const volume of state.volumes.values()) volume.hostPeerGroup = null;
        state.log.push({ event: 'nodeEvent', kind: event.kind, effect: 'all mount namespaces reset' });
      } else {
        state.log.push({ event: 'nodeEvent', kind: event.kind, effect: 'mount table unchanged' });
      }
      break;
    }
    default:
      state.log.push({ event: event.type, error: 'unknown event type' });
  }
}

export function simulate(spec) {
  resetPeerGroupIds();
  const table = new MountTable();
  table.addNamespace(HOST_NS);

  const state = {
    table,
    volumes: new Map((spec.volumes ?? []).map((v) => [v.id, { ...v, hostPeerGroup: null }])),
    pods: new Map((spec.pods ?? []).map((p) => [p.name, { ...p, attached: false }])),
    expectations: [],
    directionViolations: [],
    failedMounts: [],
    failedUnmounts: [],
    lostMounts: [],
    blockedTeardowns: [],
    tornDownVolumes: new Set(),
    log: [],
  };

  for (const event of spec.events ?? []) applyEvent(state, event);
  return state;
}

export { podToHostPath, hostToPodPath };

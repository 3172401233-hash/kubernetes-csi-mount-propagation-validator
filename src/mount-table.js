let nextPeerGroupId = 1;

export function resetPeerGroupIds() {
  nextPeerGroupId = 1;
}

export function isPathPrefix(parent, child) {
  if (parent === child) return true;
  const base = parent.endsWith('/') ? parent : `${parent}/`;
  return child.startsWith(base);
}

export class Mount {
  constructor({ namespace, path, source, propagation, peerGroup = null, masterGroup = null }) {
    this.namespace = namespace;
    this.path = path;
    this.source = source;
    this.propagation = propagation; // 'shared' | 'slave' | 'private'
    this.peerGroup = peerGroup;
    this.masterGroup = masterGroup;
  }
}

/**
 * In-memory model of Linux mount namespaces with shared/slave/private
 * propagation. It never touches the real host mount table.
 */
export class MountTable {
  constructor() {
    this.namespaces = new Map(); // name -> Map<path, Mount>
  }

  addNamespace(name) {
    if (!this.namespaces.has(name)) this.namespaces.set(name, new Map());
  }

  removeNamespace(name) {
    this.namespaces.delete(name);
  }

  hasNamespace(name) {
    return this.namespaces.has(name);
  }

  get(namespace, path) {
    return this.namespaces.get(namespace)?.get(path) ?? null;
  }

  mountsIn(namespace) {
    return [...(this.namespaces.get(namespace)?.values() ?? [])];
  }

  findParent(namespace, path) {
    let best = null;
    for (const mount of this.mountsIn(namespace)) {
      if (mount.path !== path && isPathPrefix(mount.path, path)) {
        if (!best || mount.path.length > best.path.length) best = mount;
      }
    }
    return best;
  }

  mount(namespace, path, source, options = {}) {
    const table = this.namespaces.get(namespace);
    if (!table) throw new Error(`unknown namespace: ${namespace}`);
    if (table.has(path)) throw new Error(`already mounted: ${namespace}:${path}`);

    const parent = this.findParent(namespace, path);
    let { propagation, peerGroup = null, masterGroup = null } = options;
    const propagate = options.propagate !== false;

    if (!propagation) {
      if (parent?.propagation === 'shared') propagation = 'shared';
      else if (parent?.propagation === 'slave') propagation = 'slave';
      else propagation = 'private';
    }
    if (propagation === 'shared' && !peerGroup) {
      peerGroup = `pg-${nextPeerGroupId}`;
      nextPeerGroupId += 1;
    }
    if (propagation === 'slave' && !masterGroup) {
      if (parent?.propagation === 'shared') masterGroup = parent.peerGroup;
      else masterGroup = parent?.masterGroup ?? null;
    }

    const mount = new Mount({ namespace, path, source, propagation, peerGroup, masterGroup });
    table.set(path, mount);

    if (propagate && parent?.propagation === 'shared') {
      this.#propagateMount(namespace, parent, mount);
    }
    return mount;
  }

  #propagateMount(originNamespace, parent, mount) {
    for (const [ns, mounts] of this.namespaces) {
      if (ns === originNamespace) continue;
      const suffix = mount.path.slice(parent.path.length);
      for (const counterpart of mounts.values()) {
        let options = null;
        if (counterpart.peerGroup && counterpart.peerGroup === parent.peerGroup) {
          // shared peer: the sub-mount replicates with the same identity
          options = {
            propagation: mount.propagation,
            peerGroup: mount.peerGroup,
            masterGroup: mount.masterGroup,
          };
        } else if (counterpart.masterGroup && counterpart.masterGroup === parent.peerGroup) {
          // slave copy: receives the event but stays slave of the new group
          options = {
            propagation: 'slave',
            masterGroup: mount.peerGroup ?? mount.masterGroup,
          };
        }
        if (!options) continue;
        const target = counterpart.path + suffix;
        if (mounts.has(target)) continue;
        this.mount(ns, target, mount.source, { ...options, propagate: false });
      }
    }
  }

  umount(namespace, path, { fails = false } = {}) {
    const table = this.namespaces.get(namespace);
    if (!table) return { ok: false, reason: 'unknown-namespace' };
    const mount = table.get(path);
    if (!mount) return { ok: false, reason: 'not-mounted' };
    if (fails) return { ok: false, reason: 'busy', mount };

    const removed = [mount];
    table.delete(path);
    if (mount.propagation === 'shared' && mount.peerGroup) {
      // unmount of a shared mount propagates to peers and slave copies
      for (const mounts of this.namespaces.values()) {
        for (const counterpart of [...mounts.values()]) {
          if (counterpart.peerGroup === mount.peerGroup || counterpart.masterGroup === mount.peerGroup) {
            mounts.delete(counterpart.path);
            removed.push(counterpart);
          }
        }
      }
    }
    return { ok: true, removed };
  }
}

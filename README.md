# kubernetes-csi-mount-propagation-validator

验证 CSI 挂载传播（mount propagation）、Pod 可见性与卸载清理状态的纯内存模拟器。
针对的典型故障：CSI 卷以 **Bidirectional** 挂载时，容器内创建的子挂载应当传播到
宿主机并出现在新 Pod 中；卸载阶段残留的 bind mount 会阻塞卷的卸载与重新挂载。

## 不访问真实节点

本工具**不访问真实 Kubernetes 节点**：

- 不读取 `/proc/mounts`、`/proc/self/mountinfo` 或任何宿主机文件；
- 不执行 `mount` / `umount` 系统调用，不需要 root 权限；
- 所有挂载命名空间、peer group、传播事件都在内存中建模
  （见 `src/mount-table.js`），输入来自 JSON 文件或 stdin。

## 运行环境

- Node.js >= 24.16.0（使用内置 `node --test` 运行器，无任何第三方依赖）

## 使用

```bash
node bin/csi-mount-validate.js examples/stale-bind-mount.json
cat spec.json | node bin/csi-mount-validate.js -
```

输出为 JSON 报告；存在错误挂载或泄漏路径时进程退出码为 1。

## 输入格式

```json
{
  "volumes": [{ "id": "pvc-1", "hostPath": "/var/lib/kubelet/.../mount", "propagation": "Bidirectional" }],
  "pods": [{ "name": "app-0", "volume": "pvc-1", "mountPoint": "/data" }],
  "events": [
    { "type": "podStart", "pod": "app-0" },
    { "type": "subMount", "target": "app-0", "path": "/data/wal", "source": "/dev/sdb1" },
    { "type": "unmount", "target": "app-0", "path": "/data/wal", "fails": true },
    { "type": "containerRestart", "pod": "app-0" },
    { "type": "podStop", "pod": "app-0" },
    { "type": "volumeTeardown", "volume": "pvc-1" },
    { "type": "nodeEvent", "kind": "node-reboot" }
  ]
}
```

- `propagation`：`Bidirectional`（rshared，双向）、`HostToContainer`（rslave，仅
  host→pod）、`None`（rprivate，不传播）。
- `subMount.target`：Pod 名或 `host`；`unmount.fails: true` 模拟 umount 失败（busy）。
- `nodeEvent.kind`：`node-reboot`（重置所有挂载命名空间）或 `kubelet-restart`
  （挂载表不变）。

## 输出字段

- `visibleMounts`：每个挂载命名空间（`host`、`pod:<name>`）当前可见的挂载及传播属性。
- `errorMounts`：错误挂载，类型包括
  - `propagation-missing`：Bidirectional 子挂载未出现在宿主机或已挂载同卷的 Pod；
  - `propagation-direction`：在 slave/private 卷上从 Pod 侧创建子挂载（pod→host 方向被阻断）；
  - `lost-on-restart`：未传播到宿主机的子挂载随容器重启丢失；
  - `unmount-failed` / `mount-failed`。
- `leakedPaths`：泄漏路径（卸载失败残留、卷 teardown 后仍存在的挂载）及其阻塞的卷路径。
- `cleanupConditions`：每个卷的清理条件与剩余挂载；`clean: true` 表示可安全卸载/重挂。
- `recoveryOrder`：恢复顺序——先 Pod 命名空间后宿主机、先深层子挂载后父挂载，
  失败的卸载生成 `retry-umount` 步骤，最后以 `verify-remount` 收尾。

## 传播模型假设

- shared 父挂载下创建的子挂载加入新 peer group，并复制到该 group 的所有 peer
  及 slave 副本（slave 副本保持 slave 方向）。
- slave 挂载只接收 master 方向的事件；在 slave 下本地创建的子挂载不反向传播。
- 新 Pod 挂载卷时等价于 bind 共享父挂载：宿主机上已存在的子挂载子树被克隆进新命名空间。
- 卸载 shared 挂载会向 peer 与 slave 副本传播卸载事件。

## 测试

```bash
node --test
```

覆盖：bind propagation（双向/单向/不传播）、嵌套挂载逐层传播与清理顺序、
卸载失败残留与恢复顺序、容器重启与节点事件。

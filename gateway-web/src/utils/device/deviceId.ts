/**
 * 设备 ID 派生（唯一事实源）
 *
 * 历史上「设备清单」按设备名派生 ID、「部署向导」按「总线端口 + 设备地址」派生 ID，
 * 同一台设备从两个入口创建会得到不同 ID；点位 ID 由 `${device.id}_${identity}` 派生，
 * 于是点位归属与历史数据跟着错乱。这里收敛为单一实现，两个入口共用。
 *
 * 规则：
 * - 保留中文/字母/数字（`\p{L}\p{N}`）与 `_ -`，空白与其它符号折叠为单个下划线；
 * - 结果为空时回落 `dev`；
 * - 与已存在 ID 冲突时追加 `_2`、`_3`… 直到唯一（后端仍会兜底校验）。
 *
 * S2 修复背景：旧实现 `name.trim().replace(/[^\w-]/g, '_')` 的 `\w` 只含 ASCII 字母数字，
 * 中文名会被整段替换成下划线（「电表1」→「__1」），不同中文名极易撞成同一个 ID；
 * 而删除按 id 全量匹配 → 删一台会连带删掉另一台及其全部点位。
 */
export function deriveDeviceId(name: string, takenIds: Iterable<string> = []): string {
  const cleaned = name
    .trim()
    .replace(/[^\p{L}\p{N}_-]/gu, '_')
    .replace(/_{2,}/g, '_')
    .replace(/^_+|_+$/g, '')
  const base = cleaned || 'dev'
  const taken = new Set(takenIds)
  if (!taken.has(base)) return base
  for (let i = 2; i < 1000; i += 1) {
    const candidate = `${base}_${i}`
    if (!taken.has(candidate)) return candidate
  }
  return `${base}_${Date.now()}`
}

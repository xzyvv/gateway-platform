import { InfoFilled, Setting } from '@element-plus/icons-vue'
import type { MenuGroup } from '../types'

/** 系统菜单组——聚合后仅保留 Hub 入口。
 *
 * 「运行参数」与「固件与证书」已并入对应 Hub 作为页签（原独立菜单入口已下线）：
 *  - 运行参数 → 配置管理 Hub 的「运行参数」页签
 *  - 固件与证书 → 系统设置 Hub 的「固件升级 / 证书签发」页签
 * 「运行日志」原为独立 Hub，已并入系统设置 Hub 的「日志」分组；其菜单入口与
 * 「系统设置」重复指向同一 Hub，已删除，实时日志保留为 Hub 内页签（搜索仍可直达）。
 * 「数据加密」独立页已删除（F-09：base64 冒充加密、轮换为空操作），
 * 其真实可展示的部分改为「系统设置 › 审计与维护」里的「密钥脱敏状态」卡片。
 */
export const systemGroup: MenuGroup = {
  name: '系统',
  icon: InfoFilled,
  items: [
    { title: '系统设置', path: '/system', icon: InfoFilled },
    // 是否可见由 canAccessPath 按真实 capability 判定：config:write 密钥也可进入；
    // requireAdmin 仅表示整页 meta 的历史约束，不能继续把 config:write 密钥挡在门外。
    { title: '配置管理', path: '/system/config', icon: Setting },
  ],
}

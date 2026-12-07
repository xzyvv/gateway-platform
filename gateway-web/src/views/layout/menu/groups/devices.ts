import { Cpu, MagicStick } from '@element-plus/icons-vue'
import type { MenuGroup } from '../types'

/** 设备菜单组 — 设备域全部入口：
 *  - 快速接入：总线 → 设备 → 点位连续读取的直线向导（新用户首站），即设备 Hub 的同名页签
 *  - 设备管理 Hub：设备清单（页内含健康评分）/ 设备分组 /
 *    设备模板 / 批量导入 / 设备发现（原独立「设备运维」Hub 已并入）
 *
 *  设备批量导入 / 批量命令已接入真实 API，回归本 Hub（设备管理 › 批量命令 / 设备批量导入）。
 *  原「设备拓扑」独立页已删除：只读关系图与设备清单/点位清单信息重复，使用频次最低。
 *  「远程控制」页已下线：与「点位读写」「批量命令」重复。
 *  「批量命令」页已并入「点位读写」页内分段：同属按点位下发。
 */
export const devicesGroup: MenuGroup = {
  name: '设备',
  icon: Cpu,
  items: [
    // 接入工作台已归位到设备 Hub：path 就是真实落地地址，不再需要跨 Hub 的 activeTarget 特判；
    // activeTarget 只为让侧栏在同 Hub 内按 ?tab= 区分「快速接入」与「设备管理」两个菜单项。
    {
      title: '快速接入',
      path: '/devices?tab=quick-setup',
      activeTarget: '/devices?tab=quick-setup',
      icon: MagicStick,
      description: '总线、设备、点位连续接入（无总线配置权限时可选用已有总线）',
    },
    { title: '设备管理', path: '/devices', icon: Cpu },
  ],
}

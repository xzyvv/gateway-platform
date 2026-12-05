import { Tools } from '@element-plus/icons-vue'
import type { MenuGroup } from '../types'

/** 采集菜单组 — 只保留一个现场调试入口。
 *  点位读写与扫描、报文、单步同属采集动作，不再单设一级入口；
 *  「采集调优」已并入「配置管理 › 运行参数 › 通信参数」。 */
export const acquisitionGroup: MenuGroup = {
  name: '采集',
  icon: Tools,
  items: [
    { title: '采集调试', path: '/acquisition/console', icon: Tools, description: '点位读写、扫描、报文与单步调试；先选顶部目标，再选动作' },
  ],
}

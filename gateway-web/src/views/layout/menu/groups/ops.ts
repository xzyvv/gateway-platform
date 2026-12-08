import { TrendCharts } from '@element-plus/icons-vue'
import type { MenuGroup } from '../types'

/** 运维菜单组 — 运维监控 Hub（原「性能监控 / 链路诊断 / 健康巡检」三个 Hub 已合并）。
 *  组内分组：日常诊断 / 连通诊断 / 健康与诊断 / 运行观测 / 资源。
 *  收藏监控独立页已下线，入口并入「运行总览 › 实时数据」的「仅看收藏」。 */
export const opsGroup: MenuGroup = {
  name: '运维',
  icon: TrendCharts,
  items: [
    { title: '运维监控', path: '/ops', icon: TrendCharts, description: '采集诊断 / 连通与探测 / 健康诊断 / 运行观测（总线负载、采集统计、运行指标、磁盘健康四段）；队列排障与断连续传在上行转发 › 上行状态' },
  ],
}

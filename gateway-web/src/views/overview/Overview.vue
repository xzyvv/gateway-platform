<template>
  <div class="dashboard" :aria-busy="loading">
    <!-- 页头与全站范式对齐：健康结论 + 一句话现状（判断「现在是否正常」不必先读 6 张汇总卡）。
         页面名由 HubShell 的页头承担（Hub 名 = meta.title），页内不再重复写页面名，
         否则同页会出现两个页面名与两个 h1。 -->
    <header class="dash-head">
      <div class="dash-head-text">
        <!-- R8：页头健康 tag 与异常入口条合并为一行——结论与入口同处一行，
             健康/异常入口只保留「当前异常（实时）」与「健康报告（权威）」两个。
             B1：徽章与健康报告 / 自诊断 / 网关信息同一份聚合状态，不再各自下结论。 -->
        <p class="dash-title attention-entry">
          <el-tag :type="overallStatus.type" effect="dark" round size="small" class="dash-health-tag">
            {{ overallStatus.label }}
          </el-tag>
          <template v-if="!loading">
            <span class="attention-entry-text">{{ attentionSummary }}</span>
            <el-button link type="primary" class="attention-entry-more" @click="$router.push(attentionLink())">
              {{ healthSignals.length ? '查看并处理' : '查看异常清单' }}
            </el-button>
            <el-button link type="primary" class="attention-entry-more" @click="$router.push(healthReportLink())">
              查看健康报告
            </el-button>
          </template>
        </p>
        <p class="dash-sub">{{ statusSummary }}</p>
      </div>
      <div class="dash-toolbar">
        <el-button size="small" @click="$router.push(metricsDashboardLink())">
          <el-icon><Odometer /></el-icon> 查看运行指标
        </el-button>
      </div>
    </header>

    <!-- 首屏加载用骨架屏占位，而不是覆盖整页的转圈蒙层 -->
    <DashboardSkeleton v-if="loading" />
    <template v-else>
    <el-row :gutter="12" class="summary-row">
      <!-- 汇总卡可点击直达明细：数字本身不解释"去哪处理"，点击是唯一自然的下一步 -->
      <el-col :xs="12" :sm="8" :md="6" :lg="4">
        <button type="button" class="sum-card sum-c1" title="查看设备列表" @click="$router.push(devicesLink())">
          <div class="sum-ic"><el-icon><Cpu /></el-icon></div>
          <div class="sum-body">
            <div class="sum-val" aria-live="polite" aria-atomic="true">{{ summary.onlineDevices }}<span class="sum-sub">/{{ summary.totalDevices }}</span></div>
            <div class="sum-lbl">在线设备 / 总数</div>
          </div>
          <div class="sum-ring" :style="{ background: ringBg(summary.onlineDevices, summary.totalDevices) }"></div>
        </button>
      </el-col>
      <el-col :xs="12" :sm="8" :md="6" :lg="4">
        <button type="button" class="sum-card sum-c2" title="查看点位管理" @click="$router.push(pointsLink())">
          <div class="sum-ic"><el-icon><Connection /></el-icon></div>
          <div class="sum-body">
            <div class="sum-val" aria-live="polite" aria-atomic="true">{{ summary.totalPoints }}</div>
            <div class="sum-lbl">点位总数</div>
          </div>
        </button>
      </el-col>
      <el-col :xs="12" :sm="8" :md="6" :lg="4">
        <button type="button" class="sum-card sum-c3" title="查看总线负载" @click="$router.push(busLoadLink())">
          <div class="sum-ic"><el-icon><Promotion /></el-icon></div>
          <div class="sum-body">
            <div class="sum-val" aria-live="polite" aria-atomic="true">{{ summary.buses }}</div>
            <div class="sum-lbl">通信总线</div>
          </div>
        </button>
      </el-col>
      <el-col :xs="12" :sm="8" :md="6" :lg="4">
        <button
          type="button"
          class="sum-card sum-c4"
          title="查看告警日志（已按 ERROR / WARN / 告警过滤）。计数口径：当日「测点越限触发 + 队列积压升级」两类告警，UTC 跨日清零；磁盘水位、队列淘汰等系统级告警不计入，没有点位告警规则时恒为 0。"
          @click="$router.push(alertLogsLink())"
        >
          <div class="sum-ic"><el-icon><Warning /></el-icon></div>
          <div class="sum-body">
            <div class="sum-val" aria-live="polite" aria-atomic="true">{{ summary.alerts }}</div>
            <!-- 口径标注与卡片同高：只加一段行内限定词，完整口径与已知局限放在 title 里，
                 避免为一行说明把首屏卡片整体撑高（见 Overview.css 末尾的 1366×768 收敛规则）。 -->
            <div class="sum-lbl">今日告警<span class="sum-lbl-note">越限 + 积压</span></div>
          </div>
        </button>
      </el-col>
      <el-col :xs="12" :sm="8" :md="6" :lg="4">
        <button type="button" class="sum-card sum-c5" title="查看运行指标" @click="$router.push(metricsDashboardLink())">
          <div class="sum-ic"><el-icon><DataLine /></el-icon></div>
          <div class="sum-body">
            <div class="sum-val" aria-live="polite" aria-atomic="true">{{ formatNum(summary.collectToday) }}</div>
            <div class="sum-lbl">今日采集量</div>
          </div>
        </button>
      </el-col>
      <el-col :xs="12" :sm="8" :md="6" :lg="4">
        <button type="button" class="sum-card sum-c6" :class="{ ok: summary.gatewayOnline, bad: !summary.gatewayOnline }" title="查看系统状态" @click="$router.push(systemLink())">
          <div class="sum-ic"><el-icon><Monitor /></el-icon></div>
          <div class="sum-body">
            <div class="sum-val" aria-live="polite" aria-atomic="true">{{ summary.gatewayOnline ? '运行中' : '离线' }}</div>
            <div class="sum-lbl">网关状态</div>
          </div>
        </button>
      </el-col>
    </el-row>

    <!-- 版本信息降级为页脚：它不是日常判断依据，不该占一张卡片的视觉重量 -->
    <footer class="dash-footer">
      <span class="df-label">版本信息</span>
      <span>v{{ version.version }}</span>
      <span class="df-sep">·</span>
      <span>构建 {{ version.build_time }}</span>
      <span class="df-sep">·</span>
      <span class="df-mono">{{ version.git_hash }}</span>
      <span v-if="lastUpdate || dataStale" class="df-freshness">
        <span v-if="dataStale" class="stale-hint" title="网关不可达，当前展示最近一次成功获取的缓存数据">
          <el-icon><Warning /></el-icon> {{ dataStaleText }}
        </span>
        <span v-if="lastUpdate" class="last-update-hint">
          <el-icon><Clock /></el-icon> {{ lastUpdateText }}
        </span>
      </span>
    </footer>

    <!-- 设备概览：健康入口卡已删除（它只有一句话 + 一个链接，却占了 lg=10 的整块版面，
         组件状态与问题清单统一在「运维 › 健康诊断 › 健康报告」查看）。 -->
    <el-row :gutter="14" class="lower-row">
      <el-col :xs="24">
        <DeviceSummary :device-list="deviceList" :online-state="deviceOnline" @device-click="goDevice" />
      </el-col>
    </el-row>
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { useDashboardData } from '@/composables/dashboard/useDashboardData'
import {
  attentionLink,
  busLoadLink,
  coreLocation,
  devicesLink,
  healthReportLink,
  metricsDashboardLink,
  pointsLink,
  QUERY_KEYS,
  ROUTE_NAMES,
  SUB_TABS,
  systemLink,
  TABS,
} from '@/router/links'
import DashboardSkeleton from '@/components/overview/DashboardSkeleton.vue'
import DeviceSummary from '@/components/overview/DeviceSummary.vue'

const {
  goDevice,
  summary, ringBg, formatNum,
  version, deviceList, deviceOnline, loading,
  overallStatus,
  healthSignals,
  lastUpdate, lastUpdateText,
  dataStale, dataStaleText,
} = useDashboardData()

/**
 * 页头现状摘要：先给结论（正常 / 有告警 / 不可达），再给依据。
 * 放在页头而非卡片里，是因为它要回答「要不要现在处理」，值不值得点开任何一张卡。
 */
const statusSummary = computed(() => {
  if (!summary.gatewayOnline) return '网关当前不可达，以下为最近一次成功获取的数据'
  if (dataStale.value) return '数据已过期，正在等待网关重新同步'
  // 0 设备时「0/0 台设备在线」读起来像一切正常，实际是还没开始接入
  if (summary.totalDevices === 0) return '尚未接入任何设备，请先完成第一台设备的接入'
  const base = `${summary.onlineDevices}/${summary.totalDevices} 台设备在线`
  return summary.alerts > 0 ? `${base} · ${summary.alerts} 条今日告警待处理` : `${base} · 今日无告警`
})

// ===== 异常结论与入口（清单本体已收敛到「系统 › 日志与审计 › 当前异常」）=====
// R8：这一行与页头健康 tag 合并渲染，健康/异常入口只剩「当前异常（实时）」+「健康报告（权威）」。
const errorSignalCount = computed(
  () => healthSignals.value.filter((s) => s.severity === 'error').length,
)
/** 一行结论：先说有没有问题、几条，再给入口；具体条目不在总览重复展开 */
const attentionSummary = computed(() => {
  const total = healthSignals.value.length
  if (!total) return '当前无异常：组件在线、资源占用与采集队列均在阈值内'
  if (errorSignalCount.value) {
    return `有 ${errorSignalCount.value} 项异常、${total - errorSignalCount.value} 项提醒待处理`
  }
  return `有 ${total} 项提醒待处理`
})

/**
 * 「今日告警」卡 → 实时日志（关键词 ERROR|WARN|告警）。
 *
 * 计数口径：后端 `today_alerts` 是 Metrics 的当日滚动计数器（UTC 跨日清零），只累加
 * 「测点越限触发」与「队列积压等级升级」两类告警；磁盘水位、队列淘汰等系统级告警不计入，
 * 没有点位告警规则时恒为 0。它既不是健康 problems，也不是日志条数，所以落点是日志而非
 * 「当前异常」，卡片上同步标注了口径（完整说明在 title 里）。
 * 必须显式带 sub=realtime：日志页默认分段已改为「当前异常」，
 * 只带 filter 会停在异常清单上、过滤条件被静默吞掉（与 logsLink 同一约束）。
 */
function alertLogsLink() {
  return coreLocation(ROUTE_NAMES.system, TABS.logs, {
    [QUERY_KEYS.sub]: SUB_TABS.realtimeLogs,
    [QUERY_KEYS.filter]: 'ERROR|WARN|告警',
  })
}
</script>

<style scoped src="./Overview.css"></style>
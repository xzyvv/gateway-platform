<template>
  <div class="log-view">
    <el-card shadow="never" class="section-card log-card">
      <template #header>
        <SectionHeader :title="shell.label" icon="Document">
          <template #extra>
            <template v-if="realtime">
              <el-tag :type="realtime.connected ? 'success' : (realtime.reconnectAttempts > 0 ? 'warning' : 'danger')" effect="dark" round size="small" class="conn-tag">
                <span class="dot" :class="{ active: realtime.connected, reconnecting: realtime.reconnectAttempts > 0 && !realtime.connected }"></span>
                {{ realtime.connected ? '已连接' : (realtime.reconnectAttempts > 0 ? `重连中 (${realtime.reconnectAttempts})` : '未连接') }}
              </el-tag>
              <el-tag
                type="info"
                effect="plain"
                round
                size="small"
                class="count-tag"
                title="左侧为当前过滤后的条数，右侧为本次会话收到的总条数"
              >
                {{ realtime.filteredLogs.length }} / {{ realtime.logs.length }} 条
              </el-tag>
            </template>
            <el-tag v-else type="info" effect="plain" round size="small" class="count-tag">
              共 {{ audit?.total }} 条
            </el-tag>
          </template>
          <!-- 统一导出入口：格式由来源适配器决定（实时日志 .log 文本、配置审计 CSV） -->
          <el-button size="small" @click="shell.exportAll()"><el-icon><Download /></el-icon> 导出</el-button>
          <el-button v-if="realtime" size="small" @click="realtime.clearAll()"><el-icon><Delete /></el-icon> 清空</el-button>
          <el-button v-if="realtime" size="small" :type="realtime.paused ? 'success' : 'warning'" @click="realtime.togglePause()">
            <el-icon><VideoPause v-if="!realtime.paused" /><VideoPlay v-else /></el-icon>
            {{ realtime.paused ? '继续' : '暂停' }}
          </el-button>
        </SectionHeader>
      </template>

      <!-- 公共过滤条：关键词 / 级别 / 时间范围 + 来源专属字段；来源不适用的控件不渲染 -->
      <FilterToolbar
        :model-value="shell.filterModel"
        :fields="shell.fields"
        :extra-active-count="shell.extraActiveCount"
        @update:model-value="shell.filterModel = $event"
        @search="shell.search"
        @reset="shell.reset"
        @clear="shell.clearFilters"
      >
        <div v-if="realtime" class="level-filters">
          <el-button
            v-for="lv in realtime.levels"
            :key="lv.key"
            size="small"
            :type="realtime.activeLevel === lv.key ? lv.type : 'default'"
            :plain="realtime.activeLevel !== lv.key"
            round
            @click="realtime.activeLevel = lv.key"
          >
            {{ lv.label }}
          </el-button>
        </div>

        <template #advanced>
          <!-- 告警关键词属于低频提醒设置，默认收在「更多筛选」里 -->
          <div v-if="realtime" class="alert-rule">
            <el-input
              v-model="realtime.alertKeywords"
              placeholder="告警关键词（逗号分隔，含任一即通知）"
              aria-label="告警关键词"
              clearable
              size="small"
              class="alert-input"
              @keyup.enter="realtime.updateAlertRules()"
              @blur="realtime.updateAlertRules()"
            />
            <el-tag v-if="realtime.alertCount > 0" type="danger" effect="dark" round size="small" class="alert-count">
              {{ realtime.alertCount }} 条告警
            </el-tag>
          </div>
          <el-date-picker
            v-if="audit"
            v-model="audit.timeRange"
            type="datetimerange"
            size="small"
            range-separator="至"
            start-placeholder="开始时间"
            end-placeholder="结束时间"
            format="YYYY-MM-DD HH:mm:ss"
            value-format="x"
            style="width: 360px"
            @change="audit.onTimeChange"
          />
        </template>
      </FilterToolbar>

      <!-- 实时日志正文：超过阈值走窗口化渲染（上下占位撑出真实滚动条，中间只画可视窗口） -->
      <template v-if="realtime">
        <div ref="logBox" class="log-box" @scroll="realtime.onScroll()">
          <div class="log-spacer" :style="{ height: `${realtime.topPad}px` }" aria-hidden="true"></div>
          <div
            v-for="item in realtime.renderItems"
            :key="item.id"
            class="log-line"
            :class="realtime.logLevelClass(item.text)"
            :data-lid="item.id"
            v-html="realtime.highlightLine(item.text)"
          ></div>
          <div class="log-spacer" :style="{ height: `${realtime.bottomPad}px` }" aria-hidden="true"></div>
          <div v-if="realtime.filteredLogs.length === 0" class="log-empty">
            <el-icon><Document /></el-icon>
            <!-- 空态要区分「过滤掉了」和「真的没日志」：否则 0/0 会被误读成日志功能坏了 -->
            <span v-if="realtime.hasFilter">
              当前过滤条件下没有日志，清空关键词或切回「全部」级别试试
            </span>
            <span v-else>
              暂无日志：网关只在新事件发生时推送，此处空白通常表示服务运行平稳
            </span>
          </div>
        </div>
        <transition name="jump-fade">
          <el-button v-show="!realtime.atBottom && realtime.filteredLogs.length > 0" class="jump-to-bottom" type="primary" size="small" circle @click="realtime.scrollToBottom()" title="回到最新" aria-label="回到最新日志">
            <el-icon><Bottom /></el-icon>
          </el-button>
        </transition>
        <!-- 读屏专用播报区（视觉隐藏）：ERROR 新增时 polite 播报，不打断当前朗读 -->
        <div class="sr-only" role="status" aria-live="polite">{{ realtime.errorAnnouncement }}</div>
      </template>

      <!-- 配置审计正文：服务端筛选 + 客户端分页 -->
      <DataTable
        v-if="audit"
        :data="audit.pageData"
        :columns="audit.columns"
        row-key="ts"
        :loading="audit.loading"
        stripe
        empty-text="暂无审计记录"
        v-model:page="audit.page"
        v-model:page-size="audit.pageSize"
        :total="audit.total"
        :page-sizes="audit.pageSizes"
      />
    </el-card>
  </div>
</template>

<script setup lang="ts">
/**
 * 日志视图：一视图 + 来源切换。
 *
 * 实时日志与配置审计原本是两套载体（Logs.vue / ConfigAuditLog.vue），各自写了一份
 * 卡片头部、过滤条与导出。现在壳只保留一份：头部状态、公共过滤条（FilterToolbar，
 * 关键词 / 级别 / 时间范围 + 来源专属字段）与统一导出按钮；来源差异全部下沉到
 * logSources.ts 的适配器——来源只声明字段、取数与导出格式，不适用的控件不渲染。
 *
 * 来源切换就是「日志与审计」页的分段条（实时日志 / 配置审计），因此本组件由
 * LogsBoard 的两个分段共用，`source` 在一次挂载内固定（切分段即卸载重建）。
 * 权限不在这里判断：审计分段是否可见仍由 router/access/tabPermissions 决定。
 */
import { reactive, ref } from 'vue'
import DataTable from '@/components/DataTable.vue'
import FilterToolbar from '@/components/FilterToolbar.vue'
import { useAuditLogSource, useRealtimeLogSource, type LogSourceKey } from './logSources'

const props = defineProps<{ source: LogSourceKey }>()

// 只创建当前来源的适配器：实时日志会连 WebSocket，审计会发查询请求，不能两个都建
const realtimeAdapter = props.source === 'realtime' ? useRealtimeLogSource() : null
const auditAdapter = props.source === 'audit' ? useAuditLogSource() : null
// reactive 让适配器里的 ref 在模板里自动解包，v-model 也能写回 ref 的 value
const realtime = realtimeAdapter ? reactive(realtimeAdapter) : null
const audit = auditAdapter ? reactive(auditAdapter) : null
/** 视图壳消费的公共部分（标题 / 字段 / 过滤条模型 / 导出 / 计数） */
const shell = (realtime ?? audit)!

// 模板里的 ref="logBox" 是按名字绑定 setup 变量的，vue-tsc 的 noUnusedLocals 看不到这层引用
const logBox = realtimeAdapter?.logBox ?? ref<HTMLElement>()
void logBox
</script>

<style scoped>
.log-view {
  display: flex;
  flex-direction: column;
  gap: var(--spacing-card-gap);
}

.section-card {
  border-radius: var(--radius-card);
}

.conn-tag {
  margin-left: 8px;
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.count-tag {
  margin-left: 6px;
}

.dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--text-secondary);
  flex-shrink: 0;
}
.dot.active {
  background: var(--color-success);
  box-shadow: 0 0 0 0 rgba(var(--color-success-rgb), 0.5);
  animation: pulse 1.8s ease-in-out 3;
}
.dot.reconnecting {
  background: var(--color-warning);
  box-shadow: 0 0 0 0 rgba(var(--color-warning-rgb), 0.5);
  animation: pulseWarn 1.2s ease-in-out 3;
}
@keyframes pulseWarn {
  0%, 100% { opacity: 1; transform: scale(1); }
  50% { opacity: 0.6; transform: scale(1.2); }
}
@keyframes pulse {
  0%, 100% {
    opacity: 1;
    transform: scale(1);
    box-shadow: 0 0 0 0 rgba(var(--color-success-rgb), 0.5);
  }
  50% {
    opacity: 0.7;
    transform: scale(1.15);
    box-shadow: 0 0 0 6px rgba(var(--color-success-rgb), 0);
  }
}

.level-filters {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
}
.level-filters .el-button {
  font-weight: 500;
  letter-spacing: 0.3px;
  transition: background-color, color, transform 0.2s;
}
.level-filters .el-button:hover:not(.is-active) {
  transform: translateY(-1px);
}

.log-box {
  background: var(--code-bg-alt);
  color: var(--code-text);
  font-family: 'Consolas', 'Monaco', 'Courier New', monospace;
  font-size: 0.75rem;
  height: min(400px, calc(100vh - 280px));
  min-height: 200px;
  overflow-y: auto;
  padding: 14px 16px;
  border-radius: var(--radius-table);
  line-height: 1.7;
  scrollbar-width: thin;
  scrollbar-color: rgba(255, 255, 255, 0.2) transparent;
  position: relative;
  border: 1px solid var(--code-border);
  margin-top: 12px;
}
.log-box::before {
  content: '';
  position: sticky;
  top: 0;
  left: 0;
  right: 0;
  height: 2px;
  display: block;
  background: linear-gradient(90deg, var(--color-primary), var(--color-accent));
  margin: -14px -16px 12px;
}
.log-box::-webkit-scrollbar {
  width: 6px;
}
.log-box::-webkit-scrollbar-track {
  background: transparent;
}
.log-box::-webkit-scrollbar-thumb {
  background: rgba(255, 255, 255, 0.15);
  border-radius: 3px;
}
.log-box::-webkit-scrollbar-thumb:hover {
  background: rgba(255, 255, 255, 0.25);
}
.log-line {
  white-space: pre-wrap;
  word-break: break-all;
  padding: 2px 0 2px 10px;
  border-left: 3px solid transparent;
  line-height: 1.5;
  transition: background 0.15s;
}
.log-line:hover {
  background: rgba(255, 255, 255, 0.04);
}

/* 窗口化渲染的上下占位块：撑出真实滚动条，本身不可见 */
.log-spacer {
  content-visibility: hidden;
}
.log-error {
  color: var(--code-danger);
  border-left-color: var(--code-danger);
  background: rgba(244, 135, 113, 0.08);
}
.log-warn {
  color: var(--code-attr);
  border-left-color: var(--code-attr);
  background: rgba(230, 192, 123, 0.06);
}
.log-info {
  color: var(--code-key);
  border-left-color: var(--code-key);
  background: rgba(156, 220, 254, 0.05);
}
.log-debug {
  color: var(--code-muted);
  border-left-color: var(--code-muted-border);
  background: rgba(127, 132, 142, 0.04);
}

.log-empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  height: 100%;
  color: var(--code-muted);
  gap: 8px;
  font-size: 0.8125rem;
  opacity: 0.8;
}

/* 回到最新浮动按钮 */
.log-card .el-card__body {
  position: relative;
}
.jump-to-bottom {
  position: absolute;
  right: 24px;
  bottom: 24px;
  z-index: 5;
  width: 36px;
  height: 36px;
  box-shadow: 0 4px 12px rgba(var(--color-primary-rgb), 0.35);
  transition: transform 0.2s ease, box-shadow 0.2s ease;
}
.jump-to-bottom:hover {
  transform: translateY(-2px);
  box-shadow: 0 6px 16px rgba(var(--color-primary-rgb), 0.45);
}
.jump-fade-enter-active,
.jump-fade-leave-active {
  transition: opacity 0.2s ease, transform 0.2s ease;
}
.jump-fade-enter-from,
.jump-fade-leave-to {
  opacity: 0;
  transform: translateY(8px);
}

/* 关键词匹配高亮 */
.log-line mark.hl {
  background: rgba(255, 215, 0, 0.35);
  color: var(--code-warning);
  padding: 0 2px;
  border-radius: var(--radius-bar);
  font-weight: 600;
}

/* 告警规则 */
.alert-rule {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: 1 0 100%;
  min-width: 0;
  padding-top: 2px;
}
.alert-input {
  flex: 1;
  min-width: 0;
}
.alert-count {
  flex-shrink: 0;
  animation: alertPulse 1.5s ease-in-out 3;
}
@keyframes alertPulse {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.6; }
}
</style>

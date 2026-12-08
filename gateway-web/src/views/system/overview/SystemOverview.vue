<template>
  <!-- 骨架分支：与真实布局等宽等高占位，避免整页 v-loading 蒙层 -->
  <el-tabs v-if="loading" :model-value="'status'" class="system sk-system">
    <el-tab-pane label="运行状态" name="status">
      <!-- 骨架块本身是灰白色，首屏网络稍慢时容易被当成「页面空白没内容」，补一行文字说明 -->
      <div class="sk-hint">正在加载网关运行信息…</div>
      <div class="system-grid">
        <el-card shadow="never" class="section-card">
          <SkeletonBlock height="220px" radius="var(--radius-button)" />
        </el-card>
        <el-card shadow="never" class="section-card">
          <SkeletonBlock height="220px" radius="var(--radius-button)" />
        </el-card>
      </div>
      <el-card shadow="never" class="section-card">
        <SkeletonBlock height="140px" radius="var(--radius-button)" />
      </el-card>
    </el-tab-pane>
    <el-tab-pane label="审计与维护" name="maintain">
      <el-card v-for="i in 3" :key="i" shadow="never" class="section-card">
        <SkeletonBlock height="140px" radius="var(--radius-button)" />
      </el-card>
    </el-tab-pane>
  </el-tabs>

  <div v-else class="system">
    <!-- 原单页堆叠 10 区块过于拥挤，按职责拆为 2 个页内 tab：运行状态 / 审计与维护 -->
    <el-tabs v-model="activeTab">
      <el-tab-pane label="运行状态" name="status">
        <div class="system-grid">
          <el-card shadow="never" class="section-card">
            <template #header>
              <SectionHeader title="网关信息" icon="InfoFilled" />
            </template>
            <!-- S9: 7 项信息单列排布在 1366×768 上占掉近 280px，是系统页需滚动 744px 的主因。
                 改为两列（信息量不变），配合下面 NTP 卡的两列排布把首屏压回一屏内。 -->
            <!-- N11: 卡宽约 553px，两列时每个 label+value 只有 260px。默认 140px 的 label
                 宽度会把「构建时间」挤成两行、Git Hash 切成 3 行。这里把 label 收到 100px，
                 并让 Git Hash 独占整行（40 位十六进制本就不该硬折）。 -->
            <el-descriptions :column="2" border label-width="100px">
              <el-descriptions-item label="版本">{{ version.version }}</el-descriptions-item>
              <el-descriptions-item label="构建时间">{{ version.build_time }}</el-descriptions-item>
              <el-descriptions-item label="Git Hash" :span="2">{{ version.git_hash }}</el-descriptions-item>
              <el-descriptions-item label="CPU 使用率">{{ fmtPct(status.cpu_usage) }}</el-descriptions-item>
              <el-descriptions-item label="内存使用率">{{ fmtPct(status.mem_usage) }}</el-descriptions-item>
              <el-descriptions-item label="在线设备">{{ status.online_devices }}</el-descriptions-item>
              <!-- 采集队列长度的数值只在「上行转发 › 上行状态」的「断连续传」区给（含淘汰线占比）；
                   本页只给是否积压的结论与深链，避免同一个数字在多处出现 -->
              <el-descriptions-item label="队列积压">
                {{ status.queue_length > 0 ? '有积压' : '无积压' }}
                <router-link class="queue-link" :to="northStatusLink()">查看断连续传 ›</router-link>
              </el-descriptions-item>
            </el-descriptions>
          </el-card>

          <el-card shadow="never" class="section-card">
            <template #header>
              <SectionHeader title="NTP 时间同步" icon="Clock" />
            </template>
            <!-- S9: 与左侧系统信息同口径的两列排布，避免同排两张卡高度差过大 -->
            <el-descriptions :column="2" border label-width="100px">
              <el-descriptions-item label="状态">
                <el-tag :type="ntpTagType(ntp.status)" effect="dark" round>
                  {{ ntpStatusMap[ntp.status] || ntp.status || '未同步' }}
                </el-tag>
              </el-descriptions-item>
              <el-descriptions-item label="时钟偏移">{{ ntp.offset_ms != null ? `${ntp.offset_ms} ms` : '-' }}</el-descriptions-item>
              <el-descriptions-item label="当前时间" :span="2">
                <span class="live-clock">{{ nowTime }}</span>
              </el-descriptions-item>
            </el-descriptions>
            <el-button class="ntp-btn" type="primary" @click="syncNtp">
              <el-icon><Refresh /></el-icon> 立即同步
            </el-button>
          </el-card>
        </div>

        <!-- 组件健康状态：与运行总览 / 健康报告 / 自诊断同一份 /api/health/report 快照（B1）。
             报告不含 NTP 与磁盘余量，故 NTP 卡与上方系统信息仍走各自的既有接口。
             R2：网关级结论收敛到「运维 › 健康报告」唯一结论页 —— 这里只留一行摘要 + 深链，
             综合状态不再由本页重复渲染（原先 HealthStatus 头部的状态标签已移除）。
             B2：组件明细表与问题清单同样只在该页绘制，本页不再画第二遍。 -->
        <HealthConclusionBar :problems="healthProblems" :status="healthOverallStatus" :counts="healthProblemCounts" />

        <!-- E3：原始指标文本与「运维监控 › 运行观测 › 运行指标」同源（/api/metrics），
             本页不再重复渲染一份 JSON 文本；useSystem 也随之停掉本页的 5s 指标轮询。 -->
      </el-tab-pane>

      <el-tab-pane label="审计与维护" name="maintain">
        <!-- E4：审计记录与「系统 › 日志与审计 › 配置审计」读同一 /api/audit/logs，
             本页不再重复渲染一张表，只留深链（唯一入口）。 -->
        <p class="diag-tip">
          操作审计记录统一在
          <router-link class="queue-link" :to="auditLogLink()">「系统 › 日志与审计 › 配置审计」</router-link>
          查看，本页不再重复一份审计表。
        </p>

        <el-card shadow="never" class="section-card">
          <template #header>
            <SectionHeader title="一键诊断报告" icon="FirstAidKit" />
          </template>
          <p class="diag-tip">采集系统状态、健康检查、NTP、设备连通性、WS 连接态、<strong>网关采集错误与网关侧失败的 API 请求</strong>，生成可导出的 HTML 诊断报告。</p>
          <div class="backup-actions">
            <el-button type="primary" :loading="diagLoading" @click="genDiagnostic">
              <el-icon><Download /></el-icon> 生成并下载诊断报告
            </el-button>
            <el-button :loading="bundleLoading" @click="genDiagnosticBundle">
              <el-icon><Files /></el-icon> 导出诊断包(.zip)
            </el-button>
          </div>
          <p class="diag-tip diag-tip-sub">诊断包 = 报告 + 请求 HAR + 连接状态与 traceId 清单，适合完整转交研发。</p>
        </el-card>

        <el-card shadow="never" class="section-card">
          <template #header>
            <SectionHeader title="系统备份 / 还原" icon="FolderOpened" />
          </template>
          <p class="diag-tip">将当前配置、配置模板、审计日志打包为 JSON 备份文件，可下载或从文件还原。</p>
          <div class="backup-actions">
            <el-button type="primary" :loading="backupLoading" @click="doBackup">
              <el-icon><Download /></el-icon> 生成并下载备份
            </el-button>
            <el-upload :auto-upload="false" :show-file-list="false" accept=".json" :on-change="onRestoreFile">
              <el-button type="warning">
                <el-icon><Upload /></el-icon> 从备份文件还原
              </el-button>
            </el-upload>
          </div>
          <el-descriptions v-if="lastBackup" :column="2" border style="margin-top: 12px">
            <el-descriptions-item label="备份时间">{{ formatDateTime(lastBackup.createdAt) }}</el-descriptions-item>
            <el-descriptions-item label="网关版本">{{ lastBackup.gatewayVersion || '—' }}</el-descriptions-item>
            <el-descriptions-item label="总线数">{{ lastBackup.meta.busCount }}</el-descriptions-item>
            <el-descriptions-item label="设备数">{{ lastBackup.meta.deviceCount }}</el-descriptions-item>
            <el-descriptions-item label="点位数">{{ lastBackup.meta.pointCount }}</el-descriptions-item>
            <el-descriptions-item label="审计日志">{{ lastBackup.auditLogs.length }} 条</el-descriptions-item>
          </el-descriptions>
        </el-card>
      </el-tab-pane>
    </el-tabs>
  </div>
</template>

<script setup lang="ts">
import { ref } from 'vue'
import { useSystem } from '@/composables/system/useSystem'
import { formatDateTime } from '@/utils/time/datetime'
import { auditLogLink, northStatusLink } from '@/router/links'
import HealthConclusionBar from '@/components/health/HealthConclusionBar.vue'

const activeTab = ref('status')

const {
  status, version, ntp, loading,
  healthProblems, healthOverallStatus, healthProblemCounts,
  ntpStatusMap, ntpTagType, nowTime, fmtPct,
  syncNtp,
  diagLoading, genDiagnostic, bundleLoading, genDiagnosticBundle,
  backupLoading, lastBackup, doBackup, onRestoreFile,
} = useSystem()
</script>

<style scoped src="./System.css"></style>

<template>
  <div class="uplink-config">
    <el-card shadow="never" class="section-card">
      <template #header>
        <SectionHeader title="上送模板" icon="Upload">
          <template #extra>
            <el-tag v-if="cfg.enabled" type="success" effect="dark" round size="small">已启用</el-tag>
            <el-tag v-else type="info" effect="plain" round size="small">未启用</el-tag>
          </template>
          <el-button size="small" @click="loadConfig" :loading="loading"><el-icon><Refresh /></el-icon> 重新加载</el-button>
          <el-button size="small" @click="doExportTemplate" :loading="exporting"><el-icon><Download /></el-icon> 导出模板</el-button>
          <el-button size="small" @click="goTester">
            <el-icon><Promotion /></el-icon> 预览渲染 / 测试上行
          </el-button>
          <el-button type="primary" size="small" @click="goMqttConfig">
            <el-icon><Setting /></el-icon> 前往运行参数 › MQTT › 高级
          </el-button>
        </SectionHeader>
      </template>

      <!-- 2.4s 超时兜底：网关请求超过 2.4s 仍未返回时提示用户（loading=false 自动消失） -->
      <el-alert
        v-if="slowLoading"
        type="info"
        :closable="false"
        show-icon
        class="form-slow-hint"
      >
        <template #title>网关未及时响应，继续等待或稍后重试</template>
      </el-alert>

      <!-- 写入口收敛说明：本页与「运行参数 › MQTT › 高级 › 上送模板」是同一个配置字段
           （config.mqtt.payload_template），只保留一处可写，避免现场分不清改的是哪一份。 -->
      <el-alert type="info" :closable="false" show-icon class="readonly-note">
        <template #title>
          本页只读展示当前生效的上送模板；唯一可写入口是「配置管理 › 运行参数 › MQTT › 高级 › 上送模板」。
        </template>
      </el-alert>

      <el-form label-width="100px">
        <el-form-item label="启用模板">
          <span style="color: var(--text-primary); font-size: 0.8125rem">
            {{ cfg.enabled ? '已启用自定义模板' : '未启用：使用网关默认 JSON 格式（按设备分组嵌套）' }}
          </span>
          <div style="margin-top: 4px; color: var(--text-secondary); font-size: 0.75rem">
            启用状态由模板内容是否为空决定，不可单独开关；清空模板即回到网关默认格式。
          </div>
        </el-form-item>

        <!-- 「编码格式」「单条字节上限」两个控件已删除：后端 get_uplink_config 硬编码返回
             json_lines / 4096，save 只把入参原样回显、不写入配置，gateway-core 也没有任何
             按 max_bytes 丢弃报文的实现——用户改完以为生效，刷新即回默认值。
             这里只如实说明实际行为，不再提供改不动的控件。 -->
        <el-form-item label="输出格式">
          <span style="color: var(--text-secondary); font-size: 0.75rem">
            启用模板后按点位逐行输出（JSON Lines）；关闭时使用网关默认 JSON（按设备分组嵌套）。
            网关侧不限制单条字节数，报文大小由模板内容与 broker 接收上限决定。
          </span>
        </el-form-item>

        <el-form-item label="模板内容">
          <div class="template-editor">
            <el-input
              :model-value="cfg.template"
              type="textarea"
              :rows="14"
              spellcheck="false"
              readonly
              class="template-textarea"
              placeholder="未配置上送模板（使用网关默认 JSON 格式）"
            />
            <div class="editor-footer">
              <span style="color: var(--text-secondary); font-size: 0.75rem">
                字节数：{{ templateBytes }} | 变量数：{{ variableCount }} | 状态：
                <el-tag v-if="compileError" type="danger" effect="dark" size="small">编译失败</el-tag>
                <el-tag v-else type="success" effect="dark" size="small">就绪</el-tag>
              </span>
              <span v-if="compileError" class="compile-error">{{ compileError }}</span>
            </div>
          </div>
        </el-form-item>

        <el-form-item label="可用变量">
          <el-collapse v-model="varsPanelOpen">
            <el-collapse-item name="vars" :title="`点击展开 / 收起变量清单（${totalVariables} 个）`">
              <DataTable
                :data="templateVars"
                :columns="varColumns"
                row-key="name"
                stripe
              />
              <div class="vars-hint">
                <el-alert type="info" :closable="false" show-icon>
                  <template #title>
                    <strong>使用提示</strong>
                  </template>
                  <div>• 变量输出 <strong>裸值</strong>，不带引号/转义。字符串场景需手写 <code>"${'${var}'}"</code></div>
                  <div>• 同一变量可作 JSON key（如 ThingsBoard）或 JSON value</div>
                  <div>• 数字 NaN/Inf 自动输出 <code>null</code>，保证 JSON 合法</div>
                  <div>• 未知变量静默渲染为空字符串，不阻断上行</div>
                </el-alert>
              </div>
            </el-collapse-item>
          </el-collapse>
        </el-form-item>

        <el-form-item v-if="cfg.updated_at" label="最后更新">
          <el-tag type="info" effect="plain" round size="small">
            <el-icon><Clock /></el-icon> {{ cfg.updated_at }}
          </el-tag>
        </el-form-item>
      </el-form>
    </el-card>
  </div>
</template>

<script setup lang="ts">
import { h, ref, watch, onUnmounted } from 'vue'
import { ElTag } from 'element-plus'
import type { ColumnDef } from '@/components/DataTable.vue'
import type { TemplateVarInfo } from '@/api/uplink/uplink'
import { useUplinkConfig } from '@/composables/uplink/useUplinkConfig'

const {
  loading, exporting,
  templateVars, varsPanelOpen, cfg,
  compileError, templateBytes, variableCount, totalVariables,
  loadConfig, doExportTemplate, goMqttConfig, goTester,
} = useUplinkConfig()

// 变量表统一走 DataTable；列顺序/宽度与迁移前保持一致（只读页不再有「插入」动作列）
const varColumns: ColumnDef<TemplateVarInfo>[] = [
  {
    key: 'name',
    title: '变量名',
    width: 160,
    cell: (row) => h('code', { class: 'var-name' }, `\${${row.name}}`),
  },
  {
    key: 'type',
    title: '类型',
    width: 100,
    cell: (row) =>
      h(
        ElTag,
        {
          size: 'small',
          type: row.type === 'number' ? 'primary' : row.type === 'bool' ? 'warning' : 'info',
          effect: 'plain',
          round: true,
        },
        () => row.type,
      ),
  },
  { key: 'description', title: '说明' },
]

// 表单请求超过 2.4s 仍未返回时，在表单顶部显示 info 提示（v-loading 已移除）。
const slowLoading = ref(false)
let slowTimer: ReturnType<typeof setTimeout> | null = null
watch(loading, (val) => {
  if (val) {
    slowLoading.value = false
    slowTimer = setTimeout(() => { slowLoading.value = true }, 2400)
  } else {
    if (slowTimer) { clearTimeout(slowTimer); slowTimer = null }
    slowLoading.value = false
  }
})
onUnmounted(() => {
  if (slowTimer) clearTimeout(slowTimer)
})
</script>

<style scoped src="./UplinkTemplate.css"></style>

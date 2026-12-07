<template>
  <el-form ref="formRef" :model="form" :rules="rules" label-width="90px" class="device-form">
    <el-form-item label="设备名称" prop="name">
      <el-input v-model="form.name" placeholder="请输入设备名称">
        <template #prefix><el-icon><Cpu /></el-icon></template>
      </el-input>
    </el-form-item>
    <el-form-item label="模板" prop="template">
      <!-- S3: 改为下拉选择。原自由文本框 placeholder 给的是文件名，后端却按模板 name 查找，
           照填必失败；改为直接从后端模板库选，顺带展示协议与点位数。 -->
      <el-select
        v-model="form.template"
        filterable
        allow-create
        default-first-option
        :loading="templatesLoading"
        placeholder="选择设备模板（决定采集哪些点位）"
        style="width: 100%"
        @change="applyTemplateProtocol"
      >
        <el-option v-for="t in templates" :key="t.name" :label="t.name" :value="t.name">
          <span>{{ t.name }}</span>
          <span class="tpl-opt-meta">{{ t.protocol || '—' }} · {{ (t.points || []).length }} 点位</span>
        </el-option>
      </el-select>
      <div v-if="templateLoadError" class="tpl-hint tpl-hint--err">{{ templateLoadError }}</div>
      <div v-else class="tpl-hint">模板决定该设备采集的点位清单；可选模板来自网关的模板库。</div>
      <!-- FE-04：模板是后端硬约束（不能为空），模板库没有合适的就地补一个，
           不必跳到「设备管理 › 设备模板」再回来打断配置动线。 -->
      <div v-if="canWriteConfig" class="tpl-actions">
        <el-button link type="primary" size="small" @click="openQuickTemplate(form.protocol)">
          没有合适的？新建模板
        </el-button>
      </div>
      <div v-if="showQuickTemplate" class="quick-tpl">
        <div class="quick-tpl__title">新建模板（点位清单稍后在「点位管理」补充）</div>
        <div class="quick-tpl__row">
          <span class="quick-tpl__label">模板名称</span>
          <el-input v-model="quickTemplate.name" placeholder="如：三相电表" maxlength="60" />
        </div>
        <div class="quick-tpl__row">
          <span class="quick-tpl__label">协议</span>
          <ProtocolSelector v-model="quickTemplate.protocol" aria-label="模板协议" />
        </div>
        <div class="quick-tpl__row">
          <span class="quick-tpl__label">采集周期</span>
          <DurationSelect v-model="quickTemplate.interval" :min="1" :max="3600" :units="['s', 'min']" />
        </div>
        <div class="quick-tpl__actions">
          <el-button size="small" @click="cancelQuickTemplate">取消</el-button>
          <el-button size="small" type="primary" :loading="addingTemplate" @click="submitAndSelectTemplate">
            创建并选用
          </el-button>
        </div>
      </div>
    </el-form-item>
    <el-form-item label="总线" prop="bus">
      <!-- N1: 改为下拉选择。原自由文本框填错总线名仍能保存成功，
           后端按 bus 建不出采集器，设备永远采不到数据。 -->
      <BusSelect
        v-model="form.bus"
        :options="busSelectOptions"
        filterable
        :loading="busesLoading"
        :width="'100%'"
        placeholder="选择设备挂载的总线（来自运行参数）"
      />
      <div v-if="busLoadError" class="tpl-hint tpl-hint--err">{{ busLoadError }}</div>
      <div class="bus-inline-actions">
        <el-button
          v-if="canWriteConfig && !showQuickBus"
          link
          type="primary"
          size="small"
          @click="openQuickBus(form.protocol)"
        >
          没有可选总线？就地新建
        </el-button>
        <span v-else-if="!canWriteConfig && busSelectOptions.length === 0" class="tpl-hint">
          当前凭证没有总线配置权限，请联系管理员在「配置管理 → 运行参数」新增总线后刷新。
        </span>
        <span v-else class="tpl-hint">总线决定设备的物理连接；可选总线来自网关运行参数。</span>
      </div>

      <!-- 就地展开的最小建总线：不跳页、不叠加二级弹窗，成功后自动选中。
           表单与校验统一走 QuickBusForm + useQuickBusCreate（FE-06）。 -->
      <QuickBusForm
        v-if="showQuickBus"
        class="quick-bus"
        :bus="quickBus"
        :adding="addingBus"
        title="新建总线（其余参数使用默认值）"
        submit-text="新增并选中"
        can-cancel
        @update:bus="patchQuickBus"
        @submit="submitAndSelectBus"
        @cancel="cancelQuickBus"
      />
    </el-form-item>
    <el-form-item label="协议" prop="protocol">
      <!-- N2: 协议由模板决定。原可单独选择，与模板不一致时会按错误协议读寄存器，
           整台设备全点位失败；现置只读，随模板自动带出。 -->
      <el-input
        :model-value="form.protocol ? (protocolLabel[form.protocol] || form.protocol) : ''"
        disabled
        placeholder="选择模板后自动带出"
      />
      <div class="tpl-hint">协议由模板决定，不可单独修改。</div>
    </el-form-item>
    <el-form-item label="设备地址" prop="address">
      <el-input v-model="form.address" :placeholder="protocolAddressPlaceholder(form.protocol)">
        <template #prefix><el-icon><Location /></el-icon></template>
      </el-input>
    </el-form-item>
    <el-form-item v-if="form.protocol === 'modbus'" label="从站地址" prop="slave_id">
      <el-input-number v-model="form.slave_id" :min="1" :max="247" controls-position="right" placeholder="1-247（可选）" style="width: 100%" />
    </el-form-item>
    <el-form-item label="采集周期" prop="interval">
      <el-input-number v-model="form.interval" :min="1" controls-position="right" placeholder="留空使用模板默认" style="width: 100%" />
      <span style="margin-left: 8px; color: var(--text-secondary); font-size: 0.75rem">单位：秒；留空则使用模板默认周期</span>
    </el-form-item>
    <el-form-item label="分组">
      <el-input v-model="form.group" placeholder="如: 1号楼/机房A（可选）" clearable>
        <template #prefix><el-icon><CollectionTag /></el-icon></template>
      </el-input>
    </el-form-item>
    <el-form-item label="标签">
      <el-select v-model="form.tags" multiple filterable allow-create default-first-option placeholder="输入标签后回车新增（可选）" style="width: 100%" />
    </el-form-item>
  </el-form>
</template>

<script setup lang="ts">
/**
 * 设备表单体（不含标题与底部按钮）。
 *
 * 弹窗（DeviceList 窄屏）与右侧检查器（宽屏）共用同一份字段与校验，
 * 上下文由 DeviceList 通过 deviceFormContextKey 注入。
 */
import { computed, inject } from 'vue'
import BusSelect from '@/components/industrial/BusSelect.vue'
import ProtocolSelector from '@/components/industrial/ProtocolSelector.vue'
import DurationSelect from '@/components/industrial/DurationSelect.vue'
import QuickBusForm from '@/components/industrial/QuickBusForm.vue'
import { usePermission } from '@/composables/auth/usePermission'
import { useQuickBusCreate } from '@/composables/devices/useDevices/quickBus'
import { useQuickTemplateCreate } from '@/composables/devices/useDevices/quickTemplate'
import { deviceFormContextKey } from '../deviceFormContext'

const ctx = inject(deviceFormContextKey, null)
if (!ctx) throw new Error('DeviceForm 必须在 DeviceList 内使用（缺少设备表单上下文）')

const {
  form, formRef, rules, templates, templatesLoading, templateLoadError, reloadTemplates,
  busSelectOptions, busesLoading, busLoadError, reloadBuses,
  protocolLabel, protocolAddressPlaceholder, applyTemplateProtocol,
} = ctx

const { can } = usePermission()
const canWriteConfig = computed(() => can('config.write'))
const {
  showQuickBus, addingBus, quickBus, patchQuickBus,
  openQuickBus, cancelQuickBus, submitQuickBus,
} = useQuickBusCreate(() => busSelectOptions.value.map((b) => b.value))
const {
  showQuickTemplate, addingTemplate, quickTemplate,
  openQuickTemplate, cancelQuickTemplate, submitQuickTemplate,
} = useQuickTemplateCreate(() => templates.value.map((t) => t.name))

/** 新建成功后刷新下拉并自动选中，用户无需再回列表找一遍 */
async function submitAndSelectBus(): Promise<void> {
  const port = await submitQuickBus()
  if (!port) return
  await reloadBuses()
  form.bus = port
}

/** 同上：模板建好后刷新下拉、选中并带出协议（协议由模板决定） */
async function submitAndSelectTemplate(): Promise<void> {
  const name = await submitQuickTemplate()
  if (!name) return
  await reloadTemplates()
  form.template = name
  applyTemplateProtocol(name)
}

// 模板用字符串 ref="formRef" 反向绑定该 Ref，脚本侧不直接读取；
// noUnusedLocals 不把字符串 ref 计入「已使用」，故显式取值。
void formRef
</script>

<style scoped>
/* 模板选择器：下拉项右侧展示「协议 · N 点位」，输入框下一行解释模板作用 */
.tpl-opt-meta {
  float: right;
  margin-left: 16px;
  font-size: 0.75rem;
  color: var(--text-placeholder);
}
.tpl-hint {
  margin-top: 4px;
  font-size: 0.75rem;
  line-height: 1.5;
  color: var(--text-secondary);
}
.tpl-hint--err {
  color: var(--text-danger);
}
/* 就地新建模板：与就地新建总线同一套浅色区块样式，不做二级弹窗 */
.tpl-actions {
  margin-top: 2px;
}
.quick-tpl {
  width: 100%;
  margin-top: 8px;
  padding: 10px 12px;
  border: 1px dashed var(--border-light);
  border-radius: var(--radius-card);
  background: var(--bg-fill);
}
.quick-tpl__title {
  margin-bottom: 8px;
  font-size: 0.8125rem;
  font-weight: 600;
}
.quick-tpl__row {
  display: grid;
  grid-template-columns: 72px minmax(0, 1fr);
  align-items: center;
  gap: 8px;
  margin-bottom: 8px;
}
.quick-tpl__label {
  font-size: 0.75rem;
  color: var(--text-secondary);
}
.quick-tpl__actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
}
/* 就地新建总线：嵌在总线字段下方的浅色区块，不做二级弹窗 */
.bus-inline-actions {
  margin-top: 2px;
}
.quick-bus {
  width: 100%;
  margin-top: 8px;
  padding: 10px 12px;
  border: 1px dashed var(--border-light);
  border-radius: var(--radius-card);
  background: var(--bg-fill);
}
</style>

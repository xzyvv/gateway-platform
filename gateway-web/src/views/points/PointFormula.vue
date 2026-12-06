<template>
  <div class="vp">
    <SectionHeader title="虚拟点位" icon="Operation" />

    <el-alert
      type="info"
      show-icon
      :closable="false"
      title="虚拟点位由网关实时求值"
      description="公式在采集流水线中按周期求值，派生量与普通点位一同上报（支持引用其它虚拟点位）。本页「公式校验」为浏览器端预演，「重算」会触发一次真实求值。"
      style="margin-bottom: 16px"
    />

    <div class="top-bar">
      <el-button type="primary" @click="openCreate"><el-icon><Plus /></el-icon> 新建虚拟点位</el-button>
      <el-button @click="load"><el-icon><Refresh /></el-icon> 刷新</el-button>
    </div>

    <DataTable
      :data="points"
      :columns="pointColumns"
      row-key="id"
      stripe
      :loading="loading"
      empty-text="暂无虚拟点位"
    />

    <!-- 宽屏：公式、引用点与校验结果需要同屏对照，放右侧常驻检查器 -->
    <SideInspector
      v-if="inspectorMode !== 'dialog' && showForm"
      :title="isEdit ? '编辑虚拟点位' : '新建虚拟点位'"
      subtitle="公式由网关实时求值；保存前可先看引用点与语法校验"
      @close="formGuard.close()"
    >
      <PointFormulaForm :form="form" :devices="devices" :refs="refs" :check-result="checkResult" />
      <template #footer>
        <el-button @click="formGuard.close()">取消</el-button>
        <el-button type="primary" :loading="saving" :disabled="!checkResult.valid || saving" @click="save">保存</el-button>
      </template>
    </SideInspector>

    <!-- 窄屏保留弹窗；表单体与底部动作共用，避免两套校验口径 -->
    <el-dialog
      v-if="inspectorMode === 'dialog'"
      v-model="showForm"
      :title="isEdit ? '编辑虚拟点位' : '新建虚拟点位'"
      width="560px"
      :before-close="formGuard.beforeClose"
    >
      <PointFormulaForm :form="form" :devices="devices" :refs="refs" :check-result="checkResult" />
      <template #footer>
        <el-button @click="formGuard.close()">取消</el-button>
        <el-button type="primary" :loading="saving" :disabled="!checkResult.valid || saving" @click="save">保存</el-button>
      </template>
    </el-dialog>
  </div>
</template>

<script setup lang="ts">
import { ref, reactive, computed, onMounted, h } from 'vue'
import { useRoute } from 'vue-router'
import { ElButton,  ElTag } from 'element-plus'
import { ElMessage } from '@/utils/ui/feedbackMessage'
import { confirmDelete } from '@/utils/ui/confirm'
import { useDialogDirtyGuard } from '@/composables/core/useDialogDirtyGuard'
import { useInspectorMode } from '@/composables/core/useInspector'
import SideInspector from '@/views/layout/SideInspector.vue'
import PointFormulaForm from './PointFormulaForm.vue'
import { useErrorDisplay } from '@/composables/core/useErrorDisplay'
import {Plus, Refresh} from '@element-plus/icons-vue'
import {
  listVirtualPointsView,
  createVirtualPointView,
  updateVirtualPointView,
  deleteVirtualPoint,
  recalcVirtualPointView,
  type VirtualPointViewV,
} from '@/api/acquisition/pointsOps'
import { validateFormula, extractPointRefs } from '@/utils/device/formulaEngine'
import { virtualPointEvalUi } from '@/utils/health/virtualPointStatus'
import { listDevices } from '@/api/acquisition/devices'
import type { ColumnDef } from '@/components/DataTable.vue'
import { actionColumn } from '@/composables/core/commonColumns'

const route = useRoute()
const points = ref<VirtualPointViewV[]>([])
const devices = ref<{ id: string; name: string }[]>([])
const loading = ref(false)
const showForm = ref(false)
const isEdit = ref(false)
const editId = ref('')
/** 虚拟点位保存中：网关写接口往返期间禁用保存按钮，避免重复提交生成多个点位 */
const saving = ref(false)
const { showToast } = useErrorDisplay()

const form = reactive({ name: '', deviceId: '', formula: '', unit: '', decimals: 2, enabled: true })

const refs = computed(() => form.formula ? extractPointRefs(form.formula) : [])
const checkResult = computed(() => form.formula ? validateFormula(form.formula) : { valid: false })

// 未保存更改守卫：虚拟点位弹窗。弹窗级拦 X/ESC/取消；scope 桥接路由级注册表，
// 弹窗开着跳路由 / 切 Hub tab 仍被 router.beforeEach / HubShell 拦截。
const formGuard = useDialogDirtyGuard(showForm, () => form, { scope: route.path })
/** 宽屏在第三栏编辑；测试/窄屏由 useInspectorMode 回退原弹窗 */
const inspectorMode = useInspectorMode()

async function load() {
  loading.value = true
  try {
    points.value = await listVirtualPointsView()
    devices.value = await listDevices()
  } catch (e) {
    // 列表/设备拉取失败同样要可见，避免「空白表格」被当成没有虚拟点位
    showToast(e, '加载虚拟点位失败')
  } finally { loading.value = false }
}

function openCreate() {
  isEdit.value = false
  Object.assign(form, { name: '', deviceId: '', formula: '', unit: '', decimals: 2, enabled: true })
  showForm.value = true
}

function edit(p: VirtualPointViewV) {
  isEdit.value = true
  editId.value = p.id
  Object.assign(form, { name: p.name, deviceId: p.deviceId, formula: p.formula, unit: p.unit, decimals: p.decimals, enabled: p.enabled })
  showForm.value = true
}

async function save() {
  if (!form.name.trim()) { ElMessage.warning('请输入名称'); return }
  if (!form.deviceId) { ElMessage.warning('请选择设备'); return }
  if (!checkResult.value.valid) { ElMessage.warning('公式语法错误'); return }
  const payload = {
    name: form.name,
    device_id: form.deviceId,
    formula: form.formula,
    unit: form.unit,
    decimals: form.decimals,
    enabled: form.enabled,
  }
  saving.value = true
  try {
    if (isEdit.value) {
      try {
        await updateVirtualPointView(editId.value, payload)
        ElMessage.success('已更新')
      } catch (e) {
        // 写操作全局静默（拦截器只留痕），必须给出可见提示，否则用户以为保存成功
        showToast(e, '保存虚拟点位失败')
        return
      }
    } else {
      try {
        await createVirtualPointView(payload)
        ElMessage.success('已创建')
      } catch (e) {
        showToast(e, '新增虚拟点位失败')
        return
      }
    }
    showForm.value = false
    load()
  } finally {
    saving.value = false
  }
}

async function recalc(p: VirtualPointViewV) {
  try {
    const r = await recalcVirtualPointView(p.id)
    // 重算为真实求值：有错即报错；无错即给出计算值
    if (r.error) ElMessage.error(`重算失败: ${r.error}`)
    else if (r.value != null) ElMessage.success(`重算结果: ${r.value}`)
    else ElMessage.warning('重算未产出数值')
  } catch (e) {
    showToast(e, '重算虚拟点位失败')
  }
  load()
}

/**
 * 求值状态分类（后端把「尚未求值」也放在 `error` 字段如实上报，前端必须区分，
 * 否则刚建的点位会被标成红色「求值异常」，误导运维）：
 * 见 `utils/virtualPointStatus.ts`。
 */
async function remove(p: VirtualPointViewV) {
  if (!(await confirmDelete(p.name))) return
  try {
    await deleteVirtualPoint(p.id)
    ElMessage.success('已删除')
    load()
  } catch (e) {
    showToast(e, '删除虚拟点位失败')
  }
}

const pointColumns: ColumnDef<VirtualPointViewV>[] = [
  { key: 'name', title: '名称', width: 140 },
  {
    key: 'formula',
    title: '公式',
    minWidth: 240,
    ellipsis: true,
    cell: (row) => h('code', { class: 'formula' }, row.formula),
  },
  {
    key: 'lastValue',
    title: '当前值',
    width: 120,
    cell: (row) => {
      if (row.lastValue !== null) return h('span', { class: 'value' }, `${row.lastValue} ${row.unit}`)
      // 无值时展示引擎侧的真实原因（未求值 / 引用缺失 / 公式非法 / 已停用）
      if (row.error) return h('span', { class: 'error' }, row.error)
      return h('span', { class: 'placeholder' }, '等待采集数据')
    },
  },
  { key: 'unit', title: '单位', width: 80 },
  {
    key: 'enabled',
    title: '状态',
    width: 100,
    cell: (row) => {
      const ui = virtualPointEvalUi(row)
      return h(ElTag, { size: 'small', type: ui.type, effect: 'dark', round: true }, () => ui.text)
    },
  },
  actionColumn<VirtualPointViewV>({
    width: 200,
    fixed: 'right',
    // 操作列包一层容器：DataTable 对非 VNode 会做 String() 化
    cell: (row) =>
      h('div', null, [
        h(ElButton, { size: 'small', type: 'success', link: true, onClick: () => recalc(row) }, () => '重算'),
        h(ElButton, { size: 'small', type: 'primary', link: true, onClick: () => edit(row) }, () => '编辑'),
        h(ElButton, { size: 'small', type: 'danger', link: true, onClick: () => remove(row) }, () => '删除'),
      ]),
  }),
]

onMounted(load)
</script>

<style scoped>
.vp { padding: 0px; }
.top-bar { display: flex; gap: 8px; margin-bottom: 12px; }
.formula { font-family: monospace; background: var(--bg-fill); padding: 2px 6px; border-radius: var(--radius-small); font-size: 0.75rem; }
.value { font-weight: 600; color: var(--color-primary); }
.error { color: var(--text-danger); font-size: 0.75rem; }
</style>

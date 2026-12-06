<template>
  <div class="dev-tpl">
    <SectionHeader title="设备模板" icon="Collection" />

    <div class="top-bar">
      <el-button type="primary" @click="openCreate"><el-icon><Plus /></el-icon> 新建模板</el-button>
      <el-button @click="load"><el-icon><Refresh /></el-icon> 刷新</el-button>
    </div>

    <DataTable
      :data="templates"
      :columns="tplColumns"
      row-key="name"
      :loading="loading"
      stripe
    >
      <template #empty>
        <empty-state description="暂无模板，新建模板可批量复用设备点位配置" :image-size="80">
          <el-button type="primary" size="small" @click="openCreate">新建模板</el-button>
        </empty-state>
      </template>
    </DataTable>

    <!-- 宽屏：模板点位多，第三栏内按行折行编辑，可与模板清单对照 -->
    <SideInspector
      v-if="inspectorMode !== 'dialog' && showCreate"
      :title="editing ? '编辑设备模板' : '新建设备模板'"
      subtitle="点位较多时可在检查器内滚动；模板保存后可用于批量创建设备"
      @close="closeEditor"
    >
      <DeviceTemplateForm :form="form" @add-point="addPoint" @remove-point="removePoint" />
      <template #footer>
        <el-button @click="closeEditor">取消</el-button>
        <el-button type="primary" :loading="creating" :disabled="creating" @click="save">{{ editing ? '保存' : '创建' }}</el-button>
      </template>
    </SideInspector>

    <!-- 窄屏保留宽弹窗；关闭时清空草稿，行为与旧实现一致 -->
    <el-dialog
      v-if="inspectorMode === 'dialog'"
      :close-on-click-modal="false"
      v-model="showCreate"
      :title="editing ? '编辑设备模板' : '新建设备模板'"
      width="1080px"
      :before-close="createGuard.beforeClose"
      @close="form.name = ''; form.description = ''; form.points = []"
    >
      <DeviceTemplateForm :form="form" @add-point="addPoint" @remove-point="removePoint" />
      <template #footer>
        <el-button @click="createGuard.close">取消</el-button>
        <el-button type="primary" :loading="creating" :disabled="creating" @click="save">{{ editing ? '保存' : '创建' }}</el-button>
      </template>
    </el-dialog>
  </div>
</template>

<script setup lang="ts">
import { ref, reactive, onMounted, h } from 'vue'
import { useRouter } from 'vue-router'
import { ElButton, } from 'element-plus'
import { ElMessage } from '@/utils/ui/feedbackMessage'
import { confirmDelete } from '@/utils/ui/confirm'
import {Plus, Refresh} from '@element-plus/icons-vue'
import type { ColumnDef } from '@/components/DataTable.vue'
import { actionColumn } from '@/composables/core/commonColumns'
import {
  listTemplates, saveTemplate, deleteTemplate,
  type DeviceTemplate, type TemplatePoint,
} from '@/api/acquisition/templates'
import { formatDateTime } from '@/utils/time/datetime'
import { useDialogDirtyGuard } from '@/composables/core/useDialogDirtyGuard'
import { useInspectorMode } from '@/composables/core/useInspector'
import SideInspector from '@/views/layout/SideInspector.vue'
import DeviceTemplateForm from './DeviceTemplateForm.vue'
import { useErrorDisplay } from '@/composables/core/useErrorDisplay'

/** 表单点位类型：在 API TemplatePoint 基础上补充表单所需字段 */
interface FormPoint extends TemplatePoint {
  /** 表单编辑的是 0 基寄存器偏移（后端 default_address），不是 5 位展示地址 */
  address: string
  function_code: number
  unit: string
  data_type: string
  ct_ratio: number | null
  pt_ratio: number | null
  /**
   * 表单内唯一标识，仅用于 Vue 的 v-for key。
   *
   * 不能用 index 当 key：点位行可被删除，删中间一行时 index 会整体前移，
   * Vue 复用了错误的 DOM，输入框里已填的值会错位到隔壁行。
   * 该字段不提交后端（保存时只挑业务字段）。
   */
  _uid: number
}

/** 表单内 uid 计数器（只增不减，删除行不影响已有 uid） */
let formPointUid = 0

const templates = ref<DeviceTemplate[]>([])
const loading = ref(false)
const router = useRouter()
const showCreate = ref(false)
/** 编辑态：与「点位模板」页合并后，同一份 DeviceTemplate 实体在此页完成增/改/删 */
const editing = ref(false)
/** 模板创建中：网关写接口往返期间禁用按钮，避免重复提交生成多个模板 */
const creating = ref(false)
const { showToast } = useErrorDisplay()

function emptyPoint(): FormPoint {
  return {
    name: '',
    address: '0',
    function_code: 3,
    data_type: 'u16',
    unit: '',
    ct_ratio: null,
    pt_ratio: null,
    _uid: ++formPointUid,
  }
}

function emptyForm() {
  return {
    name: '', description: '', protocol: 'modbus',
    /** 模板默认采集周期（秒）：设备未显式配置 interval 时按此值展开 */
    defaultInterval: 1,
    points: [emptyPoint()] as FormPoint[],
  }
}

const form = reactive(emptyForm())

// 模板编辑未保存修改守卫：弹窗 X/ESC 与检查器取消/关闭共用同一基线。
const createGuard = useDialogDirtyGuard(showCreate, () => form)
const inspectorMode = useInspectorMode()

/** 检查器没有 el-dialog 的 @close 钩子，用户确认放弃后需显式清空草稿。 */
async function closeEditor(): Promise<void> {
  await createGuard.close()
  if (!showCreate.value) Object.assign(form, emptyForm())
}

function removePoint(index: number): void {
  form.points.splice(index, 1)
}

// 模板表统一走 DataTable：列顺序/宽度与迁移前保持一致
const tplColumns: ColumnDef<DeviceTemplate>[] = [
  { key: 'name', title: '模板名称', minWidth: 160 },
  { key: 'description', title: '描述', minWidth: 200, ellipsis: true },
  { key: 'protocol', title: '协议', width: 100 },
  { key: 'points', title: '点位数', width: 90, cell: (row) => row.points.length },
  {
    key: 'createdAt',
    title: '创建时间',
    width: 170,
    cell: (row) =>
      row.createdAt
        ? formatDateTime(row.createdAt as number)
        : '-',
  },
  actionColumn<DeviceTemplate>({
    width: 220,
    fixed: 'right',
    cell: (row) => [
      h(ElButton, { size: 'small', type: 'primary', link: true, onClick: () => openEdit(row) }, () => '编辑'),
      h(ElButton, { size: 'small', type: 'primary', link: true, onClick: () => applyTemplate(row) }, () => '用此模板新建设备'),
      h(ElButton, { size: 'small', type: 'danger', link: true, onClick: () => remove(row) }, () => '删除'),
    ],
  }),
]

function addPoint() {
  // 地址默认接着上一行递增，避免新增点位还要自己数偏移
  const next = emptyPoint()
  next.address = String(form.points.length)
  form.points.push(next)
}

async function load() {
  loading.value = true
  try { templates.value = await listTemplates() } catch (e) { showToast(e, '加载设备模板失败') } finally { loading.value = false }
}

function openCreate() {
  editing.value = false
  Object.assign(form, emptyForm())
  showCreate.value = true
}

/** 编辑既有模板：后端 /api/templates 以 name 为键覆盖，故保存即更新 */
function openEdit(t: DeviceTemplate) {
  editing.value = true
  form.name = t.name
  form.description = String(t.description ?? '')
  form.protocol = t.protocol || 'modbus'
  // 默认采集周期：后端字段为 default_interval，历史模板可能缺失 → 兜底 1 秒
  form.defaultInterval = Number(t.default_interval ?? 1)
  // 用展开运算保留表单未编辑的字段（unit/scale/offset/formula/deadband…），
  // 否则「编辑模板再保存」会把这些字段整体抹掉，等于静默破坏模板
  form.points = (Array.isArray(t.points) ? t.points : []).map((p) => ({
    ...p,
    // 每行补一个新的表单内 key（后端数据没有 _uid）
    _uid: ++formPointUid,
    name: String(p.name ?? ''),
    address: String(p.default_address ?? p.address ?? ''),
    function_code: Number(p.function_code ?? 3),
    data_type: String(p.data_type ?? 'u16'),
    unit: String(p.unit ?? ''),
    ct_ratio: p.ct_ratio == null ? null : Number(p.ct_ratio),
    pt_ratio: p.pt_ratio == null ? null : Number(p.pt_ratio),
  }))
  if (form.points.length === 0) form.points = [emptyPoint()]
  showCreate.value = true
}

async function save() {
  if (!form.name.trim()) { ElMessage.warning('请输入模板名称'); return }
  if (form.points.some((p) => !p.name.trim())) { ElMessage.warning('请填写所有点位名称'); return }
  // 变比必须 > 0：0 会把一次侧值乘成 0，负数会反号；留空表示不启用
  for (const p of form.points) {
    const invalid = (p.ct_ratio != null && !(Number(p.ct_ratio) > 0))
      || (p.pt_ratio != null && !(Number(p.pt_ratio) > 0))
    if (invalid) {
      ElMessage.warning(`${p.name.trim() || '点位'} 的 CT/PT 变比必须大于 0（无需变比请留空）`)
      return
    }
  }
  creating.value = true
  try {
    // F-01：后端 DeviceTemplate 的契约是 protocol / default_interval 必填，
    // 点位字段名为 default_address（不是 address）、data_id（不是 register_type）。
    // 旧提交体既缺 default_interval，又用错点位字段名，另外还缺 vendor/model，
    // 结果整份反序列化失败——「新建模板」实际不可用。
    const payload: DeviceTemplate = {
      name: form.name.trim(),
      vendor: '',
      model: '',
      // Option<String>：留空就不写，避免把空串当成有效描述
      description: form.description.trim() || undefined,
      protocol: form.protocol,
      default_interval: form.defaultInterval,
      points: form.points.map((p) => {
        const addr = p.address.trim() === '' ? undefined : Number(p.address)
        // _uid 只是表单内的 v-for key，不属于后端契约，提交前摘掉
        const { _uid: _uidForKey, ...business } = p
        void _uidForKey
        return {
          // 展开保留表单未编辑的字段（unit/scale/offset/register_count/function_code…），
          // 否则编辑模板再保存会把它们整体抹掉
          ...business,
          name: p.name.trim(),
          address: p.address,
          default_address: addr,
          data_type: p.data_type || undefined,
          ct_ratio: p.ct_ratio ?? undefined,
          pt_ratio: p.pt_ratio ?? undefined,
        }
      }),
    }
    await saveTemplate(payload)
    ElMessage.success(editing.value ? '已保存' : '已创建')
    showCreate.value = false
    Object.assign(form, emptyForm())
    load()
  } catch (e) {
    // 写操作全局静默（拦截器只留痕），必须给出可见提示，否则用户以为保存成功
    showToast(e, editing.value ? '保存设备模板失败' : '创建设备模板失败')
  } finally {
    creating.value = false
  }
}

async function remove(t: DeviceTemplate) {
  if (!(await confirmDelete(t.name))) return
  try {
    await deleteTemplate(t.name)
    ElMessage.success('已删除')
    load()
  } catch (e) {
    showToast(e, '删除设备模板失败')
  }
}

function applyTemplate(t: DeviceTemplate) {
  // S7: 原名「应用到新设备」只弹一条 toast，什么都不做，名不副实。
  // 现改为真正跳到设备页并带出预填参数：新增设备弹窗自动打开且模板已选好。
  // tab 必须显式指回「设备清单」：设备模板本身是 DeviceHub 的一个页签，
  // 只改 query 不切 tab 的话 DeviceList 不会挂载，弹窗自然打不开（实测踩到）。
  void router.push({
    path: '/devices',
    query: { tab: 'devices', action: 'create', template: t.name },
  })
}

onMounted(load)
</script>

<style scoped>
.dev-tpl { padding: 0px; }
.top-bar { display: flex; gap: 8px; margin-bottom: 12px; }
</style>

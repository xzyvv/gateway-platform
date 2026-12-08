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

    <!-- 模板编辑：宽屏进第三栏（点位多时可滚动、与模板清单对照），窄屏用宽弹窗；
         标题、footer、未保存守卫与关闭清草稿只写一份（见 EditSurface） -->
    <EditSurface
      v-model="showCreate"
      :title="editing ? '编辑设备模板' : '新建设备模板'"
      subtitle="点位较多时可在检查器内滚动；模板保存后可用于批量创建设备"
      width="1080px"
      :close-on-click-modal="false"
      :guard="createGuard"
      :on-close="clearDraft"
    >
      <DeviceTemplateForm :form="form" @add-point="addPoint" @remove-point="removePoint" />
      <template #footer>
        <el-button @click="createGuard.close()">取消</el-button>
        <el-button type="primary" :loading="creating" :disabled="creating" @click="save">{{ editing ? '保存' : '创建' }}</el-button>
      </template>
    </EditSurface>
  </div>
</template>

<script setup lang="ts">
import { ref, reactive, onMounted, h } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { ElButton, } from 'element-plus'
import { ElMessage } from '@/utils/ui/feedbackMessage'
import { confirmDelete } from '@/utils/ui/confirm'
import {Plus, Refresh} from '@element-plus/icons-vue'
import type { ColumnDef } from '@/components/DataTable.vue'
import { actionColumn } from '@/composables/core/commonColumns'
import {
  listTemplates, saveTemplate, deleteTemplate,
  type DeviceTemplate,
} from '@/api/acquisition/templates'
import {
  appendTemplatePoint,
  buildTemplatePayload,
  createTemplateDraft,
  templateDraftOf,
  validateTemplateDraft,
} from '@/composables/devices/useDevices/templateDraft'
import { formatDateTime } from '@/utils/time/datetime'
import { useDialogDirtyGuard } from '@/composables/core/useDialogDirtyGuard'
import EditSurface from '@/components/EditSurface.vue'
import DeviceTemplateForm from './DeviceTemplateForm.vue'
import { useErrorDisplay } from '@/composables/core/useErrorDisplay'

const templates = ref<DeviceTemplate[]>([])
const loading = ref(false)
const router = useRouter()
const showCreate = ref(false)
/** 编辑态：与「点位模板」页合并后，同一份 DeviceTemplate 实体在此页完成增/改/删 */
const editing = ref(false)
/** 模板创建中：网关写接口往返期间禁用按钮，避免重复提交生成多个模板 */
const creating = ref(false)
const { showToast } = useErrorDisplay()

const form = reactive(createTemplateDraft())

// 模板编辑未保存修改守卫：弹窗 X/ESC 与检查器取消/关闭共用同一基线。
// scope 桥接路由级注册表：表单开着切 Hub 页签 / 跳路由同样会被拦，
// 否则「关弹窗有确认、切走页签静默丢失」是同一个功能两种行为。
const route = useRoute()
const createGuard = useDialogDirtyGuard(showCreate, () => form, { scope: route.path })

/** 关闭后清空草稿：弹窗与检查器同一口径（EditSurface 在两种形态下都会回调） */
function clearDraft(): void {
  Object.assign(form, createTemplateDraft())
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
  appendTemplatePoint(form)
}

async function load() {
  loading.value = true
  try { templates.value = await listTemplates() } catch (e) { showToast(e, '加载设备模板失败') } finally { loading.value = false }
}

function openCreate() {
  editing.value = false
  Object.assign(form, createTemplateDraft())
  showCreate.value = true
}

/** 编辑既有模板：后端 /api/templates 以 name 为键覆盖，故保存即更新 */
function openEdit(t: DeviceTemplate) {
  editing.value = true
  // 用展开运算保留表单未编辑的字段（unit/scale/offset/formula/deadband…），
  // 否则「编辑模板再保存」会把这些字段整体抹掉，等于静默破坏模板
  Object.assign(form, templateDraftOf(t))
  showCreate.value = true
}

async function save() {
  if (!form.name.trim()) { ElMessage.warning('请输入模板名称'); return }
  const invalid = validateTemplateDraft(form)
  if (invalid) { ElMessage.warning(invalid); return }
  creating.value = true
  try {
    await saveTemplate(buildTemplatePayload(form))
    ElMessage.success(editing.value ? '已保存' : '已创建')
    showCreate.value = false
    Object.assign(form, createTemplateDraft())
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

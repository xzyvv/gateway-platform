/**
 * 设备模板草稿：点位行模型、校验与提交体构建。
 *
 * 「设备管理 › 设备模板」与设备表单里的「就地新建模板」共用同一份草稿与提交体：
 * 点位字段名（`default_address` 而不是 `address`）、必填项（protocol / default_interval）
 * 与 CT/PT 变比校验只在这里收敛一次，避免两个入口各写一套后再次漂移。
 */
import type { DeviceTemplate, TemplatePoint } from '@/api/acquisition/templates'

/** 表单点位行：在 API TemplatePoint 基础上补充表单所需字段 */
export interface TemplateFormPoint extends TemplatePoint {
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

/** 模板表单草稿（DeviceTemplateForm 的 form 形状） */
export interface TemplateDraft {
  name: string
  description: string
  protocol: string
  /** 模板默认采集周期（秒）：设备未显式配置 interval 时按此值展开 */
  defaultInterval: number
  points: TemplateFormPoint[]
}

/** 表单内 uid 计数器（只增不减，删除行不影响已有 uid） */
let formPointUid = 0

/** 空点位行 */
export function emptyTemplatePoint(): TemplateFormPoint {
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

/** 模板页草稿：默认带一行空点位（保存时要求每个点位都有名称） */
export function createTemplateDraft(): TemplateDraft {
  return {
    name: '',
    description: '',
    protocol: 'modbus',
    defaultInterval: 1,
    points: [emptyTemplatePoint()],
  }
}

/** 就地新建草稿：默认不带点位行，允许先建空模板再补点位 */
export function createBlankTemplateDraft(): TemplateDraft {
  return { ...createTemplateDraft(), points: [] }
}

/** 追加一行点位：地址默认接着上一行递增，避免新增点位还要自己数偏移 */
export function appendTemplatePoint(draft: TemplateDraft): void {
  const next = emptyTemplatePoint()
  next.address = String(draft.points.length)
  draft.points.push(next)
}

/** 既有模板 → 表单草稿（编辑态） */
export function templateDraftOf(t: DeviceTemplate): TemplateDraft {
  const points = (Array.isArray(t.points) ? t.points : []).map((p) => ({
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
  return {
    name: t.name,
    description: String(t.description ?? ''),
    protocol: t.protocol || 'modbus',
    // 历史模板可能缺 default_interval → 兜底 1 秒
    defaultInterval: Number(t.default_interval ?? 1),
    // 无点位的模板自动补一行，避免保存时被「点位名称为空」卡死
    points: points.length > 0 ? points : [emptyTemplatePoint()],
  }
}

/**
 * 草稿校验（不含模板名称，名称由各入口自己判重）。
 * @returns 需要提示给用户的原因；通过时返回空串
 */
export function validateTemplateDraft(draft: TemplateDraft): string {
  if (draft.points.some((p) => !p.name.trim())) return '请填写所有点位名称'
  // 变比必须 > 0：0 会把一次侧值乘成 0，负数会反号；留空表示不启用
  for (const p of draft.points) {
    const invalid = (p.ct_ratio != null && !(Number(p.ct_ratio) > 0))
      || (p.pt_ratio != null && !(Number(p.pt_ratio) > 0))
    if (invalid) {
      return `${p.name.trim() || '点位'} 的 CT/PT 变比必须大于 0（无需变比请留空）`
    }
  }
  return ''
}

/**
 * 草稿 → 后端提交体。
 *
 * F-01：后端 DeviceTemplate 的契约是 protocol / default_interval 必填，
 * 点位字段名为 default_address（不是 address）；空地址不下发 0，交给后端默认。
 */
export function buildTemplatePayload(draft: TemplateDraft): DeviceTemplate {
  return {
    name: draft.name.trim(),
    vendor: '',
    model: '',
    // Option<String>：留空就不写，避免把空串当成有效描述
    description: draft.description.trim() || undefined,
    protocol: draft.protocol,
    default_interval: draft.defaultInterval,
    points: draft.points.map((p) => {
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
}

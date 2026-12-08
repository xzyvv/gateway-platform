/**
 * 守护测试：Hub 内的每个页签都必须能被侧栏搜索按页签文字搜到（P2 #2）。
 *
 * 历史问题：Hub 页签共 96 个，而搜索索引只登记了部分入口。搜索只匹配
 * title / subtitle / alias，因此「索引指向了该 tab，但标题与页签标签不同名」
 * 同样等于搜不到——现场表现为：用户看着页签上的字（如「设备清单」）敲进搜索框，
 * 结果空空如也，只能靠鼠标在多级菜单里翻找。
 *
 * 本测试从各 Hub 源文件里解析出真实的页签定义（name + label），
 * 逐个断言存在一条索引项能按该 label 搜到并跳转到对应路径。
 */

import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { navIndexItems } from './navIndex'
import { canAccessPath } from '@/router/access/tabPermissions'

interface HubTab {
  /** Hub 路由前缀 */
  route: string
  /** 页签内部 name（对应 ?tab= 参数） */
  name: string
  /** 页签上显示的文字（用户会照着这个字搜索） */
  label: string
}

/** Hub 源文件 → 路由前缀（16 → 9：点位读写已是一级页面，不再算 Hub；概览已纳入 Hub 壳） */
const HUB_ROUTES: Record<string, string> = {
  'overview/OverviewHub.vue': '/overview',
  'system/SystemHub.vue': '/system',
  'system/config/ConfigHub.vue': '/system/config',
  'devices/DeviceHub.vue': '/devices',
  'points/PointHub.vue': '/points',
  'acquisition/ProtocolConsoleHub.vue': '/acquisition/console',
  'ops/OpsHub.vue': '/ops',
  'data/DataPipelineHub.vue': '/data',
  'uplink/UplinkHub.vue': '/uplink',
}

const VIEWS_DIR = resolve(__dirname, '../../../views')

/** 解析 Hub 源文件里的页签定义 */
function parseHubTabs(): HubTab[] {
  const tabs: HubTab[] = []
  for (const [file, route] of Object.entries(HUB_ROUTES)) {
    const src = readFileSync(resolve(VIEWS_DIR, file), 'utf8')
    // 形如 { name: 'devices', label: '设备清单', ... }
    const re = /\{\s*name:\s*'([a-z0-9-]+)'\s*,\s*label:\s*'([^']+)'/g
    let m: RegExpExecArray | null
    while ((m = re.exec(src)) !== null) {
      tabs.push({ route, name: m[1]!, label: m[2]! })
    }
  }
  return tabs
}

const hubTabs = parseHubTabs()

describe('侧栏搜索索引', () => {
  it('解析到 Hub 页签定义（防止正则失效导致本测试假通过）', () => {
    // W1 下线 4 个页签（用户与角色 / 数据插值 / 基线对比 / 波形观测）后为 76；
    // W2-#13 上行三页合并为两页（上行通道 + 上行通道参数 + 上行服务状态 → 上行配置 / 上行状态）再减 1；
    // 第一阶段 A5/A6/A7 三个独立页并入宿主页（帧解析→报文编辑 / 异常码速查→连接测试 / 资产台账→设备详情）再减 3
    // B5 参数同步/限流并入宿主页再减 2
    // 第三阶段 C1 三个协议 Hub 合并为「协议调试台」：页签 4+3+4=11 全部保留，数量不变
    // 第 1 期冗余收口：16 个 Hub 壳页合并为 10 个（页签全部保留，仅 system 的日志与运维分组归并），数量不变
    // 第 3 批（可选）：批量命令并入点位读写、从站模拟降级为从站扫描页内工具，页签 45 → 43
    // P0 整合：采集调优 Hub 下线、从站探测/批量接入/运行观测/自动化/安全凭据/平台外设 6 组合并，43 → 36
    // 第二批：点位工具收进清单页抽屉（-1）、实时日志与配置审计合并为「日志与审计」（-1），36 → 34
    // Step 8：上行测试收进上行配置页的工具栏抽屉（-1），34 → 33
    // 第三批：点位读写去掉 HubShell（单能力一级页面，页内分段），页签 33 → 32
    // P1 三处结构性合并后为 29；采集域合一将点位读写并入协议调试台（+1 个 Hub 页签）。
    // FE-13：报文捕获 / 报文编辑 / 单步调试合并为「报文调试」一个页签（3 → 1），31 → 29。
    // 接入工作台从配置 Hub 的运行时注入页签归位为设备 Hub 的静态页签：总数不变，仍为 29。
    // C2：概览纳入 Hub 壳，运行总览 / 实时数据由独立路由页变为两个页签（+2），29 → 31。
    // R9：从站探测并入「运维监控 › 连通与探测」页内分段（-1），31 → 30。
    expect(hubTabs.length).toBe(30)
    expect(hubTabs.filter((tab) => tab.name === 'quick-setup')).toHaveLength(1)
    expect(hubTabs.find((tab) => tab.name === 'quick-setup')?.route).toBe('/devices')
  })

  it('每个 Hub 页签都能按页签文字搜到', () => {
    const unreachable: string[] = []
    for (const tab of hubTabs) {
      const withTab = `${tab.route}?tab=${tab.name}`
      const label = tab.label.toLowerCase()
      // 命中条件：存在一条索引项指向该页签（或该 Hub 的裸路径），
      // 且该项的 title/alias/subtitle 包含页签文字
      const hit = navIndexItems.some((cmd) => {
        if (cmd.target !== withTab && cmd.target !== tab.route) return false
        const keys = [cmd.title, cmd.alias, cmd.subtitle]
          .filter((s): s is string => Boolean(s))
          .map((s) => s.toLowerCase())
        return keys.some((k) => k.includes(label) || label.includes(k))
      })
      if (!hit) unreachable.push(`${tab.route}?tab=${tab.name} 「${tab.label}」`)
    }
    expect(unreachable, `以下页签在侧栏搜索里搜不到：\n${unreachable.join('\n')}`).toEqual([])
  })

  it('指向页内区块的索引带 sub，落地即可定位目标区块', () => {
    const target = (id: string) => navIndexItems.find((c) => c.id === id)?.target ?? ''
    // 上行配置页：sub 控制折叠区展开（UplinkConfig / useSectionOpen）
    expect(target('nav-protocol-convert')).toContain('sub=protocol-convert')
    // 通信参数（含旧「采集调优」叫法）至少要把分节选中，不能落在默认「总线」分节
    expect(target('nav-comm-params')).toContain('sub=comm-params')
    // 页内定位参数只有 sub 一种：索引里不得再出现已收敛的 section
    for (const item of navIndexItems) {
      expect(item.target, `${item.id} 不应再使用 section 参数`).not.toContain('section=')
    }
  })

  it('索引项 target 唯一（同址只留一条入口，其余叫法降为别名）', () => {
    // R6：同一地址登记两条会让搜索命中两个入口，用户以为有两个功能。
    // 需要多个叫法时写进同一条的 alias，不要复制条目。
    const byTarget = new Map<string, string[]>()
    for (const item of navIndexItems) {
      const ids = byTarget.get(item.target) ?? []
      ids.push(item.id)
      byTarget.set(item.target, ids)
    }
    const dupes = [...byTarget.entries()]
      .filter(([, ids]) => ids.length > 1)
      .map(([target, ids]) => `${target} ← ${ids.join(' / ')}`)
    expect(dupes, `以下 target 重复登记：\n${dupes.join('\n')}`).toEqual([])
  })

  it('点位导入归位清单后，旧批量导入深链与搜索别名仍保留', () => {
    const entry = navIndexItems.find((item) => item.id === 'nav-devices-batch-import')
    expect(entry?.target).toBe('/devices?tab=batch-import')
    expect(entry?.alias).toContain('点位批量导入')
    expect(entry?.alias).toContain('CSV 批量导入')
    // 旧书签 /devices/batch-import 仍由路由重定向到上述 query（routes.spec 快照同步守护）。
  })

  it('索引项 id 唯一', () => {
    const ids = navIndexItems.map((c) => c.id)
    expect(new Set(ids).size).toBe(ids.length)
  })

  it('索引项都有 target', () => {
    for (const cmd of navIndexItems) {
      expect(cmd.target, `索引项 ${cmd.id} 缺少 target`).toBeTruthy()
    }
  })

  it('索引项主标题唯一', () => {
    const titles = navIndexItems.map((c) => c.title)
    const dupes = titles.filter((title, index) => titles.indexOf(title) !== index)
    expect(dupes, `以下主标题重复，搜索会同时命中多个入口：${dupes.join('、')}`).toEqual([])
  })

  it('索引别名的每个词都不与其它索引项的主标题冲突（避免搜同一词命中多个不同入口）', () => {
    const titles = new Set(navIndexItems.map((c) => c.title))
    const conflicts: string[] = []
    for (const cmd of navIndexItems) {
      if (!cmd.alias) continue
      // alias 是空格分隔的多个历史叫法；整串比较抓不到「其中一个词等于别项主名」的情况
      for (const word of cmd.alias.split(/\s+/).filter(Boolean)) {
        if (word !== cmd.title && titles.has(word)) conflicts.push(`${cmd.id} 的别名「${word}」`)
      }
    }
    expect(conflicts, `以下别名与某条索引项主标题重复：${conflicts.join('、')}`).toEqual([])
  })
})

/**
 * 进阶能力入口总表守护：docs/architecture/frontend-url-params.md §5 登记
 * 「能力 → 宿主 → 触发键 → 权限」。表与代码脱节时，深链会静默落在宿主页默认状态，
 * 或权限列给出与真实守卫相反的结论，因此这里把表当作受测数据逐行核对。
 */
interface AdvancedRow {
  title: string
  target: string
  trigger: string
  access: string
}

function readUrlParamsDoc(): string {
  const candidates = [
    resolve(process.cwd(), '../docs/architecture/frontend-url-params.md'),
    resolve(process.cwd(), 'docs/architecture/frontend-url-params.md'),
  ]
  for (const file of candidates) {
    try {
      return readFileSync(file, 'utf-8')
    } catch {
      // 换下一个候选路径
    }
  }
  throw new Error(`找不到 docs/architecture/frontend-url-params.md，已尝试：\n${candidates.join('\n')}`)
}

/** 解析四列表格行：能力 | `宿主深链` | `触发键` | 权限 */
function parseAdvancedRows(text: string): AdvancedRow[] {
  const rows: AdvancedRow[] = []
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\|\s*([^|`]+?)\s*\|\s*`([^`]+)`\s*\|\s*`([^`]+)`\s*\|\s*([^|]+?)\s*\|\s*$/)
    if (!m) continue
    rows.push({ title: m[1]!, target: m[2]!, trigger: m[3]!, access: m[4]! })
  }
  return rows
}

const advancedRows = parseAdvancedRows(readUrlParamsDoc())
const advancedItems = navIndexItems.filter((item) => /[?&](?:sub|tool|section)=/.test(item.target))

describe('进阶能力入口总表（docs/architecture/frontend-url-params.md §5）', () => {
  it('解析到总表行（防止正则失效导致本测试假通过）', () => {
    // 下限随表内容变化：「断连续传」已并入上行状态同页，不再有触发键，因此从总表移除
    expect(advancedRows.length).toBeGreaterThanOrEqual(29)
  })

  it('表与 navIndex 的进阶入口一一对应，没有漏登记或过期行', () => {
    const missing = advancedItems
      .filter((item) => !advancedRows.some((row) => row.target === item.target && row.title === item.title))
      .map((item) => `${item.title} → ${item.target}`)
    expect(missing, `以下进阶能力未登记到总表：\n${missing.join('\n')}`).toEqual([])

    const stale = advancedRows
      .filter((row) => !advancedItems.some((item) => item.target === row.target && item.title === row.title))
      .map((row) => `${row.title} → ${row.target}`)
    expect(stale, `以下总表行在 navIndex 中已不存在：\n${stale.join('\n')}`).toEqual([])
  })

  it('每行触发键真实存在于宿主深链中', () => {
    const bad = advancedRows.filter((row) => !row.target.includes(row.trigger))
    expect(bad.map((row) => `${row.title}：${row.trigger} 不在 ${row.target}`)).toEqual([])
  })

  it('权限列与 tabPermissions / canAccessConfigTab 的真实判定一致', () => {
    const configWriteKey = { roleId: 'operator' as const, credential: 'api_key' as const, scopes: ['config:write'] }
    const wrong: string[] = []
    for (const row of advancedRows) {
      const operatorAllowed = canAccessPath(row.target, 'operator')
      const configKeyAllowed = canAccessPath(row.target, configWriteKey)
      const adminAllowed = canAccessPath(row.target, 'admin')
      if (!adminAllowed) wrong.push(`${row.title}：管理员也进不去，权限列应重新核对`)
      if (row.access === '无限制' && !operatorAllowed) wrong.push(`${row.title}：标为无限制但 operator 被拒`)
      if (row.access === 'config.write' && (operatorAllowed || !configKeyAllowed)) {
        wrong.push(`${row.title}：标为 config.write 但判定为 operator=${operatorAllowed} / config:write 密钥=${configKeyAllowed}`)
      }
      if (row.access === '管理员' && (operatorAllowed || configKeyAllowed)) {
        wrong.push(`${row.title}：标为管理员但 operator=${operatorAllowed} / config:write 密钥=${configKeyAllowed}`)
      }
      if (!['无限制', 'config.write', '管理员'].includes(row.access)) {
        wrong.push(`${row.title}：权限列取值「${row.access}」不在约定集合内`)
      }
    }
    expect(wrong, `权限列与真实守卫不一致：\n${wrong.join('\n')}`).toEqual([])
  })
})

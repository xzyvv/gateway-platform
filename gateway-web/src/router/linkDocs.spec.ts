import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { QUERY_KEYS, SUB_TABS, TABS, TOOLS } from './links'
import { navIndexItems } from '@/views/layout/menu/navIndex'

/**
 * URL 参数文档与代码的一致性守护。
 *
 * `docs/architecture/frontend-url-params.md` 是现场与第三方对接时唯一能查的契约说明，
 * 但它过去完全靠人工同步：代码里删了分段 / 改了页签，文档会静默过期，而过期文档比没有
 * 文档更糟（会让人按旧深链去试，然后静默落在宿主页的默认状态）。
 *
 * 这里校验三件事：
 * - §5「进阶能力入口总表」的每条深链都符合路由契约，且触发键与深链里的键一致；
 * - §5 的每条深链都能在侧栏搜索索引里找到（文档自己声明的「三者一致」）；
 * - 文档全文出现的 tab= / sub= / tool= 取值都必须是已登记常量（防残留已删除的能力）。
 *
 * 文档在 gateway-platform/docs 下，若仓库只单独检出 gateway-web，则跳过本组测试。
 */

const here = dirname(fileURLToPath(import.meta.url))
const srcRoot = join(here, '..')
const docPath = join(srcRoot, '..', '..', 'docs', 'architecture', 'frontend-url-params.md')
const docExists = existsSync(docPath)
const doc = docExists ? readFileSync(docPath, 'utf-8') : ''

const tabValues = new Set<string>(Object.values(TABS))
const subValues = new Set<string>(Object.values(SUB_TABS))
const toolValues = new Set<string>(Object.values(TOOLS))
const navTargets = new Set(navIndexItems.map((item) => item.target))

/** §5 表格行：| 能力 | `深链` | `触发键` | 权限 | */
function capabilityRows(): Array<{ name: string; link: string; trigger: string }> {
  const rows: Array<{ name: string; link: string; trigger: string }> = []
  for (const line of doc.split(/\r?\n/)) {
    const m = line.match(/^\|\s*([^|]+?)\s*\|\s*`([^`]+)`\s*\|\s*`([^`]+)`\s*\|\s*[^|]+\s*\|$/)
    if (!m) continue
    const link = m[2]!
    // 只收 §5 的深链行（宿主入口列必须是站内路径），跳过 §2 之类的键归属表
    if (!link.startsWith('/')) continue
    rows.push({ name: m[1]!, link, trigger: m[3]! })
  }
  return rows
}

describe.skipIf(!docExists)('URL 参数文档与代码一致', () => {
  const rows = capabilityRows()

  it('§5 能力总表能解析出条目（解析失效即失败，避免守护变成空转）', () => {
    expect(rows.length, '未从文档解析到任何能力行，正则可能已失效').toBeGreaterThan(20)
  })

  it('§5 每条深链的 path 已注册、tab / sub / tool 取自已登记常量', () => {
    const problems: string[] = []
    for (const row of rows) {
      const [path, search = ''] = row.link.split('?')
      const params = new URLSearchParams(search)
      const tab = params.get('tab')
      const sub = params.get('sub')
      const tool = params.get('tool')
      if (!tab) problems.push(`${row.name}: 深链缺少 tab=（文档要求写完整深链）`)
      else if (!tabValues.has(tab)) problems.push(`${row.name}: tab '${tab}' 未登记`)
      if (sub && !subValues.has(sub)) problems.push(`${row.name}: sub '${sub}' 未登记`)
      if (tool && !toolValues.has(tool)) problems.push(`${row.name}: tool '${tool}' 未登记`)
      if (!path?.startsWith('/')) problems.push(`${row.name}: 深链路径异常 ${row.link}`)
    }
    expect(problems, problems.join('\n')).toEqual([])
  })

  it('§5 触发键列与深链里真实存在的键一致', () => {
    const problems: string[] = []
    for (const row of rows) {
      const search = row.link.split('?')[1] ?? ''
      const params = new URLSearchParams(search)
      const [key] = row.trigger.split('=')
      if (!params.has(key!)) problems.push(`${row.name}: 触发键 ${row.trigger} 不在深链里`)
    }
    expect(problems, problems.join('\n')).toEqual([])
  })

  it('§5 每条深链都能在侧栏搜索索引里找到（文档声明的三者一致）', () => {
    const missing = rows.filter((row) => !navTargets.has(row.link)).map((r) => `${r.name}: ${r.link}`)
    expect(missing, `以下深链未登记到 navIndex:\n${missing.join('\n')}`).toEqual([])
  })

  it('文档全文出现的 tab= / sub= / tool= 取值都是已登记常量（防残留已删除的能力）', () => {
    const problems: string[] = []
    for (const m of doc.matchAll(/\b(tab|sub|tool)=([\w-]+)/g)) {
      const [, key, value] = m
      const known = key === 'tab' ? tabValues : key === 'sub' ? subValues : toolValues
      if (!known.has(value!)) problems.push(`${key}=${value} 未在 links.ts 常量里登记`)
    }
    expect([...new Set(problems)], [...new Set(problems)].join('\n')).toEqual([])
  })

  it('§2 键归属表的导航键与 QUERY_KEYS 一致', () => {
    for (const key of [QUERY_KEYS.tab, QUERY_KEYS.sub, QUERY_KEYS.tool]) {
      expect(doc, `文档缺少导航键 ${key} 的归属说明`).toContain(`| \`${key}\` |`)
    }
  })
})

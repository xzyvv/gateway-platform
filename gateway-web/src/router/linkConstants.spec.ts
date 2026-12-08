import { readFileSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { SUB_TABS, TABS, TOOLS } from './links'

/**
 * links.ts 取值常量与页面声明的一致性守护。
 *
 * 常量补全后如果不校验，就会变成「组件里一套、常量里一套」的第四份清单：改名时
 * 常量不生效却没人发现。这里做三件事：
 * - TABS ↔ 9 个 Hub 组件的 tabs[].name 双向严格一致（不多不少）；
 * - SUB_TABS ⊆ 页面已声明的分段 / 分节（防幽灵常量）；
 * - SUB_TABS 覆盖页面声明的分段（防漏登记，批量面板的工具分段除外）；
 * - TOOLS ↔ navTargets.spec.ts 的 toolNamesByBase 白名单一致。
 */

const here = dirname(fileURLToPath(import.meta.url))
const srcRoot = join(here, '..')

function read(rel: string): string {
  return readFileSync(join(srcRoot, rel), 'utf-8')
}

function viewFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) viewFiles(path, out)
    else if (/\.vue$/.test(entry.name)) out.push(path)
  }
  return out
}

const routesText = read('router/routes/index.ts')

function hubComponentFiles(): string[] {
  const out: string[] = []
  const re = /path: '([^']+)',\s*name: '([^']+)',\s*component: \(\) => import\('([^']+)'\)/g
  for (const m of routesText.matchAll(re)) out.push(m[3]!.replace(/^@\//, ''))
  return out
}

/**
 * 提取组件里 tabs 数组项的 name。
 *
 * tabs 项常跨多行，按行做状态机：遇到 name 且其后几行内有 label 才认定为一项。
 */
function declaredTabNames(text: string): string[] {
  const lines = text.split(/\r?\n/)
  const names: string[] = []
  for (let i = 0; i < lines.length; i++) {
    const nameMatch = lines[i]!.match(/name: '([\w-]+)'/)
    if (!nameMatch) continue
    const ahead = lines.slice(i, i + 4).join('\n')
    if (/label:/.test(ahead)) names.push(nameMatch[1]!)
  }
  return names
}

/** 运行参数分节（useConfigActions 的 CONFIG_TABS）。 */
function configSectionNames(): string[] {
  const text = read('composables/config/useConfigActions.ts')
  const block = text.match(/const CONFIG_TABS\s*=\s*\[([\s\S]*?)\]\s*as const/)?.[1] ?? ''
  return [...block.matchAll(/'([\w-]+)'/g)].map((m) => m[1]!)
}

/** 与 navTargets.spec.ts 的 toolNamesByBase 保持一致的工具白名单。 */
const TOOL_WHITELIST = [
  'device-groups',
  'point-clone',
  'find-replace',
  'addr-calculator',
  'address-offset',
  'queue-triage',
  'uplink-tester',
]

/**
 * 不通过 ?sub= 定位的 tabs 声明：批量面板（PointBatchDrawer）的分段由 ?tool= 选中，
 * 其余工具分段（粘贴 / 序列 / CSV / 表计修复）没有独立深链。
 */
const NON_SUB_DECLARATIONS = new Set(['paste', 'sequence', 'csv', 'meter-repair'])

describe('links.ts 取值常量与页面声明一致', () => {
  const hubFiles = hubComponentFiles()
  const hubTabNames = new Set<string>()
  for (const file of hubFiles) {
    for (const name of declaredTabNames(read(file))) hubTabNames.add(name)
  }

  it('TABS 与 9 个 Hub 组件的 tabs[].name 双向一致', () => {
    const constantValues = new Set<string>(Object.values(TABS))
    expect([...constantValues].sort()).toEqual([...hubTabNames].sort())
  })

  it('SUB_TABS 的每个值都是页面已声明的分段 / 分节 / 区块', () => {
    const declared = new Set<string>()
    for (const file of viewFiles(join(srcRoot, 'views'))) {
      for (const name of declaredTabNames(readFileSync(file, 'utf-8'))) declared.add(name)
    }
    for (const name of configSectionNames()) declared.add(name)
    // 页内区块（useSectionOpen 展开），不落在 tabs 数组里
    declared.add('protocol-convert')

    for (const value of Object.values(SUB_TABS)) {
      expect(declared.has(value), `SUB_TABS 里的 '${value}' 未在任何组件声明`).toBe(true)
    }
  })

  it('页面声明的分段都在 SUB_TABS 里（批量面板的工具分段除外）', () => {
    const subValues = new Set<string>(Object.values(SUB_TABS))
    const missing: string[] = []
    for (const file of viewFiles(join(srcRoot, 'views'))) {
      const text = readFileSync(file, 'utf-8')
      // Hub 主页签走 TABS；批量面板分段走 ?tool=
      if (hubFiles.some((h) => file.endsWith(h.replace(/\//g, '\\')) || file.endsWith(h))) continue
      if (file.endsWith('PointBatchDrawer.vue')) continue
      for (const name of declaredTabNames(text)) {
        if (hubTabNames.has(name)) continue
        if (NON_SUB_DECLARATIONS.has(name)) continue
        if (!subValues.has(name)) missing.push(`${file.split('views')[1] ?? file}: ${name}`)
      }
    }
    expect(missing, `以下分段未登记到 SUB_TABS:\n${missing.join('\n')}`).toEqual([])
  })

  it('TOOLS 与工具白名单一致', () => {
    expect([...new Set(Object.values(TOOLS))].sort()).toEqual([...TOOL_WHITELIST].sort())
  })

  it('TABS / SUB_TABS / TOOLS 各自没有重复值（除刻意同值不同键的 realtime / overview）', () => {
    const dup = (values: string[]) => values.filter((v, i) => values.indexOf(v) !== i)
    expect(dup(Object.values(TABS))).toEqual(['overview'])
    expect(dup(Object.values(SUB_TABS))).toEqual([])
    expect(dup(Object.values(TOOLS))).toEqual([])
  })
})

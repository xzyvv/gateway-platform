import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { LEGACY_URL_RULES, legacyRuleCounts, type LegacyUrlRule } from './legacyUrlMap'
import { SUB_TABS, TABS, TOOLS } from './links'

/**
 * 兼容规则台账与实现的一致性守护。
 *
 * 台账只是登记，实现才是权威；一旦两者漂移，台账就会误导「能不能删旧兼容」的判断，
 * 因此这里对三层分别做双向校验：
 * - route-redirect：与 routes/index.ts 的 legacyRedirect 条目双向比对；
 * - hub-alias：与 9 个 Hub 组件的 aliases / toolAliases 双向比对；
 * - guard：守卫是命令式 if，无法静态提取完整规则，只校验台账条目在守卫里确有落点，
 *   并校验其目标 tab/sub/tool 是已登记常量（反向漏检由 code review 兜底）。
 */

const here = dirname(fileURLToPath(import.meta.url))
const srcRoot = join(here, '..')

function read(rel: string): string {
  return readFileSync(join(srcRoot, rel), 'utf-8')
}

const routesText = read('router/routes/index.ts')
const guardText = read('router/index.ts')

/** 从 routes/index.ts 提取「path → 组件」映射（9 个 Hub 都是 path/name/component 顺序）。 */
function hubComponents(): Array<{ path: string; name: string; component: string }> {
  const out: Array<{ path: string; name: string; component: string }> = []
  const re = /path: '([^']+)',\s*name: '([^']+)',\s*component: \(\) => import\('([^']+)'\)/g
  for (const m of routesText.matchAll(re)) {
    out.push({ path: m[1]!, name: m[2]!, component: m[3]! })
  }
  return out
}

/** 从 routes/index.ts 提取 legacyRedirect 的「旧 path → 目标字符串」。 */
function routeRedirects(): Map<string, string> {
  const out = new Map<string, string>()
  const re = /path: '([^']+)',(?:\s*name: '[^']+',)?\s*redirect: legacyRedirect\('([^']+)'/g
  for (const m of routesText.matchAll(re)) out.set(m[1]!, m[2]!)
  return out
}

/**
 * 解析 Hub 组件里的 tabs[].name 与 aliases / toolAliases。
 *
 * tabs 项常跨多行（name / label / component / toolAliases 各占一行），因此按行做状态机：
 * 遇到 name 且其后几行内有 label 才认定为 tabs 项，aliases / toolAliases 归属当前项。
 */
function hubTabsAndAliases(): {
  tabNames: Set<string>
  aliases: Array<{ path: string; owner: string; alias: string; key: 'sub' | 'tool' }>
} {
  const tabNames = new Set<string>()
  const aliases: Array<{ path: string; owner: string; alias: string; key: 'sub' | 'tool' }> = []
  for (const hub of hubComponents()) {
    const lines = read(hub.component.replace(/^@\//, '')).split(/\r?\n/)
    let owner: string | null = null
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!
      const nameMatch = line.match(/name: '([\w-]+)'/)
      if (nameMatch) {
        const ahead = lines.slice(i, i + 4).join('\n')
        owner = /label:/.test(ahead) ? nameMatch[1]! : null
        if (owner) tabNames.add(owner)
      }
      const plain = line.match(/\baliases:\s*\[([^\]]*)\]/)
      if (plain && owner) {
        for (const a of plain[1]!.matchAll(/'([\w-]+)'/g)) {
          aliases.push({ path: hub.path, owner, alias: a[1]!, key: 'sub' })
        }
      }
      const tool = line.match(/\btoolAliases:\s*\[([^\]]*)\]/)
      if (tool && owner) {
        for (const a of tool[1]!.matchAll(/'([\w-]+)'/g)) {
          aliases.push({ path: hub.path, owner, alias: a[1]!, key: 'tool' })
        }
      }
    }
  }
  return { tabNames, aliases }
}

function queryString(query: Record<string, string>): string {
  return Object.entries(query)
    .map(([k, v]) => `${k}=${v}`)
    .join('&')
}

/** 台账条目 → 规范化签名，便于集合比对。 */
function signature(rule: LegacyUrlRule): string {
  const from = rule.from.query ? `?${queryString(rule.from.query)}` : ''
  return `${rule.from.path}${from} -> ${rule.to.path}?${queryString(rule.to.query)}`
}

const rulesByLayer = (layer: LegacyUrlRule['layer']) =>
  LEGACY_URL_RULES.filter((r) => r.layer === layer)

describe('兼容规则台账与实现一致', () => {
  it('route-redirect：台账与 routes/index.ts 的 legacyRedirect 双向一致', () => {
    const impl = routeRedirects()
    const ledger = new Map(
      rulesByLayer('route-redirect').map((r) => [
        r.from.path,
        `${r.to.path}?${queryString(r.to.query)}`,
      ]),
    )
    expect([...ledger.keys()].sort()).toEqual([...impl.keys()].sort())
    for (const [path, target] of impl) {
      expect(ledger.get(path), `台账缺少 ${path} 的重定向目标`).toBe(target)
    }
  })

  it('hub-alias：台账与各 Hub 组件的 aliases / toolAliases 双向一致', () => {
    const impl = hubTabsAndAliases().aliases.map(
      (a) => `${a.path}?tab=${a.alias} -> ${a.path}?tab=${a.owner}&${a.key}=${a.alias}`,
    )
    const ledger = rulesByLayer('hub-alias').map((r) => {
      const key = r.to.query.tool !== undefined ? 'tool' : 'sub'
      return `${r.from.path}?${queryString(r.from.query!)} -> ${r.to.path}?tab=${r.to.query.tab}&${key}=${r.to.query[key]}`
    })
    expect(ledger.sort()).toEqual(impl.sort())
  })

  it('guard：路由守卫确实由台账驱动（不再散落命令式 if）', () => {
    expect(rulesByLayer('guard').length).toBeGreaterThan(0)
    expect(guardText).toContain('normalizeLegacyUrl')
    expect(guardText).toContain("from './legacyUrlMap'")
    // 守卫里不应再出现逐条硬编码的旧地址判断
    expect(guardText).not.toMatch(/to\.path === '\/(ops|acquisition\/console|system\/config)'/)
  })
})

describe('台账自身合法', () => {
  const registeredPaths = new Set(hubComponents().map((h) => h.path))
  const tabValues = new Set<string>(Object.values(TABS))
  const subValues = new Set<string>(Object.values(SUB_TABS))
  const toolValues = new Set<string>(Object.values(TOOLS))

  it('to.path 必须是已注册的 Hub 路径；hub-alias / guard 的 from.path 也是', () => {
    for (const rule of LEGACY_URL_RULES) {
      expect(registeredPaths.has(rule.to.path), `未注册 to.path: ${rule.to.path}`).toBe(true)
      // route-redirect 的 from.path 是已下线的旧 path，本来就不在路由表里
      if (rule.layer === 'route-redirect') continue
      expect(registeredPaths.has(rule.from.path), `未注册 from.path: ${rule.from.path}`).toBe(true)
    }
  })

  it('to.query 的 tab 必须取自 links.ts 常量；sub / tool 按层区分', () => {
    for (const rule of LEGACY_URL_RULES) {
      const { tab, sub, tool } = rule.to.query
      if (tab !== undefined) expect(tabValues.has(tab), `未知 tab: ${tab}`).toBe(true)
      // guard 层的 '@xxx' 是「取原 query 的 xxx 值」引用，不是字面量取值
      if (typeof sub === 'string' && sub.startsWith('@')) {
        expect(
          Object.keys(rule.from.query ?? {}).includes(sub.slice(1)),
          `${rule.from.path} 的 ${sub} 引用的原参数不存在`,
        ).toBe(true)
        continue
      }
      // HubShell 的 aliases / toolAliases 归一化写的是「旧名」而不是当前分段名
      // （如 ?tab=point-tools → ?tool=point-tools），因此这一层只要求与旧 tab 名一致；
      // 其余层的 sub / tool 必须是已登记常量。
      const legacyName = rule.layer === 'hub-alias' ? rule.from.query?.tab : undefined
      if (tool !== undefined) {
        if (legacyName !== undefined) expect(tool, `${rule.from.path} 的 tool 应等于旧 tab 名`).toBe(legacyName)
        else expect(toolValues.has(tool), `未知 tool: ${tool}`).toBe(true)
      }
      if (sub === undefined || sub === '*') continue
      if (legacyName !== undefined) expect(sub, `${rule.from.path} 的 sub 应等于旧 tab 名`).toBe(legacyName)
      else expect(subValues.has(sub), `未知 sub: ${sub}`).toBe(true)
    }
  })

  it('hub-alias 的 from.query.tab 必须是该 Hub 声明的页签或旧别名', () => {
    const { tabNames, aliases } = hubTabsAndAliases()
    const knownTabs = new Set<string>([...tabNames, ...aliases.map((a) => a.alias)])
    for (const rule of LEGACY_URL_RULES) {
      // guard 层的旧 tab（如 queue-triage）是跨 Hub 迁移，本就不在任何 Hub 的 aliases 里
      if (rule.layer !== 'hub-alias') continue
      const tab = rule.from.query?.tab
      if (tab === undefined) continue
      expect(knownTabs.has(tab), `from.query.tab 未在任何 Hub 声明: ${tab}`).toBe(true)
    }
  })

  it('每条规则都写明引入轮次与保留原因（删除判据依赖这两项）', () => {
    for (const rule of LEGACY_URL_RULES) {
      expect(rule.introducedBy.trim().length, `${signature(rule)} 缺少 introducedBy`).toBeGreaterThan(0)
      expect(rule.reason.trim().length, `${signature(rule)} 缺少 reason`).toBeGreaterThan(0)
    }
  })

  it('台账条数与文件头注释里的统计一致', () => {
    const counts = legacyRuleCounts()
    expect(counts['route-redirect']).toBe(13)
    expect(counts['hub-alias']).toBe(25)
    expect(counts.guard).toBe(5)
  })
})

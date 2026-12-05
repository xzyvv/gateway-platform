/**
 * 路由一致性元测试
 *
 * 路由已收敛为 `/<业务域>[/<视图能力>]`，不再保留 redirect 兼容别名；站内跳转统一
 * 由侧栏搜索索引（navIndex.ts）与左侧菜单（groups/*.ts）声明 `'/<域>?tab=<name>'`。
 * 历史教训：tab 改名或挪位时这些引用会静默断链（如 /frame-parser 曾指向从未存在的
 * tab，用户点击后回退到别的页面）。
 *
 * 本测试守护以下引用不悬空：
 *   1. 所有 redirect 的目标路径必须已注册，并保留旧链兼容参数
 *   2. 所有 ?tab= 必须存在于目标 Hub 的 tabs / aliases 中
 *   3. 搜索索引、菜单组、业务组件及 { to/goto } 间接导航均执行链接校验
 *   4. 业务代码不得继续使用已迁移的旧 tab；已知 sub/tool/section 必须属于目标页
 *   5. 每个 Hub 页签必须有菜单/搜索索引入口（精确 ?tab= 索引项，或裸路径索引项 + 首个页签）
 *   6. 每个菜单标题必须能被侧栏搜索搜到（title/alias/subtitle，
 *      菜单名与索引项名不一致时在 NavIndexItem.alias 登记菜单名）
 *
 * Hub tab 名的解析方式：读取 Hub 组件源码中 `name: 'xxx'` 声明（HubShell 的
 * HubTab.name 字段），静态正则提取，新增 tab 无需维护本测试。
 */
import { describe, it, expect } from 'vitest'
import type { Node } from 'estree'
import type { AST as VueAST } from 'vue-eslint-parser'
import { readFileSync, readdirSync } from 'node:fs'
import { join, dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseForESLint as parseVue } from 'vue-eslint-parser'
import tsEslint from 'typescript-eslint'
import { createMemoryHistory, createRouter } from 'vue-router'
import { routes as routeRecords } from './index'
import { getRedirectTarget } from '../redirects'
import {
  configWizardLink,
  deviceBatchImportLink,
  devicesLink,
  diagnosisLink,
  historyLink,
  logsLink,
  packetCaptureLink,
  pointsLink,
  protocolConvertLink,
  statsReportLink,
} from '../links'

const here = dirname(fileURLToPath(import.meta.url))
const srcRoot = resolve(here, '../..')

interface RouteLike {
  path: string
  redirect?: string | ((...args: unknown[]) => unknown) & { target?: string }
  component?: unknown
  children?: RouteLike[]
}

function flatten(rs: RouteLike[]): RouteLike[] {
  const out: RouteLike[] = []
  for (const r of rs) {
    out.push(r)
    if (Array.isArray(r.children)) out.push(...flatten(r.children))
  }
  return out
}

// 收集全部路由记录（静态导入 routes/index.ts）。
// 该模块为纯数据模块（仅导出路由表），无副作用，静态导入以便测试加载时即读取其内容。
function loadRoutes(): RouteLike[] {
  return flatten(routeRecords as unknown as RouteLike[])
}

// 从路由文件源码中提取 path -> 组件文件 映射（按对象块切分，避免跨对象误配）
function buildComponentMap(): Record<string, string> {
  const map: Record<string, string> = {}
  for (const f of ['index.ts']) {
    const text = readFileSync(join(here, f), 'utf-8')
    for (const chunk of text.split(/\n {2}\},/)) {
      const p = chunk.match(/path: '([^']+)'/)
      const c = chunk.match(/import\('(@\/[^']+)'\)/)
      if (p?.[1] && c?.[1]) map[p[1]] = c[1]
    }
  }
  return map
}

// Hub 组件源码中声明的 tab 名集合（HubTab.name 字段）。
// aliases 是旧页签兼容名，toolAliases 是旧页签转入抽屉工具的兼容名；
// 两者都允许出现在旧 redirect / 书签的 ?tab= 中。
function hubTabNames(componentRef: string): Set<string> {
  const file = resolve(srcRoot, componentRef.replace(/^@\//, ''))
  const text = readFileSync(file, 'utf-8')
  const names = new Set<string>()
  for (const m of text.matchAll(/name: '([\w-]+)'/g)) if (m[1]) names.add(m[1])
  for (const m of text.matchAll(/\b(?:aliases|toolAliases):\s*\[([^\]]*)\]/g)) {
    for (const alias of m[1]!.matchAll(/'([\w-]+)'/g)) names.add(alias[1]!)
  }
  return names
}

// Hub 组件判定：路由组件源码引用 HubShell 即为 Hub 容器。
// 误判无害（无 name+label 声明时页签集为空，循环空转）；漏判不存在（19 个 Hub 均引用）。
function isHubComponent(componentRef: string): boolean {
  return readFileSync(resolve(srcRoot, componentRef.replace(/^@\//, '')), 'utf-8').includes('HubShell')
}

/**
 * 非 Hub 的一级页面如果仍接受旧 `?tab=` 深链（由页面入口自行归一化），在此登记可接受的 tab 名。
 * 「点位读写」已去掉 HubShell：旧 `?tab=tester` / `?tab=batch-command` 仍映射到同一页面，
 * 因此不能再用「Hub 组件里的 tabs 声明」校验它。
 */
const legacyTabPages: Record<string, Set<string>> = {
  '/acquisition/tester': new Set(['tester', 'batch-command']),
}

// Hub 组件的页签声明（有序）。tab 对象字面量均为 `{ name: 'xxx', label: ... }` 相邻结构
// （已核对 19 个 Hub 文件中全部 96 处 `name:` 均符合此形态，比裸 name: 正则更抗误配）。
// first 用于「裸路径命令 = 打开首个页签」的默认 tab 规则判定。
function hubTabs(componentRef: string): { names: string[]; first?: string } {
  const text = readFileSync(resolve(srcRoot, componentRef.replace(/^@\//, '')), 'utf-8')
  const names: string[] = []
  for (const m of text.matchAll(/name: '([\w-]+)',\s*label:/g)) if (m[1]) names.push(m[1])
  return { names, first: names[0] }
}

// 解析 '/xxx?tab=yyy#hash' → { base, tab, query }
function splitTarget(t: string): {
  base: string
  tab?: string
  query: URLSearchParams
} {
  const withoutHash = t.split('#', 1)[0] ?? t
  const i = withoutHash.indexOf('?')
  if (i < 0) return { base: withoutHash, query: new URLSearchParams() }
  const q = new URLSearchParams(withoutHash.slice(i + 1))
  return { base: withoutHash.slice(0, i), tab: q.get('tab') ?? undefined, query: q }
}

const routes = loadRoutes()
const router = createRouter({ history: createMemoryHistory(), routes: routeRecords })
// 登录、改密与异常页定义在 router/index.ts 的顶层路由表中，不在 pages 子路由表内。
const shellPaths = ['/login', '/change-password', '/forbidden', '/not-found', '/load-failed']
const allPaths = new Set([...routes.map((r) => r.path), ...shellPaths])
const realPaths = new Set(routes.filter((r) => !r.redirect).map((r) => r.path))
const compMap = buildComponentMap()

// redirect 记录（字符串或 legacyRedirect 函数），统一取出规范化目标。
const redirects = routes.flatMap((r) => {
  const target = getRedirectTarget(r.redirect)
  return target ? [{ path: r.path, redirect: target }] : []
})

// 搜索索引与菜单组的跳转目标（引号包裹的站内路径）
function collectNavTargets(): string[] {
  const files = [
    join(srcRoot, 'views/layout/menu/navIndex.ts'),
    ...readdirSafe(join(srcRoot, 'views/layout/menu/groups')),
  ]
  // 支持多段路径（/<域>/<能力>，如 /system/config）
  const re = /'(\/[\w/-]+(?:\?tab=[\w-]+)?)'/g
  const out: string[] = []
  for (const f of files) {
    for (const m of readFileSync(f, 'utf-8').matchAll(re)) if (m[1]) out.push(m[1])
  }
  return out
}

function readdirSafe(dir: string): string[] {
  try {
    return readdirSync(dir)
      .filter((f) => f.endsWith('.ts') && !f.endsWith('.spec.ts'))
      .map((f) => join(dir, f))
  } catch {
    return []
  }
}

function resolveImport(fromFile: string, importPath: string): string {
  return importPath.startsWith('@/')
    ? resolve(srcRoot, importPath.slice(2))
    : resolve(dirname(fromFile), importPath)
}

/** 找到 Hub 当前 tab 对应的分段组件；薄入口（TesterHub）再向下跟踪一层。 */
function subTabNamesFor(comp: string, tab?: string): Set<string> {
  const file = resolve(srcRoot, comp.replace(/^@\//, ''))
  const text = readFileSync(file, 'utf-8')
  const names = new Set<string>()

  if (comp.includes('TesterHub')) {
    const entryImport = text.match(/import\s+\w+\s+from\s+['"]([^'"]+\.vue)['"]/)?.[1]
    if (entryImport) {
      const boardText = readFileSync(resolveImport(file, entryImport), 'utf-8')
      return new Set([...boardText.matchAll(/name: '([\w-]+)',\s*label:/g)].map((m) => m[1]!))
    }
  }

  for (const m of text.matchAll(/\{\s*name: '([\w-]+)',\s*label:[^\n]*/g)) {
    if (tab && m[1] !== tab) continue
    const line = m[0]
    const loader = line.match(/loader:\s*\(\)\s*=>\s*import\(['"]([^'"]+\.vue)['"]\)/)?.[1]
    const staticComponent = line.match(/component:\s*(\w+)/)?.[1]
    let childPath = loader ? resolveImport(file, loader) : ''
    if (!childPath && staticComponent) {
      const importPattern = new RegExp(`const\\s+${staticComponent}\\s*=\\s*defineAsyncComponent\\([\\s\\S]*?import\\(['"]([^'"]+\\.vue)['"]\\)`)
      const importPath = text.match(importPattern)?.[1]
      if (importPath) childPath = resolveImport(file, importPath)
    }
    if (!childPath && !tab && comp.includes('TesterHub')) {
      const importPath = text.match(/import\s+\w+\s+from\s+['"]([^'"]+\.vue)['"]/)?.[1]
      if (importPath) childPath = resolveImport(file, importPath)
    }
    if (!childPath) continue

    let childText = readFileSync(childPath, 'utf-8')
    if (!childText.includes('SubTabPanel') && !childText.includes('SubTab[]')) {
      const nestedImport = childText.match(/import\s+\w+\s+from\s+['"]([^'"]+\.vue)['"]/)?.[1]
      if (!nestedImport) continue
      childText = readFileSync(resolveImport(childPath, nestedImport), 'utf-8')
    }
    if (!childText.includes('SubTabPanel') && !childText.includes('SubTab[]')) continue
    for (const childMatch of childText.matchAll(/name: '([\w-]+)',\s*label:/g)) {
      if (childMatch[1]) names.add(childMatch[1])
    }
  }
  return names
}

function configSectionNames(): Set<string> {
  const file = join(srcRoot, 'composables/config/useConfigActions.ts')
  const text = readFileSync(file, 'utf-8')
  const block = text.match(/const CONFIG_TABS\s*=\s*\[([\s\S]*?)\]\s*as const/)?.[1] ?? ''
  return new Set([...block.matchAll(/'([\w-]+)'/g)].map((m) => m[1]!))
}

function legacyTabOwner(comp: string, tab: string): { owner: string; key: 'sub' | 'tool' } | null {
  const text = readFileSync(resolve(srcRoot, comp.replace(/^@\//, '')), 'utf-8')
  for (const line of text.split(/\r?\n/)) {
    const owner = line.match(/name: '([\w-]+)',\s*label:/)?.[1]
    if (!owner) continue
    const aliases = line.match(/\baliases:\s*\[([^\]]*)\]/)?.[1] ?? ''
    const toolAliases = line.match(/\btoolAliases:\s*\[([^\]]*)\]/)?.[1] ?? ''
    if (aliases.includes(`'${tab}'`)) return { owner, key: 'sub' }
    if (toolAliases.includes(`'${tab}'`)) return { owner, key: 'tool' }
  }
  return null
}

/**
 * 已由页面代码集中定义的 ?tool= 名称。工具不是 Hub 主页签，无法从 tabs 声明自动提取；
 * 新增可分享抽屉时需在此登记，避免把 tool 名拼错后静默落在默认状态。
 */
const toolNamesByBase: Record<string, Set<string>> = {
  '/devices': new Set(['device-groups']),
  '/points': new Set(['point-clone', 'find-replace', 'addr-calculator', 'address-offset']),
  '/uplink': new Set(['queue-triage', 'uplink-tester']),
  '/system/config': new Set(['wizard']),
}

/** 明确用于页内区块展开/定位的 sub，而非 SubTabPanel 分段。 */
const sectionSubNames: Record<string, Set<string>> = {
  '/system/config': new Set(['schedule-optimize']),
  '/uplink': new Set(['protocol-convert']),
}

function validateTarget(t: string, kind: string, allowLegacyTab = true): string[] {
  const errs: string[] = []
  const { base, tab, query } = splitTarget(t)
  if (!allPaths.has(base)) return [`${kind} 指向未注册路径: ${t}`]
  if (tab) {
    if (!realPaths.has(base)) {
      errs.push(`${kind} 的 tab 校验目标不是真实页面路由: ${t}`)
      return errs
    }
    const comp = compMap[base]
    if (!comp) {
      errs.push(`${kind} 目标 ${base} 未找到组件映射，无法校验 tab`)
      return errs
    }
    const canonicalNames = new Set(hubTabs(comp).names)
    const allNames = hubTabNames(comp)
    const legacyNames = legacyTabPages[base]
    const known = allNames.has(tab) || legacyNames?.has(tab)
    if (!known) {
      errs.push(`${kind} 的 tab '${tab}' 不存在于 ${comp}（可用: ${[...allNames, ...(legacyNames ?? [])].join(', ')}）`)
    } else if (!allowLegacyTab && !canonicalNames.has(tab) && !legacyNames?.has(tab)) {
      const legacy = legacyTabOwner(comp, tab)
      const replacement = legacy
        ? `${base}?tab=${legacy.owner}&${legacy.key}=${tab}`
        : `${base}?tab=<宿主tab>&sub|tool=${tab}`
      errs.push(`${kind} 仍使用已迁移的旧 tab '${tab}'，请直接使用规范链接 ${replacement}`)
    }

    const sub = query.get('sub')
    if (sub && comp) {
      const knownSubs = subTabNamesFor(comp, tab)
      if (!knownSubs.has(sub) && !sectionSubNames[base]?.has(sub)) {
        errs.push(`${kind} 的 sub '${sub}' 不是 ${base}?tab=${tab ?? '<默认>'} 已声明的分段或区块（可用: ${[...knownSubs, ...(sectionSubNames[base] ?? [])].join(', ')}）`)
      }
    }

    const section = query.get('section')
    if (section && base === '/system/config' && tab === 'runtime-config') {
      const sections = configSectionNames()
      if (!sections.has(section)) {
        errs.push(`${kind} 的 section '${section}' 不存在于运行参数（可用: ${[...sections].join(', ')}）`)
      }
    }

    const tool = query.get('tool')
    if (tool && toolNamesByBase[base] && !toolNamesByBase[base]!.has(tool)) {
      errs.push(`${kind} 的 tool '${tool}' 未登记到 ${base}（可用: ${[...toolNamesByBase[base]!].join(', ')}）`)
    }
  }
  return errs
}

interface CollectedLink {
  target: string
  file: string
  line: number
}

function sourceFiles(dir: string): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'generated' || entry.name === 'node_modules') continue
    const path = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...sourceFiles(path))
    else if (/\.(ts|vue)$/.test(entry.name) && !/\.spec\.ts$/.test(entry.name)) out.push(path)
  }
  return out
}

function propertyName(node: Node): string {
  if (node.type !== 'Property') return ''
  if (node.key.type === 'Identifier') return node.key.name
  if (node.key.type === 'Literal' && typeof node.key.value === 'string') return node.key.value
  return ''
}

function literalValue(node: Node | null | undefined): string | null {
  if (!node) return null
  if (node.type === 'Literal' && typeof node.value === 'string') return node.value
  if (node.type === 'TemplateLiteral' && node.expressions.length === 0 && node.quasis.length === 1) {
    return node.quasis[0]?.value.cooked ?? null
  }
  return null
}

function objectProperty(object: Node | null | undefined, name: string): Node | undefined {
  if (object?.type !== 'ObjectExpression') return undefined
  return object.properties.find((p) => p.type === 'Property' && propertyName(p) === name) as
    | Node
    | undefined
}

/** 提取对象形式的 { path: '/ops', query: { tab: 'bus-load' } }。 */
function collectRouteObject(node: Node, file: string, out: CollectedLink[]): void {
  if (node.type !== 'ObjectExpression') return
  const pathProperty = objectProperty(node, 'path')
  const pathNode = pathProperty?.type === 'Property' ? pathProperty.value : undefined
  const path = literalValue(pathNode)
  if (!path?.startsWith('/')) return

  const queryProperty = objectProperty(node, 'query')
  const queryNode = queryProperty?.type === 'Property' ? queryProperty.value : undefined
  const params = new URLSearchParams()
  if (queryNode?.type === 'ObjectExpression') {
    for (const p of queryNode.properties) {
      if (p.type !== 'Property') continue
      const key = propertyName(p)
      const value = literalValue(p.value)
      if (key && value !== null) params.set(key, value)
    }
  }
  const query = params.toString()
  const line = pathNode?.loc?.start.line ?? 1
  out.push({
    target: `${path}${query ? `?${query}` : ''}`,
    file,
    line,
  })
}

/**
 * 扫描业务源码中的静态站内链接。只提取明确的导航上下文，避免把 API 路径或说明文字
 * 当成页面路由；动态变量/template 字符串不猜测，继续由组件测试和 E2E 覆盖。
 */
function collectBusinessLinks(): CollectedLink[] {
  const out: CollectedLink[] = []
  const files = sourceFiles(srcRoot)
  for (const file of files) {
    const text = readFileSync(file, 'utf-8')
    const normalizedFile = file.replace(/\\/g, '/')
    const relative = normalizedFile.slice(`${srcRoot.replace(/\\/g, '/')}/`.length)
    let ast: Node
    try {
      if (file.endsWith('.vue')) {
        ast = parseVue(text, {
          sourceType: 'module',
          ecmaVersion: 'latest',
          parser: tsEslint.parser,
        }).ast as unknown as Node
      } else {
        ast = tsEslint.parser.parseForESLint(text).ast as Node
      }
    } catch (error) {
      throw new Error(`链接契约测试无法解析 ${relative}: ${String(error)}`)
    }

    const visit = (input: Node | VueAST.Node | null | undefined): void => {
      if (!input || typeof input !== 'object') return

      if (input.type === 'VAttribute') {
        const node = input as VueAST.VAttribute | VueAST.VDirective
        const key = node.key
        const isTo = key.type === 'VIdentifier' && key.name === 'to'
        const isBoundTo = key.type === 'VDirectiveKey' &&
          key.name.name === 'bind' && key.argument?.type === 'VIdentifier' && key.argument.name === 'to'
        if (isTo && !node.directive) {
          const value = node.value?.value
          if (typeof value === 'string' && value.startsWith('/')) {
            out.push({ target: value, file: relative, line: node.loc?.start.line ?? 1 })
          }
        } else if (isBoundTo && node.directive && node.value?.type === 'VExpressionContainer') {
          const expression = node.value.expression
          if (expression?.type === 'ObjectExpression') {
            collectRouteObject(expression as Node, relative, out)
          }
        }
      }

      const node = input as Node
      if (node.type === 'ObjectExpression') {
        // 告警信号、排障建议等数据对象通常写为 { action, to } 或 { goto }，
        // 由通用组件稍后执行跳转；这些链接同样需要契约保护。
        for (const key of ['to', 'goto', 'emptyActionRoute']) {
          const property = objectProperty(node, key)
          if (property?.type !== 'Property') continue
          const literal = literalValue(property.value)
          if (literal?.startsWith('/')) {
            out.push({
              target: literal,
              file: relative,
              line: property.value.loc?.start.line ?? property.loc?.start.line ?? 1,
            })
          } else {
            collectRouteObject(property.value, relative, out)
          }
        }
      }

      if (node.type === 'AssignmentExpression' && node.left.type === 'MemberExpression') {
        const left = node.left.property
        const key = left.type === 'Identifier' ? left.name : left.type === 'Literal' ? String(left.value) : ''
        const literal = key === 'emptyActionRoute' ? literalValue(node.right) : null
        if (literal?.startsWith('/')) {
          out.push({ target: literal, file: relative, line: node.right.loc?.start.line ?? 1 })
        }
      }

      if (node.type === 'CallExpression') {
        const callee = node.callee
        const isRouterPush = callee.type === 'MemberExpression' &&
          !callee.computed && callee.property.type === 'Identifier' &&
          (callee.property.name === 'push' || callee.property.name === 'replace') &&
          (callee.object.type === 'Identifier' || callee.object.type === 'MemberExpression')
        if (isRouterPush && node.arguments.length > 0) {
          const first = node.arguments[0] as Node
          const stringTarget = literalValue(first)
          if (stringTarget?.startsWith('/')) {
            out.push({ target: stringTarget, file: relative, line: first.loc?.start.line ?? 1 })
          } else {
            collectRouteObject(first, relative, out)
          }
        }
      }

      for (const [key, value] of Object.entries(node)) {
        if (key === 'parent' || key === 'tokens' || key === 'comments') continue
        if (Array.isArray(value)) {
          for (const child of value) {
            if (child && typeof child === 'object' && 'type' in child) visit(child as Node | VueAST.Node)
          }
        } else if (value && typeof value === 'object' && 'type' in value) {
          visit(value as Node | VueAST.Node)
        }
      }
    }
    visit(ast)
  }
  return out
}

/**
 * 反向可达性白名单：这些真实页面路由不经左侧菜单 / 搜索索引暴露，
 * 而是通过 redirect 兼容跳转或编程式导航到达（登记时需注明原因）。
 *
 * 作用：routes/index.ts 里新增了一个真实页面但忘了在
 * views/layout/menu/groups/*.ts 或 navIndex.ts 登记入口时，下方测试会失败，
 * 从而把"新增页面需改 4 处登记点"的漏登记漂移挡在 CI 之外。
 */
const unreachableWhitelist: Record<string, string> = {}

describe('路由一致性元测试', () => {
  it('每个真实页面路由都应被菜单或搜索索引引用（漏登记守护）', () => {
    expect(realPaths.size, '未解析到任何真实页面路由，断言会空转').toBeGreaterThan(0)
    const referenced = new Set(collectNavTargets().map((t) => splitTarget(t).base))
    const unreferenced = [...realPaths].filter(
      (p) => !referenced.has(p) && !(p in unreachableWhitelist),
    )
    expect(
      unreferenced,
      `以下真实页面未登记菜单/搜索索引入口，也未加入 unreachableWhitelist：\n${unreferenced.join('\n')}`,
    ).toEqual([])
  })
  it('所有 redirect 的目标路径必须已注册', () => {
    const errs = redirects
      .map((r) => validateTarget(r.redirect, `redirect ${r.path}`))
      .flat()
    expect(errs, errs.join('\n')).toEqual([])
  })

  it('redirect 的 ?tab= 必须存在于目标 Hub 的 tabs 中', () => {
    const errs = redirects
      .filter((r) => r.redirect.includes('?tab='))
      .map((r) => validateTarget(r.redirect, `redirect ${r.path}`))
      .flat()
    expect(errs, errs.join('\n')).toEqual([])
  })

  it('搜索索引与菜单组的目标路径必须已注册且 tab 存在', () => {
    const errs = collectNavTargets()
      .map((t) => validateTarget(t, `nav ${t}`))
      .flat()
    expect(errs, errs.join('\n')).toEqual([])
  })

  it('业务源码中的静态 RouterLink / router.push 不得指向未注册路径或旧 tab', () => {
    const links = collectBusinessLinks()
    expect(links.length, '未扫描到业务导航链接，AST 提取可能失效').toBeGreaterThan(40)
    expect(links.some((l) => l.file === 'views/overview/Overview.vue' &&
      l.target === '/ops?tab=bus-load&sub=metrics-dashboard')).toBe(true)
    expect(links.some((l) => l.file === 'views/acquisition/console/components/debugWizardProbes.ts' &&
      l.target === '/system/config?tab=runtime-config&tool=wizard')).toBe(true)
    expect(validateTarget('/ops?tab=stats-report', '负例', false).join('\n')).toContain('旧 tab')
    expect(validateTarget('/ops?tab=bus-load&sub=typo', '负例').join('\n')).toContain("sub 'typo'")

    const errs = links.flatMap(({ target, file, line }) =>
      validateTarget(target, `${file}:${line}`, false))
    expect(errs, errs.join('\n')).toEqual([])
  })

  it('核心链接构造器生成的 path/tab/sub/tool 均符合路由契约', () => {
    const examples = [
      devicesLink(),
      deviceBatchImportLink(),
      pointsLink({ device: 'd1', bus: 'b1', point: 'p1' }),
      historyLink({ device: 'd1', point: 'p1' }),
      diagnosisLink({ device: 'd1', point: 'p1' }),
      packetCaptureLink({ device: 'd1', point: 'p1' }),
      logsLink({ device: 'd1', point: 'p1', level: 'error' }),
      protocolConvertLink({ device: 'd1', point: 'p1' }),
      statsReportLink(),
      configWizardLink(),
    ]
    const targets = examples.map((location) => {
      const resolved = router.resolve(location)
      return resolved.fullPath
    })
    const errs = targets.flatMap((target) => validateTarget(target, `core link ${target}`, false))
    expect(errs, errs.join('\n')).toEqual([])
  })

  it('每个 Hub 页签都能从菜单/搜索索引到达（tab 覆盖守护）', () => {
    const targets = collectNavTargets()
    const tabTargets = new Set(targets.filter((t) => t.includes('?tab=')))
    const bareBases = new Set(
      targets.filter((t) => !t.includes('?tab=')).map((t) => splitTarget(t).base),
    )
    let tabTotal = 0
    const missing: string[] = []
    for (const [routePath, comp] of Object.entries(compMap)) {
      if (!isHubComponent(comp)) continue
      const { names, first } = hubTabs(comp)
      for (const name of names) {
        tabTotal++
        // 两种可达方式：显式 ?tab= 索引项；或裸路径索引项落在该 Hub 且页签是首个页签
        //（Hub 对无 tab 参数的访问默认渲染首个页签，故首 tab 由裸路径入口覆盖）
        const exact = tabTargets.has(`${routePath}?tab=${name}`)
        const viaFirstTab = bareBases.has(routePath) && name === first
        if (!exact && !viaFirstTab) missing.push(`${routePath}?tab=${name}（${comp}）`)
      }
    }
    // P1 仅三处结构性合并：设备分组、队列排障、部署向导分别并入宿主页抽屉；
    // 声明页签由 32 降为 29，旧名仍由 aliases/toolAliases 兼容。
    expect(tabTotal, '解析到的 Hub 页签过少，name/label 提取正则可能腐坏').toBeGreaterThanOrEqual(29)
    expect(
      missing,
      `以下 Hub 页签在菜单/搜索索引无入口，用户只能靠翻页签发现：\n${missing.join('\n')}`,
    ).toEqual([])
  })

  it('每个菜单标题都能在侧栏搜索命中（alias 词典守护）', () => {
    const cmdText = readFileSync(join(srcRoot, 'views/layout/menu/navIndex.ts'), 'utf-8')
    const searchable = new Set<string>()
    for (const m of cmdText.matchAll(/\b(?:title|alias|subtitle): '([^']+)'/g)) {
      if (m[1]) searchable.add(m[1])
    }
    const orphan: string[] = []
    for (const f of readdirSafe(join(srcRoot, 'views/layout/menu/groups'))) {
      const text = readFileSync(f, 'utf-8')
      for (const m of text.matchAll(/\btitle: '([^']+)'/g)) {
        if (m[1] && !searchable.has(m[1])) orphan.push(`${m[1]}（${f.replace(/\\/g, '/')}）`)
      }
    }
    expect(searchable.size, '未从 navIndex.ts 解析到可搜索名，提取正则可能腐坏').toBeGreaterThanOrEqual(100)
    expect(
      orphan,
      `以下菜单标题在侧栏搜索搜不到，需统一命名或在 NavIndexItem.alias 登记菜单名：\n${orphan.join('\n')}`,
    ).toEqual([])
  })
})

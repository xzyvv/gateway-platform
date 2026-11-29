import { describe, it, expect } from 'vitest'
import { readFileSync, existsSync } from 'node:fs'
import path from 'node:path'
import { ERR, ERROR_CODES, describeErrorCode, isKnownErrorCode, describeErrorDetail, isHttpStatusCode } from './errorCodes'

/**
 * 错误码字典的取值优先级：后端 message > 字典兜底 > 裸码。
 * 这里钉住优先级，避免以后有人改成"字典优先"而覆盖掉后端更精确的文案。
 */
describe('describeErrorCode', () => {
  it('后端 message 非空时优先原样透出', () => {
    expect(describeErrorCode(ERR.QUOTA_EXCEEDED, '当前档位支持最多 1500 采集点数')).toBe(
      '当前档位支持最多 1500 采集点数',
    )
  })

  it('message 只含空白时视为缺失，回落到字典', () => {
    expect(describeErrorCode(ERR.UNAUTHORIZED, '   ')).toBe('登录状态已失效，请重新登录')
  })

  it('已知码且无 message：字典文案 + 处置建议', () => {
    expect(describeErrorCode(ERR.QUOTA_EXCEEDED)).toBe('当前授权配额不足，请联系供应商升级授权')
    expect(describeErrorCode(ERR.UNAUTHORIZED)).toBe('登录状态已失效，请重新登录')
  })

  it('未知码且无 message：退化为「错误码 N」，不抛错', () => {
    expect(describeErrorCode(7777)).toBe('错误码 7777')
    expect(isKnownErrorCode(7777)).toBe(false)
  })

  it('后端英文 message：翻译成中文，不把开发者文案丢给现场', () => {
    expect(describeErrorCode(ERR.GROUP_NOT_FOUND, 'group not found')).toBe('设备分组不存在，可能已被删除')
    expect(describeErrorCode(ERR.LICENSE_REQUIRED, 'license required')).toContain('授权')
    // 未收录的后端中文文案照旧原样优先
    expect(describeErrorCode(ERR.INVALID_PARAM, '采集周期需在 1~59 之间')).toBe('采集周期需在 1~59 之间')
  })

  it('授权类三码语义分离：未导入 / 已失效 / 配额不足', () => {
    // P6：后端按 license 状态分码，三者必须给出不同处置指引
    expect(describeErrorCode(ERR.LICENSE_REQUIRED)).toContain('导入')
    expect(describeErrorCode(ERR.LICENSE_INVALID)).toContain('失效')
    expect(describeErrorCode(ERR.QUOTA_EXCEEDED)).toContain('配额不足')
    // 后端 7003 的英文短句要能翻译成中文
    expect(describeErrorCode(ERR.LICENSE_INVALID, 'license expired or invalid')).toContain('授权')
  })

  it('码表常量与拦截器约定一致（8000 鉴权 / 4021 配额）', () => {
    expect(ERR.OK).toBe(0)
    expect(ERR.UNAUTHORIZED).toBe(8000)
    expect(ERR.QUOTA_EXCEEDED).toBe(4021)
    // 数字键按升序枚举
    const codes = Object.keys(ERROR_CODES).map(Number)
    expect(codes).toEqual([...codes].sort((a, b) => a - b))
  })

  it('v2.0 已删除档位/feature 中间件码（7002 / 7004）', () => {
    // 后端 license v2.0 只保留配额约束，7002/7004 语义已废弃且永不下发；
    // 前端同步删除，避免残留码表误导读者以为还有档位门控。
    expect(isKnownErrorCode(7002)).toBe(false)
    expect(isKnownErrorCode(7004)).toBe(false)
  })
})

/**
 * 码表对齐守卫。
 *
 * 后端 `gateway-api/src/web/error_codes.rs` 的 `ALL_CODES` 是唯一来源，前端
 * 手工抄一份必然漏（1000/2000/3000/3001/5000 就是这么漏掉的）。这里直接读
 * 后端源码，双向核对：后端有的前端必须有文案，前端也不能自造后端没有的码。
 */
describe('与后端码表对齐', () => {
  // `import.meta.url` 在 Vite 转译后不是 file: URL，只能按工作目录候选探测：
  // 从 gateway-web 跑（npm test）命中第一个，从仓库根跑命中第二个。
  const candidates = [
    path.resolve(process.cwd(), '../gateway-api/src/web/error_codes.rs'),
    path.resolve(process.cwd(), 'gateway-api/src/web/error_codes.rs'),
  ]
  const rustPath = candidates.find((p) => existsSync(p))
  if (!rustPath) {
    throw new Error(`找不到后端码表源码，已尝试：\n${candidates.join('\n')}`)
  }
  const rustSrc = readFileSync(rustPath, 'utf8')

  /** 后端常量名 → 码值 */
  const declared = new Map<string, number>()
  for (const m of rustSrc.matchAll(/pub const ([A-Z][A-Z0-9_]*): i32 = (\d+);/g)) {
    declared.set(m[1]!, Number(m[2]!))
  }

  /** ALL_CODES 数组区段（成功码 0 不在其中）里的码值 */
  const allCodesStart = rustSrc.indexOf('pub const ALL_CODES')
  const allCodesBlock = rustSrc.slice(allCodesStart, rustSrc.indexOf('];', allCodesStart))
  const backendCodes = [...allCodesBlock.matchAll(/\(([A-Z][A-Z0-9_]*),\s*"/g)].map((m) => {
    const name = m[1]!
    const code = declared.get(name)
    if (code === undefined) throw new Error(`后端常量 ${name} 未找到对应码值，正则或格式已变`)
    return code
  })

  it('解析结果自检：确实读到了后端码表', () => {
    expect(allCodesStart).toBeGreaterThan(-1)
    expect(backendCodes.length).toBeGreaterThan(30)
  })

  it('后端每个业务码，前端都有兜底文案', () => {
    const missing = backendCodes.filter((code) => !isKnownErrorCode(code))
    expect(missing, `前端缺这些码的文案: ${missing.join(', ')}`).toEqual([])
  })

  it('前端不出现后端码表里没有的码', () => {
    const extra = Object.keys(ERROR_CODES)
      .map(Number)
      .filter((code) => !backendCodes.includes(code))
    expect(extra, `前端多出这些后端未登记的码: ${extra.join(', ')}`).toEqual([])
  })

  it('前端常量名与后端常量名一致', () => {
    // 码值一致但名字分叉同样有害：前端 POINT_WRITE_UNCERTAIN / 后端 WRITE_UNCERTAIN
    // 都是 5102，读代码时会被当成两个语义。名字以 `ALL_CODES` 登记名为准。
    const backendNameByCode = new Map<number, string>()
    for (const [name, code] of declared) backendNameByCode.set(code, name)

    const mismatches = Object.entries(ERR)
      .map(([name, code]) => ({ name, code, backend: backendNameByCode.get(code) }))
      .filter((it) => it.backend !== it.name)
      .map((it) => `${it.name}(${it.code}) 应为 ${it.backend ?? '<后端未登记>'}`)

    expect(mismatches, `前端常量名与后端不一致：\n${mismatches.join('\n')}`).toEqual([])
  })

  /**
   * 文档码表守卫：`docs/api-error-codes.md` 自称「唯一对外文档」，但此前码表是
   * 纯手工副本，新增码时不会红。这里直接解析 §3 码表，与 `ALL_CODES` 双向核对，
   * 让文档从「应该同步」变成「测试强制同步」。
   */
  describe('docs/api-error-codes.md 码表同步', () => {
    const docCandidates = [
      path.resolve(process.cwd(), '../docs/api-error-codes.md'),
      path.resolve(process.cwd(), 'docs/api-error-codes.md'),
    ]
    const docPath = docCandidates.find((p) => existsSync(p))
    if (!docPath) {
      throw new Error(`找不到 docs/api-error-codes.md，已尝试：\n${docCandidates.join('\n')}`)
    }
    const docSrc = readFileSync(docPath, 'utf8')
    const sectionStart = docSrc.indexOf('## 3. 码表')
    const sectionEnd = docSrc.indexOf('## 4.', sectionStart)
    const table =
      sectionEnd > sectionStart ? docSrc.slice(sectionStart, sectionEnd) : docSrc.slice(sectionStart)

    /** 文档 §3 码表：code → 常量名 */
    const docCodes = new Map<number, string>()
    for (const m of table.matchAll(/^\|\s*(\d+)\s*\|\s*([A-Z][A-Z0-9_]*)\s*\|/gm)) {
      docCodes.set(Number(m[1]!), m[2]!)
    }
    const backendNameByCode = new Map<number, string>()
    for (const [name, code] of declared) backendNameByCode.set(code, name)

    it('解析结果自检：确实读到了 §3 码表', () => {
      expect(sectionStart).toBeGreaterThan(-1)
      expect(docCodes.size).toBeGreaterThan(30)
    })

    it('后端每个业务码，文档码表都有条目', () => {
      const missing = backendCodes
        .filter((code) => !docCodes.has(code))
        .map((code) => `${code}(${backendNameByCode.get(code) ?? '<未登记>'})`)
      expect(missing, `文档缺这些码: ${missing.join(', ')}`).toEqual([])
    })

    it('文档不登记后端码表里没有的码', () => {
      // 0 / OK 是成功码，不在 ALL_CODES 中，需排除
      const extra = [...docCodes.keys()].filter(
        (code) => code !== 0 && !backendCodes.includes(code),
      )
      expect(extra, `文档多出这些后端未登记的码: ${extra.join(', ')}`).toEqual([])
    })

    it('同名码在两边的常量名一致', () => {
      const mismatches = [...docCodes.entries()]
        .filter(([code]) => code !== 0)
        .filter(([code, docName]) => backendNameByCode.get(code) !== docName)
        .map(
          ([code, docName]) =>
            `${code}: 文档=${docName} 后端=${backendNameByCode.get(code) ?? '<未登记>'}`,
        )
      expect(mismatches, `文档常量名与后端不一致：\n${mismatches.join('\n')}`).toEqual([])
    })
  })
})

/**
 * 通知中心的错误码详情映射：HTTP 状态码给「是什么 + 下一步」，
 * 已知业务码复用字典文案；未知码回退裸码展示。
 */
describe('describeErrorDetail', () => {
  it('HTTP 状态码区间判定：100–599 命中，业务码在区间外', () => {
    expect(isHttpStatusCode(502)).toBe(true)
    expect(isHttpStatusCode(100)).toBe(true)
    expect(isHttpStatusCode(599)).toBe(true)
    // 业务码 4021/8000 不得误判为 HTTP 状态码
    expect(isHttpStatusCode(ERR.QUOTA_EXCEEDED)).toBe(false)
    expect(isHttpStatusCode(ERR.UNAUTHORIZED)).toBe(false)
    expect(isHttpStatusCode(0)).toBe(false)
    expect(isHttpStatusCode(99)).toBe(false)
    expect(isHttpStatusCode(600)).toBe(false)
    expect(isHttpStatusCode(1.5)).toBe(false)
  })

  it('HTTP 状态码：返回人话解释与排查建议', () => {
    expect(describeErrorDetail(502)).toEqual({
      label: '网关服务未就绪',
      suggestion: '网关可能正在重启，请等待几秒后刷新页面',
    })
    expect(describeErrorDetail(500)!.suggestion).toContain('系统日志')
    expect(describeErrorDetail(400)!.label).toBe('请求参数有误')
  })

  it('504 的引导必须指向「上游/设备」而不是「网关负载」', () => {
    // 504 现在的来源是 GatewayError::NoReply（设备/总线未应答）。若文案仍写
    // 「检查网关负载」，现场会去重启网关，而真正要查的是设备在线、从站地址与接线。
    const d = describeErrorDetail(504)!
    expect(d.label).toBe('上游未响应')
    expect(d.suggestion).toContain('设备')
    expect(d.suggestion).toContain('从站地址')
  })

  it('已知业务码：复用字典 message 与 hint', () => {
    expect(describeErrorDetail(ERR.UNAUTHORIZED)).toEqual({
      label: '登录状态已失效',
      suggestion: '请重新登录',
    })
    expect(describeErrorDetail(ERR.QUOTA_EXCEEDED)!.label).toBe('当前授权配额不足')
  })

  it('未知业务码返回 undefined（调用方回退「错误码 N」）', () => {
    expect(describeErrorDetail(7777)).toBeUndefined()
  })
})

/**
 * 现场调试向导数据契约测试（只测数据，不测 UI）。
 *
 * 流程数据是新人照着执行的「作业指导书」，契约破坏时会直接导致
 * 页面选项串台、勾选进度错乱或「去处理」跳到不存在的路由。
 */
import { describe, expect, it } from 'vitest'
import { ROUTE_NAMES, connectionTestLink } from '@/router/links'
import { WIZARD_PROTOCOLS, debugWizardFlows } from './debugWizardFlows'

/** 取出某条流程里的某个检查项，断言写错 id 时立刻失败而不是空转 */
function stepOf(flowId: string, stepId: string) {
  const step = debugWizardFlows.find((f) => f.id === flowId)?.steps.find((s) => s.id === stepId)
  expect(step, `${flowId}/${stepId} 不存在`).toBeTruthy()
  return step!
}

describe('debugWizardFlows 数据契约', () => {
  it('至少提供 7 条排查流程', () => {
    expect(debugWizardFlows.length).toBeGreaterThanOrEqual(7)
  })

  it('flow id 全局唯一', () => {
    const ids = debugWizardFlows.map((f) => f.id)
    expect(new Set(ids).size).toBe(ids.length)
  })

  it('每条流程至少 3 个检查项', () => {
    for (const flow of debugWizardFlows) {
      expect(flow.steps.length, `流程 ${flow.id}`).toBeGreaterThanOrEqual(3)
    }
  })

  it('step id 在同一条流程内唯一', () => {
    for (const flow of debugWizardFlows) {
      const ids = flow.steps.map((s) => s.id)
      expect(new Set(ids).size, `流程 ${flow.id}`).toBe(ids.length)
    }
  })

  it('处置入口只使用站内绝对路由或 links 构造器产出的命名路由', () => {
    for (const flow of debugWizardFlows) {
      for (const step of flow.steps) {
        if (!step.action) continue
        const to = step.action.to
        if (typeof to === 'string') {
          expect(to.startsWith('/'), `${flow.id}/${step.id}`).toBe(true)
        } else {
          // 固定业务入口一律走 links.ts 构造器：必须是命名路由位置，不允许手写 path/query
          const name = 'name' in to ? String(to.name) : ''
          expect(Object.values(ROUTE_NAMES), `${flow.id}/${step.id}`).toContain(name)
        }
        expect(step.action.label.length, `${flow.id}/${step.id}`).toBeGreaterThan(0)
      }
    }
  })

  it('链路连通性检查项统一跳连接测试执行（用构造器比对，不手写深链）', () => {
    // 端口连通与设备链路都属于「要真的发一次请求」的检查：向导只给入口，不自己探测
    expect(stepOf('modbus-tcp-unreachable', 'test-ip-port').action?.to).toEqual(connectionTestLink())
    expect(stepOf('point-write-readback-mismatch', 'check-target-device').action?.to)
      .toEqual(connectionTestLink())
    // 向导不自己发链路探测：端口连通这一步没有自动检查
    expect(stepOf('modbus-tcp-unreachable', 'test-ip-port').probe).toBeUndefined()
    // 回退守护：任何步骤都不得再手写连接测试的 path/query
    for (const flow of debugWizardFlows) {
      for (const step of flow.steps) {
        if (typeof step.action?.to !== 'string') continue
        expect(step.action.to, `${flow.id}/${step.id}`).not.toContain('connection-test')
      }
    }
  })

  it('protocol 只取允许的协议集合', () => {
    for (const flow of debugWizardFlows) {
      expect(WIZARD_PROTOCOLS, `流程 ${flow.id}`).toContain(flow.protocol)
    }
  })

  it('至少覆盖 5 种协议', () => {
    const covered = new Set(debugWizardFlows.map((f) => f.protocol))
    expect(covered.size).toBeGreaterThanOrEqual(5)
  })

  it('症状与说明文案非空', () => {
    for (const flow of debugWizardFlows) {
      expect(flow.symptom.trim(), `流程 ${flow.id}`).not.toBe('')
      expect(flow.intro.trim(), `流程 ${flow.id}`).not.toBe('')
    }
  })
})

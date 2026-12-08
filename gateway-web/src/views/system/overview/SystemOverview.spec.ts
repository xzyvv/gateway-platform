import { describe, it, expect, beforeEach, vi } from 'vitest'
import { mount, flushPromises, config } from '@vue/test-utils'
import { nextTick } from 'vue'

// 队列积压只给结论 + 「查看断连续传」深链；本页用例不装 router，统一 stub 避免解析警告刷屏
config.global.stubs = {
  ...config.global.stubs,
  RouterLink: { template: '<a><slot /></a>' },
}

const m = vi.hoisted(() => ({
  syncNtp: vi.fn(),
  genDiagnostic: vi.fn(),
  doBackup: vi.fn(),
  onRestoreFile: vi.fn(),
  push: vi.fn(),
  // 可变夹具：部分用例按需覆盖
  lastBackup: null as unknown,
  // 健康聚合报告夹具（组件明细 / 问题清单）
  healthComponents: {} as Record<string, string>,
  healthProblems: [] as Array<Record<string, string>>,
}))

vi.mock('vue-router', () => ({
  useRouter: () => ({ push: m.push }),
  useRoute: () => ({ query: {}, params: {} }),
}))

vi.mock('@/composables/system/useSystem', async () => {
  const { ref, reactive, computed } = await import('vue')
  return {
    useSystem: () => ({
      status: reactive({ online_devices: 1, queue_length: 2, cpu_usage: 3, mem_usage: 4 }),
      version: reactive({ version: '1.0.0', build_time: '2026-01-01', git_hash: 'abc' }),
      ntp: reactive({ status: 'sync', offset_ms: 12 }),
      loading: ref(false),
      // 组件健康 / 问题清单：来自 /api/health/report 的共享快照
      healthRows: computed(() =>
        Object.entries(m.healthComponents).map(([name, status]) => ({ name, status })),
      ),
      healthProblems: computed(() => m.healthProblems),
      healthLoading: ref(false),
      // 综合状态：与 useHealthReport 的 overallStatus 同一份文案（正常/降级/严重）
      healthOverallStatus: computed(() => ({ value: 'ok' as const, label: '正常', type: 'success' as const })),
      ntpStatusMap: { sync: '已同步', not_sync: '未同步', unknown: '未知', error: '异常' },
      ntpTagType: (s: string) => (s === 'sync' ? 'success' : s === 'error' ? 'danger' : s === 'not_sync' ? 'warning' : 'info'),
      nowTime: ref('2026-10-13 10:00:00'),
      fmtPct: (v: unknown) => (v == null ? '-' : `${Number(v).toFixed(1)}%`),
      syncNtp: m.syncNtp,
      diagLoading: ref(false),
      genDiagnostic: m.genDiagnostic,
      backupLoading: ref(false),
      lastBackup: ref(m.lastBackup),
      doBackup: m.doBackup,
      onRestoreFile: m.onRestoreFile,
    }),
  }
})

import SystemOverview from './SystemOverview.vue'

async function gotoTab(wrapper: ReturnType<typeof mount>, index: number) {
  const items = wrapper.findAll('.el-tabs__item')
  await items[index]!.trigger('click')
  await flushPromises()
  await nextTick()
}

describe('SystemOverview.vue', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    m.lastBackup = null
    m.healthComponents = {}
    m.healthProblems = []
  })

  it('默认"运行状态"tab 渲染系统信息 / NTP，且不再重复渲染指标原始文本（E3）', async () => {
    const wrapper = mount(SystemOverview)
    await flushPromises()
    const text = wrapper.text()
    expect(text).toContain('1.0.0')
    expect(text).toContain('2026-01-01')
    expect(text).toContain('abc')
    expect(text).toContain('3.0%') // cpu_usage
    expect(text).toContain('4.0%') // mem_usage
    expect(text).toContain('已同步') // ntpStatusMap['sync']
    expect(text).toContain('12 ms') // ntp.offset_ms
    // 指标统一在「运维监控 › 运行观测 › 运行指标」，本页不再画第二份
    expect(wrapper.find('.metrics').exists()).toBe(false)
    wrapper.unmount()
  })

  it('"运行状态"tab：组件健康明细表不再重复绘制，只留结论条与权威页入口', async () => {
    m.healthComponents = { mqtt: 'down', process: 'ok' }
    const wrapper = mount(SystemOverview)
    await flushPromises()
    await nextTick()
    const text = wrapper.text()
    // 组件明细表与「运维 › 健康诊断 › 健康报告」画的是同一份 report.components
    expect(text).not.toContain('组件健康状态')
    expect(text).not.toContain('MQTT 客户端')
    // 结论条仍在：综合状态 + 分级计数 + 深链
    expect(text).toContain('正常')
    expect(text).toContain('严重 0')

    const goReport = wrapper.findAll('button').find((b) => b.text().includes('查看健康报告'))
    expect(goReport).toBeTruthy()
    await goReport!.trigger('click')
    expect(m.push).toHaveBeenCalledWith({
      name: 'OpsHub',
      query: { tab: 'gateway-diag', sub: 'health-report' },
    })
    wrapper.unmount()
  })

  it('"运行状态"tab：健康问题清单不再重复绘制，结论条按同一份 problems 计数', async () => {
    m.healthProblems = [
      { level: 'critical', code: 'MQTT_DISCONNECTED', message: 'MQTT 未连接：采集到的数据无法上传', hint: '检查 broker 地址与凭据' },
    ]
    const wrapper = mount(SystemOverview)
    await flushPromises()
    await nextTick()
    const text = wrapper.text()
    // 条目本体只在权威页展开；本页只给分级计数
    expect(text).not.toContain('健康问题（1）')
    expect(text).not.toContain('MQTT_DISCONNECTED')
    expect(text).not.toContain('检查 broker 地址与凭据')
    expect(text).toContain('严重 1')
    wrapper.unmount()
  })

  it('没有健康快照时结论条如实显示计数为 0，不再渲染组件表空态', async () => {
    const wrapper = mount(SystemOverview)
    await flushPromises()
    await nextTick()
    const text = wrapper.text()
    expect(text).not.toContain('暂无组件状态数据')
    expect(text).toContain('严重 0')
    wrapper.unmount()
  })

  it('点击"立即同步"触发 syncNtp', async () => {
    const wrapper = mount(SystemOverview)
    await flushPromises()
    const btn = wrapper.findAll('button').find((b) => b.text().includes('立即同步'))
    expect(btn).toBeTruthy()
    await btn!.trigger('click')
    expect(m.syncNtp).toHaveBeenCalledTimes(1)
    wrapper.unmount()
  })

  it('"审计与维护"tab：触发诊断报告与备份', async () => {
    const wrapper = mount(SystemOverview)
    await flushPromises()
    await gotoTab(wrapper, 1)

    const diag = wrapper.findAll('button').find((b) => b.text().includes('生成并下载诊断报告'))
    const backup = wrapper.findAll('button').find((b) => b.text().includes('生成并下载备份'))
    expect(diag).toBeTruthy()
    expect(backup).toBeTruthy()
    await diag!.trigger('click')
    expect(m.genDiagnostic).toHaveBeenCalledTimes(1)
    await backup!.trigger('click')
    expect(m.doBackup).toHaveBeenCalledTimes(1)
    wrapper.unmount()
  })

  it('"审计与维护"tab：不再重复渲染审计表，只留唯一入口深链（E4）', async () => {
    const wrapper = mount(SystemOverview)
    await flushPromises()
    await gotoTab(wrapper, 1)

    const text = wrapper.text()
    expect(text).not.toContain('操作审计日志')
    expect(text).toContain('配置审计')
    // 本页不再有审计刷新按钮
    const auditCard = wrapper.findAll('.section-card').find((c) => c.text().includes('操作审计日志'))
    expect(auditCard).toBeUndefined()
    wrapper.unmount()
  })

  it('"审计与维护"tab：已有备份时渲染备份摘要', async () => {
    m.lastBackup = {
      createdAt: 1700000000000,
      gatewayVersion: '9.9.9',
      meta: { busCount: 1, deviceCount: 2, pointCount: 3 },
      auditLogs: [1, 2],
    }
    const wrapper = mount(SystemOverview)
    await flushPromises()
    await gotoTab(wrapper, 1)
    const text = wrapper.text()
    expect(text).toContain('9.9.9')
    expect(text).toContain('备份时间')
    wrapper.unmount()
  })
})
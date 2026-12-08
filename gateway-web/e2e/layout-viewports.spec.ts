import { test, expect } from '@playwright/test'
import { loginViaForm, stubLanDiscovery } from './helpers'

/**
 * 布局回归：重点页面在桌面与工业平板视口下不得出现「页面级」横向溢出。
 *
 * 只断言文档宽度，不断言表格内部——DataTable 列多于可用宽度时本来就应该
 * 在表格容器内横向滚动，那属于正常能力而非缺陷；真正要拦的是工具栏固定宽度、
 * 卡片 min-width、图表容器把整页顶出横向滚动条。
 *
 * 视口取值对应验收目标：1920/1440 桌面，以及 1366×768 @125% 缩放（有效约 1093px）
 * 的工业 PC——本次断点归并（1280/1440）主要影响的就是后两者；390px 仅做移动兜底。
 */

const PAGES = [
  // 概览已纳入 Hub 壳：按页签深链量测，壳层导航形态（竖导航 / 顶部横条）才会生效
  { path: '/overview?tab=overview', label: '总览' },
  { path: '/overview?tab=realtime', label: '实时监控' },
  { path: '/devices?tab=devices', label: '设备清单' },
  { path: '/points?tab=points', label: '点位清单' },
  { path: '/data?tab=history', label: '历史数据' },
  { path: '/system/config?tab=runtime-config', label: '运行参数' },
]

const VIEWPORTS = [
  { name: '桌面 1920×1080', width: 1920, height: 1080 },
  { name: '桌面 1440×900', width: 1440, height: 900 },
  { name: '工业平板 1093×614', width: 1093, height: 614 },
  { name: '移动兜底 390×844', width: 390, height: 844 },
]

test.beforeEach(async ({ page }) => {
  await stubLanDiscovery(page)
})

for (const vp of VIEWPORTS) {
  test(`${vp.name}：重点页面无页面级横向溢出`, async ({ page }) => {
    await page.setViewportSize({ width: vp.width, height: vp.height })
    await loginViaForm(page)

    for (const p of PAGES) {
      await test.step(p.label, async () => {
        await page.goto(p.path)
        // 等主内容挂载后再量测：异步页签与图表未就绪时宽度不具备代表性
        await expect(page.locator('.main-content').first()).toBeVisible()
        await expect
          .poll(
            () => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
            `${p.label}（${vp.name}）出现页面级横向溢出`,
          )
          .toBeLessThanOrEqual(1)
      })
    }
  })
}

test('桌面视口：暗色主题与表格密度使用共享样式', async ({ page }) => {
  await page.setViewportSize({ width: 1920, height: 1080 })
  await loginViaForm(page)
  await page.goto('/devices?tab=devices')

  // 隔离环境没有设备行；表头与数据单元格共用同一条密度规则，可稳定验证样式级联
  const firstCell = page.locator('.el-table thead th.el-table__cell').first()
  await expect(firstCell).toHaveCSS('padding', '10px 0px')

  await page.getByRole('button', { name: '切换暗色主题' }).click()
  await expect(page.locator('html')).toHaveClass(/dark/)
  await expect(page.getByRole('button', { name: '切换亮色主题' })).toBeVisible()

  await page.getByRole('button', { name: '切换表格密度为紧凑' }).click()
  await expect(firstCell).toHaveCSS('padding', '6px 0px')
  await expect(page.locator('.data-table-wrap')).toHaveAttribute('data-size', 'small')

  await page.getByRole('button', { name: '切换表格密度为标准' }).click()
  await expect(firstCell).toHaveCSS('padding', '10px 0px')
  await page.getByRole('button', { name: '切换亮色主题' }).click()
  await expect(page.locator('html')).not.toHaveClass(/dark/)
})

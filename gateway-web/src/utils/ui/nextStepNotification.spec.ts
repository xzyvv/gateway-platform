import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises } from '@vue/test-utils'
import { showNextStepNotification } from './nextStepNotification'

/** 通知通过 body teleport 渲染，必须验证真实按钮点击，而不是只断言配置对象。 */
describe('showNextStepNotification', () => {
  beforeEach(() => {
    document.body.innerHTML = ''
  })
  afterEach(() => {
    document.body.innerHTML = ''
  })

  it('渲染下一步动作，点击后执行回调并关闭通知', async () => {
    const onClick = vi.fn()
    showNextStepNotification({
      title: '点位已保存',
      message: '可继续验证',
      actions: [
        { label: '读取验证', onClick },
        { label: '查看历史', onClick: vi.fn(), primary: false },
      ],
      duration: 0,
    })
    await flushPromises()

    const buttons = [...document.body.querySelectorAll('button')]
    const read = buttons.find((b) => b.textContent?.trim() === '读取验证')
    const history = buttons.find((b) => b.textContent?.trim() === '查看历史')
    expect(read).toBeTruthy()
    expect(history).toBeTruthy()

    read!.click()
    await flushPromises()
    expect(onClick).toHaveBeenCalledOnce()
    await vi.waitFor(() => expect(document.body.textContent).not.toContain('点位已保存'))
  })
})

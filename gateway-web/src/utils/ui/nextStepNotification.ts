import { h } from 'vue'
import { ElButton, ElNotification } from 'element-plus'

export interface NextStepAction {
  label: string
  onClick: () => void
  primary?: boolean
}

/**
 * 保存 / 导入成功后的非阻塞下一步。
 *
 * 成功消息仍保留在原操作位置；这里补充可直接执行的后续动作，
 * 避免用户保存后还要自己判断该去哪个页面。
 */
export function showNextStepNotification(options: {
  title: string
  message: string
  actions: NextStepAction[]
  duration?: number
}) {
  const notification = ElNotification({
    title: options.title,
    type: 'success',
    duration: options.duration ?? 8000,
    position: 'bottom-right',
    message: h('div', { class: 'next-step-notification' }, [
      h('p', { class: 'next-step-message' }, options.message),
      h('div', { class: 'next-step-actions' }, options.actions.map((action) =>
        h(ElButton, {
          key: action.label,
          type: action.primary === false ? 'default' : 'primary',
          size: 'small',
          onClick: () => {
            notification.close()
            action.onClick()
          },
        }, () => action.label),
      )),
    ]),
  })
  return notification
}

import type { Component } from 'vue'

export interface MenuItem {
  title: string
  path: string
  icon: Component
  /** 悬停提示：写清与相近入口的边界（如「报文调试」构造下发 vs「总线抓包」观察原始帧） */
  description?: string
  /** 整项仅管理员可见；用于 path 不带 query、但默认落地页仅管理员的菜单 */
  requireAdmin?: boolean
  /**
   * 权限检查用的落地目标（含 query）。
   * 仅用于 path 是旧路径、点击后会重定向到另一个受限页签的场景；
   * 不改变 el-menu 的 index，因此不会影响菜单高亮。
   */
  accessPath?: string
}

export interface MenuGroup {
  name: string
  icon: Component
  items: MenuItem[]
}

export interface NavIndexItem {
  id: string
  title: string
  subtitle?: string
  /** 别名词典：搜索主名与菜单/页签实际文字不一致时在此登记，
   *  让侧栏搜索按用户看到的字也能命中（守护测试见 navTargets.spec.ts）。 */
  alias?: string
  icon: Component
  /** 站内目标：裸路径打开 Hub 默认页签，`?tab=` 打开指定页签 */
  target: string
}

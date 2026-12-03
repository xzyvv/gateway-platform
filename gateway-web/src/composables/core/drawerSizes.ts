/**
 * 按需抽屉的统一尺寸档位。
 *
 * 原先 7 处抽屉各写各的宽度（420px / 36% / 40% / 42% / 46% / 72% / min(1100px,92vw)），
 * 同类内容宽度不一致，窄屏上百分比抽屉还会挤压主内容。这里收敛为三档：
 * - sm：通知、安全风险等窄信息面板，固定 420px；
 * - md：单个对象详情（报文、设备健康、地址占用），46% 兼顾对照与可读；
 * - lg：带操作的工具抽屉（点位工具、上行测试），上限 1100px，窄屏退化为 92vw。
 */
export const DRAWER_SIZE_SM = '420px'
export const DRAWER_SIZE_MD = '46%'
export const DRAWER_SIZE_LG = 'min(1100px, 92vw)'

import { ref, onUnmounted } from 'vue'
import { ElLoading,  ElMessageBox } from 'element-plus'
import { ElMessage } from '@/utils/ui/feedbackMessage'
import {
  isTauri, loadGatewayConfig, setActiveGateway, saveGatewayConfig,
  scanGatewayLan, checkUrlHealth, refreshAfterGatewaySwitch,
  getInflightCount, onInflightCountChange, abortAllInflight,
  type GatewayEntry, type DiscoveredGateway,
} from '@/api'
import { extractErrorMessage } from '@/utils/error/errorHandler'

/**
 * 网关切换 + LAN 扫描 composable
 *
 * 从 Layout.vue 拆出，集中维护：
 *   - 桌面端（Tauri）多网关列表 / 当前激活网关
 *   - 网关切换流程（drain in-flight → 持久化 → liveness 探测 → reload）
 *   - LAN 网关扫描 + 弹窗展示 + 一键添加
 *   - 全局 in-flight 计数订阅（用于顶栏 banner）
 *
 * 设计要点：
 *   - 内部自动注册 onUnmounted 清理，无需外部手动管理定时器/订阅
 *   - isTauriEnv 在创建时确定（isTauri() 同步返回），不响应运行时切换
 *   - performGatewaySwitch 内嵌 ElLoading.service，不需要外部包裹
 *
 * 使用方（Layout.vue）只需：
 *   const sw = useGatewaySwitcher()
 *   // 模板里：sw.gateways / sw.activeGatewayName / sw.isSwitchingGateway ...
 *   // 事件里：sw.onGatewayCmd(cmd) / sw.performLanScan() / sw.addDiscoveredGateway(gw)
 */
export function useGatewaySwitcher() {
  const isTauriEnv = isTauri()

  const gateways = ref<GatewayEntry[]>([])
  const activeGatewayName = ref('')
  const activeGatewayUrl = ref('')
  const isSwitchingGateway = ref(false)

  // in-flight 请求计数 banner
  const inflightBanner = ref(false)
  let unsubscribeInflight: (() => void) | null = null

  // LAN 扫描状态
  const isScanning = ref(false)
  const scanResults = ref<DiscoveredGateway[]>([])
  const showScanDialog = ref(false)

  async function refreshGateways() {
    if (!isTauriEnv) return
    const cfg = await loadGatewayConfig()
    gateways.value = cfg.gateways || []
    activeGatewayName.value = cfg.active || ''
    const gw = gateways.value.find((g) => g.name === activeGatewayName.value)
    activeGatewayUrl.value = gw ? gw.url : ''
  }

  /**
   * A3 修复：等所有 in-flight 请求自然结束（最多 timeoutMs），超时则 abort。
   * 原实现切网关直接 reload()，导致用户提交的"保存配置"等写请求在 in-flight 时
   * 被 Tauri 端仍在后台执行，最终可能写入错误的网关。
   */
  async function waitForInflightDrain(timeoutMs = 3000): Promise<void> {
    const t0 = Date.now()
    while (Date.now() - t0 < timeoutMs) {
      if (getInflightCount() === 0) return
      await new Promise((r) => setTimeout(r, 50))
    }
    if (getInflightCount() > 0) {
      abortAllInflight('gateway switch timeout')
      await new Promise((r) => setTimeout(r, 200))
    }
  }

  /**
   * 探测新网关的 liveness（仅 desktop 模式有意义）。
   */
  async function probeNewGateway(url: string): Promise<boolean> {
    // Tauri 模式：通过 Rust 健康检测命令，避免 webview 直连 HTTP（CSP 收紧后必需）
    if (isTauri()) {
      const health = await checkUrlHealth(url)
      return health?.reachable ?? false
    }
    const controller = new AbortController()
    const tid = setTimeout(() => controller.abort(), 4000)
    try {
      const resp = await fetch(`${url.replace(/\/$/, '')}/health/live`, {
        signal: controller.signal,
      })
      return resp.ok
    } catch {
      return false
    } finally {
      // 成功与失败路径都要清定时器，否则失败时会有一个 4s 后才触发的
      // 残留定时器，对已废弃的 controller 调 abort
      clearTimeout(tid)
    }
  }

  /**
   * 统一切网关入口。
   *   1. 锁定下拉防并发
   *   2. 等 in-flight 收尾
   *   3. **先探测新网关 liveness**（不通就直接返回，配置完全不动）
   *   4. desktop 持久化新激活项
   *   5. 刷新页面加载新网关上下文
   *
   * 探测必须在持久化**之前**：原实现先 setActiveGateway（内部就启动了
   * 200ms 后的 reload）再探测，目标不可达时页面已经开始刷新，
   * 错误提示来不及展示、配置也已指向坏网关，且没有回滚路径。
   */
  async function performGatewaySwitch(targetName: string, targetUrl?: string): Promise<void> {
    if (isSwitchingGateway.value) return
    isSwitchingGateway.value = true

    const loading = ElLoading.service({
      lock: true,
      text: `正在切换到网关 "${targetName}"...`,
      background: 'rgba(0, 0, 0, 0.4)',
    })

    try {
      await waitForInflightDrain(3000)

      // 先刷新网关列表再解析目标 URL：列表是探测与切换的共同数据源，
      // 列表为空时（如页面刚加载、尚未 refreshGateways）会解析不出 URL。
      await refreshGateways()
      const url = targetUrl || gateways.value.find((g) => g.name === targetName)?.url
      if (!url) throw new Error(`未找到网关 ${targetName} 的 URL`)

      // 探测前置：不可达就到此为止，配置与 active 都不动
      const reachable = await probeNewGateway(url)
      if (!reachable) throw new Error(`新网关 ${targetName} 不可达（health/live 未响应）`)

      // 探测通过才持久化
      await setActiveGateway(targetName)
      await refreshGateways()

      loading.close()
      ElMessage.success(`已切换到网关 "${targetName}"`)
      // 持久化成功后再刷新：abort 在飞请求 + reload 加载新网关上下文
      // （内部有 200ms 延迟，不再另加一次 reload）
      refreshAfterGatewaySwitch()
    } catch (e) {
      loading.close()
      const msg = extractErrorMessage(e)
      ElMessage.error(`切换失败：${msg}`)
    } finally {
      isSwitchingGateway.value = false
    }
  }

  async function onGatewayCmd(cmd: string) {
    if (cmd === 'add') {
      try {
        const { value } = await ElMessageBox.prompt(
          '请输入网关地址，如 http://192.168.1.100:8080',
          '新增网关',
          {
            confirmButtonText: '确定',
            cancelButtonText: '取消',
            inputPattern: /^https?:\/\/.+/,
            inputErrorMessage: '请输入有效的 http(s) 地址',
            inputMaxLength: 256,
          } as Record<string, unknown>,
        )
        const url = value.trim()
        const name = url
        // 先探测新地址可达，再落配置：地址填错（IP 打错一位、端口写错）是
        // 「新增网关」最常见的失误，若先把 active 切过去再探测，失败时
        // 配置已指向不可达地址，且当前工作状态的 active 已被改掉。
        const reachable = await probeNewGateway(url)
        if (!reachable) {
          ElMessage.error(`网关 ${url} 不可达（health/live 未响应），未添加`)
          return
        }
        // 去重：同名则覆盖。active 保持不变——切换交给下面的 performGatewaySwitch，
        // 由它统一走「持久化 + 刷新」流程。
        const list = gateways.value.filter((g) => g.name !== name)
        list.push({ name, url })
        await saveGatewayConfig({ gateways: list, active: activeGatewayName.value || name })
        await refreshGateways()
        await performGatewaySwitch(name, url)
      } catch { /* 用户取消 */ }
    } else if (cmd === 'scan') {
      await performLanScan()
    } else if (cmd.startsWith('switch:')) {
      const name = cmd.slice('switch:'.length)
      await performGatewaySwitch(name)
    }
  }

  /** 扫描局域网，结果展示在弹窗里 */
  async function performLanScan() {
    if (!isTauriEnv || isScanning.value) return
    isScanning.value = true
    showScanDialog.value = true
    scanResults.value = []
    try {
      const results = await scanGatewayLan(8080)
      scanResults.value = results
      if (results.length > 0) {
        ElMessage.success(`发现 ${results.length} 个网关`)
      } else {
        ElMessage.warning('未发现网关设备')
      }
    } catch (e) {
      const msg = extractErrorMessage(e)
      ElMessage.error(`扫描失败：${msg}`)
    } finally {
      isScanning.value = false
    }
  }

  /** 主动关闭扫描弹窗（弹窗 footer 关闭按钮用） */
  function closeScanDialog() {
    showScanDialog.value = false
  }

  /** 把扫描到的网关加入配置列表（去重） */
  async function addDiscoveredGateway(gw: DiscoveredGateway) {
    const url = `http://${gw.ip}:${gw.port}`
    if (gateways.value.some((g) => g.url === url)) {
      ElMessage.info('该网关已在列表中')
      return
    }
    const name = gw.name || gw.ip
    const list = [...gateways.value, { name, url }]
    await saveGatewayConfig({ gateways: list, active: activeGatewayName.value || name })
    await refreshGateways()
    ElMessage.success(`已新增网关 "${name}"`)
  }

  // 桌面端订阅 in-flight 计数（Web 模式不订阅，避免泄漏）
  if (isTauriEnv) {
    unsubscribeInflight = onInflightCountChange((n) => {
      inflightBanner.value = n > 0
    })
  }

  onUnmounted(() => {
    if (unsubscribeInflight) {
      unsubscribeInflight()
      unsubscribeInflight = null
    }
  })

  return {
    // 环境
    isTauriEnv,
    // 网关列表
    gateways,
    activeGatewayName,
    activeGatewayUrl,
    isSwitchingGateway,
    refreshGateways,
    performGatewaySwitch,
    onGatewayCmd,
    // liveness 探测（外部一般不需要，暴露便于测试覆盖 web 分支的 fetch + signal 路径）
    probeNewGateway,
    // LAN 扫描
    isScanning,
    scanResults,
    showScanDialog,
    performLanScan,
    addDiscoveredGateway,
    closeScanDialog,
    // 全局计数
    inflightBanner,
  }
}
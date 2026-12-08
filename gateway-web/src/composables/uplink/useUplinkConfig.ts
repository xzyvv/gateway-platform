import { ref, computed, onMounted } from 'vue'
import { useRouter } from 'vue-router'
import { ElMessage } from '@/utils/ui/feedbackMessage'
import {
  getUplinkConfig,
  listTemplateVars,
  exportTemplate as exportTemplateApi,
  type UplinkConfig,
  type TemplateVarInfo,
} from '@/api/uplink/uplink'
import { logWarn } from '@/utils/logger'
import { triggerDownload } from '@/utils/csv/exportCsv'
import { mqttConfigSectionLink, uplinkTesterLink } from '@/router/links'

/**
 * 「上送模板」页数据层封装（只读）。
 *
 * 写入口已收敛：上送模板与「配置管理 › 运行参数 › MQTT › 高级 › 上送模板」是同一个配置字段
 * （config.mqtt.payload_template），本页只负责展示当前生效值并给出到唯一可写入口的深链，
 * 不再提供保存 / 导入 / 模板库填充 / 插入变量等写动作，也因此不需要脏守卫。
 *
 * 职责边界：模板渲染预览与真实上行测试统一由「上行测试」（UplinkTester.vue）承担。
 */
export function useUplinkConfig() {
  const router = useRouter()
  const loading = ref(false)
  const exporting = ref(false)

  const cfg = ref<UplinkConfig>({
    enabled: false,
    template: '',
  })

  const templateVars = ref<TemplateVarInfo[]>([])
  const varsPanelOpen = ref<string[]>([])

  const compileError = computed<string | null>(() => {
    if (!cfg.value.template) return null
    const opens = (cfg.value.template.match(/\$\{/g) || []).length
    const closes = (cfg.value.template.match(/\}/g) || []).length
    if (opens > closes) return `存在未闭合的 \${ (${opens} 个开始、${closes} 个结束)`
    return null
  })

  const templateBytes = computed(() => new Blob([cfg.value.template]).size)
  const variableCount = computed(() => (cfg.value.template.match(/\$\{[^}]+\}/g) || []).length)
  const totalVariables = computed(() => templateVars.value.length)

  async function loadConfig() {
    loading.value = true
    try {
      cfg.value = await getUplinkConfig()
    } catch (e) {
      // 首次访问可能 404：保持空模板与「未启用」，不展示一份并不生效的默认模板
      logWarn('uplink', 'load config failed (keeping empty):', e)
    } finally {
      loading.value = false
    }
  }

  async function doExportTemplate() {
    exporting.value = true
    try {
      const data = await exportTemplateApi()
      const payload = JSON.stringify({
        template: data.template,
        enabled: data.enabled,
        encoding: data.encoding,
        max_bytes: data.max_bytes,
        exported_at: data.exported_at,
      }, null, 2)
      const blob = new Blob([payload], { type: 'application/json' })
      triggerDownload(blob, `uplink-template-${Date.now()}.json`)
      ElMessage.success('模板已导出为 JSON 文件')
    } catch {
      /* axios 拦截器已弹窗 */
    } finally {
      exporting.value = false
    }
  }

  /** 跳到唯一可写入口：运行参数 › MQTT › 高级 › 上送模板 */
  function goMqttConfig() {
    router.push(mqttConfigSectionLink())
  }

  function goTester() {
    router.push(uplinkTesterLink())
  }

  onMounted(async () => {
    await loadConfig()
    try {
      templateVars.value = await listTemplateVars()
    } catch (err) {
      // 变量清单以 /api/uplink/vars 为准；取不到时保持为空，避免展示与后端不一致的硬编码清单
      logWarn('uplink:vars', err, '变量清单加载失败')
    }
  })

  return {
    // state
    loading, exporting,
    templateVars, varsPanelOpen, cfg,
    // computed
    compileError, templateBytes, variableCount, totalVariables,
    // actions
    loadConfig, doExportTemplate, goMqttConfig, goTester,
  }
}

<template>
  <el-card shadow="never" class="section-card">
    <template #header>
      <strong>{{ title }}（{{ problems.length }}）</strong>
    </template>
    <div v-if="!sorted.length" class="empty-ok">
      <el-icon><CircleCheck /></el-icon>
      <span>未发现需要处置的问题</span>
    </div>
    <div v-for="(p, i) in sorted" :key="`${p.code}-${i}`" class="problem">
      <el-tag :type="levelMeta(p.level).type" size="small" effect="dark" class="p-level">
        {{ levelMeta(p.level).label }}
      </el-tag>
      <div class="p-body">
        <div class="p-msg"><code class="p-code">{{ p.code }}</code>{{ p.message }}</div>
        <div class="p-hint">{{ p.hint }}</div>
      </div>
      <!-- 与「当前异常」同一份处置入口映射：健康报告此前只给结论不给入口，
           现场看完还得自己判断该进哪个页面 -->
      <el-button size="small" type="primary" link class="p-action" @click="go(p)">
        {{ actionOf(p).action }}
      </el-button>
    </div>
  </el-card>
</template>

<script setup lang="ts">
/**
 * 分级问题清单（B1 共享展示）
 *
 * 数据只来自 `/api/health/report` 的 `problems`。健康报告、自诊断、网关信息
 * 三个页面共用这一个组件，保证同一份问题在不同页面的分级顺序、文案与配色一致，
 * 也避免三个页面各写一份排序/徽章映射后互相漂移。
 */
import { computed } from 'vue'
import { useRouter } from 'vue-router'
import { CircleCheck } from '@element-plus/icons-vue'
import { ElTag } from 'element-plus'
import type { HealthProblem } from '@/api/system/status'
import { problemLevelMeta } from '@/utils/health/healthStatus'
import { problemActionFor } from '@/utils/health/problemAction'

const props = withDefaults(defineProps<{ problems: HealthProblem[]; title?: string }>(), {
  title: '待处置问题',
})

const router = useRouter()

const LEVEL_ORDER: Record<string, number> = { critical: 0, warning: 1, info: 2 }

const sorted = computed(() =>
  [...props.problems].sort((a, b) => (LEVEL_ORDER[a.level] ?? 9) - (LEVEL_ORDER[b.level] ?? 9)),
)

// 分级中文名 + 徽章色统一走 utils/healthStatus（与结论条、调试台探针同一份口径，DD-72）
const levelMeta = (level: string) => problemLevelMeta(level)

/** 处置入口与「当前异常」共用同一份映射，两页不会各写一份后互相漂移 */
const actionOf = (p: HealthProblem) => problemActionFor(p.code, p.bus)

function go(p: HealthProblem): void {
  router.push(actionOf(p).to)
}
</script>

<style scoped>
.section-card { margin-bottom: 16px; }
.empty-ok { display: flex; align-items: center; gap: 8px; color: var(--text-success); }
.problem { display: flex; align-items: center; gap: 10px; padding: 10px 0; border-bottom: 1px solid var(--el-border-color-lighter); }
.problem:last-child { border-bottom: none; }
.p-level { flex-shrink: 0; }
.p-body { flex: 1; min-width: 0; }
.p-action { flex-shrink: 0; white-space: nowrap; }
.p-msg { font-size: 0.9rem; }
.p-code { margin-right: 8px; color: var(--text-secondary); }
.p-hint { color: var(--text-secondary); font-size: 0.8rem; margin-top: 4px; }
</style>

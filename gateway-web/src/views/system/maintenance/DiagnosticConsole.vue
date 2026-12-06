<template>
  <el-card shadow="never" class="section-card">
    <template #header>
      <SectionHeader title="诊断命令" icon="Tools" />
    </template>
    <div class="quick-cmds">
      <span class="quick-cmds-label">常用命令：</span>
      <el-button
        v-for="c in quickCommands"
        :key="c"
        size="small"
        plain
        type="primary"
        :loading="cmdLoading && command === c"
        @click="runQuick(c)"
      >{{ c }}</el-button>
    </div>
    <el-input
      v-model="command"
      placeholder="输入命令（如: df -h, free -m, uptime）"
      aria-label="执行命令"
      clearable
      @keyup.enter="execCommand"
      class="cmd-input"
    >
      <template #append>
        <el-button type="primary" :loading="cmdLoading" :disabled="!command.trim()" @click="execCommand">
          <el-icon><Right /></el-icon> 执行
        </el-button>
      </template>
    </el-input>
    <!-- B2 修复：实时显示预校验结果，让用户在按下"执行"前就能看到是否被白名单拒 -->
    <div v-if="command.trim() && cmdPrecheck && !cmdPrecheck.ok" class="cmd-precheck-error">
      <el-icon><Warning /></el-icon>
      <span>{{ cmdPrecheck.error }}</span>
    </div>
    <div v-if="cmdOutput" class="cmd-output-wrap">
      <el-button size="small" plain class="cmd-copy-btn" @click="copyOutput">
        <el-icon><CopyDocument /></el-icon> 复制
      </el-button>
      <pre class="cmd-output">{{ cmdOutput }}</pre>
    </div>
  </el-card>
</template>

<script setup lang="ts">
/**
 * 诊断命令台（白名单命令执行）。
 *
 * 原挂在「系统 › 日志与审计 › 实时日志」页底部。日志页对所有角色开放，而
 * 命令执行是高危能力（后端白名单兜底，但前端不该把它摆在普通查看路径上）。
 * 现移到「系统 › 自动化」—— 该页签整体限管理员，因此本分段自动限管理员，
 * 无需再单独登记权限规则。
 *
 * 行为与原实现一致：快捷命令与自由输入共用同一套前端白名单预校验（utils/diagnosticsCommands），
 * 后端仍会兜底拒非白名单命令。
 */
import { computed, ref, watch } from 'vue'
import { ElMessage } from '@/utils/ui/feedbackMessage'
import { diagnosticsExec } from '@/api/diagnostics/raw'
import { precheckCommand, QUICK_DIAGNOSTIC_COMMANDS } from '@/utils/diagnosticsCommands'
import { copyText } from '@/utils/ui/clipboard'
import { useUnmountedGuard } from '@/composables/core/useUnmountedGuard'

const quickCommands: ReadonlyArray<string> = QUICK_DIAGNOSTIC_COMMANDS
const command = ref('')
const cmdOutput = ref('')
const cmdLoading = ref(false)
const { isUnmounted } = useUnmountedGuard()

// B2 修复：响应式预校验结果——command 一变即重算，UI 可在用户输入时即时提示。
const cmdPrecheck = computed(() =>
  command.value.trim() ? precheckCommand(command.value) : null,
)

watch(command, () => {
  cmdOutput.value = ''
})

async function execCommand(): Promise<void> {
  if (!command.value.trim()) return
  // B2 修复：前端先做白名单预校验，给用户即时反馈。后端仍会兜底拒非白名单命令。
  const precheck = precheckCommand(command.value)
  if (!precheck.ok) {
    cmdOutput.value = ''
    ElMessage.error(precheck.error ?? '命令校验失败')
    return
  }
  cmdLoading.value = true
  try {
    const resp = await diagnosticsExec(command.value.trim())
    if (isUnmounted()) return
    cmdOutput.value = resp.output
  } catch (e) {
    // 写操作失败全局不再弹窗（拦截器只留痕），此处给出带动作语境的提示
    ElMessage.errorAction(e, '命令执行失败')
  } finally {
    if (!isUnmounted()) cmdLoading.value = false
  }
}

function runQuick(c: string): void {
  command.value = c
  void execCommand()
}

async function copyOutput(): Promise<void> {
  if (!cmdOutput.value) return
  // 统一走 utils/clipboard（含非安全上下文的 execCommand 回退）：
  // 诊断命令输出常要贴给研发，假成功会让人贴出空内容
  await copyText(cmdOutput.value, '已复制到剪贴板')
}
</script>

<style scoped>
.quick-cmds {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  margin-bottom: 12px;
}
/* 长命令（如 dmesg | tail -20）在窄屏下截断显示，避免按钮溢出 */
.quick-cmds .el-button {
  max-width: 180px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: 'Consolas', 'Monaco', monospace;
  font-size: 0.75rem;
}
.quick-cmds-label {
  font-size: 0.8125rem;
  color: var(--text-secondary);
  margin-right: 2px;
}
.cmd-input {
  margin-bottom: 12px;
}

/* B2 修复：诊断命令预校验失败时的红字提示 */
.cmd-precheck-error {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-top: -8px;
  margin-bottom: 12px;
  padding: 6px 10px;
  background: rgba(var(--color-danger-rgb), 0.08);
  border: 1px solid rgba(var(--color-danger-rgb), 0.25);
  border-radius: var(--radius-small);
  color: var(--text-danger);
  font-size: 0.75rem;
  line-height: 1.4;
}
.cmd-precheck-error .el-icon {
  flex-shrink: 0;
}

.cmd-output {
  background: var(--code-bg-alt);
  color: var(--code-text);
  padding: 14px 16px;
  border-radius: var(--radius-table);
  margin-top: 12px;
  max-height: 300px;
  overflow: auto;
  font-family: 'Consolas', 'Monaco', monospace;
  font-size: 0.75rem;
  line-height: 1.6;
  position: relative;
  border: 1px solid var(--code-border);
}
.cmd-output::before {
  content: '';
  position: sticky;
  top: 0;
  left: 0;
  right: 0;
  height: 2px;
  display: block;
  background: linear-gradient(90deg, var(--color-primary), var(--color-accent));
  margin: -14px -16px 12px;
}
.cmd-output-wrap {
  position: relative;
  margin-top: 12px;
}
.cmd-copy-btn {
  position: absolute;
  top: 8px;
  right: 8px;
  z-index: 2;
  background: rgba(30, 30, 46, 0.9);
  border-color: rgba(255, 255, 255, 0.2);
  color: var(--code-text);
  opacity: 0;
  transition: opacity 0.2s, background 0.2s;
}
.cmd-copy-btn:hover {
  background: rgba(var(--color-primary-rgb), 0.85) !important;
  border-color: var(--color-primary) !important;
  color: var(--text-inverse) !important;
}
.cmd-output-wrap:hover .cmd-copy-btn {
  opacity: 1;
}
</style>

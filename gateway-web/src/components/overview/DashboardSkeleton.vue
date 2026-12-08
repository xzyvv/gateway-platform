<template>
  <!--
    仪表盘首屏骨架：按真实布局（6 张汇总卡 + 两个区块）占位，
    加载完成时尺寸一致，避免"转圈 → 内容突然撑开"的跳动。
  -->
  <div class="dash-skeleton" role="status" aria-live="polite" aria-busy="true" aria-label="正在加载仪表盘">
    <el-row :gutter="12" class="sk-summary">
      <el-col
        v-for="i in 6"
        :key="i"
        :xs="12"
        :sm="8"
        :md="6"
        :lg="4"
      >
        <div class="sk-card">
          <div class="sk-card-inner">
            <SkeletonBlock variant="circle" width="40px" height="40px" />
            <div class="sk-lines">
              <SkeletonBlock variant="h3" width="55%" />
              <SkeletonBlock variant="text" width="80%" style="margin-top: 8px" />
            </div>
          </div>
        </div>
      </el-col>
    </el-row>

    <!-- 区块骨架同样走 SkeletonBlock：行距与卡片内一致，不再手写 el-skeleton -->
    <div class="sk-section">
      <SkeletonBlock variant="text" height="16px" style="margin-bottom: 16px" />
      <SkeletonBlock variant="text" height="16px" width="70%" />
    </div>
    <div class="sk-section">
      <SkeletonBlock variant="text" height="16px" style="margin-bottom: 16px" />
      <SkeletonBlock variant="text" height="16px" style="margin-bottom: 16px" />
      <SkeletonBlock variant="text" height="16px" width="60%" />
    </div>
  </div>
</template>

<script setup lang="ts">
import { ElCol, ElRow } from 'element-plus'
</script>

<style scoped>
.dash-skeleton {
  display: flex;
  flex-direction: column;
  gap: 20px;
}

.sk-summary {
  margin-bottom: 4px;
}

.sk-card {
  padding: 16px;
  border-radius: 12px;
  background: var(--bg-card);
  border: 1px solid var(--border-light);
  margin-bottom: 12px;
}

.sk-card-inner {
  display: flex;
  align-items: center;
  gap: 12px;
}

.sk-lines {
  flex: 1;
  min-width: 0;
}

.sk-section {
  padding: 20px;
  border-radius: var(--radius-card);
  background: var(--bg-card);
  border: 1px solid var(--border-light);
}
</style>

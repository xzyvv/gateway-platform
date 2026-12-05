<template>
  <el-form label-width="90px">
    <el-form-item label="设备 ID"><el-input :model-value="asset.deviceId" disabled /></el-form-item>
    <el-form-item label="资产编号"><el-input v-model="asset.assetNo" placeholder="请输入资产编号" /></el-form-item>
    <el-form-item label="厂家"><el-input v-model="asset.vendor" placeholder="请输入厂家" /></el-form-item>
    <el-form-item label="型号"><el-input v-model="asset.model" placeholder="请输入型号" /></el-form-item>
    <el-form-item label="安装位置"><el-input v-model="asset.location" placeholder="请输入安装位置" /></el-form-item>
    <el-form-item label="负责人"><el-input v-model="asset.owner" placeholder="请输入负责人" /></el-form-item>
    <el-form-item label="采购日期">
      <el-date-picker v-model="asset.purchasedAt" type="date" value-format="YYYY-MM-DD" placeholder="选择日期" />
    </el-form-item>
    <el-form-item label="校准日期">
      <el-date-picker v-model="asset.calibratedAt" type="date" value-format="YYYY-MM-DD" placeholder="选择日期" />
    </el-form-item>
    <el-form-item label="标签">
      <el-select v-model="asset.tags" multiple filterable placeholder="选择标签">
        <el-option v-for="t in ALL_TAGS" :key="t" :label="t" :value="t" />
      </el-select>
    </el-form-item>
  </el-form>
</template>

<script setup lang="ts">
/** 设备资产表单主体：弹窗与右侧检查器共用，直接编辑父级持有的视图对象。 */
import { ALL_TAGS, type DeviceAssetView } from '@/api/acquisition/deviceOps'

const props = defineProps<{ asset: DeviceAssetView }>()

// 与 PointsFormBody 相同：父级持有草稿，输入直接落在同一对象上；
// 设备切换时面板先进入 loading 并卸载表单，因此不会残留上一设备的引用。
const asset = props.asset
</script>

# 前端配置数据流与唯一事实源（gateway-web）

> 目的：把「总线 → 设备 → 点位」这条配置链的**写入口**、**默认值来源**、**校验口径**集中到一页。
> 历史上一条链路被三处各写一遍（设备清单 / 部署向导 / 设备发现），同一个概念出现多套实现，
> 改动时容易只改一处、另一处静默产出错配置。新增写入口或改默认值前先读本页。

---

## 1. 三条配置链路与各自的写入口

| 链路 | 入口 | 设备写入 | 点位写入 |
| --- | --- | --- | --- |
| 清单直配 | 设备清单「新增/编辑设备」→ 检查器 | `useDevices/crud.ts` `saveDevice()` | 设备保存后检查器内续接 `DevicePointsFollowup.vue`（复用 `usePoints`） |
| 接入工作台 | 设备管理 › 快速接入页签 / 点位清单「新建设备」/ 扫描结果点击从站（`/devices?tab=quick-setup`） | `useDevices/crud.ts` `saveDevice()`（复用 `DeviceForm.vue`） | `views/devices/Wizard.vue` 复用 `usePoints` + `PointsFormBody.vue`（同「点位管理」，见 §4） |
| 扫描发现 | 设备清单「扫描发现」 | `useDiscoverWizard.ts` | — |

三条链路最终都落到同一组后端接口（`POST/PUT /api/devices`、`/api/points`、`/api/config`），
差别只在**前端各自拼的 payload 与各自做的校验**——这正是分歧的来源。

---

## 2. 唯一事实源表

改动这些概念时，**只改下表列出的位置**，不要在页面里另写一份。

| 概念 | 唯一事实源 | 说明 |
| --- | --- | --- |
| 设备 ID 派生 | `src/utils/device/deviceId.ts` `deriveDeviceId(name, takenIds)` | 设备清单与向导共用。规则：保留 `\p{L}\p{N}` 与 `_ -`，空白折叠为 `_`，空则回落 `dev`，冲突追加 `_2`/`_3`… |
| 点位 ID 派生 | `${device.id}_${identity}`（后端与前端同一口径） | 因此**设备 ID 错了，点位归属与历史数据一起错** |
| 就地新建总线的默认值 | `useDevices/options.ts` `buildQuickBus(input)` | parity `none` / data_bits 8 / stop_bits 1 等工业默认值只在这里补齐 |
| 追加总线并热重载 | `useDevices/options.ts` `appendQuickBus(input)` | 基于最新 `GET /api/config` 追加后整体 POST，不把旧列表覆盖回去 |
| 就地调整总线通信参数 | `useDevices/options.ts` `updateBusCommParams(port, patch)` | 与「运行参数 › 通信参数」写的是同一条总线（GET → 只改目标总线 → `validateConfigDraft` → 整体 POST）；接入工作台总线段据此就地改超时 / 重试次数 / 重试间隔，其余默认值项仍给「运行参数 › 总线」直达入口 |
| 就地新建总线的状态 / 校验 / 表单 UI | `useDevices/quickBus.ts` `useQuickBusCreate()` + `components/industrial/QuickBusForm.vue` | 设备表单、接入工作台总线段、设备发现向导共用同一份；宿主只提供已有端口列表与失败处置提示 |
| 设备表单校验 | `useDevices/validation.ts` `createDeviceValidation(state)` | 地址按协议分语义（Modbus 1-247 / DLT645 1-65535 / CJT188 …）；总线必须存在于 `state.buses`，列表为空时跳过（读不到列表不能误报成「总线不存在」） |
| 协议元数据（label / transport / 默认超时 / 地址提示 / 变体） | `composables/devices/protocolMeta.ts` + 后端注册表 | 详见 [frontend-protocol-names.md](frontend-protocol-names.md) |
| 错误码判定 | `utils/error/errorCodes.ts` `ERR` + `readBizCode(e)` | 判「是不是某个具体错误」必须读 `error.bizCode`（业务码），**不要匹配文案**：后端文案一改判定就静默失效 |
| 未保存修改守卫 | `composables/core/useDialogDirtyGuard.ts` + `utils/storage/dirtyGuard.ts` | 表单级守卫 + `{ scope: route.path }` 桥接路由级注册表；弹窗与检查器共用同一基线 |
| 错误文案提取 | `utils/error/errorHandler.ts` `extractErrorReason` / `extractErrorMessage` | 不要在页面里自己拼 `e.message` |

### 已收敛的历史分歧（保留记录，避免回退）

- 设备 ID：旧实现「清单按设备名派生 / 向导按端口+地址派生」，同一台设备两个入口得到不同 ID → 已统一到 `deriveDeviceId`。
- 采集周期 `interval`：向导曾写 `1`（1ms）→ 现为 `null`（不下发）；清单行内编辑曾用 `|| 0` → 现为 `|| null`。
- 设备 ID 冲突：向导曾用 `reason.includes('已存在')` 判定并沿用本地 payload → 现改为「保存失败后重新 `listDevices()`，命中同 ID 就沿用网关上的真实设备」，不再匹配文案、也不依赖业务码（后端证据：`gateway-api/src/web/api/config/handlers/devices.rs` 对 id 冲突返回 `codes::DUPLICATE_ID`）。

---

## 3. 配置链路的正确顺序与依赖

```
总线（/api/config buses）
  └─ 设备（bus + protocol + address + template + interval）
       └─ 点位（device + 协议地址 + data_type + 读写属性）
```

- 设备必须挂在**已存在**的总线上（`validateBus`）；总线列表为空时校验放行，
  避免「读不到总线」被误报成「总线不存在」，但此时保存仍由后端兜底。
- 点位表单打开时由 `usePoints/form.ts` `prefillFromDevice()` 继承设备的 bus / protocol / address / interval；
  继承不到（设备列表未就绪）时**不允许提交**——`DevicePointsFollowup.vue` 会先等列表到位再渲染表单。
- 模板决定点位可用的换算字段与协议变体，改模板会影响既有点位的语义。

---

## 4. 仍然存在的分叉（明确记录，勿当作已收敛）

当前无已知分叉：总线、设备两条链路的表单与写入都已收敛到唯一实现（见下方「已收敛」）。

### 已收敛（勿回退）

- 设备发现自拼总线配置：原 `useDiscoverWizard.ts` 直接构造 `BusConfig` 字面量并 `postConfig` → 现走 `useQuickBusCreate` → `appendQuickBus`。
- 就地新建总线只支持串口三字段：原 `useDevices/quickBus.ts` 不校验网络类协议、不走后端校验 → 现按协议门控字段（网络类改填「总线名称 + 对端地址」），提交前走 `validateConfigDraft`。
- 就地新建总线的三套表单：设备表单 / 部署向导第 1 步 / 设备发现向导各写一份 → 现统一为 `QuickBusForm.vue` + `useQuickBusCreate()`；
  运行参数 › 总线的完整编辑器仍走 `useConfigActions.addBus()`，但默认值已改用 `buildQuickBus()`。
- 接入工作台的分段：原 5 步门控向导（每步必须点「下一步」才可见下一段）改为**一屏三段**（总线 / 设备 / 点位同屏常驻），
  缺前置时只给占位提示，不再阻断；上行转发与验证采集降为底部附加区（能力不变）。每段自带动作按钮。
- 设备表单：原 `wizard/WizardStepDevice.vue` + `wizard/useDeviceStep.ts`（字段比设备清单少、且自带一套校验与提交体）已删除，
  改为 `Wizard.vue` 调 `useDevices()` 并 `provide(deviceFormContextKey, …)`，设备段直接渲染 `DeviceForm.vue`；
  「选择已有设备」与「保存失败后重拉并沿用同 ID 设备」两条语义由 `Wizard.vue` 保留。
- 就地新建模板弹窗：原 `wizard/WizardNewTemplateDialog.vue` 已删除，改用 `DeviceForm.vue` 内联的
  `useQuickTemplateCreate()`（与设备清单同一份）。
- 点位表单：原 `wizard/usePointStep.ts`（4 字段 + 自写 `ElMessage.warning` 校验 + 自拼 `createPoint` 体）已删除，
  改为 `Wizard.vue` 调 `usePoints()` 并 `provide(pointFormContextKey, …)`，点位段直接渲染 `PointsFormBody.vue`。
  代价：工作台不再自动派生点位 ID（`${device.id}_${identity}`），改为与「点位管理」一致由用户填写 `id`。
- 未保存守卫：总线 / 设备 / 点位 / 上行四段各建 `useDialogDirtyGuard(..., { scope: route.path })`；
  三段同屏后按「该段前置是否就绪」判脏（未选总线 / 设备未就绪 / 上行未读完时不算未保存）。
- 「就地建设备」入口：原点位清单与扫描结果各自挂 `points/dialogs/DeviceCreateInspector.vue` + `useDevices#addDeviceWithPrefill()`
  两处就地表单外壳已删除，统一改为 `onboardingLink()` 打开接入工作台（`/devices?tab=quick-setup`），
  扫描结果的预填走一次性键 `onb_bus` / `onb_slave`。
- 接入工作台已归位到设备 Hub（`views/devices/Wizard.vue`）：配置管理不再保留向导抽屉与
  `quick-setup` 页签，设备清单也不再保留「连贯接入」按钮，admin 与 operator 走同一入口同一 UI。

---

## 5. 改动检查清单

新增或修改任一写入口时，逐条确认：

1. 设备 ID 是否走 `deriveDeviceId`？（不要自己拼）
2. 总线默认值是否走 `buildQuickBus` / `appendQuickBus`？（不要自拼 `BusConfig`）
3. 校验是否复用 `createDeviceValidation` / 点位表单的规则？（不要写第二套 `ElMessage` 校验）
4. 判定后端错误是否用 `readBizCode(e) === ERR.XXX`？（不要 `includes('文案')`）
5. 表单是否有 `useDialogDirtyGuard` 且带 `{ scope: route.path }`？
6. 保存成功后是否给了明确的下一步（续接点位 / 深链 / 通知按钮），而不是只弹一条会消失的提示？
7. 改动是否覆盖到三条链路中的**每一条**？（清单 / 工作台 / 发现）

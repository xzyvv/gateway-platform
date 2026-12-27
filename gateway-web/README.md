# gateway-web 前端工作台

原生 HTML + CSS + 传统 `<script>` 的零构建前端，由 `gatewayd` 同源静态托管，也可直接用浏览器打开 `workbench-ui.html` 离线运行。

- 前后端字段映射、写链路、能力矩阵与回归口径：[`docs/frontend-integration.md`](../docs/frontend-integration.md)
- 当前前端架构与页面说明：[`docs/architecture/frontend.md`](../docs/architecture/frontend.md)

## 目录结构

```text
gateway-web/
├── workbench-ui.html          页面骨架 + 样式/脚本引入入口
├── css/                       4 个样式表（base / workbench / feature-pages / login）
├── js/                        44 个按序加载的脚本（路由、API 客户端、拆分后的桥接层、各功能页）
├── scripts/contract-check.mjs 契约文件与 $ref 校验
├── scripts/regression.mjs     后端 API 回归脚本（需要已构建 gatewayd）
└── contracts/                 v1.0 目标设计契约（JSON Schema / OpenAPI / 示例数据，冻结参考）
```

## 运行模式

- **mock（默认）**：无 `?api=` 且 `localStorage.gwApiMode` 未设置时启用；不发起网络请求，页面读写本地模型，可离线演示。
- **live**：URL 带 `?api=live` 或设置 `localStorage.gwApiMode='live'`；登录后访问真实 `/api/*` 与实时日志 WebSocket，写操作全部走后端。

## 校验命令

```bash
node gateway-web/scripts/contract-check.mjs   # 契约 schema 引用校验
node gateway-web/scripts/regression.mjs       # 启动临时 gatewayd 跑 API 回归
node --check gateway-web/js/<file>.js          # 单文件语法检查
```

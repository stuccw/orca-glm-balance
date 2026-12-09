# GLM Balance (Orca Plugin)

在 Orca 底部状态栏与右侧边栏面板中查看智谱开放平台（`open.bigmodel.cn`）标准按量付费 API Key 的实时账户余额与消费明细。

> **说明**：本插件面向智谱开放平台国内站（`open.bigmodel.cn` / `www.bigmodel.cn`）**标准按量付费 API Key**，调用的是平台账务接口 `/api/biz/account/query-customer-account-report`（非官方公开标准文档接口，若后续上游接口策略调整可能受影响；Coding Plan 套餐限额请使用 Orca 内置的 `GLM Coding Plan` 配置）。

## 功能

- **状态栏实时展示**：显示可用余额（如 `GLM ¥100.00`），低于阈值时自动高亮警告，悬停显示充值、赠送、今日/累计消费明细。
- **点击快速刷新**：点击状态栏条目或执行命令 `GLM Balance: Refresh now` 可立即刷新。
- **安全凭据存储**：API Key 通过 Orca `secrets` 加密保存在本机系统密钥库，不落盘明文。
- **可配置参数**：在 Orca `Settings → Plugins → GLM Balance` 中可调整刷新间隔、站点域名与低余额提醒阈值。

## 安装

```powershell
orca plugin install stuccw/orca-glm-balance
```

## 本地开发与验证

```powershell
npx tsc -p .
orca plugin test .
orca plugin check .
orca plugin validate .
```

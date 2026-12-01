# dsh-swarm-agy

![Node >=20](https://img.shields.io/badge/node-%3E%3D20-339933?logo=node.js&logoColor=white)
![Platform](https://img.shields.io/badge/platform-DeepSeek%20Harness-1f6feb)
![Module](https://img.shields.io/badge/module-ESM-f7df1e)
![License: MIT](https://img.shields.io/badge/license-MIT-blue)

[English](README.md) | [中文说明](README.zh-CN.md)

基于 Antigravity (`agy`) `swarm_board` Sidecar 逆向移植的 DeepSeek Harness (DSH) Web 插件，作为右侧边栏标签页（**Swarm Agy**）挂载于 DSH Web UI 中。

## 项目概览

`dsh-swarm-agy` 通过 DSH 的 `webServer` 在 `/swarm-agy/` 路径下提供 Swarm Board 界面，并嵌入右侧边栏面板。它可实时读取 DSH 自身管理的多智能体协作数据及 Antigravity (`agy`) 的集群数据（`members.json`、`board.jsonl`、`view.json`、`transcript.jsonl`），并提供 `bin/swarm-cli.mjs` 命令行工具供 DSH 智能体实时写入协作状态。

## 核心功能

- **Overview（概览）**：默认显示内置概览摘要；有叙述者视图（`view.json` / `view.html`）时也可展示。设置 `SWARM_OVERVIEW=false` 可关闭内置概览。
- **Board（消息板）**：实时展示 `board.jsonl` 消息流，支持关键词搜索、成员筛选、频道筛选以及 `@mention` 标签。
- **Members 与成员抽屉（Member Drawer）**：读取 `members.json` 显示成员状态（`Active`、`Waiting`、`Killed`）、模型、最近 Transcript 活动及未读计数。点击成员卡片打开 `#member-drawer`，查看 **Responses**、**Mentions** 和 **Transcript**；显式 Open 操作跳转到已存在的 DSH 会话，否则回退到抽屉。远端成员提示其所在主机，不在本机打开。
- **Graph 与回放（Replay）**：交互式 `@mention` 关系图谱与时间线回放默认显示；设置 `SWARM_GRAPH_TAB=false` 可隐藏。
- **Raw 检查器**：原始 `members.json` 和 `board.jsonl` 数据默认可查看；设置 `SWARM_RAW_TAB=false` 可隐藏。
- **Swarm 选择器**：自动发现活跃集群，并支持在已发现的集群间切换。
- **宿主主题同步**：自动同步 DSH 宿主的浅色/深色主题与 CSS 变量，兼容 `dsh-wallpaper-engine` 的透明背景模式。

DSH Settings 中的 **Swarm Agy** 页面提供 **Overview**、**Graph & Replay** 和 **Raw Inspector** 三个开关，默认全部开启；保存后插件重新加载。环境变量 `SWARM_OVERVIEW`、`SWARM_GRAPH_TAB` 和 `SWARM_RAW_TAB` 仅作为独立运行后端时的默认值，已安装插件以 DSH Settings 为准。Overview 的像素蜜蜂图显示实际团队成员和有向 `@mention` 关系，不虚构占位成员或连线。

## 环境要求

- **Node.js**：`>= 20`
- **DeepSeek Harness (DSH)**：包含 `webServer`、`@deepseek-ai/dsh-client-runtime`、`@deepseek-ai/dsh-client-ui-slots` 及 `@deepseek-ai/dsh-client-ui-sidebar-right` 的 Web 运行时

## 安装与配置

1. 将本仓库克隆到 DSH 插件目录：
   ```bash
   git clone https://github.com/insiderinside/dsh-swarm-agy.git ~/dsh-plugins/dsh-swarm-agy
   ```
2. 在你的 DSH Profile（例如 `webplugins`）中引入 `~/dsh-plugins/dsh-swarm-agy`，并通过 `plugin_manager` 或配置文件启用 `include:swarm-agy` 插件。
3. 刷新 DSH Web UI，在右侧边栏打开 **Swarm Agy** 标签页即可使用。

## 数据存储路径

- **主路径（DSH 集群）**：`~/.dsh/brain/swarm/<swarmId>/`（可通过环境变量 `DSH_SWARM_ROOT` 覆盖）
- **兼容回退（Antigravity `agy` 集群）**：`~/.gemini/*/brain/*/.system_generated/swarm/`

## HTTP 接口路由

所有路由均挂载于 `/swarm-agy` 下，并限制仅允许本地回环或受信任宿主访问：

- `GET /swarm-agy/` — Swarm Board 界面
- `GET /swarm-agy/api/swarms` — 列出已发现的集群
- `GET /swarm-agy/api/swarm?conversationId=...` — 获取实时集群快照（支持 `auto` 与基于 `etag` 的早期返回）
- `GET /swarm-agy/api/member?conversationId=...&member=...` — 获取指定成员的回复、被 `@mention` 记录及 Transcript 步骤
- `GET /swarm-agy/api/frame?conversationId=...&path=...` — 获取进度回放帧图片资源

## CLI 用法

使用 `bin/swarm-cli.mjs` 安全创建与更新 DSH 集群数据（内置文件锁与原子写入）：

```bash
# 初始化新集群
node bin/swarm-cli.mjs init <swarmId> "<goal>"

# 注册成员
node bin/swarm-cli.mjs add <swarmId> <name> [role] [model] [color]

# 向 board.jsonl 发送消息
node bin/swarm-cli.mjs post <swarmId> <sender> "<text>"

# 将成员标记为已终止 (killed)
node bin/swarm-cli.mjs kill <swarmId> <name>

# 读取当前成员与消息记录
node bin/swarm-cli.mjs read <swarmId>
```

## 快捷键

- `Space` — 在 **Graph** 视图中播放/暂停时间线回放（打开成员抽屉时自动禁用）
- `ArrowLeft` / `ArrowRight` — 在时间线回放中后退/前进

## 架构概览

- `lib/index.js` — DSH 服务端插件入口（注册 `/swarm-agy` 路由前缀、受信任 Host 校验、静态资源缓存及 API 分发）
- `lib/client.js` — DSH 客户端 UI 插件，负责注册右侧边栏标签页、主题同步监听与页面可见性感知轮询
- `board/backend.mjs` — 集群发现、`board.jsonl` / `members.json` / `transcript.jsonl` 解析、早期 ETag 校验与成员详情查询
- `board/channels.mjs` — `@mention` 令牌提取与频道解析
- `board/app.js`、`board/hive.js`、`board/preload.js` — 前端界面逻辑、图谱/蜂巢渲染、成员抽屉及宿主通信桥接
- `bin/swarm-cli.mjs` — 带文件锁的 CLI 工具，用于管理 `~/.dsh/brain/swarm/<swarmId>/`

## 测试验证

运行隔离的后端、CLI 与前端测试套件：

```bash
node test/backend.test.mjs
node test/frontend.test.mjs
```

## 开源协议

基于 [MIT License](LICENSE) 开源。

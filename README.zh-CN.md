# Paseo Auto 路由器

[![CI](https://github.com/livebruce/paseo-auto-router/actions/workflows/ci.yml/badge.svg)](https://github.com/livebruce/paseo-auto-router/actions/workflows/ci.yml)

[Paseo 插件目录](https://paseo.sh/zh-CN/plugins/livebruce/auto-router) · [English](README.md) · 简体中文

**让你的 Claude、Codex 和 Antigravity 额度更耐用。** 这是一个为 Paseo 添加 **Auto** 提供商的插件。Auto 会根据每段新对话的第一条消息（通过关键词或可选的快速分类器模型）将其归入层级（Simple、Medium、Complex 或自定义层级），启动对应模型并保持对话固定在该子代理上。

- **安装即用：** 无需额外账号或密钥，自动沿用你在 Paseo 中已登录的提供商，未配置时按层级使用建议模型。
- **本地与隐私：** 关键词匹配在 daemon 本地运行（支持中、日、韩、泰语子串匹配，自动忽略代码块），插件本身不发起任何外部网络请求。
- **配额均衡与恢复：** 支持跨提供商均衡每日剩余额度、在额度耗尽或 529 过载时提示或自动回退，以及由另一家厂商的模型执行计划或进行 `/cross-review` 审查。

| 第一条消息或事件 | 不使用 Auto | 使用 Auto |
| --- | --- | --- |
| “修复 README.md 中的错别字” | 消耗旗舰模型额度 | 进入 Simple 层级（快速模型），不占用旗舰额度 |
| “为 parseArgs 添加单元测试” | 每次开新对话手动切换模型 | 进入 Medium 层级，在仍有余量的提供商间均衡分配 |
| “审查 src/sync.js 中的离线竞态条件” | 与小修改使用同一个模型 | 进入 Complex 层级（Opus 或 GPT 旗舰模型）并开启高思考 |
| 额度耗尽或 529 过载 | 对话中断，需要手动搬运上下文 | 提示或自动切换到同层级另一模型并携带对话上下文 |

需要 Paseo 0.19 或更高版本（`>=0.19.0`），包括 `0.19.0-beta.1`。

![Auto 路由器：让你的额度更耐用](plugin/media/01-hero.png)

[观看 80 秒演示视频](plugin/media/demo.mp4)：错别字交给 Haiku，审查交给 Opus，`/reroute` 将对话切到 Codex，无关键词的消息由分类器自动分级。

| | |
| --- | --- |
| ![分类器选择层级](plugin/media/02-classifier.png) | ![在 Auto 对话中直接审批](plugin/media/03-approvals.png) |
| ![/reroute 将对话切到 Codex](plugin/media/04-reroute.png) | ![设置页中的层级管理](plugin/media/05-tiers.png) |
| ![发送前预览路由结果](plugin/media/06-try-it.png) | ![在 Activity 查看额度分配](plugin/media/07-activity.png) |

## 安装

```sh
paseo plugin add livebruce/auto-router
# 或安装最新 npm 发布版（未经 Paseo 目录审核）：
paseo plugin add paseo-auto-router
# 或从 GitHub 安装最新提交：
paseo plugin add git:livebruce/paseo-auto-router:plugin
# 或安装本地目录：
paseo plugin add /absolute/path/to/paseo-auto-router/plugin
```

第一条命令从经过审核的 [Paseo 插件目录](https://paseo.sh/zh-CN/plugins/livebruce/auto-router) 安装。`paseo plugin update auto-router` 会更新到目录最新通过审核的版本。从目录切换为 npm 或反向切换时需先移除插件（会清除设置）。

## 快速上手

1. 安装插件并在模型选择器中选择 **Auto**，新对话即可直接使用。
2. 在 **Settings → Plugins → Auto router** 中点击 **Use suggested models**，或展开层级点击 **Add models**，为 Simple 放快速模型、为 Complex 放最强模型。
3. 在 **Try it** 中输入一条消息，预览 Auto 会选用的层级、模型及原因。
4. 在对话中，每个新子代理的第一行都会说明路由结果；使用 `/reroute` 可随时切换模型或层级。
5. 如果配置了多个提供商，新配置默认开启配额均衡；旧配置可在 Overview 点击 **Balance quotas** 开启。

## 隐私与本地日志

- 默认纯关键词模式下，不会向任何额外模型发送文本。
- 可选分类器仅在启用后，将首条消息（或启用相应选项时的后续消息）前 2,000 个字符发送到你指定的模型，并在独立临时 Plan 会话中运行、答完即删。
- Activity 统计读取 daemon 本地的 `~/.paseo/plugin-data/auto-router/routing.jsonl`，不包含消息正文、代码、错误详情或审查发现；可在 Activity 标签一键清空。
- 跨厂商审查（`/cross-review` 或构建后审查）会在仓库外的临时副本中只读运行，自动排除 `.env` 和私钥等敏感文件。

## 更多文档

- 插件目录介绍（完整功能、数据与权限、限制说明）：[plugin/OVERVIEW.zh-CN.md](plugin/OVERVIEW.zh-CN.md)
- 完整架构、配置参考、子代理说明与测试命令：[README.md](README.md)（英文）
- 许可证：Apache License 2.0，见 [LICENSE](LICENSE)

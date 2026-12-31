# Pizza for iPhone 上架资料

本目录供创建 App Store 版本时使用。当前截图来自 0.1.0 的 iPhone 16 Pro Max 模拟器，连接本地测试服务，电脑、用量、对话与审批都是示例数据。界面使用简体中文。上架前请按最终版本复核文案和截图。

| 项目 | 内容 |
| --- | --- |
| 简体中文名称 | Pizza - 你的个人 AI 助理 |
| 简体中文副标题 | 记得你的事，帮你把事做完 |
| 英语（美国）名称 | Pizza - Personal AI Agent |
| 英语（美国）副标题 | An AI that works alongside you |
| 主屏幕名称 | Pizza |
| 套装 ID | `ai.pizza.ios` |
| 设备与系统 | iPhone，iOS 17.0 及以上 |
| 建议主类别 | 效率 / Productivity |
| 支持网址 | https://pizza.hertzbeat.com/support/ |
| 隐私政策网址 | https://pizza.hertzbeat.com/privacy/ |
| 营销网址 | https://pizza.hertzbeat.com/ |
| 文案 | [简体中文](zh-Hans.md) · [English](en-US.md) |
| 审核说明 | [Review notes](review.md) |
| 隐私填报 | [数据核对表](privacy.md) |

## iPhone 6.9 英寸截图

按顺序上传 1320 × 2868 的竖屏 PNG 原图。

| 我的电脑 | 工作区 | 操作审批 | 常驻助理 |
| --- | --- | --- | --- |
| ![选择电脑](zh-Hans/01-computers.png) | ![选择工作区](zh-Hans/02-workspaces.png) | ![核对操作](zh-Hans/03-approval.png) | ![给助手发送任务](zh-Hans/04-conversation.png) |

## 正式提交前检查

1. 核对公开版版本号与 App Store Connect 的版本记录。TestFlight 0.1.0 (3) 仅限内部测试。正式分发时单独归档、选择 App Store Connect 分发并关闭仅限内部测试的选项。不要直接使用本项目的内部测试脚本上传公开版。
2. 用真实 iPhone 与可公开下载的桌面版验证全流程。覆盖 Apple 首次注册、隐藏邮箱、换账号、设备切换、锁屏通知、仅允许本次和退出。删除测试仅使用可丢弃的专用账号，并核查 Apple 授权撤销。确认其他账号看不到这些电脑。
3. 在干净安装上复测演示入口。演示使用独立数据，布局与真实会话有区别。根据实际审核需求提供可访问的测试环境。如拟仅用演示替代测试凭证，先与 App Review 确认。
4. 核实审核联系人、内容权利、年龄分级、出口合规、地区和数据披露。检查模型服务的实际收件方、发送前的告知和同意，按发布版行为提交。补齐所有资料后再单独发起审核。

参考 [App Review Guidelines](https://developer.apple.com/app-store/review/guidelines/) 和 [Apple 截图规格](https://developer.apple.com/help/app-store-connect/reference/app-information/screenshot-specifications/)。

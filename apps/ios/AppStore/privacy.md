# App 隐私填报核对表

这份草稿供提交人核实。发布前请按最终构建、Clerk、Cloudflare 以及实际模型服务的数据流逐项检查 [Apple 的隐私填报说明](https://developer.apple.com/app-store/app-privacy-details/)。[公开隐私政策](https://pizza.hertzbeat.com/privacy/)涵盖账号、电脑和手机转发与通知。

| 数据 | 处理方式 | 拟核对的 App Store 类别 |
| --- | --- | --- |
| 名称、邮箱、用户 ID | Clerk 处理登录资料，含 Apple 提供的中转邮箱。Pizza 根据用户 ID 区分账号 | 联系信息中的姓名和电子邮件地址，标识符中的用户 ID |
| 账号头像 | 身份提供方可能提供头像，云端保存头像地址。桌面端自定义头像保留在本机 | 核实第三方实际留存情况，检查用户内容中的照片或视频 |
| 模型调用用量 | 电脑上报提供方、模型、时间段、Token 数与估算费用。云端按账号保留最近 31 个 UTC 日期内的用量，手机展示最近七天 | 使用数据中的产品交互或其他使用数据 |
| 推送标识 | 开启通知后，APNs 设备令牌与设备会话关联。提醒只包括通用文字与定位标识 | 标识符中的设备 ID |
| 电脑名、工作区、消息和审批内容 | 经 Cloudflare 明文可读的 TLS 通道转发，账号数据库不保存对话正文。电脑上的工具和模型服务可能处理或留存输入、代码和输出 | 检查用户内容中的其他用户内容、信息及其他数据。核对日志、处理商留存和用户授权 |

对留存并关联账号的数据，核对「与用户关联」和「App 功能」用途。复核第三方处理商的用途、保留期限与跨 App 追踪。当前客户端没有用于跨 App 广告追踪的逻辑。通知关闭后，重新打开 App 才能同步注销。退出和删除账号会撤销相应会话与推送登记。

删除账号不会清除电脑上的代码、对话历史和设置。云端保留用于防止旧请求重建账号的标记。Pizza 使用 Clerk 的授权码，未持有 Apple 提供方令牌。发布前按 [Apple TN3194](https://developer.apple.com/documentation/technotes/tn3194-handling-account-deletions-and-revoking-tokens-for-sign-in-with-apple) 用一次性账号确认撤销行为。用户可在 Apple 账户 → 通过 Apple 登录 → Pizza 中停止使用。

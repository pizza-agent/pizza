# App Review notes

Pizza is a personal AI assistant that runs on the user’s computer. Its iPhone app connects to Pizza Desktop so users can continue conversations, follow tasks and review proposed actions away from their desk. The interface is in Simplified Chinese. The following steps use local examples and do not require a third-party login, computer, push permission or live AI provider. No command runs on a real computer in the demo.

1. On the first screen, tap 体验演示 (Try demo), then Tom → MacBook Pro.
2. Tap 查看并确认 (Review), then 允许一次 (Allow once) or 拒绝 (Decline). Tap 动态 → 审批记录 to inspect the sample decision.
3. On the computer home screen, tap 给 Pizza 发消息 (Message Pizza) → 汇总任务进度 (Summarize progress). Open 优化官网首屏加载 and tap 停止任务 (Stop task). Go back and tap 工作区 (Workspaces).
4. Tap the computer name and switch to Mac mini. Open 构建 macOS 安装包 to see a separate task. Switch back to MacBook Pro to see its independent state.
5. To see the empty state, open the computer picker, tap the gear icon and choose 退出登录 → 退出此账号. Tap 体验演示 → Lin → 添加电脑 to simulate connecting a computer.

The demo has its own navigation and sample activity history. It does not test production sign-in, account deletion, push delivery or live computer access.

For live access, tap 登录或注册 Pizza (Sign in or sign up) and choose Apple, Google or GitHub in the system sign-in window. Confirm the account for Pizza for iPhone and allow access. Sign in to the same account on a computer running a compatible version of Pizza Desktop and enable 账号与用量 → 允许手机访问 (Account & usage → Allow phone access). The computer must remain online. Disable that switch to disconnect it.

In live mode, the phone sends text tasks and decisions through the Pizza relay. The desktop runs tools using its local permissions and model configuration. The phone has no standalone shell or file browser. Sensitive actions can require desktop confirmation. Approval alerts are optional and omit command text, paths and conversations.

The privacy and support links are on the first screen. In live mode, tap the account icon on 我的电脑 (My Computers) to open 账号与隐私 (Account & Privacy). 删除账号 (Delete account) requires confirmation and a new authorization for the same account. Completing this step permanently deletes the cloud account, so please use a disposable test account for this check.

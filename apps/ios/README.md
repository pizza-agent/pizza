# Pizza for iPhone

iOS 17+ 原生 SwiftUI 客户端。用 Xcode 16 或更新版本打开 `Pizza.xcodeproj`，选择 Pizza 和 iPhone 模拟器，按 ⌘R。图标复用桌面项目的 `apps/desktop/icons/ios/AppIcon-512@2x.png`。

以下截图来自连接本地测试 Worker 的 iPhone 模拟器，使用测试账号和模拟的待审批操作。

| 七天用量 | 零用量 | 工作区 | 单次审批 |
| --- | --- | --- | --- |
| ![七天用量](Screenshots/devices.png) | ![无用量的电脑列表](Screenshots/empty.png) | ![工作区和待审批数量](Screenshots/workspaces.png) | ![核对并审批命令](Screenshots/approval.png) |

## 界面语言

支持简体中文和英文，默认采用 iOS 首选语言列表中匹配的语言，无匹配时使用英文。点登录页右上角的地球图标，或打开 **账号与隐私 → App 语言**，点「打开设置」后选择 **Pizza → 语言**。如果系统直接打开 Pizza 设置页，点「语言」即可。若没有语言选项，先在 **设置 → 通用 → 语言与地区** 中添加另一种首选语言。

界面文案、演示数据和辅助功能标签使用 `Pizza/Localizable.xcstrings`。允许推送后，手机会在登记设备时告知 Worker 当前 App 语言，供该设备的审批通知使用。电脑名、工作区名、真实会话、命令和文件内容始终保留原文。浏览器里的登录页有独立的语言切换入口。

## 从 iPhone 连接电脑

1. 使用包含本分支转发功能的 Worker 和桌面端。更新前的云端仍可提供账号服务，无法转发手机消息。
2. 在每台电脑打开 Pizza，点侧栏头像 → **账号与用量**，登录同一 Pizza 账号，打开 **允许手机访问**。等到显示「云端已连接」。默认关闭，每次重新登录需再开启。
3. 在 iPhone 上点 **登录或注册 Pizza**，在系统登录窗口选择 Apple、Google 或 GitHub。首次登录会创建账号。核对 **Pizza for iPhone** 和授权账号后点「允许」，回到 App 等待登录完成。如果授权后窗口仍显示「正在返回 Pizza」，点「返回 Pizza」继续。登录后可查看已开放访问的在线电脑。下拉刷新列表和账号用量。最近 7 天有用量才显示图表，点某天查看调用次数与 Token 数，再点一次返回合计。
4. 选中电脑即可查看常驻助理最近对话、发文字任务、停止当前任务。点顶部电脑名切换，或点左上角返回列表。草稿按电脑登录、工作区和会话分别保留。
5. 点「工作区」查看、搜索和切换本地项目。点旁边的会话标题可切换或新建会话，这会同步切换该工作区的桌面会话。选择其他工作区不改变电脑当前打开的项目。
6. 有待审批操作时，点聊天输入框上方的卡片查看操作原文、风险、工作区和会话，选择 **仅允许本次** 并确认，或 **拒绝**。点「稍后」保留待办。其他项目和会话的待审批数量标在相应列表中。
7. 手机退到后台会断开连接，回到前台重新获取状态。电脑断线后，只要原登录仍有效且能唯一识别，手机会自动回到原工作区。电脑退出账号再登录后需手动选择。断线期间可写草稿，不能提交操作。未收到回执的请求不会自动重发。
8. 在电脑上关闭 **允许手机访问** 即可切断该电脑的访问。手机上点 **我的电脑 → 右上角账号图标 → 账号与隐私 → 退出登录**，清除本机登录和草稿。电脑任务会继续运行。

如果授权页显示上一次使用的账号，点 **换个账号登录**，再选登录方式。使用 Apple 隐藏邮箱时，两端都用同一个 Apple 账户登录。Pizza 按 Clerk 用户 ID 识别账号，使用不同登录方式可能会进入另一个账号。

**账号与隐私** 中可打开[隐私政策](https://pizza.hertzbeat.com/privacy/)和[使用帮助](https://pizza.hertzbeat.com/support/)。点 **删除账号 → 验证身份并删除**，用当前账号完成授权后，将立即永久删除云端账号、用量和推送登记，并让所有设备退出。电脑上的本地历史、文件和设置会保留。使用 Apple 登录的用户还可到系统设置 → Apple 账户 → 通过 Apple 登录中停止授权 Pizza。

**授权范围**　开启「允许手机访问」后，同账号设备可通过云端访问常驻助理和本地工作区、查看和切换会话、新建会话、发送和停止任务，并处理单次工具审批。文字任务可以触发助理已有的本地工具权限。超长或可能含凭据的操作仅允许在电脑上批准。云端会接触转发的明文内容，详见[转发协议和数据范围](Relay.md)。

## 消息输入

- 回车换行，点箭头或用外接键盘 ⌘ Return 发送。输入框会随内容增高，点双箭头可展开编辑。点「完成」收起编辑器并保留草稿。
- 点代码按钮可插入 Markdown 代码块，选中文字后再点会包住选区。键盘不会自动改写大小写、引号或连字符。
- 每条消息最多 4096 个 UTF-16 单元，部分 emoji 会占用多个单元。空白、超长或以斜杠开头的消息不能发送。
- 任务执行或等待审批时可起草下一条，任务结束后需手动发送。「停止」只针对当前任务。断网时保留草稿，重新连接后不会自动发送。
- 草稿只保留在 App 内存里，切换电脑或会话后可以切回来继续写。退出账号或结束 App 进程会清除草稿。

## 审批通知

首次进入一台电脑时，iPhone 会询问是否允许通知。也可以在「我的电脑」点右上角的铃铛，查看注册状态或前往系统通知设置。电脑沿用「允许手机访问」。要收到提醒，电脑的 Pizza 常驻助理需要保持在线。

- 在前台，点顶部的提醒可查看待审批的操作。退到后台后由 Apple 推送通知服务（APNs）发送提醒，锁屏不会显示命令、路径或对话。
- 点开通知后会重新读取电脑上的状态。目标会话与当前会话不同时，先确认是否同步切换电脑会话。已处理或失效的请求不能再次审批。
- 用 Xcode 在真机调试时，选择已为 `ai.pizza.ios` 开通推送的开发团队。App 从签名配置识别沙盒与生产环境。服务端配置见[账号服务](../../infra/mcp-oauth/accounts.md)。

[查看 Apple 沙盒送达模拟器的通知截图](Screenshots/notification.png)

在空闲测试模拟器上验证通知跳转时，为本地测试服务设置 `PIZZA_TEST_PUSH_SIM=<模拟器 UDID>`，同时为下文的 xcodebuild 设置 `TEST_RUNNER_PIZZA_TEST_PUSH=1`，并将测试范围设为 `-only-testing:PizzaUITests/LocalRelayUITests/testApprovalNotification`。此用例会在指定的测试模拟器上允许通知，使用本地测试账号、模拟工具和 `simctl push`。默认验证中文提醒。验证英文时，为测试服务增加 `PIZZA_TEST_ALERT_LANGUAGE=en`，为 xcodebuild 增加 `TEST_RUNNER_PIZZA_TEST_ALERT_LANGUAGE=en`。

## TestFlight 内测

在 Xcode 的账号设置中登录有 Pizza 分发权限的 Apple 账号。在仓库根目录运行以下命令，构建号要比 App Store Connect 中同一版本已上传的构建号大。

```sh
# 仅导出并校验本地 IPA
bash apps/ios/testflight.sh 4

# 打包、校验，随后上传到 TestFlight 内部测试
bash apps/ios/testflight.sh 4 --upload
```

脚本使用 Xcode 自动分发签名，无需提前登记 iPhone。它会检查分发包中的应用标识、生产推送权限、测试资格和调试权限。导出文件位于 `apps/ios/build/`。APNs 私钥只用于服务端。

Apple 处理完后，在 App Store Connect → Pizza → TestFlight → Pizza Internal → 构建版本中手动添加新构建。此群组关闭了自动分发。脚本仅用于内部测试，正式上架需要另行构建。参见[商店文案、截图和审核说明](AppStore/README.md)。

## 本地演示

在登录页点 **体验演示**。此入口只使用内存数据，不会连接电脑，也不会执行命令。

- **Tom** 有两台在线电脑和一台离线电脑。进入 MacBook Pro 查看待确认操作，切到 Mac mini 停止构建，切回原电脑查看待办。
- **Lin** 可体验空列表和添加 Mac Studio。点电脑名 → 齿轮 → 退出登录，可改选账号。
- 创建分支和活动记录目前仅供演示，重启后重置。

![本地演示的首页、常驻助理和审批页](Preview.jpg)

## 自动验证

在仓库根目录执行以下命令。把 `iPhone 16 Pro` 换成已安装的模拟器名称。常规 Xcode 测试覆盖两种语言的离线演示，未设置本地端口时跳过联调。启用联调后，`testEnglishRelay` 额外验证英文登录、用量、账号、输入框和审批，以及电脑返回的中文原文。

```sh
npm ci
npm ci --prefix infra/website
npm ci --prefix infra/mcp-oauth
npm run build
npm run test:runtime --prefix infra/mcp-oauth
node infra/mcp-oauth/test-ios-local.mjs
```

等终端出现 `Pizza simulator fixture ready`，在另一个终端执行以下命令。结束后用 Ctrl+C 关闭本地测试服务。

```sh
cd apps/ios
TEST_RUNNER_PIZZA_TEST_WORKER_PORT=18764 xcodebuild \
  -project Pizza.xcodeproj -scheme Pizza \
  -destination 'platform=iOS Simulator,name=iPhone 16 Pro' \
  -parallel-testing-enabled NO test
```

本地测试服务只监听 127.0.0.1，运行打包后的 Worker、SQLite Durable Object 和两个桌面 MobileHost。默认模拟 GitHub 登录，授权码交换延迟 1.5 秒，覆盖取消重试和系统窗口关闭后继续登录的情况。测试使用真实的系统授权窗口、Worker 回调和模拟助理。使用 `node infra/mcp-oauth/test-ios-local.mjs --empty` 并在 xcodebuild 命令前加上 `TEST_RUNNER_PIZZA_TEST_EMPTY=1` 可测试零用量隐藏。只有 Debug 模拟器构建能切换到此端口，使用独立的钥匙串条目。

验证授权页的 Allow 按钮时，为本地服务设置 `PIZZA_TEST_CONSENT=auto`，为 xcodebuild 设置 `TEST_RUNNER_PIZZA_TEST_CONSENT=auto` 并限定 `-only-testing:PizzaUITests/LocalRelayUITests/testEnglishRelay`。两处都改成 `manual` 并重启服务可模拟取回接口中断，验证「返回 Pizza」按钮。两个场景都用本地模拟身份，不接触真实账号。

用 `PIZZA_TEST_RECONNECT=1 node infra/mcp-oauth/test-ios-local.mjs` 模拟电脑断线。给上述 xcodebuild 命令加上环境变量 `TEST_RUNNER_PIZZA_TEST_RECONNECT=1` 并限定 `-only-testing:PizzaUITests/LocalRelayUITests/testReconnect`，验证同名电脑隔离、工作区恢复、草稿保留和审批状态。

用 `PIZZA_TEST_APPLE=1 node infra/mcp-oauth/test-ios-local.mjs` 模拟 Apple 登录。测试删除前重启这份本地服务，给上述 xcodebuild 命令加上环境变量 `TEST_RUNNER_PIZZA_TEST_DELETE=1` 并限定 `-only-testing:PizzaUITests/LocalRelayUITests/testDeleteFixtureAccount`。用例会删除测试账号，重新运行其他用例前请重启测试服务。

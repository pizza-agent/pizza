# Pizza 桌面端技术方案 · 使用模型与提供模型

> **已实现的内测范围与启动方法见[桌面端推理内测](./preview.md)。** 桌面端可将已接入的模型逐个授权给受信任账号做文本推理，使用测试点验证扣除与入账。下方的协议、预算和上线计划属于评审稿。

> **[桌面交互原型 V3](./provider-preview-v3.html)是离线设计稿。** 模拟调用和场景切换只在设计稿里提供。真实客户端使用已登录的 Pizza 账号和本机已接入的 API 密钥，联调方法见上方内测说明。可对照[上一版原型](./provider-preview-v2.html)。

「通用」下依次排列「账户与用量」「使用模型」「提供模型」。在[使用模型](./provider-preview-v3.html#providers)接入服务商后，默认仅供本人使用。在[提供模型](./provider-preview-v3.html#node)按直连账号和具体模型授权。只开启 DeepSeek V4.1 Flash 时，Pro 保持关闭。更换凭证、连接失效或断开连接后停止相关模型的接单，恢复时需重新授权。原型假设提供方已取得相应转供权限。个人订阅暂限自用，Pizza API 来源不参与转供。

在离线设计稿右上角选择「首次提供」，开启 Flash 后点预览栏的「模拟他人调用」。对方的扣点属于对方的「使用模型 → Pizza API → 消费记录」。提供方在[我的收益](./provider-preview-v3.html#income)核对同一请求的入账，上游 API 成本由提供方另付。「账户与用量」只统计自己的聊天调用。下文保留早期设计供对照。

评审稿 · 基于 `5604c83`。首版只做 Pizza 桌面客户端，先在 macOS 验证。沿用同一个安装包和账号。这里的 `apps/web` 是 Tauri 内嵌的 React 界面。手机 APP、独立网页产品、CLI / TUI 新入口和远程设备管理均不在本期范围。原有直连功能继续兼容。跨账号调用仍需网关与账本，网关没有单独的用户端界面。

[体验使用模型](./provider-preview.html#providers) · [体验提供模型](./provider-preview.html#node) · [派单和结算协议](./protocol.md)

**一个人可以同时是调用方和提供方。** 侧栏提供两个独立入口，点哪个只决定当前看到的页面。打开页面、切换工作区、登录服务商都不能改变接单状态。不设全局买卖模式，不要求先选身份。

| 用户关心的事 | 使用模型 · 我发起请求 | 提供模型 · 我接收请求 |
|---|---|---|
| 请求方向 | 我的会话 → 直连服务商或团队节点 | 其他成员 → 本机节点 → 指定推理服务 |
| 管理对象 | 当前工作区与会话使用的模型 | 当前设备上单独授权的服务 |
| 主要操作 | 添加直连、切换模型、设置预算、停止生成 | 配置节点、开始接单、暂停接单、撤销授权 |
| 费用 | 直连由上游计费，团队调用扣积分 | 自己承担上游成本，成功接单获得积分 |
| 记录 | 消费记录，按请求查看扣除和退回 | 接单收益，按节点查看服务费和实际入账 |
| 可见范围 | 自己的会话与工具结果，主动选择发送哪些上下文 | 仅处理本次推理输入，管理页面不展示订单正文或买家工作区 |

**原型评审路线。** 用桌面浏览器打开同目录的 `provider-preview.html`。先在「使用模型」切到团队的 Qwen3-Coder 并试一次「模拟调用」。然后在「提供模型」单独授权节点，保存后检查它仍未接单。开始接单，模拟其他成员的请求，暂停并完成在途订单。最后分别查看「消费记录」与「接单收益」，确认会话选择没有变化。离线演示不访问网络或保存凭证，刷新可重置。

**真实验收用两台桌面设备、两个账号。** A 只配置供给即可接单，无需先选择聊天模型。B 只取得消费授权即可调用，无需开放本机。随后 A 同时用自己的直连模型聊天，B 取消生成，检查 A 的聊天继续、上游停止、双方仅结算一笔。消费和供给的独立性先于新增协议和公开市场。

## 1. 现状与影响

客户端以本分支的 [React 18 + Vite](../../apps/web/package.json)、Tauri 和 TypeScript sidecar 为准。以下结论来自源码走读，涉及竞态的条目是待回归验证的风险。

| 入口 | 已有行为 | 具体影响 |
|---|---|---|
| [设置页 ProviderTab](../../apps/web/src/views/SettingsView.tsx#L1413) | 先选账号或 API Key。账号页提供登录/退出，API Key 页下的 configured 按 has_api_key 过滤，包含 OAuth。自定义配置还要再展开一层 | 同个账号的退出与模型测试可能分在两个入口。用户得先知道认证方式才能找到服务商 |
| [Tauri 清单](../../apps/desktop/src/bridge.rs#L5128) 与 [运行时注册表](../../src/core/models/model-registry.ts#L933) | 前者合并生成目录、auth.json、models.json，以存储记录判断凭证。后者还参考 [环境变量、运行时覆盖](../../src/core/auth/auth-storage.ts#L333) 和 Provider 配置。快速检查不会刷新 OAuth | 已经能用的模型可能在设置里显示未配置。有记录也不能证明可调用 |
| [自定义表单](../../apps/web/src/views/SettingsView.tsx#L1098) 与 [Rust 测试](../../apps/desktop/src/bridge.rs#L5381) | 新增时每次构造输入都生成 ID。草稿测首个模型，OpenAI 分支走非流式 Chat Completions。已有 Responses 配置编辑时会保留 API 家族细节 | 同一草稿的测试和保存 ID 可能不同。端点探测成功也不能证明实际模型可用 |
| [真实模型测试](../../src/core/models/model-test.ts#L47) 与 [对话](../../src/core/facade/llm-client.ts#L35) | 测试使用 completeSimple 和解析后的 key、headers。聊天还应用 auth.baseUrl、流式事件、适配回退及扩展钩子 | OAuth 端点覆盖等仍有差异。应分别显示「端点响应」和「模型验证」 |
| [首次设置](../../apps/web/src/App.tsx#L693)、[保存回调](../../apps/web/src/views/SettingsView.tsx#L1732)、[RPC 恢复](../../packages/rpc/rpc-mode.ts#L680) | 首次设置有重启路径。get_state / reload_providers 也能恢复占位模型。恢复逻辑找到原模型定义就会提前返回 | 保存、自动选中和导航可能抢先发生。移除内置凭证后模型定义仍可能存在 |
| [选择器](../../apps/web/src/components/Composer.tsx#L418) 与 [/model](../../apps/web/src/components/Composer.tsx#L923) | 按 sidecarReady 和 sessionId 拉 authOnly 列表，触发器主要显示模型名，模糊匹配取第一条，切换失败只记控制台 | 同模型不同来源难区分。配置改变后，已挂载的选择器缺少稳定的失效通知 |
| [SessionFacade](../../src/core/session/session-facade.ts#L292)、[扩展设置模型](../../src/core/facade/extension-binding.ts#L199)、[远程同步](../../apps/desktop/src/remote.rs#L484) | 直接切换会写全局默认。开启主机凭证同步时，远程快照含默认模型、Provider 配置和凭证 | 把共享池做成普通自定义 Provider，容易影响另一个工作区或被同步至 SSH 主机 |
| [Runtime](../../src/core/runtime/runtime.ts#L169)、[Reactor](../../src/core/runtime/reactor.ts#L885) | 多个会话可并行，创建 Reactor 时传入同一个 config.model、LLM client 和预算读取函数。工作区共享「总是允许」集合。工具可提前执行 | 只改下拉框无法实现会话隔离。共享请求的工具授权、上下文和重试都要按轮绑定 |
| [账号与用量](../../infra/mcp-oauth/accounts.md#usage)、[本地 Gateway](../../packages/gateway/gateway-server.ts#L1) | 账号同步是客户端报告的统计。手机中继按同账号分区。本地 daemon 管理有工作区权限的 Agent | 可借用登录和长连接经验。跨账号派单与交易账本需要独立边界 |

## 2. 桌面端的信息架构

[SettingsView 的路由表](../../apps/web/src/views/SettingsView.tsx#L1692) 沿用 `?page=` 参数。在 [navGroups](../../apps/web/src/views/SettingsView.tsx#L1780) 分出两组。标题、图标、状态和动作一起传达方向，颜色只作辅助。保留旧链接和「服务商」「Provider」搜索别名。

```text
设置
├─ 调用方 · 我的会话
│  ├─ 使用模型     ?page=provider          原服务商页，默认入口
│  └─ 消费记录     ?page=consumption       团队调用支出与退款
└─ 提供方 · 本机服务
   ├─ 提供模型     ?page=supply            受邀设备的节点配置与启停
   └─ 接单收益     ?page=earnings          已完成订单与实际入账
```

仅使用直连的用户无需登录 Pizza。未加入团队时隐藏积分入口，未获得供给资格时不展示接单表单。两种资格独立，撤销新订单资格后仍能查询自己有权查看的历史流水。没有任何聊天模型时，受邀提供者也能从设置侧栏进入「提供模型」，跳过首次聊天设置。聊天输入框、首次模型引导、直连服务商行和测试结果中不出现上架操作。

### 2.1 使用模型

保留 `/settings?page=provider`、`?setup=true`、侧栏、搜索、键盘导航、中英文和明暗主题。沿用 [主题变量](../../apps/web/src/index.css)、现有 Button / Card / PixelCombobox 与确认框。离线原型只展示这次评审涉及的入口，使用示例数据。

1. **平时先看已接入。** 顶部显示当前会话模型、来源和「切换模型」。下面按 Provider ID 一行展示品牌、凭证来源、可选模型数、最近检查与修复动作。优先显示异常项。空列表直接展示添加入口，快速搜索同时匹配服务商名、别名和模型 ID。
2. **先选服务商，再选认证方式。** 点「添加直连」搜索品牌，进入该品牌实际支持的方式。账号沿用 AccountLoginDialog，API Key 使用密码输入框，自定义端点保持固定入口。品牌可归组展示，但 ChatGPT 账号与 OpenAI API 等不同 ID 保持各自配置。同一个 ID 只支持一个已存凭证，换方式前明确告知会替换什么。
3. **添加后留在原处。** 显示「已保存 · 尚未验证」，展开模型列表。选定一项后可「测试」或「在当前会话使用」。一次检查只测选中的模型，说明会发出一条短请求、可能计费。保留批量测试，执行前展示数量，可停止剩余队列。共享模型不加入批量测试。
4. **首次使用。** 无本地模型时沿用一次性引导，允许返回。用户可选直连或登录 Pizza 查看受邀共享池。直连首个默认模型需明确展示，完成后等活动 sidecar 确认模型与 LLM client 就绪再返回。已有设置的用户保持原默认。共享选择不能顺手填充全局默认。
5. **维护。** 展开一行可测试、修改、退出账号、移除密钥或删除自定义配置。区分「移除本机保存的密钥」与「删除端点和模型定义」。显示本机其他工作区和已开启同步的 SSH 主机可能受影响。删除后若环境变量仍有效，改显「环境变量」，指引去配置来源处理。
6. **使用他人提供的模型。** 「团队模型」只展示本账号可调用的报价、可用积分和「选择模型」。同名模型分别标注「直连 · 上游计费」与「团队 · 扣积分」。个人订阅账号、环境变量和自定义 API Key 均留在调用侧。保存直连配置不发放供给权限，不启动后台进程。
7. **消费记录。** 只显示本账号发起的团队调用。展示预扣、实扣、退回、用量来源和取消原因。区分余额与累计支出，收到一笔接单收益只改变可用余额，不能冲减累计支出。

### 2.2 聊天里的选择器

| 操作 | 反馈与约束 |
|---|---|
| 打开选择器 | 按当前、常用直连、其他直连、受邀共享分组。同一项只出现一次。显示名称和服务商，自定义名称下可查技术 ID。保留搜索、方向键、Enter、Esc 和思考等级 |
| 搜索无结果 / 无可用模型 | 显示「添加直连」和匹配的修复入口，返回时保留草稿、附件和搜索词。离线、侧车未连接、缺凭证、无供给分别提示 |
| 输入 `/model qwen` | 多个来源时列出候选。唯一的直连匹配保留快捷切换。共享结果即使精确匹配也要走授权页，不能用模糊匹配自动切入 |
| 选直连 | 展示「仅当前会话」和「同时设为默认」。新桌面交互默认仅当前会话。旧 RPC、CLI、TUI 保留原默认语义。失败保持原选中值并展示原因 |
| 首次选共享 | 显示团队与模型、输入/输出每百万 token 价格、单次调用上限、整轮上限。说明历史、系统提示、代码及工具结果会经过平台和节点。已有历史默认建议新建空会话，沿用历史需单独确认 |
| 确认后 | 触发器常显「模型 · 团队调用」，工具逐次审批。每轮可发出多次模型请求，显示本轮累计和剩余预算。价格、团队或授权主体发生变化时暂停并重新确认 |
| 正在生成 / 等待审批时切换 | 保留选项并提示本轮仍使用原来源。可等待结束，或停止后重新选择。禁止热切换未完成工具批次。切换会话不改变后台请求 |
| 无供给、余额不足、账号退出 | 保留草稿和原选择，暂停发送，提供重试、查看余额或手动改用直连。禁止自动跨来源、跨团队或涨价重试 |
| 点击停止 | 立即停止显示新内容，显示「已停止 · 正在结算」。从请求详情读取最终用量和退回积分，网络中断可按请求 ID 恢复。停止生成不撤销已执行的文件修改 |

### 2.3 提供模型

「提供模型」管理这台电脑上的服务。无需用户在会话里选择被提供的模型。可以用 A 聊天、提供 B，或者关闭所有聊天会话只保留接单窗口。

1. **首次配置。** 默认未授权。展示接收方、服务范围、费用责任和退出行为。点「配置本机节点」后，只能选择独立登记的自托管服务或获许可上游。调用侧的 Provider 列表、OAuth 凭证、API Key、环境变量、购买到的团队模型均不作为供给候选。即使是同一 URL，也要求单独授权，防止递归转发或误共享。
2. **限定范围。** 选择团队与模型，明确本机可见的上游地址和指定凭证，设置该模型的最大并发。面板写清受邀范围、积分单价、平台费率、预计每单入账，以及本机承担的上游成本。积分入账不代表扣除上游成本后的利润。
3. **保存不接单。** 保存和端点自检只更新本地配置。按「开始接单」再次展示模型、团队、限制与费用，明确确认后才申请供给票据、启动 worker、连接网关。接到网关注册回执才显示在线。改变团队、凭证、模型或价格要先暂停并重新确认。
4. **接单中。** 页面显示正在处理数、最大并发、接单状态和「暂停接单」。桌面窗口顶部常显本机接单状态和快捷暂停，和聊天的「停止生成」相互独立。暂停立即停止分配新请求，已接订单可继续完成，清零后进入已暂停。紧急停止先确认影响，终止在途订单并按节点故障处理。
5. **撤销与退出。** 暂停保留配置，撤销移除本机供给授权和凭证引用，保留历史收益。首版关闭最后一个普通桌面窗口即停止接单，不依赖可能继续存活的本地 daemon。退出、更新、登出和授权失效同样停止。重新打开后需主动开始接单。
6. **接单收益。** 只看来自其他账号的订单，正向展示成交额、平台服务费、实收积分、用量与结算依据。订单无买家提示词、代码或工具结果。

「账号与用量」保留本机和云端统计。两份角色流水来自同一本服务端账本，按角色单独查询。买家支出和提供方收益都不能加到本机美元成本上。桌面可用余额只计算一次。

### 2.4 自定义端点的细节

- 草稿创建时生成一次稳定 ID。编辑沿用旧 ID，显示名称可改。协议明确区分 Chat Completions、Responses、Anthropic Messages。旧的 openai 字段按已存 api 还原，逐模型覆盖、兼容参数、headers、上下文和未知字段保留。
- 显示最终请求路径预览。可选「获取模型」由本机对用户确认的端点请求目录，超时或不支持时仍可手填多行 ID。仅做去重和差异预览，默认保留旧模型。地址变更到其他来源时禁止自动携带旧密钥、headers 或跟随跨域重定向。
- 草稿探测与正式保存分离。开发桥 [dev-bridge.mjs](../../apps/web/scripts/dev-bridge.mjs#L686) 中父路径先于 /test 注册且没有根路径判断，需先匹配精确路由，用回归测试证明「测试」不会误走保存。浏览器 [transport](../../apps/web/src/lib/transport.ts#L1914) 也要检查非 2xx 响应。
- 将真实模型测试和聊天共用的认证解析、端点覆盖与兼容参数提取出来。测试只带固定短文本，无历史、工具和附件。通过后仅声称「文本生成通过」。流式、工具兼容性需单独校验。诊断按授权、协议/路径、模型名、限流、超时分类，不直接渲染原始响应或密钥。

## 3. 客户端改造契约

### 3.1 调用方目录与可用状态

建议新增 `packages/protocol/provider-catalog.ts`、`src/core/models/provider-catalog.ts` 和 `apps/web/src/lib/provider-catalog.ts`。由 sidecar 生成运行时快照，Web 层合并可编辑元数据。使用模型页、首次引导和 Composer 共用查询和更新函数。提供方页面不读取此目录。新增 RPC 属于客户端控制面，不给模型新增工具。

```ts
type Target =
	| { kind: "direct", provider: string, modelId: string }
	| { kind: "pool", poolId: string, offerId: string, modelId: string }

interface CatalogRow {
	target: Target
	name: string
	credential: "none" | "oauth" | "key" | "env" | "runtime" | "config" | "pizza"
	check: "unknown" | "checking" | "passed" | "failed"
	blockedBy?: "auth" | "reauth" | "offline" | "no_supply" | "funds" | "policy"
	checkedAt?: number
	latencyMs?: number
	api: string
	contextWindow?: number
	capabilities: { tools: boolean, reasoning: boolean, image: boolean, audio: boolean }
	price?: { version: string, inMicroPerMillion: string, outMicroPerMillion: string }
}

interface CatalogSnapshot {
	instanceId: string
	revision: number
	rows: CatalogRow[]
}
```

- **直连目录。** 从 ModelRegistry.getAll、hasConfiguredAuth 和 AuthStorage 新增的只读来源描述构建。复用凭证解析顺序，避免双写优先级。只描述来源，不为列清单执行 shell 配置、刷新 OAuth 或发送请求。无法静态判断时显示「需验证」。未配置项来自 Tauri list_providers 和 listAuthLoginOptions，按真实 ID 合并。扩展提供的模型也可见，标为由扩展管理。
- **状态语义。** 有配置可显示「已配置」，最近一次有效探测才标「已验证」。仅明确的授权失败、禁用、供给和余额限制阻止选用。超时允许手动重试。检查结果以目标、凭证版本和端点配置版本为键，只存于内存，默认五分钟失效。永远不向 Web 下发解析后的 key、认证头、设备 token 或密钥派生值。
- **事件和刷新。** 新增 `get_provider_catalog`。旧 `get_available_models` 保留直连语义和字段。配置写入后保留 [广播](../../apps/desktop/src/bridge.rs#L5224)，活动端显式等待 `reload_providers` 成功，再获取目录与 get_state。其余窗口用 bridge 的 `providers_changed` 失效通知拉取，菜单重开、回前台、重连时兜底。通知仅表示需要刷新，无凭证数据，不能当作已重载回执。
- **并发。** 以工作区、sidecar 实例和账号代次隔离缓存。registry 刷新、异步目录变化和检测结束时 revision 单调增长。切换实例、工作区或账号后丢弃旧请求。共享状态用独立的服务端版本与有效期，断网不重置直连列表。配置保存成功但刷新失败显示「已保存，重试加载」，禁止重写配置。首次设置有未完成的选择时暂停 App.tsx 的自动跳转，热加载确认失败才提供本地重启。
- **兼容。** 在 [协议](../../packages/protocol/index.ts#L280) 与 [RPC 类型](../../packages/rpc/rpc-types.ts) 同步定义可选能力。旧 sidecar 只显示旧版直连，不能把「仅当前会话」降级成原 set_model。直接写入仍走 Tauri / dev bridge，登录复用原 OAuth 事件，单独处理取消。旧配置原地读取，无需迁移已有模型 ID。
- **保存一致性。** 桌面和 dev bridge 对 auth.json、models.json 写入共用同一套锁、读后合并、临时文件替换与失败恢复策略，防止覆盖进行中的 OAuth 刷新。跨文件提交要有待恢复标记和受限权限备份，失败恢复后才广播或同步远端。任何失败不可被包装为保存成功。

### 3.2 会话选择与每轮绑定

建议新增 `src/core/session/model-selection.ts`。复用 ModelConfig 作为事件和展示元数据，使用独立的 Target 解析实际请求。共享目录只存在于受邀本地进程的内存，禁止写入 auth.json、models.json 或全局默认，也不放进普通 getAvailable、cycle_model、扩展或 CLI 的自动候选集。

| 控制操作（提案） | 接收端 | 行为 |
|---|---|---|
| `get_provider_catalog` | 活动工作区 RPC | 返回直连列表、版本、可支持的选择范围和本地共享资格。未授权时不取共享目录 |
| `pool_offers / pool_spending` | 本地 Main | 经[固定本机路由](../../apps/web/src/lib/transport.ts#L207) 获取消费报价、余额和本账号的支出分页。无权读取供给配置 |
| `select_session_model` | 本地工作区 RPC | 携带 expectedSessionId、workspaceId、Target、selectionRevision。共享另带报价版本、历史确认和两级预算。对照真实会话、账号与有效授权，成功才更新状态。切换时忙则返回 BUSY |
| `set_model` | 原工作区 RPC | 保留直连持久化语义，用于显式设默认。在使用新接口的客户端还需传 expectedSessionId 并校验。共享类型一律拒绝 |
| `supply_status / supply_configure / supply_start / supply_drain / supply_stop / supply_revoke` | 本地 Main | 仅桌面受信通道按设备授权，启停按配置版本执行。不得包含工作区、会话、通用 URL、命令或原始凭证 |
| `supply_earnings` | 本地 Main | 仅查询本人作为提供方的历史，按设备过滤，返回成交额、服务费、实收和订单状态 |
| `pool_receipt` | 本地 Main | 按当前买家账号和 clientKey 查单，回执晚于会话关闭仍能恢复 |

**代码改动顺序。** 下表给出第一批开发入口，新增组件名均为建议。先合并只读目录和测试，再切换选择与执行路径，最后接入真实派单。

| 改动点 | 建议拆分 | 需要保持的现有行为 |
|---|---|---|
| [SettingsView](../../apps/web/src/views/SettingsView.tsx#L817) | ProviderTab 只编排数据。把 ProviderRow、AddProviderInline / CustomProviderForm、AccountLoginDialog 分到 `components/providers/`，让登录成功和保存密钥都回到同一行 | 保留编辑时空 key 表示不更新、模型列表批测、首次设置和远程只读提示 |
| [Composer](../../apps/web/src/components/Composer.tsx#L762) 与 [App](../../apps/web/src/App.tsx#L693) | 提取 ModelPicker 和共享 useProviderCatalog。弹层添加服务商后回到原会话和筛选结果。切换期间禁发，回执按 sessionId 与操作序号核对，旧回执不能覆盖新选择 | 保留思考等级、草稿、键盘与斜杠命令。已确认的来源才更新触发器 |
| [RPC 会话状态](../../packages/rpc/rpc-mode.ts#L579) | getFacadeSessionState 按传入 projection 的 session_id 取选择，get_state 先识别被锁定来源，再判断是否允许恢复。get_state 和 set_model 均以字段白名单返回 ModelInfo，避免展开完整模型 | 兼容旧字段，保留 contextUsage、audioInput 和系统默认的恢复能力 |
| [模型恢复](../../src/core/models/model-resolver.ts#L535) 与 [工厂](../../src/core/session/session-facade-factory.ts#L444) | 仅在未指定来源、无待确认历史时走旧恢复策略。首次以共享启动时，从会话工厂按需创建 client，不用伪造本地凭证 | 未加入共享的用户无需网络目录、账号服务或新配置 |
| [账号页](../../apps/web/src/views/AccountPage.tsx) 与 [i18n](../../apps/web/src/i18n/locales) | 保留账号与用量。为 ConsumptionPage、SupplyPage、EarningsPage 设置独立路由与双语文案。登录失效清除账号缓存 | 原有按日统计不变，历史事件回放不能发起交易 |

**执行顺序**

1. 后端按 `workspaceId + sessionId` 保存本次进程内的选择覆盖，配置变更用 revision 做乐观并发检查。直连「仅当前」同样不走 persistModel。显式设默认时清除该会话的覆盖，其他会话的显式选择不变。
2. 新增 `resolveEffectiveModel(sessionId)` 统一服务 get_state、上下文占用、模型展示、发送与测试。避免 [getModelLive](../../src/core/session/session-facade-factory.ts#L378) 的启动模型兜底和 [恢复逻辑](../../packages/rpc/rpc-mode.ts#L686) 对已指定共享来源生效。直连的保存默认也需验证 hasConfiguredAuth，定义存在不等于仍可使用。凭证消失时提示改选。
3. 在 [runtime.prompt 建立 Reactor](../../src/core/runtime/runtime.ts#L309) 前冻结该轮的选择、上下文窗口、能力、思考等级、工具政策、LLM client 和预算。传入绑定快照的模型 getter，避免全局 live getter 读取另一个会话。共享首选时即使启动时没有直连 client，也能在创建此轮时实例化独立 client。多轮工具循环共用这个快照，每次推理有独立请求 ID。
4. 共享路径使用专用流适配器，调用固定网关。沿用 [AI Client](../../src/core/runtime/ai-client.ts#L78) 的上下文与事件映射。禁止从普通 Provider、OAuth 或扩展读取共享 URL / headers。选择标识与返回用量分开，积分金额不写入 usage.cost。共享首版只支持文本与 CLI 工具，语音、图像、不支持的思考等级在 UI 和服务端同时拒绝。
5. [自动和空闲压缩](../../src/core/runtime/runtime.ts#L686) 也要识别目标会话。首版共享模式禁用手动和自动付费压缩，接近上限时提示开新会话。后续如开放手动压缩，需单独确认、单独预算。禁止无提示用默认直连摘要。后台任务、手机发起、Radar、定时任务、子 Agent 和 SSH 首版不继承共享授权，也不能在被共享绑定的会话静默改用其他模型。
6. 新建、分叉、跨会话跳转或重启后不继承共享授权。已用过共享的历史恢复为「待选来源」，在用户指定来源前禁止发送。按会话追加 [MODEL_CHANGED](../../src/core/event-store/events.ts#L505)（扩展可选 source 和 scope）及 `POOL_REQUEST_LINKED`、`POOL_RECEIPT_RECORDED` 事件，记录请求 ID、用量来源和回执版本。走会话专属 store，新增类型与投影兼容旧事件，绝不回写历史。事件不保存授权票据或新增一份请求正文。

### 3.3 供给状态与权限隔离

在 `src/core/pool/supply-controller.ts` 管理单台设备的状态，`apps/web/src/lib/use-supply-node.ts` 只订阅快照和提交操作。调用侧的 Target 类型不接受 nodeId。供给配置不能引用 ModelRegistry 的 provider ID 来取密钥。服务端以已授权账号、设备和团队确定所有者，不能由前端传入 ownerId。

```ts
interface SupplySnapshot {
	nodeId?: string
	revision: number
	state: "unconfigured" | "paused" | "connecting" | "online" | "draining" | "limited" | "offline"
	offerId?: string
	teamId?: string
	modelId?: string
	inFlight: number
	concurrency: number
	usedToday: number
	dailyLimit: number
	maxOutput: number
}
```

- **运行状态。** 未配置 → 保存后暂停 → 确认启动 → 等待注册 → 在线。拒绝接单时先关本机接单闸门，再让网关撤销可用容量。在线 → 暂停中 → 已暂停。只要有在途请求就不能修改模型和凭证。达到最大并发后暂时停止新派单，空出位置后自动恢复。无有效租约时显示离线，不能以本地进程存在推断在线。
- **并发操作。** 配置、启停携带 `expectedRevision + operationId`，重复动作返回原结果。多窗口共用一个设备控制器，旧版本拒绝并刷新。暂停使旧启动代次作废，迟到的连接确认和重连定时器不能恢复接单。会话选择只更新会话自己的 revision。
- **桌面生命周期。** [Tauri 当前关窗](../../apps/desktop/src/main.rs#L122) 按窗口处理，且 [bridge](../../apps/desktop/src/bridge.rs#L746) 可能为定时任务保留 sidecar。因此新增桌面进程持有的短租约，在关闭最后一个普通窗口、更新或退出时撤销。宠物窗不计数。崩溃时靠租约到期停派，主进程不在线则不能续期。关闭其他普通窗口或切换工作区不影响节点。
- **权限边界。** Tauri 原生桥只向本地 Main 发设备管理动作。禁止普通工作区、浏览器开发桥、SSH、模型 CLI 和手机中继代发供给指令。前端隐藏入口仅作交互提示，消费端与供给端还需在 IPC、换票、网关和账单查询逐层校验角色。开发演示用假服务，不开放真实节点控制。

### 3.4 工具安全与重试

共享节点既能接触输入，也能返回工具调用。[Asale 的披露](https://asale.ai/en/docs/faq) 同样说明了节点可见性。把节点进程隔离在卖家侧，并不能验证返回给买家的内容。

- 每个共享 Reactor 设置 `streamingToolExecution: false`。仅在适配器校验完整流、工具 ID、参数与结束原因之后产生工具意图。截断、重复 ID、取消和部分 JSON 都不能执行工具。
- 在 [实际执行前的审批分支](../../src/core/runtime/reactor.ts#L1347) 使用共享专属政策。按解析后的实际 CLI 操作逐次展示命令、路径与风险，包括读取操作及结果可能回传。首版只保留「允许一次 / 拒绝」，忽略工作区已有放行类别，禁用远程代批和自动批准。无审批 UI 直接拒绝。保留既有扩展拦截与更严格的本地政策。
- 每次批准绑定 sessionId、turnId、intentId 与本次实参，执行前复核。取消、来源变动或账号退出立即失效。执行结果进入下一轮模型上下文前应限制输出范围，敏感内容由用户预览并允许截断或拒发。历史会话包含已有代码时仍需用户同意。
- 共享请求在客户端、SDK 和 [Reactor 的失败与空答重试](../../src/core/runtime/reactor.ts#L1917) 统一关闭盲重试。传输重连只查原单。只有网关能在确认上游尚未开始时重派。工具已执行后，手动继续必须保留原结果，不能重放整轮。设计依据见 [OWASP 的工具调用防护建议](https://cheatsheetseries.owasp.org/cheatsheets/LLM_Prompt_Injection_Prevention_Cheat_Sheet.html)。

## 4. 实施拆分与上线条件

按一名熟悉仓库的工程师全职、一个平台、一个受邀团队、一种协议、固定价、自托管上游、已有测试环境估算。各行是增量人天，含单元测试。目标是让前三项可以在没有真钱业务的情况下独立验证。

| 顺序 | 交付与改动范围 | 人天 | 合入前的可观测结果 |
|---|---|---:|---|
| P0a | 目录快照和状态刷新。ModelRegistry、AuthStorage、RPC、Tauri、dev bridge、transport | 3–5 | 环境变量、OAuth、自定义端点在两处状态一致。切换窗口可见最新保存，测试不修改文件 |
| P0b | 拆出 ProviderList、ConnectProvider、ModelPicker、首次引导、诊断与双语。新增会话直连选项 | 4–6 | 无配置到发出首条消息，无需正常重启。两个并行会话切换模型互不串用。旧客户端可继续用 |
| P1 | 单个受邀池原型。固定节点、独立 worker、手工测试额度、网关、文本与工具流、停止 | 6–9 | 两台设备完成真实代码任务。工具只在买家批准后执行，停流能传到上游 |
| P2 | 账号授权、独立节点授权和接单控制、调度、桌面租约、共享模型选择、预算与强制审批 | 6–9 | 不自派、无未授权历史外发、断线可回收、禁用后新单为零 |
| P3 | PostgreSQL 积分账本、逐单查询、故障恢复、对账、消费记录与接单收益 | 5–8 | 正常、取消、重试、崩溃均能追到同一最终结果，分录和为零 |
| P4 | 打包、回归、故障注入、灰度观察与回滚演练 | 4–6 | 关闭共享功能后直连、CLI、远程同步不受影响，未完成冻结可清理 |

**合计 28–43 人天，约 6–9 周。** 其中直连体验独立交付 7–11 人天。比最初只估共享池的 5–7 周多了存量体验治理与并行会话隔离。若先验证网络，P1 可用内部临时入口先跑，禁止跳过审批和取消验证。自动提现、公开供给、多协议和退出后常驻另估，当前没有真实压测数据。

### 测试、验收与回滚

- **直连回归。** 扩展 [model-registry](../../test/model-registry.test.ts)、[rpc-facade-mode](../../test/rpc-facade-mode.test.ts)、[session-facade](../../test/session-facade.test.ts) 和 [provider-provisioning](../../test/provider-provisioning.test.ts)。覆盖环境变量与本地 key 并存、OAuth 失效、移除当前凭证、同 ID 编辑、配置损坏、未配置启动、旧 sidecar、开发桥探测无写入。
- **交互。** 新建 provider-catalog.web 和 model-selection 测试。验证乱序刷新、拒绝旧快照、同名模型歧义、键盘、返回和草稿保护、保存成功但加载失败、英文长名称、窄屏与暗色。一个窗口改配置，另一个无须切会话即可使用。
- **角色隔离。** 仅调用、仅供给、两者并行、均未授权四种账号状态都要验证。无直连模型可独立开节点，保存和自检不接单，开始接单不改全局默认。撤销节点后直连测试仍通过。消费与收益分页互不混入，已登记供给不能从 get_available_models 选到。修改直连凭证不改变供给端点。
- **桌面生命周期。** 两个普通窗口开同一节点只产生一条有效租约。关闭一个不影响另一个。最后窗口关闭但宠物窗、定时任务、daemon 还活着时必须停派。登出、崩溃重启、更新后均需重新确认上线。
- **并行会话。** A 走共享，B 直连，交错生成、切换、停止、恢复和压缩。断言每次真实出站地址、认证类别和预算与所属会话一致，检查 SSH 快照、默认配置与账号退出。补 [streaming tools](../../test/reactor-streaming-tools.test.ts) 和 [approval interrupt](../../test/reactor-approval-interrupt.test.ts) 的无执行断言。
- **工程门禁。** 先按仓库约定串行跑离线 Vitest，外网与真实双机测试单独运行。前端在 apps/web 下跑 lint、build，桌面 Rust 跑 cargo fmt --check 和 cargo check。服务端用临时 PostgreSQL 运行[故障矩阵](./protocol.md#7-故障验证与运行指标)。这些是后续实现的验收项。
- **灰度。** 客户端目录、共享消费、供给开关分别受控。先发直连，再给内部两账号，随后小团队。发现跨会话路由、未审批执行、负余额、重复结算任一情况即停派，保留查询、取消和清账。回滚只关闭功能与恢复旧入口，保留历史和向前兼容的数据库迁移。

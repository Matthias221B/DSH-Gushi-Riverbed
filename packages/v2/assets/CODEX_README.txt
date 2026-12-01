R5.6.9 — 已有 ACTIVE 会话的原位修复安装交接（本文件为当前唯一操作说明）

目标：只修复 R5.6.8 在第二次正常发言时的 image route accounting unavailable，以及辅助插件 LLM 请求误入 V1 管控；不增加 V1 对文件、插件、工具或其他会话的控制。

【硬性禁止】
- 绝不 Reset、创建新的鱼鱼 Session、更换鱼鱼已有 Session ID 或现有 standard Preset 绑定；不删除/覆盖原始 Session 事件与事件 37125 后的历史窗口调整。
- 不重做已批准的 S2.3、不清空或重新初始化预算账本、不删除首代收据、不将已 ACTIVE 的 R6 降回 PENDING。
- 不删除/重注册原生 deepseek-account/deepseek-flash（Flash 1017），不修改 DSH 内核、SDK 私有状态、鱼鱼小屋、其他用户会话。
- 不得将新的压缩服务并列加入 standard；仅保持一套共享的既有 single-session native-inheritance 接线。原生工具/附件/文件/插件功能照常由 DSH 处理。

【本包实际运行变化：仅四个 src 文件】
1. shared-desktop.mjs：ACTIVE 预估读取 DSH 原生 imageRequestPricing 与 fileRequestText，避免历史图片让第二轮文字发送误拒绝；只有官方 isAgentLoopRequest 标记的鱼鱼原生请求才做路由保护。
2. model-token-meter.mjs：缺少可选图片计价器时，为每张图片留出 2048 Token 附加保守额度并单独记录估算来源；绝不把图片算 0，也不取消原 680000/727040/256000/65536 容量边界。
3. native-stream-bridge.mjs：仅接管 DSH 官方 AgentLoop 标记的鱼鱼原生请求；插件自行发起的辅助 LLM 请求（即使带相同 Session ID）直接放行原生 DSH，绝不写入 R6 收据。
4. shared-desktop-preset.mjs：共享 Preset 的模型路由拦截同步限制在官方 AgentLoop 请求；非目标会话压缩/工具清理由原生父类实现。

未修改 generation、S2.3 摘要与预算、R6 授权和持久化、历史窗口、工具/文件/插件数据、账号路由等其它运行源码。

【安装接线约束】
- Codex 仅负责安装、当前 ACTIVE 状态的只读确认和少量必要实机验收；不承担开发或重复跑完整测试套件。
- 在对齐原现有备份和可逆配置快照、目标 DSH 0.2.1-rc.3、唯一装配、原 Session ID、Flash 1017 之后，才允许更新包。禁止安装两个并行 V1；不得将本包叠加为新的一套 standard 压缩组。
- 新 TGZ 的 SHA 会变化。R6 已经 ACTIVE；依照现有验证机制优先只读恢复已合法的 ACTIVE 收据，不准擅自重签、重启 R6 初始化或重置账本。如果有实际 candidate SHA / 授权绑定拒绝，保持已知安全状态、报告准确错误；只有合法续办机制才可以变更签名，不能伪造。
- 保持先前成功的首代收据、已承接历史和所有原始事件不变。
- 真实现场必须优先检查修复的第二轮：已经有历史图片，用户只发文字时 V1 不再出现 image route accounting unavailable；确认本次原生模型、摘要和输出正确。其后抽查一次正常文件上传/读取、一轮真实工具调用、插件带来的工具定义更新与非目标会话原生路径；这些是现场最小集成抽查，不是新增开发任务。必要时冷重启并核对 ACTIVE 和收据继续可读。
- 任一前置条件或实机验收失败，停止进一步试发并保留现场。不能以关闭容量保护、放宽 200+50、删除日志或重做摘要作为修复。

【离线审查的局限】
- 本包的 Node 回归使用真实 R5.6.8 运行函数以及隔离测试依赖，未使用 Windows 正式 DSH 进程、未调用真实 Flash、未实际安装 Windows 插件；不能将离线 PASS 称为已证明永久无故障。
- V1 仍需要在无法保证保留 200+50、模型真实容量不足、存储/签名不可用时安全停止。这类保护是上下文职责，不是允许绕过的普通报错。
- 所有旧版 README 和测试证据均为历史参考；本文件覆盖旧版 R6 PENDING 安装说明。

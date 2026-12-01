# V2 一次性历史修订隔离候选

基线是 V1_R575_V2_GUI_CLOSEOUT_REVIEW_ONLY_20261116.tgz，SHA-256 f9f9a6c6f9642a284efa1edbe33fc101ec4b528a75d847a1ddcaf36fe9e7c65d。

本候选复用原 V2 的摘要、R6、预算、工具及容量保护。新增 oneTimeRevision 是显式、签名绑定的一次性交接入口。没有配置该项时，沿用原有行为。

输入包括原档、修订工作历史、旧代收据、固定清单，以及与候选、Session、原／新文件哈希绑定的签名决定。现有 R6 和 V2 费用授权仍须自行有效。oneTimeRevision 不授权模型费用。

shared-desktop 的 oneTimeRevision 配置包含 decision、approval、archivedSourcePath、revisedSourcePath、manifestPath。使用既有 desktopResumeTrust 验证签名。文件位于实际 DSH_HOME 内。工作日志需已按明确授权的冷切换流程准备好。此配置不会在运行中替换原生日志或操作会话内存。

完整宿主隔离验证使用官方 DSH 0.2.1-rc.3 Loader、AgentLoop、SessionStore、JSONL 持久化及原生 DeepSeek 适配器。模型来自本机合成服务，没有实际账号调用。旧第 2 代真实测试收据验证后，新第 3 代按正常请求成功流程提交。重开不重清，撤回保留新增事件及已累计的测试费用账本。

同一签名决定与完全相同的源版本只能经能力凭据使用一次。新代记录保存旧证明哈希和迁移决定。冷恢复使用新代自己的完整证明。失败前不产生新代成功收据。

冻结的真实隔离审查材料包含 175 个思考块、940 个合并区间。事件 59678 的四处仍锁定。这一材料的数据重读与来源准入通过，不代表整份真实会话已经通过完整宿主迁移。尚未确认的其他候选没有自动纳入。

正式安装未授权。本候选不能标记正式上线 PASS。原生实际账号是否接受修订思考、清理是否降低循环或漏答、正式桌面全部插件组合的兼容性、实际切换时的增量清单仍未验证。将来需要在确认的换代边界完成受控冷切换；候选未提供运行中自动替换历史的功能。

此前关于旧签名必然拒绝的判断已撤回。官方 Messages 文档写明输入 signature 不校验，实际账号回放仍需单独验证。来源 https://api-docs.deepseek.com/api/create-message/ 。

证据均随交付 ZIP 提供，私有日志、私钥、正式配置不进入交付包。prepare_host_revision.mjs 和 prepare_host_rollback.mjs 都是写死合成身份的隔离测试脚本，不是正式安装器。

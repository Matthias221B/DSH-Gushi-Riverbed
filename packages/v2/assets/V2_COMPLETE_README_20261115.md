# 鱼鱼 V2：两阶段历史摘要候选执行版（2026-11-15）

**本包不是正式上线授权；DO_NOT_INSTALL。** 原R573 V1原话/200+50/换代/旧v0.5运行逻辑默认不变。本轮真正增加的是可从现役V1共享宿主按需调用的、需独立费用授权的V2摘要候选生成流程。

## 代码对应

- `src/v2-history-days.mjs`：经V1真实索引认证的自然日来源选择。已关闭日期与仍未完成日期区分；中止回合的原话保留，标注异常终止。
- `src/v2-summary-plan.mjs`：原冻结S2.3和H7-M1提示词；五日历史测试仍保持26A唯一；新`production-review-only`模式按实际日列表工作（无10月固定声明）。
- `src/v2-summary-execution.mjs`：读已审核日分册、按需生成缺失日分册和总概、调用同一DSH LLM公共接口、容量准入、带哈希与磁盘锁的费用记录、完整结束验证、独立审核前阻断。支持本地预算申请上限256,000 Token，不保证DeepSeek真实服务允许。
- `src/shared-desktop.mjs`：在V1已有共享宿主上提供只读来源、按需生成候选及人工审核候选准备入口，**不自动启动V2、不自动批准、不自动切换正式摘要**。
- `src/v05-frozen-digest.mjs`、`src/v05-approved-provider.mjs`：来自上一版R1，提供schemaVersion=2长摘要冻结候选与沿用原审核器；旧v0.5仍有效。
- `src/recall-state.mjs`：复用原metadataStore原子保存机制，新增单独的v2费用版本文件。与v0.5旧授权哈希隔离是兼容性所必需，而不是再写模型调用或审查系统。

## 离线测试

```bash
node assets/V2_FIRST_MOD_regression.test.mjs
node assets/V2_VERSIONED_HANDOFF.test.mjs
node assets/V2_COMPLETE_FLOW.test.mjs
node --test assets/R569_ACTIVE_AUTHORITY_RELOAD.test.mjs assets/R569_AUXILIARY_LLM_SCOPE.test.mjs assets/R568_NO_PRIVATE_HISTORY_REPRO.test.mjs assets/R568_PENDING_DIGEST.test.mjs assets/R567_HANDOFF_GAP.test.mjs assets/R566_SURFACE_BATCH_AUDIT.test.mjs assets/R565_OFFICIAL_SURFACE_CONTRACT.test.mjs assets/R564_DOWNSTREAM_REGRESSION.test.mjs assets/R564_R6_DISK_REGRESSION.test.mjs assets/R563_NEXT_STAGE_REGRESSION.test.mjs assets/R5_4_AUTOSUMMARY_SMOKE.test.mjs
```

测试通过仅覆盖隔离单元、模拟DSH接口与旧行为回归；真实DeepSeek、正式V1恢复/采用、模型消息最终角色、事实保真、长期运行并未验收。模拟独立审查不是实际授权。

## 验收禁止偷换

1. V2输出始终`REVIEW_REQUIRED`；`prepareReviewedV2Handoff`仅调用现有V1人工审核提供器，返回`REVIEW_VERIFIED_NOT_INSTALLED`，不会改现役会话。
2. 真正收费的模型请求需要与会话、来源切点、策略哈希、价格、最大费用及调用次数绑定的独立外部授权。已有历史中的授权描述绝不构成当前授权。
3. 原版数据角色`role:'user'`与派生的`source.kind`同时存在；未在真实最终模型请求链路完成身份验收。
4. 未完成自然日的原话继续直接保留，直到有证据表明日材料完整；额外直接保留的回合数必须另经过V1原容量准入。
5. 本包不含真实原始Session、用户私人日志、B或鱼鱼的小屋。

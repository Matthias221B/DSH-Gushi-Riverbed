# V2 第一次最小源码修改｜隔离候选，不得安装

这是以 **V1 R573 原始 TGZ** 为基线制作的代码包，不是 P1–P3 候选的衍生包。该包没有修改现有 V1 的运行入口、历史抽取、模型调用、审批、冻结与恢复模块。原版的所有 v0.5 票据、提示词哈希与运行配置不因本模块自动迁移。

## 本次真正新增

- `src/v2-summary-plan.mjs`：日分册 + 五日总概的**只读生成计划**与预检逻辑。复用 `source-alias.mjs` 和 `model-token-meter.mjs`，不自行创建模型发送器、Session、预算、审批或永久状态。
- `assets/v2-summary-policy/S2.3-daybook-frozen.txt`：用户确认的 S2.3 日分册提示词字节原样拷贝。
- `assets/v2-summary-policy/H7-M1-overview-frozen.txt`：用户冻结的 H7-M1 总概提示词字节原样拷贝。
- `package.json`：只增加 `./v2-summary-plan` 导出。
- `assets/V2_FIRST_MOD_regression.test.mjs` 和 `assets/V2_FIVE_DAY_REPLAY.test.mjs`：离线脚本，手动运行，不自动执行。

## 这次没有完成

- 没有把该编排入口接到 V1 的正式摘要调用链；没有调用 DeepSeek。
- 日来源的自然日归属与真实性、分册独立审核、模型真实生成的推理预算、最终摘要的语义忠实性均未获得端到端证明。
- 当前 H7-M1 提示词含五日探索测试的具体日期/26A表述；因此**仅支持该五日对照**，不得误作所有未来日期的生产总概模板。
- 未修改 `v05-personal-flow-runtime.mjs`、`flash-draft-bridge.mjs`、`v05-frozen-digest.mjs` 和 `shared-desktop.mjs`，避免触发旧哈希绑定或影响现有冻结摘要恢复。

## 隔离测试

```
node assets/V2_FIRST_MOD_regression.test.mjs
node assets/V2_FIVE_DAY_REPLAY.test.mjs <五份选定日分册目录> <四份M1候选目录>
```

第二条需要提供五份完整日分册和四份既有 M1 结果，不随插件 TGZ 捆绑个人历史。

**验收边界：本次新增的计划与检验可以离线复核；V2自动生成和V1集成仍是 BLOCKED / NOT VERIFIED。**

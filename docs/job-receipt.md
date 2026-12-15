# 生成回执：小团队对账试点

片段提交后，打开 **作品墙 → 片段详情 → 下载生成回执**。按发起时间、模型和远程任务号到网关控制台核对扣费；缺少任务号时按时间与模型查找原单，勿直接再次付费生成。回执也适合交给制片人、财务或网关支持核账。

- 每次提交都冻结本次模型、参数、时间与可计算的目录预估。同片段修改后重试，不覆盖前一份记录。历史版本已丢失的数据不补造。
- `estimated_cost` 是提交时本机内置目录提供的简单按秒预估，单位为人民币微元（1 元 = 1,000,000 微元）。按 token、智能时长或价格条件无法可靠判定时，返回 `null`。目录非实时报价，不包括优惠、退款及账户实际扣费。
- `settled_cost_status: not_verified` 不表示免费或零扣费。接入的网关视频协议没有暴露本应用可核验的逐任务账单关联；[TokenDance 用量接口](https://tokendance.space/docs/open-api) 文档描述的是按时间、模型等筛选的调用列表，不应把时间近似或账户余额变化当作单笔实扣。
- JSON 采用 `video-studio.job-receipt.v1`；只导出任务 ID、状态、发起时间、模型与公开参数、费用口径。不会导出提示词、API Key、网关地址、素材、签名视频地址、文件路径或网关错误原文。ID 仍是内部记录，分享范围由操作员决定。导出只读取本机数据，不请求网关、不提交新任务。
- 可先用同一个客户片段的 5 次生成做一轮试点，比较有没有回执时，从遇到待核账到定位原单的耗时，以及财务能否不用看到素材就完成核对。公开痛点不等于已验证付费意愿。

## 为什么先做回执

- [fal #747](https://github.com/fal-ai/fal/issues/747)（2025-12-21，2026 年多次补充）：开发者需要每次生成的实际扣费，或按请求 ID 找到该笔扣费。
- [TanStack AI #722](https://github.com/TanStack/ai/issues/722)（2026-06-08）：真实的媒体成本分析接入曾自行拦截响应、按请求 ID 关联。该适配器的信号不能直接套到 TokenDance。
- [Freepik/Kling 用户讨论](https://www.reddit.com/r/Freepik_AI/comments/1rjsljy/kling_video_generation_failing/)（2026-03-03）：用户看到失败时仍扣积分，平台回应称稍后退回。这正是不能拿任务状态推断最终扣费的例子。
- [ComfyUI #15965](https://github.com/Comfy-Org/ComfyUI/issues/15965)：相邻领域用户希望重启后仍能保留任务来源；本项目的试点范围仅限生成、费用与核对所需元数据。

## 本地验证

```bash
node --test test/receipt.test.js
node --test test/receipt-integration.test.js
npm test
# Playwright 与 Chromium 可安装在单独的测试目录。
node test/browser-receipt.cjs
# 可选：PLAYWRIGHT_MODULE=/path/to/playwright CHROMIUM_PATH=/path/to/chromium
```

Chromium 测试会通过真实界面创建普通片段，覆盖未收到任务号和收到任务号后完成的两条路径，验证回执文件可下载、无素材泄露、未增加生成请求。使用本地假网关，不访问真实付费账户；不等同于 Electron 安装签名、跨平台桌面壳验收或真实账单核对。

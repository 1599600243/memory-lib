# 架构图之外的两条生命周期（图上看不见，但真实存在）

> 2026-11-29。起因：架构建模（dsh-archify-projects）连画三版结构图，
> 都没把「提炼 worker」和「记忆晋升闸门」画进去；agent 认为它们不属于结构图。
> 不再和图较劲，把它们写在这里，图看结构、本文看生命周期。

## 一、提炼 worker（不在 8787 进程内）

```
Windows 任务计划 Refine-Nightly（每天 03:00）
  → scripts/refine-parallel.mjs
      → 4 个分片：scripts/refine-worker.mjs --shard 0/4 … 3/4
          → 读 evidence/conversations/*.md（当天，--since today）
          → 调模型提炼
          → 写 curated/* 记忆文件（带 evidence_refs）
  → 合并账本：state/refine-state.json（+ 每分片 .shard-i）
```

要点：
- **独立进程**，不是 HTTP 服务的一部分；8787 只负责登记待办（`refinement-jobs`）。
- 账本字段：`pending / done / skipped / failed`，失败会留在账本里等下一轮。
- 默认参数：`--since today --limit 800 --workers 4`。
- 日志：`logs/refine-nightly.log`；入口脚本 `scripts/run-refine-nightly.ps1`（由 `.vbs` 隐藏启动）。
- 与 HTTP 的关系：capture 落盘 → 登记待办；worker 消费待办。**两者解耦**。

## 二、记忆晋升闸门（propose → inbox → review → promote）

```
客户端 propose
  → 候选写入 inbox/（或对应候选目录）
      ※ 不在任何检索根内 ⇒ 永远搜不到
  → review（人工/审核角色）
  → promote
  → 进入 curated/* 检索根 ⇒ 才可被 search/brief 命中
```

要点：
- `inbox/` 不是记忆层，是**候选队列**；它存在的意义就是挡住「未审核的内容」。
- 写授权（write-authorization）决定「这条写出来之后谁能看」，晋升决定「它算不算正式记忆」。
- 未晋升的候选不会出现在检索结果里，也不会进入召回简报。

## 三、运维面的三条定时线（2026-11-29 补齐）

| 任务 | 时间 | 干什么 |
|---|---|---|
| `Refine-Nightly` | 03:00 | 提炼当天证据 |
| `Memory-Archive-Daily` | 04:00 | 数据镜像 → 脱敏 → git 推私有远端 |
| `Memory-Maintenance-Daily` | 04:20 | 访客 TTL GC + transcript 导入 + 快照新鲜度检查 |

维护脚本：`scripts/memory-daily-maintenance.ps1`（日志 `logs/memory-maintenance.log`）。

## 四、图与文档的分工

- **结构图**回答：有哪些组件、谁调谁、边界在哪。
- **本文**回答：一条记忆/一条证据在时间上怎么走完一生（捕获 → 待办 → 提炼 → 晋升 → 检索 → 归档）。

评审时两边一起看，缺一边都不完整。

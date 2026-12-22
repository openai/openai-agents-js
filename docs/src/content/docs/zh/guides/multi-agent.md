---
title: 智能体编排
description: Coordinate the flow between several agents
canonicalHeadingIds:
  - depth: 2
    id: 'orchestrating-via-llm'
    aliases:
      - '基于-llm-的编排'
      - 'llm-编排'
  - depth: 3
    id: 'core-sdk-patterns'
    aliases:
      - 'sdk-核心模式'
      - '核心-sdk-模式'
  - depth: 2
    id: 'orchestrating-via-code'
    aliases:
      - '基于代码的编排'
      - '代码编排'
  - depth: 2
    id: 'related-guides'
    aliases:
      - '相关指南'
---

智能体编排是指应用中各个智能体的运行流程。哪些智能体会运行？它们按什么顺序运行？它们如何决定下一步做什么？智能体编排主要有两种方式：

> 请先阅读[快速开始](/openai-agents-js/zh/guides/quickstart)或[智能体](/openai-agents-js/zh/guides/agents#composition-patterns)指南，再阅读本页。本页讨论的是多个智能体之间的工作流设计，而不是 `Agent` 构造函数本身。

1. 由 LLM 决策：利用 LLM 的能力进行规划和推理，并据此决定采取哪些步骤。
2. 由代码编排：在代码中确定智能体的运行流程。

这两种模式可以结合使用。它们各有取舍，下文将分别介绍。

## LLM 编排

智能体是配有指令、工具和交接机制的 LLM。面对开放式任务时，LLM 可以自主规划如何完成任务，借助工具执行操作和获取数据，并通过交接将任务委派给其他智能体。例如，可以为研究智能体配备以下能力：

- Web 搜索：在网上查找信息
- 文件搜索与检索：搜索专有数据和已连接的数据源
- 计算机操作：在计算机上执行操作
- 代码执行：进行数据分析
- 交接：将任务交给擅长规划、撰写报告等工作的专用智能体

### SDK 核心模式

在 Agents SDK 中，最常见的两种编排模式如下：

| 模式 | 工作方式 | 适用场景 |
| --- | --- | --- |
| Agents as tools | 管理智能体保留对话的控制权，并通过 `agent.asTool()` 调用专用智能体。 | 希望由一个智能体负责最终答复、整合多个专用智能体的输出，或集中执行共用的护栏。 |
| 交接 | 交接后，专用智能体成为当前活跃的智能体，直到再次交接或本次运行结束。 | 希望由专用智能体直接与用户交流、让提示词聚焦于特定任务，或为不同的专用智能体使用不同的指令或模型。 |

如果只需要专用智能体协助完成子任务，而不希望它接管与用户的对话，请使用 **Agents as tools**。管理智能体仍负责决定调用哪些工具，以及如何呈现最终答复。API 详情请参阅[工具](/openai-agents-js/zh/guides/tools#4-agents-as-tools)指南；两种模式的对照示例请参阅[智能体](/openai-agents-js/zh/guides/agents#composition-patterns)指南。

如果路由本身就是工作流的一部分，且希望选中的专用智能体负责接下来的对话，请使用**交接**。交接会保留对话上下文，同时将当前生效的指令切换为该专用智能体的指令。API 详情请参阅[交接](/openai-agents-js/zh/guides/handoffs)指南；最简端到端示例请参阅[快速开始](/openai-agents-js/zh/guides/quickstart#define-your-handoffs)。

交接不会自动将控制权交还给上一个智能体。要允许在同一次运行中交还控制权，请将上一个智能体添加到专用智能体的 `handoffs` 中。[客服代码示例](https://github.com/openai/openai-agents-js/blob/main/examples/customer-service/index.ts)设置了 `faqAgent.handoffs = [triageAgent]`，并指示 FAQ 智能体在无法回答问题时交还控制权。是否请求交接由模型决定。如果专用智能体先给出最终输出，本次运行就会结束。

如果上一个智能体必须继续运行，请[用代码编排执行顺序](#orchestrating-via-code)。专用智能体完成后，立即以上一个智能体启动新的运行，并传入专用智能体的执行结果。

这两种模式可以结合使用。例如，分流智能体可以交接给专用智能体，而该专用智能体仍可将其他智能体作为工具调用，以完成范围明确的子任务。

当任务是开放式的，且希望借助 LLM 的能力来决定如何推进时，这种编排方式很适合。以下是最重要的做法：

1. 花时间写好提示词。明确说明有哪些工具、如何使用它们，以及必须遵守哪些参数限制。
2. 持续监控应用并迭代。找出问题出现在哪里，再据此改进提示词。
3. 让智能体自我检查并改进。例如，可以让它循环运行并评审自己的输出，也可以将错误信息反馈给它，让它据此改进。
4. 使用各自擅长一项任务的专用智能体，而不是指望一个通用智能体能够做好所有事情。
5. [评估智能体工作流](https://developers.openai.com/api/docs/guides/agent-evals)。如果在[追踪](/openai-agents-js/zh/guides/tracing)中发现失败，请将脱敏后的输入和预期行为作为用例加入评估集。改动前后都运行同一组用例，比较最终答复、智能体选择的工具、传入的参数，以及每次完成交接时接手的智能体。

要确认交接去了哪里，请在 `result.newItems` 中查找类型为 `handoff_output_item` 的条目，并检查每个条目的 `targetAgent`。如果交接输入过滤器移除了这些条目，请查看追踪中的交接跨度。交接调用只表明模型请求了什么。有关如何选择用例，请参阅[评估最佳实践](https://developers.openai.com/api/docs/guides/evaluation-best-practices)；有关何时使用真实模型，请参阅[测试](/openai-agents-js/zh/guides/testing#choose-the-correct-boundary)。

若要了解这种编排方式所用的 SDK 基础组件，可以先阅读[工具](/openai-agents-js/zh/guides/tools)、[交接](/openai-agents-js/zh/guides/handoffs)和[运行智能体](/openai-agents-js/zh/guides/running-agents)。

## 代码编排

LLM 编排功能强大，但代码编排可以让任务的执行更具确定性，也更容易预测运行速度、成本和性能。常见模式包括：

- 使用 [structured outputs](https://developers.openai.com/api/docs/guides/structured-outputs) 生成可由代码检查的格式良好的数据。例如，可以让智能体将任务归入几个类别之一，再根据类别选择下一个智能体。
- 将一个智能体的输出转换为下一个智能体的输入，以此将多个智能体串联起来。例如，可以将撰写博客文章拆分为调研、列提纲、撰写、评审和修改等步骤。
- 在 `while` 循环中运行负责执行任务的智能体，并让另一个智能体评估输出、提供反馈，直到评估智能体判定输出符合指定标准。
- 使用 `Promise.all` 等 JavaScript 基础功能并行运行多个智能体。当多个任务互不依赖时，这样做可以缩短执行时间。

[`examples/agent-patterns`](https://github.com/openai/openai-agents-js/tree/main/examples/agent-patterns) 中提供了多个代码示例。

## 相关指南

- [智能体](/openai-agents-js/zh/guides/agents)：组合模式和智能体配置。
- [工具](/openai-agents-js/zh/guides/tools#4-agents-as-tools)：`agent.asTool()` 和由管理智能体主导的编排。
- [交接](/openai-agents-js/zh/guides/handoffs)：如何在专用智能体之间委派任务。
- [运行智能体](/openai-agents-js/zh/guides/running-agents)：`Runner` 和单次运行的编排控制。
- [快速开始](/openai-agents-js/zh/guides/quickstart)：最简端到端交接示例。

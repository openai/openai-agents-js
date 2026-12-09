---
title: 智能体编排
description: Coordinate the flow between several agents
canonicalHeadingIds:
  - depth: 2
    id: 'orchestrating-via-llm'
    aliases:
      - '基于-llm-的编排'
  - depth: 3
    id: 'core-sdk-patterns'
    aliases:
      - 'sdk-核心模式'
      - '核心-sdk-模式'
  - depth: 2
    id: 'orchestrating-via-code'
    aliases:
      - '基于代码的编排'
  - depth: 2
    id: 'related-guides'
    aliases:
      - '相关指南'
---

编排指应用中智能体的运行流程：哪些智能体会运行、按什么顺序运行，以及它们如何决定下一步？智能体编排主要有两种方式：

> 请先阅读[快速开始](/openai-agents-js/zh/guides/quickstart)或[智能体](/openai-agents-js/zh/guides/agents#composition-patterns)指南，再阅读本页。本页介绍多个智能体之间的工作流设计，而非 `Agent` 构造函数本身。

1. 让 LLM 做决策：利用 LLM 的智能进行规划、推理，并据此决定采取哪些步骤。
2. 通过代码编排：通过代码确定智能体的运行流程。

这两种模式可以混合搭配使用。它们各有取舍，下文将详细介绍。

## 基于 LLM 的编排

智能体是配备了指令、工具和交接能力的 LLM。这意味着，面对开放式任务时，LLM 可以自主规划如何处理任务，使用工具执行操作和获取数据，并通过交接将任务委派给子智能体。例如，研究智能体可以配备以下工具：

- Web 搜索，用于在线查找信息
- 文件搜索和检索，用于搜索专有数据和已连接的数据源
- 计算机操作，用于在计算机上执行操作
- 代码执行，用于进行数据分析
- 交接，用于将任务交给擅长规划、报告撰写等工作的专业智能体。

### 核心 SDK 模式

在 Agents SDK 中，最常见的是以下两种编排模式：

| 模式 | 工作方式 | 适用场景 |
| --- | --- | --- |
| Agents as tools | 管理智能体保留对对话的控制权，并通过 `agent.asTool()` 调用专家智能体。 | 您希望由一个智能体负责最终答案、整合多个专家的输出，或集中实施共享护栏。 |
| 交接 | 分流智能体将对话路由给专家智能体，该专家智能体会在本轮剩余时间内成为当前活动智能体。 | 您希望专家智能体直接与用户交流、保持提示聚焦，或为每个专家智能体使用不同的指令或模型。 |

当专家智能体应协助完成子任务，但不应接管面向用户的对话时，请使用 **agents as tools**。管理智能体仍负责决定调用哪些工具以及如何呈现最终回复。有关 API 的详细信息，请参阅[工具](/openai-agents-js/zh/guides/tools#4-agents-as-tools)指南；有关并排对比示例，请参阅[智能体](/openai-agents-js/zh/guides/agents#composition-patterns)指南。

当路由本身是工作流的一部分，且您希望选定的专家智能体负责对话的下一部分时，请使用**交接**。交接会保留对话上下文，同时将当前生效的指令限定为专家智能体的指令。有关 API 的详细信息，请参阅[交接](/openai-agents-js/zh/guides/handoffs)指南；有关最精简的端到端示例，请参阅[快速开始](/openai-agents-js/zh/guides/quickstart#define-your-handoffs)。

您可以组合使用这两种模式。分流智能体可以交接给专家智能体，而该专家智能体仍可采用 agents as tools 模式，让其他智能体处理范围明确的子任务。

当任务是开放式的，且您希望依靠 LLM 的智能时，这种模式非常适合。最重要的策略包括：

1. 用心设计提示。明确说明有哪些可用工具、如何使用它们，以及运行时必须遵守哪些约束。
2. 监控应用并持续迭代。找出问题所在，并迭代优化提示。
3. 让智能体进行自我反思和改进。例如，让它循环运行并自我评议；或者提供错误消息，让它据此改进。
4. 使用擅长单一任务的专业智能体，而不是期望一个通用智能体擅长所有事情。
5. [评估智能体工作流](https://developers.openai.com/api/docs/guides/agent-evals)。当您在[追踪](/openai-agents-js/zh/guides/tracing)中发现失败情况时，请将包含脱敏输入和预期行为的用例添加到评估集中。在变更前后运行相同的用例。比较最终答案、智能体选择的工具、传递的参数，以及每次已完成的交接由哪个智能体接收。

要检查交接的去向，请在 `result.newItems` 中查找类型为 `handoff_output_item` 的条目，并检查每个条目的 `targetAgent`。如果交接输入过滤器移除了这些条目，请检查追踪中的交接 span。交接调用仅显示模型请求的内容。有关如何选择用例，请参阅[评估最佳实践](https://developers.openai.com/api/docs/guides/evaluation-best-practices)；有关何时使用真实模型，请参阅[测试](/openai-agents-js/zh/guides/testing#choose-the-correct-boundary)。

如果您想了解这种编排方式背后的 SDK 基础组件，请从[工具](/openai-agents-js/zh/guides/tools)、[交接](/openai-agents-js/zh/guides/handoffs)和[运行智能体](/openai-agents-js/zh/guides/running-agents)开始。

## 基于代码的编排

虽然通过 LLM 编排功能强大，但通过代码编排可以让任务在速度、成本和性能方面更具确定性和可预测性。常见模式包括：

- 使用 [structured outputs](https://developers.openai.com/api/docs/guides/structured-outputs) 生成格式良好的数据，以便通过代码检查。例如，您可以要求智能体将任务归入几个类别之一，然后根据类别选择下一个智能体。
- 将一个智能体的输出转换为下一个智能体的输入，从而串联多个智能体。您可以将撰写博客文章这样的任务分解为一系列步骤：开展研究、编写大纲、撰写文章、评议文章，然后改进文章。
- 在 `while` 循环中运行负责执行任务的智能体，以及负责评估和提供反馈的智能体，直到评估智能体确认输出符合特定标准。
- 并行运行多个智能体，例如使用 `Promise.all` 等 JavaScript 基础组件。当多个任务之间互不依赖时，这有助于提升速度。

我们在 [`examples/agent-patterns`](https://github.com/openai/openai-agents-js/tree/main/examples/agent-patterns) 中提供了多个代码示例。

## 相关指南

- [智能体](/openai-agents-js/zh/guides/agents)：介绍组合模式和智能体配置。
- [工具](/openai-agents-js/zh/guides/tools#4-agents-as-tools)：介绍 `agent.asTool()` 和管理式编排。
- [交接](/openai-agents-js/zh/guides/handoffs)：介绍专家智能体之间的任务委派。
- [运行智能体](/openai-agents-js/zh/guides/running-agents)：介绍 `Runner` 和单次运行的编排控制。
- [快速开始](/openai-agents-js/zh/guides/quickstart)：提供最精简的端到端交接示例。

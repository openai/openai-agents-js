---
title: 에이전트 오케스트레이션
description: Coordinate the flow between several agents
canonicalHeadingIds:
  - depth: 2
    id: 'orchestrating-via-llm'
    aliases:
      - 'llm을-통한-에이전트-오케스트레이션'
      - 'llm을-통한-오케스트레이션'
      - 'llm-기반-오케스트레이션'
  - depth: 3
    id: 'core-sdk-patterns'
    aliases:
      - '핵심-sdk-패턴'
      - 'sdk의-핵심-패턴'
  - depth: 2
    id: 'orchestrating-via-code'
    aliases:
      - '코드를-통한-에이전트-오케스트레이션'
      - '코드를-통한-오케스트레이션'
      - '코드-기반-오케스트레이션'
  - depth: 2
    id: 'related-guides'
    aliases:
      - '관련-가이드'
---

오케스트레이션은 앱 내 에이전트의 실행 흐름을 의미합니다. 어떤 에이전트가 어떤 순서로 실행되며, 다음에 일어날 일을 어떻게 결정할까요? 에이전트를 오케스트레이션하는 방법은 크게 두 가지입니다.

> [빠른 시작](/openai-agents-js/ko/guides/quickstart) 또는 [에이전트](/openai-agents-js/ko/guides/agents#composition-patterns) 가이드를 읽은 후 이 페이지를 읽어 보세요. 이 페이지에서는 `Agent` 생성자 자체가 아니라 여러 에이전트에 걸친 워크플로 설계를 다룹니다.

1. LLM이 의사 결정을 하도록 허용하는 방식: LLM의 지능을 활용해 계획하고 추론하며, 이를 바탕으로 수행할 단계를 결정합니다.
2. 코드를 통한 오케스트레이션: 코드로 에이전트의 실행 흐름을 결정합니다.

이러한 패턴을 조합해서 사용할 수 있습니다. 각 패턴에는 아래에서 설명하는 장단점이 있습니다.

## LLM 기반 오케스트레이션

에이전트는 지침, 도구, 핸드오프를 갖춘 LLM입니다. 따라서 정해진 해법이 없는 작업이 주어지면 LLM은 자율적으로 작업 수행 방법을 계획하고, 도구로 작업을 수행하고 데이터를 수집하며, 핸드오프로 하위 에이전트에 작업을 위임할 수 있습니다. 예를 들어, 리서치 에이전트는 다음과 같은 도구를 갖출 수 있습니다.

- 온라인에서 정보를 찾기 위한 웹 검색
- 비공개 데이터와 연결된 데이터 소스를 검색하기 위한 파일 검색 및 정보 검색
- 컴퓨터에서 작업을 수행하기 위한 컴퓨터 사용
- 데이터 분석을 위한 코드 실행
- 계획 수립, 보고서 작성 등에 뛰어난 전문 에이전트로의 핸드오프

### SDK의 핵심 패턴

Agents SDK에서는 다음 두 가지 오케스트레이션 패턴이 가장 많이 사용됩니다.

| 패턴 | 작동 방식 | 적합한 상황 |
| --- | --- | --- |
| Agents as tools | 관리자 에이전트가 대화의 제어권을 유지하면서 `agent.asTool()`을 통해 전문 에이전트를 호출합니다. | 하나의 에이전트가 최종 답변을 책임지거나, 여러 전문 에이전트의 출력을 결합하거나, 공통 가드레일을 한곳에서 적용하도록 하려는 경우입니다. |
| 핸드오프 | 분류 에이전트가 대화를 전문 에이전트로 라우팅하고, 해당 전문 에이전트가 턴의 나머지 부분을 담당하는 활성 에이전트가 됩니다. | 전문 에이전트가 사용자와 직접 대화하도록 하거나, 프롬프트의 초점을 명확하게 유지하거나, 전문 에이전트마다 서로 다른 지침/모델을 사용하려는 경우입니다. |

전문 에이전트가 하위 작업을 돕되 사용자와의 대화를 넘겨받아서는 안 되는 경우 **agents as tools**를 사용합니다. 관리자 에이전트는 어떤 도구를 호출하고 최종 응답을 어떻게 제시할지 결정하는 책임을 계속 맡습니다. API 세부 사항은 [도구](/openai-agents-js/ko/guides/tools#4-agents-as-tools) 가이드에서, 두 패턴을 나란히 비교하는 예제는 [에이전트](/openai-agents-js/ko/guides/agents#composition-patterns) 가이드에서 확인할 수 있습니다.

라우팅 자체가 워크플로의 일부이며 선택된 전문 에이전트가 대화의 다음 부분을 맡도록 하려면 **핸드오프**를 사용합니다. 핸드오프는 대화 컨텍스트를 유지하면서 적용되는 지침을 해당 전문 에이전트의 지침으로 한정합니다. API는 [핸드오프](/openai-agents-js/ko/guides/handoffs) 가이드에서, 최소한의 엔드투엔드 예제는 [빠른 시작](/openai-agents-js/ko/guides/quickstart#define-your-handoffs)에서 확인할 수 있습니다.

두 패턴을 결합할 수도 있습니다. 분류 에이전트가 전문 에이전트에 핸드오프하고, 해당 전문 에이전트는 범위가 한정된 하위 작업에 다른 에이전트를 agents as tools 방식으로 활용할 수도 있습니다.

이 패턴은 작업에 정해진 해법이 없고 LLM의 지능을 활용하려는 경우에 적합합니다. 여기서 가장 중요한 전략은 다음과 같습니다.

1. 좋은 프롬프트를 만드는 데 투자합니다. 어떤 도구를 사용할 수 있는지, 어떻게 사용하는지, 어떤 제약 조건 내에서 작동해야 하는지 명확하게 설명합니다.
2. 앱을 모니터링하고 반복적으로 개선합니다. 어디에서 문제가 발생하는지 확인하고 프롬프트를 개선합니다.
3. 에이전트가 스스로 검토하고 개선하도록 합니다. 예를 들어 루프에서 실행하면서 스스로 비평하도록 하거나, 오류 메시지를 제공하여 개선하도록 합니다.
4. 모든 일을 잘할 것으로 기대하는 범용 에이전트 대신, 한 가지 작업에 뛰어난 전문 에이전트를 사용합니다.
5. [에이전트 워크플로를 평가합니다](https://developers.openai.com/api/docs/guides/agent-evals). [트레이싱](/openai-agents-js/ko/guides/tracing) 기록에서 실패를 발견하면 민감한 정보를 제거한 입력과 예상 동작을 포함하는 사례를 평가 세트에 추가합니다. 변경 전후에 동일한 사례를 실행합니다. 최종 답변, 에이전트가 선택한 도구, 전달한 인수, 완료된 각 핸드오프의 대상 에이전트를 비교합니다.

핸드오프가 어디로 전달되었는지 확인하려면 `result.newItems`에서 `handoff_output_item` 유형의 항목을 찾아 각 항목의 `targetAgent`를 살펴보세요. 핸드오프 입력 필터가 이러한 항목을 제거한 경우 트레이스의 핸드오프 스팬을 확인합니다. 핸드오프 호출에는 모델이 요청한 내용만 표시됩니다. 사례 선택에 관한 도움말은 [평가 모범 사례](https://developers.openai.com/api/docs/guides/evaluation-best-practices)를, 실제 모델을 사용해야 하는 시점은 [테스트](/openai-agents-js/ko/guides/testing#choose-the-correct-boundary)를 참고하세요.

이러한 오케스트레이션 방식을 뒷받침하는 SDK의 기본 구성 요소를 알아보려면 [도구](/openai-agents-js/ko/guides/tools), [핸드오프](/openai-agents-js/ko/guides/handoffs), [에이전트 실행](/openai-agents-js/ko/guides/running-agents)부터 살펴보세요.

## 코드 기반 오케스트레이션

LLM 기반 오케스트레이션은 강력하지만, 코드 기반 오케스트레이션은 속도, 비용, 성능 측면에서 작업을 더 결정적이고 예측 가능하게 만듭니다. 일반적인 패턴은 다음과 같습니다.

- [structured outputs](https://developers.openai.com/api/docs/guides/structured-outputs)를 사용하여 코드로 검사할 수 있는 적절한 형식의 데이터를 생성합니다. 예를 들어 에이전트에 작업을 몇 가지 카테고리로 분류하도록 요청한 다음, 해당 카테고리에 따라 다음 에이전트를 선택할 수 있습니다.
- 한 에이전트의 출력을 다음 에이전트의 입력으로 변환하여 여러 에이전트를 연결합니다. 블로그 게시물 작성과 같은 작업을 조사, 개요 작성, 게시물 작성, 비평, 개선이라는 일련의 단계로 나눌 수 있습니다.
- 평가 에이전트가 출력이 특정 기준을 통과했다고 판단할 때까지, 작업을 수행하는 에이전트를 평가 및 피드백을 제공하는 에이전트와 함께 `while` 루프에서 실행합니다.
- `Promise.all`과 같은 JavaScript 기본 구성 요소를 통해 여러 에이전트를 병렬로 실행합니다. 서로 의존하지 않는 여러 작업이 있을 때 속도를 높이는 데 유용합니다.

[`examples/agent-patterns`](https://github.com/openai/openai-agents-js/tree/main/examples/agent-patterns)에 여러 코드 예제가 있습니다.

## 관련 가이드

- [에이전트](/openai-agents-js/ko/guides/agents): 구성 패턴과 에이전트 설정
- [도구](/openai-agents-js/ko/guides/tools#4-agents-as-tools): `agent.asTool()`과 관리자 방식의 오케스트레이션
- [핸드오프](/openai-agents-js/ko/guides/handoffs): 전문 에이전트 간 위임
- [에이전트 실행](/openai-agents-js/ko/guides/running-agents): `Runner`와 실행별 오케스트레이션 제어
- [빠른 시작](/openai-agents-js/ko/guides/quickstart): 최소한의 엔드투엔드 핸드오프 예제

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

오케스트레이션은 앱에서 에이전트가 실행되는 흐름을 뜻합니다. 어떤 에이전트가 어떤 순서로 실행되고, 다음에 무엇을 할지는 어떻게 결정할까요? 에이전트를 오케스트레이션하는 방법은 크게 두 가지입니다.

> [빠른 시작](/openai-agents-js/ko/guides/quickstart) 또는 [에이전트](/openai-agents-js/ko/guides/agents#composition-patterns) 가이드를 읽은 후 이 페이지를 읽으세요. 이 페이지에서는 `Agent` 생성자 자체가 아니라 여러 에이전트에 걸친 워크플로 설계를 다룹니다.

1. LLM에 의사 결정 맡기기: LLM이 계획을 세우고 추론한 결과를 바탕으로 다음 단계를 결정하게 합니다.
2. 코드로 오케스트레이션하기: 코드에서 에이전트의 실행 흐름을 결정합니다.

두 패턴을 함께 사용할 수도 있습니다. 각 패턴에는 아래에서 설명하는 장단점이 있습니다.

## LLM 기반 오케스트레이션

에이전트는 지침, 도구, 핸드오프를 갖춘 LLM입니다. 정해진 해법이 없는 작업이 주어지면 LLM은 작업을 어떻게 해결할지 스스로 계획할 수 있습니다. 도구로 작업을 수행하고 데이터를 얻으며, 핸드오프로 하위 에이전트에 작업을 위임할 수 있습니다. 예를 들어 리서치 에이전트에는 다음과 같은 도구를 제공할 수 있습니다.

- 온라인에서 정보를 찾는 웹 검색
- 자체 데이터와 연결된 소스를 검색하는 파일 검색 및 검색 결과 조회
- 컴퓨터에서 작업을 수행하는 컴퓨터 사용
- 데이터를 분석하는 코드 실행
- 계획 수립, 보고서 작성 등에 능숙한 전문 에이전트로의 핸드오프

### SDK의 핵심 패턴

Agents SDK에서 가장 자주 쓰이는 오케스트레이션 패턴은 두 가지입니다.

| 패턴 | 작동 방식 | 적합한 경우 |
| --- | --- | --- |
| Agents as tools | 관리자 에이전트가 대화의 제어권을 유지하면서 `agent.asTool()`을 통해 전문 에이전트를 호출합니다. | 한 에이전트가 최종 답변을 책임지거나, 여러 전문 에이전트의 결과를 종합하거나, 공통 가드레일을 한곳에서 적용해야 할 때 |
| 핸드오프 | 핸드오프가 이루어지면 해당 전문 에이전트가 다음 핸드오프가 발생하거나 실행이 끝날 때까지 활성 에이전트가 됩니다. | 전문 에이전트가 사용자에게 직접 답하거나, 프롬프트를 각 역할에 집중시키거나, 전문 에이전트마다 다른 지침이나 모델을 사용해야 할 때 |

전문 에이전트가 하위 작업을 도와야 하지만 사용자와의 대화를 넘겨받을 필요는 없다면 **agents as tools**를 사용하세요. 어떤 도구를 호출하고 최종 응답을 어떻게 제시할지는 관리자 에이전트가 계속 책임집니다. API 세부 사항은 [도구](/openai-agents-js/ko/guides/tools#4-agents-as-tools) 가이드를, 두 패턴을 나란히 비교하는 예제는 [에이전트](/openai-agents-js/ko/guides/agents#composition-patterns) 가이드를 참조하세요.

라우팅 자체가 워크플로의 일부이고 선택된 전문 에이전트가 대화의 다음 부분을 맡아야 한다면 **핸드오프**를 사용하세요. 핸드오프는 대화 컨텍스트를 유지하면서 적용되는 지침을 해당 전문 에이전트의 지침으로 좁힙니다. API는 [핸드오프](/openai-agents-js/ko/guides/handoffs) 가이드를, 가장 간단한 엔드투엔드 예제는 [빠른 시작](/openai-agents-js/ko/guides/quickstart#define-your-handoffs)을 참조하세요.

핸드오프는 이전 에이전트에 제어권을 자동으로 돌려주지 않습니다. 같은 실행에서 제어권을 돌려줄 수 있게 하려면 전문 에이전트의 `handoffs`에 이전 에이전트를 추가하세요. [고객 서비스 코드 예제](https://github.com/openai/openai-agents-js/blob/main/examples/customer-service/index.ts)에서는 `faqAgent.handoffs = [triageAgent]`로 설정하고, FAQ 에이전트가 질문에 답할 수 없으면 분류 에이전트에 제어권을 돌려주도록 지시합니다. 핸드오프를 요청할지는 모델이 결정합니다. 전문 에이전트가 먼저 최종 출력을 생성하면 실행이 종료됩니다.

이전 에이전트가 반드시 작업을 이어가야 한다면 [코드로 실행 순서를 제어하세요](#orchestrating-via-code). 전문 에이전트의 작업이 끝나는 즉시, 그 결과를 입력으로 사용해 이전 에이전트의 새 실행을 시작합니다.

두 패턴을 함께 사용할 수도 있습니다. 예를 들어 분류 에이전트가 전문 에이전트에 핸드오프하고, 그 전문 에이전트는 범위가 명확한 하위 작업에 다른 에이전트를 도구로 사용할 수 있습니다.

이 방식은 정해진 해법이 없는 작업에서 LLM의 판단을 활용하려는 경우에 적합합니다. 다음 사항이 특히 중요합니다.

1. 프롬프트를 꼼꼼히 작성하세요. 어떤 도구를 사용할 수 있는지, 어떻게 사용하는지, 어떤 매개변수 범위 내에서 작동해야 하는지 명확히 설명하세요.
2. 앱을 모니터링하고 반복해서 개선하세요. 문제가 발생하는 지점을 찾아 프롬프트를 개선하세요.
3. 에이전트가 스스로 검토하고 개선할 수 있게 하세요. 예를 들어 에이전트를 반복 실행해 자체 결과를 비평하게 하거나, 오류 메시지를 제공해 결과를 개선하게 할 수 있습니다.
4. 모든 작업을 잘하기를 기대하는 범용 에이전트 하나보다, 각자 한 가지 작업에 능숙한 전문 에이전트를 사용하세요.
5. [에이전트 워크플로를 평가하세요](https://developers.openai.com/api/docs/guides/agent-evals). [트레이싱](/openai-agents-js/ko/guides/tracing)으로 수집한 트레이스에서 실패를 발견하면, 민감한 정보를 제거한 입력과 기대 동작을 담은 사례를 평가 세트에 추가하세요. 변경 전후에 동일한 사례를 실행하세요. 최종 답변, 에이전트가 선택한 도구와 전달한 인수, 그리고 완료된 각 핸드오프를 어느 에이전트가 받았는지 비교하세요.

핸드오프가 어느 에이전트로 이어졌는지 확인하려면 `result.newItems`에서 유형이 `handoff_output_item`인 항목을 찾아 각 항목의 `targetAgent`를 확인하세요. 핸드오프 입력 필터가 이러한 항목을 제거하는 경우에는 트레이스에서 핸드오프 스팬을 확인하세요. 핸드오프 호출에는 모델이 요청한 내용만 표시됩니다. 사례를 선택하는 방법은 [평가 모범 사례](https://developers.openai.com/api/docs/guides/evaluation-best-practices)를, 실제 모델을 사용해야 하는 시점은 [테스트](/openai-agents-js/ko/guides/testing#choose-the-correct-boundary)를 참조하세요.

이 오케스트레이션 방식에 쓰이는 SDK 기본 구성 요소를 알아보려면 [도구](/openai-agents-js/ko/guides/tools), [핸드오프](/openai-agents-js/ko/guides/handoffs), [에이전트 실행](/openai-agents-js/ko/guides/running-agents)부터 살펴보세요.

## 코드 기반 오케스트레이션

LLM 기반 오케스트레이션은 유연하고 강력하지만, 코드를 사용하면 작업 흐름을 더 결정적으로 제어할 수 있고 속도, 비용, 성능을 더 쉽게 예측할 수 있습니다. 주요 패턴은 다음과 같습니다.

- [structured outputs](https://developers.openai.com/api/docs/guides/structured-outputs)를 사용해 코드로 검사할 수 있는 적절한 형식의 데이터를 생성합니다. 예를 들어 에이전트에 작업을 몇 가지 카테고리 중 하나로 분류하도록 요청한 뒤, 결과에 따라 다음 에이전트를 선택할 수 있습니다.
- 한 에이전트의 출력을 다음 에이전트의 입력으로 변환해 여러 에이전트를 연결합니다. 예를 들어 블로그 게시물 작성 작업을 자료 조사, 개요 작성, 본문 작성, 검토, 개선의 단계로 나눌 수 있습니다.
- 작업을 수행하는 에이전트와 결과를 평가하고 피드백을 제공하는 에이전트를 `while` 루프에서 실행합니다. 평가 에이전트가 출력이 정해진 기준을 충족한다고 판단할 때까지 반복합니다.
- `Promise.all`과 같은 JavaScript 기본 기능을 사용해 여러 에이전트를 병렬로 실행합니다. 서로 의존하지 않는 작업이 여러 개일 때 처리 속도를 높이는 데 유용합니다.

[`examples/agent-patterns`](https://github.com/openai/openai-agents-js/tree/main/examples/agent-patterns)에서 여러 코드 예제를 확인할 수 있습니다.

## 관련 가이드

- [에이전트](/openai-agents-js/ko/guides/agents): 구성 패턴과 에이전트 설정
- [도구](/openai-agents-js/ko/guides/tools#4-agents-as-tools): `agent.asTool()`과 관리자 방식의 오케스트레이션
- [핸드오프](/openai-agents-js/ko/guides/handoffs): 전문 에이전트 간 작업 위임
- [에이전트 실행](/openai-agents-js/ko/guides/running-agents): `Runner`와 실행별 오케스트레이션 제어
- [빠른 시작](/openai-agents-js/ko/guides/quickstart): 최소한의 엔드투엔드 핸드오프 예제

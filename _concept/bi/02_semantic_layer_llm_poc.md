---
layout      : concept
title       : 시맨틱 레이어에 LLM 붙이기
date        : 2026-12-25 01:00:00 +0900
updated     : 2026-12-25 01:00:00 +0900
tag         : semantic-layer llm text-to-sql metrics governance
toc         : true
comment     : true
latex       : true
status      : complete
public      : true
parent      : [[/bi]]
confidence  : high
relations:
  - { type: extends, target: /concept/bi/01_how_to_build_semantic_layer }
  - { type: references, target: /concept/bi/00_how_to_build_bi_dashboard }
---

* TOC
{:toc}

주문, 환불, 광고비가 든 Gold 테이블에서 11월 숫자를 두 가지 방법으로 계산했다.

| 지표 | 맞는 값 | 틀린 값 | 틀린 쿼리가 한 일 |
|---|---|---|---|
| 광고비 | 8,800만 원 | 39억 4,566만 원 | 주문과 광고비를 날짜, 채널로 바로 조인했다 |
| 결제 매출 | 4억 3,884만 원 | 8억 3,507만 원 | 주문 상품을 조인한 뒤 주문 금액을 더했다 |
| 구매자 수 | 3,084명 | 3,994명 | 일별 구매자 수를 더했다 |

틀린 쿼리 셋 모두 에러 없이 돈다. LLM에 테이블 스키마를 주고 SQL을 쓰게 하면 이런 쿼리가 나와도 숫자만 보고는 알아채기 어렵다.

[시맨틱 레이어를 설계하고 만드는 법](/concept/bi/01_how_to_build_semantic_layer/)에서는 정의를 한곳에 적고 엔진이 SQL을 만들게 하자고 했다. 이 글은 그 순서대로 동작하는 PoC를 만들고 LLM을 붙인 기록이다. Python, DuckDB, SQLGlot, Claude API를 썼다. 데이터는 주문 약 4만 2천 건짜리 가짜 쇼핑몰이다.

## 구조

```text
질문 → LLM → 조회 요청(JSON) → 검사 → SQL 생성 → DuckDB → 숫자
                                 ↑        ↑
                              권한      정의(YAML)
```

LLM은 어떤 지표를, 어느 기간과 기준으로 볼지만 고른다. SQL은 서버가 정의를 읽어 만들고 숫자도 서버가 읽는다. 조회 결과는 LLM에 다시 보내지 않는다. 답변 문장도 서버가 틀에 숫자를 넣어 만든다. 말투는 딱딱해지지만 LLM이 숫자를 옮겨 적다가 틀릴 일이 없다.

정의는 테이블 7개, dimension 5개, metric 13개로 YAML 270줄이다.

## LLM에게 받는 것

"11월 채널별 ROAS 보여줘"에 LLM이 돌려줘야 하는 답은 이런 JSON이다.

```json
{
  "kind": "query",
  "assumptions": [],
  "query": {
    "metrics": ["roas"],
    "dimensions": ["channel"],
    "start": "2026-11-01",
    "end": "2026-11-30",
    "grain": null,
    "filters": [],
    "compare": null
  }
}
```

Structured outputs로 형식을 고정하고, `metrics`와 `dimensions`에는 정의에 있는 이름만 enum으로 넣었다. 없는 지표를 지어낼 수 없다.

`kind`는 셋 중 하나다. 조회할 수 있으면 `query`, 읽는 방법에 따라 숫자가 달라지면 `clarify`, 데이터가 없으면 `unsupported`다. 답하지 않는 길을 형식에 넣어 두지 않으면 LLM은 원가가 없는데도 마진을 물었을 때 가장 비슷한 지표를 고를 수밖에 없다.

프롬프트에는 네 가지를 넣는다.

| 넣는 것 | 막으려는 일 |
|---|---|
| 지표의 설명과 `not_for` | 재무 마감에 주문일 기준 순매출을 쓴다 |
| 용어집 ("매출"은 주문일 기준 순매출) | 되물을 필요가 없는 질문에 되묻는다 |
| 없는 데이터 목록 (원가, 웹 로그) | 비슷한 지표로 대신 답한다 |
| 풀어 쓴 달력 ("지난달: 2026-11-01 ~ 2026-11-30") | 날짜를 잘못 센다 |

### 형식이 맞아도 다시 검사한다

enum은 이름만 막는다. ROAS를 고객 지역으로 나누는 요청은 형식에는 맞지만 계산할 수 없다. 서버가 조합을 검사해 거절한다.

```text
ROAS: 고객 지역으로 나누거나 거를 수 없습니다. 광고비의 한 행은 '하루, 채널 하나의
광고비'이어서 고객 지역 정보가 없습니다. 쓸 수 있는 기준: 채널, 채널 그룹.
```

이 문장을 LLM에 돌려주고 한 번만 다시 고르게 한다. 두 번째도 거절되면 사용자에게 같은 문장을 보여 준다. 에러에 이유와 쓸 수 있는 기준을 적어 두면 LLM과 사람이 같은 안내를 쓸 수 있다.

## 정의를 검사하는 두 단계

첫 단계는 YAML만 읽는다. 정의를 일부러 틀리게 고치면 이렇게 나온다.

```text
roas: 없는 metric spend을 쓴다
ad_spend: ad_spend에서 날짜 기준 orders.order_date에 N:1로 갈 수 없다
roas: channel_group에 pay라는 값이 없다
```

둘째 줄이 앞 글의 "집계할 값은 N쪽에서 1쪽으로만 조인한다"는 규칙이다. 지표마다 쓸 수 있는 dimension도 이 규칙으로 계산한다. O와 X로 그렸던 표를 사람이 관리하지 않아도 된다.

둘째 단계는 실제 테이블을 읽는다. primary key가 정말 겹치지 않는지, foreign key가 가리키는 행이 있는지, 적어 둔 값 목록에 없는 값이 들어왔는지 본다. YAML에 N:1이라고 적었다고 데이터가 N:1이 되지는 않는다. 이 PoC에서는 89가지를 확인한다.

## SQL을 만드는 방법

테이블과 날짜 기준이 같은 지표끼리 묶어 먼저 집계하고, 그 결과를 합친다. 채널별 ROAS라면 주문, 환불, 광고비를 따로 집계한다.

```sql
WITH orders AS (...), refunds AS (...), ad_spend AS (...),
combined AS (
  SELECT channel, gross_revenue, NULL AS refund_amount, NULL AS spend FROM orders
  UNION ALL
  SELECT channel, NULL, refund_amount, NULL FROM refunds
  UNION ALL
  SELECT channel, NULL, NULL, spend FROM ad_spend
)
SELECT
  channel,
  (COALESCE(MAX(gross_revenue), 0) - COALESCE(MAX(refund_amount), 0))
    / NULLIF(COALESCE(MAX(spend), 0), 0) AS roas
FROM combined
GROUP BY channel;
```

앞 글에서는 집계한 결과를 `FULL OUTER JOIN`으로 맞췄다. 테이블이 셋 이상이면 조인 조건이 길어지고, 채널이 `NULL`인 행끼리는 이어지지 않는다. `UNION ALL`로 쌓고 `GROUP BY`로 접으면 테이블이 몇 개든 모양이 같다. `MAX`는 채널마다 하나뿐인 값을 꺼내는 역할이다.

SQL은 문자열을 이어 붙이지 않고 SQLGlot의 구문 트리로 만든다. 필터 값이 SQL로 해석될 일이 없고, 같은 트리에서 BigQuery용 SQL도 나온다. 방언 차이는 직접 확인해야 한다. BigQuery의 `WEEK`는 일요일에 시작하므로 `WEEK(MONDAY)`로 써야 하는데, DuckDB는 이 문법을 받지 않는다.

## 이번 달과 지난달 비교하기

12월 24일까지 데이터가 있을 때 "이번 달 매출 지난달보다 어때?"에 답하는 방법은 둘이다.

| 비교 | 12월 | 11월 | 차이 |
|---|---|---|---|
| 12월 24일치와 11월 전체 | 2억 9,563만 | 4억 1,174만 | -28.2% |
| 12월 24일치와 11월 24일치 | 2억 9,563만 | 3억 3,710만 | -12.3% |

첫 줄은 아직 오지 않은 7일을 매출 감소로 센다. 서버가 데이터가 있는 날까지 기간을 자르고, 비교 기간도 같은 날짜까지만 읽게 했다. LLM은 `previous_period`를 고르기만 한다. 이 규칙을 프롬프트에 적으면 질문할 때마다 지켜지는지 확인해야 하지만, 코드에 두면 테스트 한 번으로 끝난다.

![12월 순매출을 11월 같은 기간과 비교한 답변 화면. 금액 아래에 기간, 정의, 계산식, 담당 팀이 표시된다](/resource/semantic-layer-poc/answer.png)

숫자 아래에는 기간, 정의, 계산식, 담당 팀을 항상 붙인다. `not_for`에 적은 지표는 버튼으로 나온다. 재무 마감에 쓸 숫자를 찾던 사람은 버튼을 눌러 환불일 기준으로 바꾼다. LLM이 고른 지표가 틀렸을 때 사용자가 알아채고 고칠 수 있는 자리이기도 하다.

## 만들다가 틀린 ROAS

채널별 ROAS를 처음 뽑았을 때 search 3.87, social 2.72, display 0.00이 나왔다. 전체 ROAS는 4.68이었다. 전체가 가장 높은 채널보다 높을 수는 없다.

원인은 정의였다. 전체를 계산할 때 이메일과 직접 유입 매출 1억 3,057만 원이 분자에 들어갔다. 이 채널들은 광고비가 없어서 채널별로 볼 때는 ROAS가 빈 값이 되어 눈에 띄지 않았다. 정의에 조건을 넣었다.

```yaml
- name: roas
  type: ratio
  numerator: net_revenue_by_order_date
  denominator: ad_spend
  where:
    - { dimension: channel_group, values: [paid] }
```

바뀐 정의로 지난달 숫자를 다시 계산하면 이렇다. PR에 붙이려고 만든 명령의 출력이다.

```text
| 지표 | 상태 | 이전 | 이후 | 차이 |
|---|---|---|---|---|
| roas | 숫자 바뀜 | 4.68 | 3.20 | -31.7% |
```

SQL도 조인도 맞았고 검사도 모두 통과한 상태였다. 엔진은 적힌 대로 계산하므로 정의가 틀리면 어디서 물어도 똑같이 틀린다. 비율 지표는 전체 값이 나눈 값들의 최솟값과 최댓값 사이에 있는지 확인하면 이런 실수를 잡을 수 있다.

## 권한

역할마다 볼 수 있는 지표와 행을 정한다. 서울 지역 매니저의 11월 주문 수는 1,456건, 분석가는 4,034건이다. 행 조건은 LLM이 만든 요청이 아니라 서버가 SQL을 만들 때 붙인다. LLM을 속여 부산 데이터를 요청하게 해도 결과는 0건이다.

서울 매니저가 광고비를 물으면 거절한다. 광고비에는 고객 지역이 없어서 서울만 거를 방법이 없다. 거르지 못한다고 전체 광고비를 보여 주면 권한이 샌다.

볼 수 없는 지표는 프롬프트에도 넣지 않는다. 이름만 보여도 그런 지표가 있다는 사실이 드러난다. 직접 이름을 대고 요청하면 없는 지표와 같은 문장으로 답한다.

## 어디까지 확인했나

앞 글에서 모은 것 같은 질문 24개로 평가셋을 만들었다. 19개는 답이 숫자이고, 5개는 되묻거나 답할 수 없다고 해야 하는 질문이다.

| 확인한 것 | 결과 |
|---|---|
| 엔진이 만든 SQL과 손으로 쓴 SQL의 값 비교 | 19개 모두 일치 |
| 앞 글의 작은 데이터로 계산한 숫자 (13만 원, ROAS 1.24, 구매자 3명) | 일치 |
| 정의 오류, 권한, 재시도, API 오류 처리 테스트 | 통과 |
| 실제 LLM이 질문을 맞는 요청으로 바꾸는 비율 | **아직 재지 않았다** |

LLM을 부르는 코드는 정해진 답을 돌려주는 가짜 API 서버로 테스트했다. 요청 형식, 거절된 뒤 다시 묻는 과정, 답이 중간에 끊겼을 때의 처리는 확인했지만 모델이 얼마나 잘 고르는지는 알 수 없다. 이 구조가 막아 주는 것은 조인과 집계 오류이고, 지표를 잘못 고르는 오류는 남는다.

그 비율을 재는 채점기는 만들어 두었다. 조회 결과의 값으로 채점하고, 같은 질문을 여러 번 돌려 흔들리는 문항을 따로 센다. 스키마만 주고 SQL을 쓰게 한 경우도 같은 질문으로 채점한다. 둘을 비교해야 시맨틱 레이어를 둔 효과를 말할 수 있다.

## 운영에 쓰려면

- **정확도를 잰다.** 자기 회사 질문으로 평가셋을 만들고, 정의나 모델을 바꿀 때마다 돌린다.
- **로그인을 붙인다.** PoC는 토큰과 사용자를 환경 변수로 받는다. 회사 SSO와 역할을 연결해야 한다.
- **웨어하우스를 바꾼다.** BigQuery용 SQL은 문법만 확인했고 실행해 보지 않았다. 실제로 연결할 때는 dry run으로 스캔량을 확인하고 한도를 건다.
- **기록을 읽는다.** 누가 무엇을 물었고 어떤 정의로 답했는지 남긴다. 답하지 못한 질문을 모아 보면 다음에 만들 지표가 나온다.

LLM 없이도 앞부분은 쓸모가 있다. 화면에서 지표와 기준을 직접 골라 조회하는 기능은 같은 엔진을 쓴다. 정의와 엔진을 먼저 열어 숫자를 맞춰 보고, 믿을 수 있게 된 다음에 LLM을 붙이는 편이 틀린 곳을 찾기 쉽다.

## 참고

- Claude Docs, [Structured outputs](https://platform.claude.com/docs/en/build-with-claude/structured-outputs)
- [SQLGlot](https://github.com/tobymao/sqlglot)
- DuckDB, [Securing DuckDB](https://duckdb.org/docs/stable/operations_manual/securing_duckdb/overview)
- BigQuery, [DATE_TRUNC](https://cloud.google.com/bigquery/docs/reference/standard-sql/date_functions#date_trunc)

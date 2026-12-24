---
layout      : concept
title       : 좋은 BI 대시보드를 만드는 법
date        : 2026-07-09 00:00:00 +0900
updated     : 2026-12-25 00:00:00 +0900
tag         : bi dashboard data-visualization analytics governance
toc         : true
comment     : true
latex       : true
status      : complete
public      : true
parent      : [[/bi]]
confidence  : high
relations:
  - { type: references, target: /concept/data-architect/02_how_to_architect_medallion_well }
  - { type: references, target: /concept/data-architect/03_medallion_advanced_patterns }
---

* TOC
{:toc}

대시보드를 만들어 달라는 요청은 보통 컬럼 목록으로 온다. "채널별 매출, 광고비, ROAS, 신규 가입자, 전환율이요." 그대로 만들면 요청한 숫자가 다 있는데도 몇 주 뒤에는 아무도 열지 않는 화면이 되기 쉽다. 그 숫자로 무엇을 정하려는지 묻지 않았기 때문이다.

이 글은 채널 예산 대시보드 하나를 예로, 질문을 정하는 것부터 안 쓰는 화면을 지우는 것까지 순서대로 다룬다. 예시의 숫자는 설명을 위해 만든 것이다.

## 만들지 않아도 되는지 먼저 본다

한 번 보고 끝날 질문이면 쿼리로 답하면 된다. 대시보드는 만든 뒤에도 비용이 든다. 스키마가 바뀌면 고쳐야 하고, 숫자가 이상하다는 문의에 답해야 하고, 매일 새로 집계해야 한다.

같은 질문이 정기적으로 반복되고, 그 답에 따라 하는 일이 달라질 때만 만든다. 처음 들어온 요청이면 쿼리 결과를 스프레드시트로 두어 번 전달해 보는 방법도 있다. 다음 주에도 다시 찾으면 그때 만든다.

## 결정을 한 문장으로 적는다

화면을 그리기 전에 이 문장을 채운다.

> **누가** **언제** 이 화면을 보고 **무엇을** 정한다.

"마케팅 대시보드"로는 채울 수 없다. "퍼포먼스 마케터가 매주 월요일 오전에 채널별 예산을 늘릴지 줄일지 정한다"면 충분하다. 이 문장이 있으면 나머지가 대부분 정해진다. 주 단위로 보니 실시간일 필요가 없고, 월요일 오전 전에 일요일까지의 데이터가 들어와 있어야 하고, 채널보다 잘게 나눈 숫자는 첫 화면에 없어도 된다.

그다음 지표마다 묻는다. 이 숫자가 어떤 값이 되면 누가 무엇을 다르게 하는가?

| 요청받은 지표 | 값에 따라 달라지는 행동 | 판단 |
|---|---|---|
| ROAS | 목표보다 낮은 채널의 예산을 줄인다 | 넣는다 |
| 광고비 소진율 | 월말 전에 소진될 채널의 한도를 조정한다 | 넣는다 |
| 신규 고객 비중 | ROAS가 높아도 기존 고객만 사고 있으면 늘리지 않는다 | 넣는다 |
| 누적 가입자 수 | 없다 | 뺀다 |
| 페이지뷰 | 이 회의에서는 없다 | 뺀다 |

세 번째 줄 같은 지표가 하나는 있어야 한다. ROAS만 보고 예산을 옮기면 어차피 살 사람에게 광고하는 채널이 가장 좋아 보인다. 주 지표를 올리다가 망가지기 쉬운 것을 옆에 둔다.

## 지표 정의를 먼저 합의한다

ROAS는 매출을 광고비로 나눈 값이다. 이렇게만 정하면 회의에서 숫자가 맞지 않는다. 정해야 할 것을 적어 보면 이 정도다.

```yaml
name: roas
question: 광고비 1원으로 매출을 몇 원 만들었나
numerator: 광고 클릭 후 7일 안에 결제된 금액 (부가세 제외)
denominator: 매체에서 집행된 광고비 (부가세 제외)
excludes: [취소, 환불, 내부 테스트 주문]
attribution: 마지막 클릭
date_basis: 클릭 날짜
refund_handling: 환불이 확정되면 원래 클릭 날짜의 매출에서 뺀다
grain: [날짜, 채널]
fresh_by: 매일 08:00 KST, 전날까지
owner: 퍼포먼스 마케팅팀
```

이 중 `date_basis`가 문제를 가장 많이 만든다. 결제 날짜로 하면 어제 숫자가 바로 확정되지만, 광고비를 쓴 날과 매출이 잡히는 날이 다르다. 클릭 날짜로 하면 둘이 맞는 대신 최근 7일의 ROAS는 아직 덜 채워진 값이다. 어느 쪽이든 되지만 화면에 표시해야 한다. 표시하지 않으면 매주 월요일마다 지난주 ROAS가 떨어진 것처럼 보이고, 잘 되던 채널의 예산을 줄이게 된다.

담당자를 데이터팀으로 적지 않는 것도 중요하다. 환불을 어느 날짜에서 뺄지는 그 숫자로 일하는 쪽이 정해야 한다.

### 비율은 분자와 분모를 저장한다

일별 ROAS를 테이블에 넣어 두고 BI 도구에서 주 평균을 내면 틀린 값이 나온다.

| 날짜 | 광고비 | 매출 | ROAS |
|---|---|---|---|
| 월 | 100만 | 500만 | 5.0 |
| 화 | 1,000만 | 1,000만 | 1.0 |
| 평균을 내면 | | | **3.0** |
| 합쳐서 나누면 | 1,100만 | 1,500만 | **1.36** |

목표가 2.0이라면 예산을 늘릴지 줄일지가 반대로 나온다. 테이블에는 분자와 분모만 두고, 나누는 건 묶은 다음에 한다.

```sql
CREATE OR REPLACE TABLE mart.channel_daily
PARTITION BY click_date
CLUSTER BY channel AS
WITH spend AS (
  SELECT spend_date AS click_date, channel, SUM(spend_krw) AS spend_krw
  FROM silver.ad_spend
  GROUP BY 1, 2
),
revenue AS (
  SELECT
    click_date,
    channel,
    SUM(net_amount_krw) AS revenue_krw,
    COUNT(DISTINCT user_id) AS buyers,
    COUNT(DISTINCT IF(is_first_order, user_id, NULL)) AS new_buyers
  FROM silver.attributed_orders
  WHERE NOT is_test
  GROUP BY 1, 2
)
SELECT
  click_date,
  channel,
  COALESCE(spend_krw, 0) AS spend_krw,
  COALESCE(revenue_krw, 0) AS revenue_krw,
  COALESCE(buyers, 0) AS buyers,
  COALESCE(new_buyers, 0) AS new_buyers,
  click_date > DATE_SUB(CURRENT_DATE('Asia/Seoul'), INTERVAL 8 DAY) AS is_provisional
FROM spend
FULL OUTER JOIN revenue USING (click_date, channel);
```

`FULL OUTER JOIN`을 쓴 이유가 있다. 광고비를 썼는데 매출이 없는 채널은 `revenue`에 행이 없다. `INNER JOIN`이면 가장 성과가 나쁜 채널이 화면에서 사라진다.

`buyers`는 날짜를 넘어 더할 수 없다. 월요일과 화요일에 모두 산 사람이 두 번 세어진다. 주간 구매자 수가 필요하면 주 단위로 따로 집계하거나 근사 집계용 스케치를 저장한다. 이런 컬럼은 이름이나 설명에 더할 수 없다고 적어 둔다.

대시보드는 이 테이블만 읽게 한다. 차트마다 SQL을 따로 쓰면 어느 한 곳에서 `is_test` 조건이 빠지고, 같은 이름의 매출이 두 가지가 된다. Gold를 어떤 단위로 나눌지는 [메달리언 레이어 글](/concept/data-architect/02_how_to_architect_medallion_well/)에 적었다.

## 위에서 아래로 읽게 배치한다

읽는 순서는 상태, 원인, 상세다. 채널 예산 대시보드라면 이렇게 놓는다.

| 위치 | 내용 |
|---|---|
| 맨 윗줄 | 12/13(일)까지, 08:02 갱신, 최근 7일은 잠정치 |
| 큰 숫자 | ROAS 2.4 (목표 2.0) / 소진율 61% (월 경과 42%) / 신규 고객 비중 38% (4주 평균 44%) |
| 가운데 | 채널별 ROAS, 광고비가 큰 순서로 목표선과 함께 |
| 가운데 | 채널별 8주 추세, 잠정 구간은 점선 |
| 아래 | 캠페인별 상세 표, 채널을 누르면 걸러진다 |

첫 줄에 기준 시각이 있다. 이게 없으면 파이프라인이 이틀째 멈춰 있어도 화면은 멀쩡해 보인다. `CURRENT_DATE`가 아니라 테이블에 실제로 들어온 마지막 날짜를 보여 줘야 한다.

큰 숫자마다 비교할 값이 붙어 있다. 소진율 61%는 많은지 적은지 알 수 없지만, 한 달의 42%가 지난 시점이라면 빠르다는 것을 알 수 있다. 비교 대상은 목표, 지난 기간, 평균 중에서 그 결정에 쓰는 것 하나면 된다. 셋을 다 붙이면 다시 읽기 어려워진다.

채널을 이름순이 아니라 광고비 순으로 놓은 것은 큰 채널의 작은 변화가 작은 채널의 큰 변화보다 돈이 크기 때문이다.

차트는 평범한 것이 낫다. 추세는 선, 비교는 막대, 정확한 값이 필요하면 표를 쓴다. 막대그래프의 축은 0에서 시작한다. 색은 목표에 못 미친 채널에만 쓴다. 채널마다 색을 다르게 칠하면 문제가 있는 채널을 색으로 알릴 방법이 없어진다. 빨강과 초록만으로 구분하지 말고 기호나 글자를 함께 둔다.

임원과 분석가가 같은 화면을 봐야 한다면 한 화면에 두 요구를 섞지 말고 깊이로 나눈다. 임원은 맨 윗줄에서 멈추고, 분석가는 아래 표까지 내려간다. 같은 테이블을 읽으므로 두 사람의 숫자가 어긋나지 않는다.

## 믿을 수 있게 운영한다

눈에 띄게 틀린 숫자가 한 번 나오면 그다음부터는 맞는 숫자도 의심받는다. 그래서 틀린 숫자를 보여 주느니 오래된 숫자를 보여 주는 편이 낫다. 검증을 통과한 데이터만 대시보드가 읽는 테이블로 넘기고, 실패하면 어제 데이터를 그대로 둔 채 갱신이 늦어지고 있다고 표시한다. 이 방식은 [메달리언 실전 패턴](/concept/data-architect/03_medallion_advanced_patterns/)에서 다룬다.

검증은 거창하지 않아도 된다. 채널 예산이라면 세 가지만 있어도 대부분 걸린다.

- 어제 날짜의 행이 모든 채널에 있는가
- 매체 관리 화면의 광고비 합계와 1% 안에서 맞는가
- `spend_krw`가 음수이거나 지난 4주 평균의 다섯 배를 넘지 않는가

속도도 신뢰의 일부다. 필터를 바꿀 때마다 20초씩 기다리면 사람들은 화면을 캡처해 두고 쓴다. 원본에 직접 쿼리하지 않고 위처럼 미리 집계한 테이블을 읽으면 대개 해결된다. 채널 10개의 1년 치는 3,650행이다.

바로 대응해야 하는 일은 대시보드에 두지 않는다. 광고비가 갑자기 세 배로 나가는 상황을 월요일 회의에서 발견하면 늦다. 이런 건 알림으로 보낸다.

실시간으로 바꿔 달라는 요청에는 결정을 얼마나 자주 하는지 되묻는다. 예산을 일주일에 한 번 바꾼다면 5분마다 갱신해도 결정은 달라지지 않는다. 오전에만 조금 쌓인 오늘 숫자를 보고 잘못 판단할 위험만 는다.

## 안 쓰면 지운다

배포하고 4주 뒤에 조회 기록을 본다. BI 도구의 사용 기록이 없으면 웨어하우스의 쿼리 로그로도 알 수 있다.

```sql
SELECT
  ref.table_id,
  COUNT(DISTINCT user_email) AS viewers,
  COUNT(DISTINCT DATE(creation_time, 'Asia/Seoul')) AS active_days,
  MAX(creation_time) AS last_used
FROM `region-asia-northeast3`.INFORMATION_SCHEMA.JOBS_BY_PROJECT,
  UNNEST(referenced_tables) AS ref
WHERE creation_time >= TIMESTAMP_SUB(CURRENT_TIMESTAMP(), INTERVAL 28 DAY)
  AND ref.dataset_id = 'mart'
  AND job_type = 'QUERY'
GROUP BY ref.table_id
ORDER BY viewers;
```

BI 도구가 서비스 계정 하나로 접속하면 `viewers`가 1로 나온다. 이때는 도구 쪽 기록을 봐야 한다. 캐시에서 응답한 조회가 빠지는지도 확인한다.

월요일마다 쓰기로 한 화면인데 `active_days`가 4보다 작으면 직접 물어본다. 결정하는 방식이 바뀌었을 수도 있고, 필요한 숫자가 빠져서 다른 파일을 쓰고 있을 수도 있다. 화면을 고쳐 달라는 요청이 왔을 때도 마찬가지로 처음의 한 문장부터 다시 확인한다. 결정이 달라졌다면 차트를 옮기는 것으로는 해결되지 않는다.

쓰는 사람이 없으면 바로 지우지 말고 2주 정도 접근을 막아 본다. 아무도 찾지 않으면 화면과 함께 그 화면만 쓰던 테이블과 배치도 지운다.

## 배포 전에 확인할 것

- 누가 언제 무엇을 정하는 화면인지 한 문장으로 말할 수 있다
- 모든 지표에 정의와 담당자가 있고, 그 정의가 한 곳에만 있다
- 비율은 분자와 분모를 합친 다음 나눈다
- 데이터 기준 시각과 잠정 구간이 화면에 보인다
- 파이프라인이 실패했을 때 화면에 무엇이 나오는지 실제로 확인했다
- 볼 수 없어야 하는 사람의 계정으로 열어 봤다
- 4주 뒤에 사용 기록을 볼 사람이 정해져 있다

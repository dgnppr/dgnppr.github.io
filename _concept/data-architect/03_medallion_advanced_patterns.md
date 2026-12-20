---
layout  : concept
title   : 메달리언 실전 패턴과 안티패턴 SQL로 고도화하기
date    : 2026-06-25 00:00:00 +0900
updated : 2026-12-20 00:00:00 +0900
tag     : data-architect data-architecture design-pattern medallion
toc     : true
comment : true
public  : true
featured    : 1
parent  : [[/data-architect]]
latex   : true
status  : complete
show-diagram: true
relations:
  - { type: extends, target: /concept/data-architect/02_how_to_architect_medallion_well }
  - { type: extends, target: /concept/data-architect/01_how_to_architect_medallion_well }
confidence     : medium
---
* TOC
{:toc}

> [메달리언 레이어 무엇을 어디에 둘 것인가](/concept/data-architect/02_how_to_architect_medallion_well/)에서는 변환을 어느 레이어에 둘지 정리했다. 이번에는 거기서 표로만 소개한 패턴과 안티패턴을 SQL 예제와 함께 살펴본다.

규칙을 알아도 구현은 따로 익혀야 한다. "변하는 차원은 Silver"라는 룰을 알아도, `valid_from`/`valid_to` 행을 어떤 `MERGE`로 마감하는지 모르면 매번 새로 만들게 된다. 자주 쓰는 형태를 이름 붙여 정리해 두면 이런 수고를 줄일 수 있다.

패턴은 언제 어떻게 쓰는지를, 안티패턴은 어떤 증상으로 알아볼 수 있는지를 중심으로 설명한다. 예시는 여러 소스에서 주문이 들어오는 커머스 서비스 마켓온(marketeon)과 카드 결제다.

---

## 실전 패턴: 반복해서 꺼내 쓰는 다섯 형태

다섯 가지 패턴이 해결하는 문제는 다음과 같다.

| 패턴 | 무엇을 해결 | 핵심 처방 |
|------|-------------|-----------|
| Write-Audit-Publish | 검증 전 Gold가 노출됨 | staging 검증 후에만 스왑 |
| SCD Type 2 | 변하는 차원이 덮여 과거가 소실 | `valid_from`/`valid_to` 이력 행 |
| Late-Arriving Data | 늦은 이벤트가 누락되거나 전체 재처리 | `event_at` 기준 파티션만 MERGE |
| Identity Resolution | 다소스 고객이 N명으로 중복 | `canonical_id` 매핑 통합 |
| Gold 2-Tier | 지표 정의가 마트마다 표류 | metric(원자) + mart(조립) |

다섯 패턴은 모두 레이어 규칙을 구현한 것이다. WAP는 "계약을 어긴 데이터는 다음 층으로 넘기지 않는다"를 Gold 진입에 적용한 것이고, SCD2와 Identity Resolution은 "무엇인가를 기술하는 데이터와 엔티티 통합 조인은 Silver에 둔다"를 구현한 것이다.

### Write-Audit-Publish: Gold 오염을 막는 원자적 교체

집계 결과를 Gold에 바로 덮어쓰면, 검증이 실패하는 순간 이미 오염된 숫자가 대시보드에 노출된 뒤다. Write-Audit-Publish(WAP)는 이 순서를 바꾼다. 먼저 staging에 **Write**하고, 그 위에서 **Audit**(검증)하고, 통과한 경우에만 **Publish**(원자적 교체)한다. 마켓온 일별 GMV 마트를 예로 든다.

나쁜 쪽은 검증과 게시가 한 문장에 묶여 있다. `CREATE OR REPLACE`가 실행되는 순간 결과가 곧 운영 테이블이므로, 검증할 틈이 없다.

```sql
-- ✗ 검증 없이 곧장 게시 → 음수 합계가 그대로 대시보드에 노출
CREATE OR REPLACE TABLE `proj.gold.daily_gmv` AS
SELECT
  DATE(completed_at, 'Asia/Seoul') AS dt,
  SUM(amount)                      AS gmv
FROM `proj.silver.orders`
WHERE is_completed = TRUE
GROUP BY dt;
```

좋은 쪽은 세 단계를 분리한다. staging 테이블에 먼저 쌓고, `ASSERT`로 계약을 검증하고, 통과한 뒤에만 운영 테이블로 교체한다. 검증이 실패하면 `ASSERT`가 스크립트를 멈추므로 Publish 단계에 도달하지 못하고, Gold는 직전 정상 상태를 유지한다.

```sql
-- ✓ (1) Write: staging에 먼저 적재
CREATE OR REPLACE TABLE `proj.gold._staging_daily_gmv` AS
SELECT
  DATE(completed_at, 'Asia/Seoul') AS dt,
  SUM(amount)                      AS gmv
FROM `proj.silver.orders`
WHERE is_completed = TRUE
GROUP BY dt;

-- ✓ (2) Audit: 계약 위반이 하나라도 있으면 여기서 중단
ASSERT (
  SELECT COUNT(*) FROM `proj.gold._staging_daily_gmv`
  WHERE gmv < 0 OR dt IS NULL
) = 0 AS 'WAP audit 실패 — 음수 GMV 또는 NULL 날짜, publish 중단';

-- ✓ (3) Publish: 검증 통과 후에만 운영 테이블로 교체
CREATE OR REPLACE TABLE `proj.gold.daily_gmv` AS
SELECT * FROM `proj.gold._staging_daily_gmv`;
```

계약을 위반하면 즉시 중단하는 fail-fast 정책을 Gold 진입 경계에 적용한 것이다. 중단 지점이 운영 테이블 교체 직전이라는 점이 일반적인 데이터 검증과 다르다.

### SCD Type 2: 천천히 변하는 차원의 이력 관리

고객 등급이나 상품 카테고리처럼 시간에 따라 변하는 속성을 Type 1로 덮어쓰면 과거 사실이 소실된다. 마켓온 고객이 6월에 VIP가 됐다고 해서, 5월 매출까지 VIP 등급으로 귀속되면 정산이 틀어진다. "구매 시점의 등급"으로 집계하려면 등급 변경을 덮지 말고 이력 행으로 쌓아야 한다. 이것이 SCD(Slowly Changing Dimension) Type 2다.

나쁜 쪽은 `UPDATE`로 현재 등급을 덮는다. 변경 전 등급이 어느 기간 유효했는지는 어디에도 남지 않는다.

```sql
-- ✗ 과거 등급이 영구 소실 → 5월 매출이 6월 등급으로 잘못 귀속
UPDATE `proj.silver.dim_customer`
SET grade = 'VIP'
WHERE customer_id = 'C-1024';
```

좋은 쪽은 기존 current 행의 `valid_to`를 찍어 마감하고(`is_current = FALSE`), 새 등급 행을 따로 삽입한다. 이 둘을 한 번의 `MERGE`로 처리하려면 걸리는 점이 하나 있다. `MERGE`에서 source 한 행은 MATCHED와 NOT MATCHED 중 한쪽으로만 분류된다. 등급이 바뀐 고객의 source 행은 기존 current 행과 매칭되므로 마감은 되지만, 같은 행으로 새 이력을 INSERT할 수는 없다.

그래서 source를 두 번 넣는다. 첫 번째 사본은 실제 `customer_id`를 머지 키로 써서 기존 행을 마감하고, 신규 고객이면 그대로 삽입된다. 두 번째 사본은 등급이 바뀐 고객만 골라 머지 키를 `NULL`로 둔다. `NULL`은 어떤 target 행과도 같지 않으므로 이 사본은 항상 NOT MATCHED가 되어 새 이력 행으로 들어간다. 등급이 그대로인 고객은 첫 번째 사본이 매칭되지만 `WHEN MATCHED`의 조건에 걸리지 않으므로 아무 일도 일어나지 않는다.

```sql
-- ✓ 기존 current 행 마감 + 신규 이력 행 삽입
MERGE `proj.silver.dim_customer` T
USING (
  -- (a) 전체 변경분: 기존 current 행을 마감하거나, 신규 고객이면 삽입
  SELECT customer_id AS merge_key, customer_id, grade, effective_at
  FROM `proj.silver._staged_customer_grade`

  UNION ALL

  -- (b) 등급이 바뀐 고객만 한 번 더: merge_key가 NULL이라 매칭되지 않고 INSERT로 간다
  SELECT NULL AS merge_key, s.customer_id, s.grade, s.effective_at
  FROM `proj.silver._staged_customer_grade` s
  JOIN `proj.silver.dim_customer` d
    ON  d.customer_id = s.customer_id
    AND d.is_current = TRUE
    AND d.grade != s.grade
) S
ON  T.customer_id = S.merge_key
AND T.is_current = TRUE
WHEN MATCHED AND T.grade != S.grade THEN     -- 등급이 바뀐 current 행만 마감
  UPDATE SET
    valid_to   = S.effective_at,
    is_current = FALSE
WHEN NOT MATCHED BY TARGET THEN              -- 신규 고객(a) + 바뀐 등급의 새 이력(b)
  INSERT (customer_id, grade, valid_from, valid_to, is_current)
  VALUES (S.customer_id, S.grade, S.effective_at, TIMESTAMP('9999-12-31'), TRUE);
```

staged 테이블은 고객당 한 행이어야 한다. 한 배치에 같은 고객의 변경이 두 번 들어 있으면 target의 current 행 하나에 source 행 둘이 매칭되고, BigQuery는 이 경우 `MERGE` 전체를 오류로 중단한다. 하루에 여러 번 바뀔 수 있는 속성이라면 staging 단계에서 고객별 최신 변경만 남기거나, 변경을 시간순으로 나눠 여러 번 적용한다.

팩트를 조인할 때는 거래 시각이 유효기간 안에 있는지를 조인 조건에 넣는다. 그러면 각 주문에 구매 당시의 등급이 붙는다.

```sql
-- ✓ 거래 시점에 유효했던 등급으로 귀속
SELECT
  f.order_id,
  d.grade,                                   -- 구매 당시 등급
  f.amount
FROM `proj.silver.orders` f
JOIN `proj.silver.dim_customer` d
  ON  f.canonical_customer_id = d.customer_id
  AND f.completed_at >= d.valid_from
  AND f.completed_at <  d.valid_to;          -- 거래 시각이 유효기간 안
```

이력 행은 "이 고객이 그때 어떤 등급이었는가"라는 사실이므로 Silver에 둔다. 집계는 그 위에서 Gold가 센다.

### Late-Arriving Data: 파티션 재처리 없이 늦은 이벤트 흡수

`event_at`은 이틀 전인데 `_ingested_at`은 오늘인 이벤트가 있다. POS 오프라인 단말이 네트워크 복구 후 밀린 거래를 한꺼번에 올리는 경우다. 이미 닫힌 과거 파티션을 매번 통째로 다시 만들면 비용이 크고, 그렇다고 그날 발생분만 처리하면 늦게 온 거래가 영구히 빠진다. 이때는 오늘 도착한 이벤트를 읽어서, 각 이벤트를 발생일 파티션에 `MERGE`로 넣는다. 아래 예제의 `silver.orders`는 `completed_at`의 날짜로 파티셔닝돼 있고, `@run_date`는 실행 기준일(KST) 파라미터다.

나쁜 쪽은 발생일이 실행일인 이벤트만 읽는다. 그제 거래는 그제 실행 때는 아직 도착하지 않았고, 오늘 실행에서는 발생일 조건에 걸러진다. 결국 어느 실행에서도 읽히지 않는다.

```sql
-- ✗ 발생일 = 실행일인 이벤트만 읽음 → 이틀 늦게 올라온 그제 거래는 영영 적재되지 않음
INSERT INTO `proj.silver.orders` (order_id, amount, completed_at)
SELECT order_id, amount, event_at
FROM `proj.bronze.pos_purchases`
WHERE DATE(event_at, 'Asia/Seoul') = @run_date;
```

좋은 쪽은 읽는 범위를 `_ingested_at`(실행일에 도착한 것)으로 잡고, 받아들이는 범위를 `event_at`에 grace window를 더해 잡는다. 같은 배치에 같은 거래가 두 번 들어올 수 있으므로 source에서 먼저 중복을 제거한다. `MERGE`의 `WHEN NOT MATCHED`는 source 안의 중복까지 걸러 주지 않기 때문이다.

```sql
-- ✓ 실행일 도착분을 발생일 파티션으로 MERGE (멱등, target은 grace window 파티션만 스캔)
MERGE `proj.silver.orders` T
USING (
  SELECT order_id, amount, event_at
  FROM `proj.bronze.pos_purchases`
  WHERE DATE(_ingested_at, 'Asia/Seoul') = @run_date
    -- grace window: 발생일이 실행일 기준 3일 안인 것만 흡수 (수치는 예시, 도메인 의존)
    AND event_at >= TIMESTAMP(DATE_SUB(@run_date, INTERVAL 3 DAY), 'Asia/Seoul')
  QUALIFY ROW_NUMBER() OVER (PARTITION BY order_id ORDER BY _ingested_at DESC) = 1
) S
ON  T.order_id = S.order_id                  -- 키 일치 = 이미 들어온 거래
AND T.completed_at >= TIMESTAMP(DATE_SUB(@run_date, INTERVAL 3 DAY), 'Asia/Seoul')
WHEN NOT MATCHED THEN
  INSERT (order_id, amount, completed_at)
  VALUES (S.order_id, S.amount, S.event_at); -- 발생일 파티션에 안착
```

`ON`에 target의 `completed_at` 범위를 함께 둔 이유는 비용이다. 키 조건만 있으면 BigQuery는 매칭할 행을 찾으려고 `orders`의 모든 파티션을 스캔한다. source가 이미 grace window 안의 이벤트만 담고 있으므로, 같은 범위로 target을 잘라도 매칭 결과는 달라지지 않는다. 기준 시각도 `CURRENT_TIMESTAMP()` 대신 `@run_date`로 고정했다. 그래야 어제 실행을 오늘 다시 돌려도 같은 범위를 읽는다.

grace window를 3일로 둘지 7일로 둘지는 단말의 오프라인 지속 시간에 달렸으므로 도메인마다 다르다. 어떤 값을 골라도 그보다 늦게 오는 이벤트는 생기고, 위 `MERGE`는 그것을 조용히 버린다. 같은 조건을 뒤집어 grace window 밖의 이벤트를 격리 테이블에 따로 쌓고 건수를 모니터링해야 누락을 알 수 있다.

Silver에서 끝나는 문제도 아니다. 과거 일자 거래가 Silver에 들어왔다면, 그 일자의 Gold 집계는 이미 계산된 뒤라 숫자가 틀린 채 남아 있다. 이번 실행에서 흡수한 이벤트의 발생일 목록을 뽑아 그 일자들의 Gold만 다시 계산하는 단계가 뒤따라야 한다.

### Identity Resolution: 소스별 키를 canonical_id로

같은 사람이 ERP에서는 `user_id`, CRM에서는 `member_no`, POS에서는 전화번호 해시로 들어온다. 각 마트가 소스 키로 따로 세면 한 고객이 셋으로 카운트되어 `COUNT(DISTINCT)`가 과대 집계된다. Silver에서 소스별 키를 하나의 `canonical_customer_id`로 통합해야 한다. 아래는 이 매핑 테이블 `silver.customer_identity_map`을 채우고 사용하는 방법이다.

나쁜 쪽은 통합 없이 소스 키로 센다. 같은 고객이 소스마다 다른 키를 가지므로 셋으로 분리된다.

```sql
-- ✗ 소스 키로 직접 카운트 → 한 고객이 3명으로 과대 집계
SELECT COUNT(DISTINCT user_id) AS customers
FROM `proj.bronze.erp_orders`;
```

좋은 쪽은 두 단계다. 먼저 결정적 매칭(이메일·전화 해시 같은 확실한 식별자 일치)으로 매핑 테이블을 `MERGE`로 유지하고, Silver는 그 매핑을 `LEFT JOIN`해 canonical 키를 붙인다.

source가 주문 테이블이라는 점에 주의한다. 한 고객이 주문을 열 번 했으면 같은 `user_id`가 열 행 들어 있고, 그대로 `MERGE`하면 열 행 모두 NOT MATCHED로 삽입되어 매핑이 중복된다. 그래서 `user_id`당 한 행으로 줄인다. 중간에 이메일을 바꾼 고객도 있으므로, 처음 관측된 이메일 하나로 고정해 canonical_id가 흔들리지 않게 한다.

```sql
-- ✓ (1) 결정적 매칭으로 canonical 매핑 유지
MERGE `proj.silver.customer_identity_map` T
USING (
  SELECT
    'erp'   AS source_system,
    user_id AS source_id,
    email_hash
  FROM `proj.bronze.erp_orders`
  WHERE email_hash IS NOT NULL
  -- 주문 단위 → 고객 단위로 축소, 처음 관측된 이메일로 고정
  QUALIFY ROW_NUMBER() OVER (PARTITION BY user_id ORDER BY _ingested_at) = 1
) S
ON T.source_system = S.source_system AND T.source_id = S.source_id
WHEN NOT MATCHED THEN
  INSERT (source_system, source_id, canonical_id)
  VALUES (
    S.source_system,
    S.source_id,
    -- 같은 email_hash는 같은 canonical_id로 결정적 부여
    TO_HEX(SHA256(S.email_hash))
  );

-- ✓ (2) Silver는 매핑을 LEFT JOIN해 canonical 키 부착
SELECT
  b.order_id,
  m.canonical_id AS canonical_customer_id,
  b.amount
FROM `proj.bronze.erp_orders` b
LEFT JOIN `proj.silver.customer_identity_map` m
  ON m.source_system = 'erp' AND m.source_id = b.user_id;
```

이메일이 없는 주문은 매핑이 없으므로 `canonical_customer_id`가 NULL로 남는다. 고객 수를 셀 때 이 행들이 빠지므로, NULL 비율을 따로 모니터링해야 과소 집계를 알아챌 수 있다.

이 방식에는 한계가 있다. 이메일 해시로 canonical_id를 만들면, 전화번호 해시로만 들어오는 POS 고객은 같은 사람이어도 다른 ID를 받는다. 소스마다 식별자가 다를 때는 "ERP user_id ↔ 이메일", "CRM member_no ↔ 이메일", "CRM member_no ↔ 전화번호"처럼 관측된 식별자 쌍을 간선으로 보고, 연결 요소(connected components)마다 하나의 ID를 부여해야 한다. 이름·주소 유사도로 추정하는 확률적(fuzzy)·ML 매칭은 정밀도·재현율 트레이드오프와 검수 루프가 따로 필요하다. 둘 다 이 글의 범위를 넘으므로 여기서는 결정적 매칭만 다룬다. 결정적 매칭만으로도 "엔티티 통합 조인은 Silver에 둔다"는 규칙은 충족된다.

### Gold 2-Tier: Metric Layer와 Mart Layer 분리

Gold를 한 덩어리로 두면 부서마다 `SUM(amount)`를 제각각 정의하면서 같은 "GMV"가 마트마다 미묘하게 달라진다. Gold를 둘로 쪼갠다. **Metric Layer**는 `daily_gmv`, `cancel_count` 같은 원자 지표를 단일 정의로 두고, **Mart Layer**는 그 metric을 조합만 한다. 지표 정의가 한 곳에만 살아 있으므로 표류하지 않는다.

나쁜 쪽은 각 부서 마트가 Silver에서 직접 집계한다. 마케팅 마트와 재무 마트가 GMV를 따로 정의하는 순간 둘의 수치는 반드시 갈라진다.

```sql
-- ✗ 마트마다 GMV를 직접 정의 → 정의가 갈라짐 (Metric Cannibalism의 토양)
CREATE OR REPLACE TABLE `proj.gold.mart_marketing` AS
SELECT DATE(completed_at, 'Asia/Seoul') AS dt, SUM(amount) AS gmv   -- 마케팅의 GMV 정의
FROM `proj.silver.orders`
WHERE is_completed = TRUE
GROUP BY dt;
```

좋은 쪽은 GMV를 metric layer 한 곳에서만 정의하고, 모든 마트가 그것을 참조한다. GMV 정의가 바뀌면 metric 한 테이블만 고치면 모든 마트가 따라온다.

```sql
-- ✓ (1) Metric Layer: GMV를 단 한 번 정의
CREATE OR REPLACE TABLE `proj.gold.metric_gmv` AS
SELECT
  DATE(completed_at, 'Asia/Seoul') AS dt,
  source_system,
  SUM(amount)                      AS gmv                   -- 전사 단일 GMV 정의
FROM `proj.silver.orders`
WHERE is_completed = TRUE
GROUP BY dt, source_system;

-- ✓ (2) Mart Layer: metric을 참조해 조립만
CREATE OR REPLACE TABLE `proj.gold.mart_marketing` AS
SELECT dt, SUM(gmv) AS total_gmv             -- 재정의 없이 metric 조합
FROM `proj.gold.metric_gmv`
GROUP BY dt;
```

지표 로직이 마트마다 달라지는 문제를 구조로 막는 방법이다. 뒤에 나오는 Fan-out Gold와 Metric Cannibalism은 이 분리가 없을 때 생긴다.

다만 이 형태는 GMV처럼 더할 수 있는 지표에만 그대로 통한다. 고객 수(`COUNT(DISTINCT)`)나 객단가 같은 비율을 일별·소스별로 미리 집계해 두고 마트에서 다시 `SUM`하면, 여러 소스에서 산 고객이 두 번 세어지거나 비율의 합이라는 의미 없는 숫자가 나온다. 이런 지표는 metric 테이블에 분자와 분모를 따로 두거나, 집계 전 grain(주문·고객 단위)을 유지한 채 지표를 식으로 정의하는 시맨틱 레이어로 다룬다.



---

## 안티패턴: 증상으로 찾아내기

안티패턴은 증상을 알아 두면 대시보드의 이상 현상에서 원인을 거꾸로 찾을 수 있다. 다섯 가지의 증상은 다음과 같다.

| 안티패턴 | 증상 | 처방 |
|----------|------|------|
| Timestamp Trap | 일자별 매출이 정산값과 어긋남 | 지표는 `event_at`으로, 날짜는 KST로 |
| Schema Evolution Blindness | 신규 코드가 알람 없이 NULL로 흐름 | 진입 검증 + 미지 비율 ASSERT |
| Backfill Ambiguity | 백필 후 매출이 두 배 | 백필도 MERGE로 멱등 |
| Fan-out Gold | 비슷한 마트가 수십 개로 증식 | metric 게이트로 조립 강제 |
| Metric Cannibalism | 같은 GMV가 마트마다 1~2% 다름 | metric layer로 정의 단일화 |

앞의 셋은 데이터 흐름(시간·스키마·재적재)에서 생기는 문제이고, 뒤의 둘은 Gold 구조에서 생기는 문제다. Fan-out과 Cannibalism은 자주 혼동되므로 마지막에 차이를 따로 설명한다.

### Timestamp Trap: _ingested_at vs event_at 혼용

일자별 매출이 소스 시스템의 정산값과 맞지 않는다. 어제는 실제보다 적고 오늘은 많으며, 그 차이는 시간이 지나도 줄지 않는다. 집계 날짜가 실제 거래일이 아니라 적재일을 가리키고 있기 때문이다. 자정을 넘겨 적재된 어제 거래는 오늘 매출로 잡히고, 다시 어제로 돌아가지 않는다.

```sql
-- ✗ 적재일로 매출을 가름 → 거래일과 어긋남
SELECT DATE(_ingested_at) AS dt, SUM(amount) AS gmv
FROM `proj.silver.orders`
WHERE is_completed = TRUE
GROUP BY dt;

-- ✓ 비즈니스 지표는 발생 시각(completed_at)으로, 날짜 경계는 KST로 집계
SELECT DATE(completed_at, 'Asia/Seoul') AS dt, SUM(amount) AS gmv
FROM `proj.silver.orders`
WHERE is_completed = TRUE
GROUP BY dt;
```

`_ingested_at`은 운영 모니터링(적재 지연·freshness)에만 쓰고, 매출 같은 비즈니스 지표는 `event_at`/`completed_at`으로 센다. 컬럼 명명 규약(`_` 접두사 = 적재 메타)을 지키면 둘을 헷갈릴 일이 줄어든다.

한국 서비스라면 시간대도 같은 종류의 함정이다. BigQuery의 `DATE(timestamp)`는 UTC 기준으로 날짜를 자르므로, 시간대를 생략하면 KST 00시~09시 거래가 전날 매출로 들어간다. 발생 시각 컬럼을 제대로 골라도 이 부분을 놓치면 일자별 숫자가 정산값과 어긋난다. 이 글의 예제는 모두 `DATE(completed_at, 'Asia/Seoul')`처럼 시간대를 명시했다.

### Schema Evolution Blindness: 변경이 NULL로 흘러듦

신규 상태 코드나 컬럼이 들어와도 알람이 없다. 어느 날 지표가 틀어져 있고, 원인을 찾으면 며칠 전부터 미지 코드가 `ELSE NULL`로 흐르고 있었다. 마켓온에서 ERP 업그레이드 후 새 상태 코드 `'CM'`이 들어오는 경우가 여기에 해당한다.

```sql
-- ✗ 미지 코드가 NULL로 흘러도 무알람
SELECT
  CASE order_status
    WHEN 'C' THEN TRUE
    WHEN 'X' THEN FALSE
    ELSE NULL              -- 신규 'CM'이 조용히 NULL
  END AS is_completed
FROM `proj.bronze.erp_orders`;
```

좋은 쪽은 미분류 비율을 측정해 임계를 넘으면 `ASSERT`로 막는다. NULL이 흐르는 것 자체를 계약 위반으로 본다.

```sql
-- ✓ 미지 코드 비율이 임계를 넘으면 진입 차단
ASSERT (
  SELECT COALESCE(SAFE_DIVIDE(COUNTIF(is_completed IS NULL), COUNT(*)), 0)
  FROM `proj.silver._staged_orders`
  WHERE source_system = 'erp'
) <= 0.001 AS 'ERP 미분류 status 비율 초과 — 신규 코드 유입 의심';
```

`SAFE_DIVIDE`와 `COALESCE`를 쓴 이유는 그날 ERP 적재분이 0건일 때다. 그냥 나누면 0으로 나누기 오류가 나고, `SAFE_DIVIDE`만 쓰면 NULL이 되는데 `ASSERT`는 NULL도 실패로 처리한다. 적재가 0건인 상황 자체를 막고 싶다면 건수를 검사하는 `ASSERT`를 따로 둔다.

비율 임계에도 빈틈이 있다. 하루 주문이 수십만 건이면 0.1%는 수백 건이라, 소량으로 시작하는 신규 코드는 한동안 임계 아래에 숨는다. 미분류가 한 건이라도 생기면 멈추고 싶다면 임계를 `= 0`으로 두거나, 알려진 코드 목록에 없는 원본 코드의 종류 수를 따로 검사한다. 어느 쪽이든 이 검사는 데이터가 들어오는 진입 경계에 둔다. 감지 장치가 없으면 스키마 변경은 에러 없이 틀린 지표로 이어진다.

### Backfill Ambiguity: 백필 시 멱등성 붕괴로 이중 적재

백필을 한 번 더 돌렸더니 매출이 두 배가 됐다. `COUNT`가 부풀어 오르고 어느 숫자가 진짜인지 알 수 없다. 백필을 `INSERT ... SELECT`로 짠 탓에, 기존 행 위에 같은 데이터가 다시 쌓인 것이다.

```sql
-- ✗ 백필 INSERT → 기존 행 위에 중복 누적
INSERT INTO `proj.silver.orders` (order_id, amount, completed_at)
SELECT order_id, amount, event_at
FROM `proj.bronze.erp_orders`
WHERE DATE(event_at, 'Asia/Seoul') BETWEEN '2026-06-01' AND '2026-06-07';

-- ✓ 백필도 키 기반 MERGE → 몇 번을 돌려도 동일 결과, 정정된 값도 반영
MERGE `proj.silver.orders` T
USING (
  SELECT order_id, amount, event_at
  FROM `proj.bronze.erp_orders`
  WHERE DATE(event_at, 'Asia/Seoul') BETWEEN '2026-06-01' AND '2026-06-07'
  QUALIFY ROW_NUMBER() OVER (PARTITION BY order_id ORDER BY _ingested_at DESC) = 1
) S
ON  T.order_id = S.order_id                  -- 키로 기존 행 식별
AND T.completed_at >= TIMESTAMP('2026-06-01', 'Asia/Seoul')
AND T.completed_at <  TIMESTAMP('2026-06-08', 'Asia/Seoul')
WHEN MATCHED THEN                            -- 이미 있으면 최신 값으로 덮어씀
  UPDATE SET amount = S.amount, completed_at = S.event_at
WHEN NOT MATCHED THEN
  INSERT (order_id, amount, completed_at)
  VALUES (S.order_id, S.amount, S.event_at);
```

백필은 멱등성이 특히 중요한 작업이다. 평소 증분 적재는 새 데이터만 다루지만, 백필은 이미 적재된 과거 구간을 다시 건드리므로 멱등하지 않으면 곧장 중복이 된다. source의 중복을 `QUALIFY`로 먼저 걸러야 하는 것도 같은 이유다.

중복만 막으려면 `WHEN NOT MATCHED`만으로 충분하지만, 백필을 돌리는 흔한 이유는 잘못 들어간 값을 바로잡는 것이다. insert만 하는 `MERGE`는 기존 행을 건드리지 않으므로 정정값이 반영되지 않는다. 그래서 `WHEN MATCHED`에서 최신 값으로 덮어쓴다. 같은 값으로 몇 번을 덮어써도 결과는 같으므로 멱등성은 유지된다.

키 기반 `MERGE`로도 해결되지 않는 경우가 있다. 소스에서 삭제된 거래는 source에 없으므로 target에 그대로 남는다. 삭제까지 맞춰야 한다면 날짜 범위를 통째로 지우고 다시 넣는 방식(트랜잭션 안의 `DELETE` + `INSERT`)이 맞다. 이 방식은 범위 단위로 결과를 통째로 교체하므로, 몇 번을 돌려도 소스와 같은 상태가 된다.

### Fan-out Gold: 비슷한 Gold 마트가 계속 늘어남

마트 수가 수십 개로 불어나고, 요청이 올 때마다 비슷한 와이드 마트가 새로 생긴다. 각 마트가 Silver에서 처음부터 집계를 조립하기 때문에 지표 정의가 마트 수만큼 파편화된다.

```sql
-- ✗ 요청마다 Silver에서 새 와이드 마트를 처음부터 조립
CREATE OR REPLACE TABLE `proj.gold.mart_sales_v7_finance` AS
SELECT DATE(completed_at, 'Asia/Seoul') AS dt, source_system, SUM(amount) AS gmv, COUNT(*) AS cnt
FROM `proj.silver.orders`
WHERE is_completed = TRUE
GROUP BY dt, source_system;

-- ✓ 공유 metric을 참조해 마트는 조립만 (Gold 2-Tier)
CREATE OR REPLACE TABLE `proj.gold.mart_finance` AS
SELECT dt, source_system, gmv
FROM `proj.gold.metric_gmv`;                  -- 이미 정의된 metric 재사용
```

처방은 Gold 2-Tier 패턴이다. 신규 마트를 만들기 전에 "이 지표가 metric layer에 이미 있는가"를 확인하는 게이트를 둔다. 있으면 조립만 하고, 없으면 metric을 먼저 추가한다.

### Metric Cannibalism: 같은 지표가 미묘하게 다르게 여러 곳에

"GMV"가 마트마다 1~2% 다르다. 회의에서 어느 숫자가 맞는지 확인하느라 시간을 쓴다. 정의를 따라가 보면 마트 A는 취소 거래를 포함하고 마트 B는 제외하는데, 둘 다 컬럼 이름은 `gmv`다.

```sql
-- ✗ 같은 이름, 다른 정의 — 취소 포함 여부가 마트마다 다름
-- 마트 A
SELECT DATE(completed_at, 'Asia/Seoul') AS dt, SUM(amount) AS gmv
FROM `proj.silver.orders`
WHERE is_completed = TRUE
GROUP BY dt;
-- 마트 B
SELECT DATE(completed_at, 'Asia/Seoul') AS dt, SUM(amount) AS gmv
FROM `proj.silver.orders`
WHERE is_completed = TRUE AND is_cancelled = FALSE   -- 취소 제외, 하지만 이름은 같은 gmv
GROUP BY dt;

-- ✓ metric layer에 정의를 단일화하고 메타를 명시
CREATE OR REPLACE TABLE `proj.gold.metric_gmv` AS
SELECT
  DATE(completed_at, 'Asia/Seoul') AS dt,
  SUM(amount)                      AS gmv,                  -- 정의: 완료 거래, 취소 제외
  FALSE                            AS includes_cancelled    -- 정의 메타를 컬럼으로 고정
FROM `proj.silver.orders`
WHERE is_completed = TRUE AND is_cancelled = FALSE
GROUP BY dt;
```

처방은 metric layer로 정의를 단일화하고, "취소 포함 여부" 같은 정의 메타를 컬럼이나 문서로 못박는 것이다. 새 지표를 만들 때는 같은 정의가 다른 Gold에 이미 있는지 먼저 확인한다.

Fan-out Gold와 혼동하기 쉬운데, 둘 다 Gold 2-Tier가 없어서 생기지만 깨지는 축이 다르다. Fan-out은 마트의 수가 늘어나는 문제라서 비슷한 마트가 계속 생기는 것으로 드러나고, 처방은 metric을 재사용해 마트가 조립만 하도록 강제하는 것이다. Cannibalism은 지표의 정의가 갈라지는 문제라서 같은 이름의 숫자가 마트마다 달라지는 것으로 드러나고, 처방은 정의를 metric 하나로 모으는 것이다. 정의가 정말로 둘이어야 한다면 `gmv_incl_cancelled`처럼 이름을 분리한다.

---

## 자가진단 체크리스트

패턴이 적용되어 있고 안티패턴이 없는지 점검하는 목록이다.

패턴 도입 점검:

- [ ] Gold 진입 직전에 검증 게이트(WAP)가 있는가? (staging 검증 후에만 운영 테이블을 교체한다)
- [ ] 변하는 차원이 Type 1로 덮이고 있지 않은가? (등급·카테고리는 `valid_from`/`valid_to` 이력 행으로)
- [ ] 늦게 도착한 이벤트가 `event_at` 기준으로 흡수되는가? (발생일 파티션에 MERGE, grace window 밖은 격리, 영향받은 일자의 Gold는 재집계)
- [ ] 다소스 고객이 `canonical_id`로 통합되는가? (소스 키 직접 카운트는 과대 집계)
- [ ] metric layer가 mart layer와 분리돼 있는가? (지표는 한 곳에서만 정의)

안티패턴 진단 점검:

- [ ] 비즈니스 지표가 `_ingested_at`으로 집계되고 있지 않은가? (지표는 `event_at`/`completed_at`으로, 날짜 경계는 `Asia/Seoul`로)
- [ ] 미지 코드 유입에 알람이 있는가? (미분류 비율 임계를 ASSERT로 막는다)
- [ ] 백필이 `INSERT`가 아니라 `MERGE`나 범위 교체인가? (정정값까지 반영하려면 `WHEN MATCHED`에서 덮어쓴다)
- [ ] 마트 신설 전 metric 확인 게이트가 있는가? (조립은 허용, 재정의는 금지)
- [ ] 같은 지표가 두 곳에 다르게 정의돼 있지 않은가? (이름이 같으면 정의도 하나여야 한다)

<div class="callout-info">
본문의 SQL은 BigQuery 문법으로 쓴 예시이며, 테이블과 컬럼 이름은 마켓온을 가정한 것이다. <code>MERGE</code>의 파티션 프루닝 동작과 트랜잭션 보장 범위, grace window 수치는 각자 환경의 공식 문서와 데이터로 확인한다.
</div>

---

## 마무리

레이어를 나누는 기준은 [메달리언 레이어 무엇을 어디에 둘 것인가](/concept/data-architect/02_how_to_architect_medallion_well/)에 정리해 두었다.

패턴과 안티패턴 다음 주제는 데이터 리니지와 거버넌스다. 데이터가 Bronze에서 Gold까지 어떤 변환을 거쳐 어디로 흘러갔는지 그 출처와 경로를 추적하고, 레이어를 넘나드는 흐름에 책임을 묶는 주제다.

---

## 참고

- [메달리언 레이어 무엇을 어디에 둘 것인가](/concept/data-architect/02_how_to_architect_medallion_well/): 레이어를 나누는 기준과 데이터 품질 전략
- Kimball & Ross, *The Data Warehouse Toolkit* (Wiley) — SCD Type 2와 Conformed Dimension
- Databricks, *What is the Medallion Lakehouse Architecture?* — 레이어 원형 정의

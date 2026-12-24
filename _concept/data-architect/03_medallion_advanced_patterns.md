---
layout  : concept
title   : 메달리언 실전 패턴과 안티패턴 SQL로 고도화하기
date    : 2026-01-15 00:00:00 +0900
updated : 2026-02-12 00:00:00 +0900
tag     : data-architect data-architecture design-pattern medallion
toc     : true
comment : true
public  : true
parent  : [[/data-architect]]
latex   : true
status  : complete
relations:
  - { type: extends, target: /concept/data-architect/02_how_to_architect_medallion_well }
  - { type: references, target: /adr/data-engineering/2026-003-backfill-checklist }
confidence     : medium
---

* TOC
{:toc}

[메달리언 레이어 무엇을 어디에 둘 것인가](/concept/data-architect/02_how_to_architect_medallion_well/)에서 정한 기준을 SQL로 옮기다 보면 자주 틀리는 부분이 있다. 이력을 쌓는 `MERGE`, 며칠 늦게 도착한 이벤트, 소스마다 다른 고객 번호 같은 것들이다.

예제는 ERP, CRM, 매장 POS에서 주문이 들어오는 가상의 커머스 서비스로 만들었다. SQL은 BigQuery 문법이다.

## 검증한 다음에 게시하기 (Write-Audit-Publish)

일별 GMV 마트를 가장 단순하게 만들면 이렇다.

```sql
CREATE OR REPLACE TABLE `proj.gold.daily_gmv` AS
SELECT DATE(completed_at, 'Asia/Seoul') AS dt, SUM(amount) AS gmv
FROM `proj.silver.orders`
WHERE is_completed
GROUP BY dt;
```

문장이 끝나는 순간 결과가 대시보드에 보인다. 그 뒤에 검사를 돌려 문제를 찾아도 누군가 이미 틀린 숫자를 봤을 수 있다. 순서를 바꿔서 임시 테이블에 먼저 쓰고, 검사하고, 통과하면 교체한다.

```sql
-- 1. 임시 테이블에 쓴다
CREATE OR REPLACE TABLE `proj.gold._staging_daily_gmv` AS
SELECT DATE(completed_at, 'Asia/Seoul') AS dt, SUM(amount) AS gmv
FROM `proj.silver.orders`
WHERE is_completed
GROUP BY dt;

-- 2. 검사한다. 하나라도 실패하면 스크립트가 여기서 멈춘다
ASSERT NOT EXISTS (
  SELECT 1 FROM `proj.gold._staging_daily_gmv` WHERE dt IS NULL OR gmv < 0
) AS 'daily_gmv: 날짜 없음 또는 음수 GMV';

ASSERT (
  SELECT COUNT(*) FROM `proj.gold._staging_daily_gmv`
) >= (
  SELECT COUNT(*) FROM `proj.gold.daily_gmv`
) AS 'daily_gmv: 기존보다 날짜 수가 줄었다';

-- 3. 교체한다
CREATE OR REPLACE TABLE `proj.gold.daily_gmv` AS
SELECT * FROM `proj.gold._staging_daily_gmv`;
```

두 번째 검사가 있는 이유는 첫 번째만으로는 빈 결과를 못 잡기 때문이다. Silver 적재가 실패해 임시 테이블이 0행이면 "음수가 없다"는 검사는 통과한다. 그대로 게시하면 대시보드가 텅 빈다. 값에 대한 검사와 건수에 대한 검사는 항상 같이 둔다.

## SCD Type 2를 MERGE 한 번으로 쓰기

6월에 VIP가 된 고객의 등급을 `UPDATE`로 덮어쓰면 5월 매출까지 VIP 매출로 잡힌다. 구매 시점의 등급으로 집계하려면 옛 등급의 유효기간을 닫고 새 행을 추가해야 한다.

그런데 `MERGE`에서 source 한 행은 MATCHED와 NOT MATCHED 중 한쪽으로만 간다. 등급이 바뀐 고객은 기존 행과 매칭되므로 닫을 수는 있는데, 같은 행으로 새 이력을 넣을 수는 없다. 그래서 바뀐 고객만 source에 한 번 더 넣는다. 두 번째 사본은 매칭 키를 `NULL`로 둬서 반드시 `INSERT`로 가게 한다.

```sql
MERGE `proj.silver.dim_customer` T
USING (
  -- 기존 행을 닫거나, 처음 보는 고객이면 넣는다
  SELECT customer_id AS merge_key, customer_id, grade, effective_at
  FROM `proj.silver._staged_customer_grade`

  UNION ALL

  -- 등급이 바뀐 고객만 한 번 더. merge_key가 NULL이라 매칭되지 않는다
  SELECT NULL, s.customer_id, s.grade, s.effective_at
  FROM `proj.silver._staged_customer_grade` s
  JOIN `proj.silver.dim_customer` d
    ON  d.customer_id = s.customer_id
    AND d.is_current
    AND d.grade IS DISTINCT FROM s.grade
) S
ON  T.customer_id = S.merge_key
AND T.is_current
WHEN MATCHED AND T.grade IS DISTINCT FROM S.grade THEN
  UPDATE SET valid_to = S.effective_at, is_current = FALSE
WHEN NOT MATCHED THEN
  INSERT (customer_id, grade, valid_from, valid_to, is_current)
  VALUES (S.customer_id, S.grade, S.effective_at, TIMESTAMP '9999-12-31', TRUE);
```

등급 비교에 `!=` 대신 `IS DISTINCT FROM`을 썼다. `NULL != 'VIP'`는 참이 아니라 `NULL`이라서, 등급이 없던 고객이 처음 등급을 받는 변화를 `!=`로는 놓친다.

A(GOLD에서 VIP로), B(VIP 그대로), C(신규) 세 고객으로 돌리면 결과는 이렇다.

| customer_id | grade | valid_from | valid_to | is_current |
|---|---|---|---|---|
| A | GOLD | 2025-01-01 | 2025-06-10 | false |
| A | VIP | 2025-06-10 | 9999-12-31 | true |
| B | VIP | 2025-01-01 | 9999-12-31 | true |
| C | GOLD | 2025-06-10 | 9999-12-31 | true |

같은 배치를 다시 돌려도 네 행 그대로다. A의 현재 등급이 이미 VIP라 바뀐 것이 없다고 판단하기 때문이다.

한 배치에 같은 고객의 변경이 두 번 들어 있으면 target 한 행에 source 두 행이 매칭되고, BigQuery는 `MERGE` 전체를 오류로 끝낸다. 미리 고객당 한 행으로 줄여야 한다. 변경이 순서대로 들어와야 한다는 조건도 있다. 5월 변경이 6월 변경보다 늦게 도착하면 유효기간이 뒤집힌다. 소스가 변경 이력을 전부 준다면 `LEAD()`로 `valid_to`를 계산해 테이블을 통째로 다시 만드는 쪽이 더 단순하고 안전하다.

조회할 때는 거래 시각이 유효기간 안에 드는지를 조인 조건에 넣는다.

```sql
SELECT f.order_id, d.grade, f.amount
FROM `proj.silver.orders` f
LEFT JOIN `proj.silver.dim_customer` d
  ON  f.canonical_customer_id = d.customer_id
  AND f.completed_at >= d.valid_from
  AND f.completed_at <  d.valid_to;
```

`LEFT JOIN`인 이유는 첫 `valid_from`보다 앞선 주문 때문이다. 이력 적재를 6월에 시작했다면 5월 주문은 맞는 행이 없고, `JOIN`으로 쓰면 매출에서 빠진다.

## Late-arriving 이벤트 처리

매장 POS가 이틀 동안 오프라인이었다가 복구되면 그제 거래가 오늘 한꺼번에 올라온다. 발생일이 오늘인 것만 읽는 배치는 이 거래를 영영 못 본다. 그제 실행 때는 아직 안 왔고, 오늘 실행에서는 날짜 조건에 걸러진다.

그래서 읽을 때는 도착일을, 쓸 때는 발생일을 기준으로 삼는다. 오늘 도착한 것을 읽어서 각자의 발생일 파티션에 넣는다. 아래에서 `silver.orders`는 `completed_at` 날짜로 파티션돼 있고 `@run_date`는 실행 기준일이다.

```sql
MERGE `proj.silver.orders` T
USING (
  SELECT order_id, amount, event_at
  FROM `proj.bronze.pos_purchases`
  WHERE DATE(_ingested_at, 'Asia/Seoul') = @run_date
    AND event_at >= TIMESTAMP(DATE_SUB(@run_date, INTERVAL 3 DAY), 'Asia/Seoul')
  QUALIFY ROW_NUMBER() OVER (PARTITION BY order_id ORDER BY _ingested_at DESC) = 1
) S
ON  T.order_id = S.order_id
AND T.completed_at >= TIMESTAMP(DATE_SUB(@run_date, INTERVAL 3 DAY), 'Asia/Seoul')
WHEN NOT MATCHED THEN
  INSERT (order_id, amount, completed_at)
  VALUES (S.order_id, S.amount, S.event_at);
```

`ON`에 `completed_at` 범위를 넣은 건 비용 때문이다. 키만 비교하면 BigQuery가 매칭할 행을 찾느라 `orders`의 전체 파티션을 읽는다. source가 이미 최근 3일치만 담고 있으니 target을 같은 범위로 잘라도 결과는 같다. `CURRENT_TIMESTAMP()` 대신 `@run_date`를 쓴 건 어제 실행분을 오늘 다시 돌려도 같은 범위를 읽게 하려는 것이다.

3일은 예시로 잡은 값이다. Bronze에 도착 시각과 발생 시각이 둘 다 있으니 실제 지연 분포를 보고 정한다.

```sql
SELECT
  APPROX_QUANTILES(TIMESTAMP_DIFF(_ingested_at, event_at, HOUR), 1000)[OFFSET(990)] AS p99_hours,
  APPROX_QUANTILES(TIMESTAMP_DIFF(_ingested_at, event_at, HOUR), 1000)[OFFSET(999)] AS p999_hours
FROM `proj.bronze.pos_purchases`
WHERE _ingested_at >= TIMESTAMP_SUB(CURRENT_TIMESTAMP(), INTERVAL 90 DAY);
```

범위를 어떻게 잡아도 그보다 늦는 이벤트는 있다. 위 `MERGE`는 그걸 에러 없이 버린다. 조건을 뒤집어 3일이 넘은 이벤트를 별도 테이블에 쌓고 건수를 봐야 한다.

Silver를 고친 뒤에는 Gold도 다시 계산한다. 그제 거래가 들어왔다면 그제의 `daily_gmv`는 이미 틀린 숫자다. 이번에 들어온 이벤트의 발생일 목록을 뽑아 그 날짜들만 다시 돌리면 된다.

## 소스마다 다른 고객 번호 합치기 (Identity Resolution)

같은 사람이 ERP에서는 `user_id`, CRM에서는 `member_no`, POS에서는 전화번호 해시로 들어온다. 소스 키로 고객 수를 세면 한 명이 세 명이 된다. Silver에 매핑 테이블을 두고 하나의 ID로 묶는다.

```sql
MERGE `proj.silver.customer_identity_map` T
USING (
  SELECT 'erp' AS source_system, user_id AS source_id, email_hash
  FROM `proj.bronze.erp_orders`
  WHERE email_hash IS NOT NULL
  -- 주문이 열 번이면 user_id도 열 행이다. 고객당 한 행으로 줄인다
  QUALIFY ROW_NUMBER() OVER (PARTITION BY user_id ORDER BY _ingested_at) = 1
) S
ON T.source_system = S.source_system AND T.source_id = S.source_id
WHEN NOT MATCHED THEN
  INSERT (source_system, source_id, canonical_id)
  VALUES (S.source_system, S.source_id, TO_HEX(SHA256(S.email_hash)));
```

이메일을 바꾼 고객이 있을 수 있으므로 처음 관측된 이메일로 고정했다. 최신 이메일을 쓰면 고객이 이메일을 바꿀 때마다 ID가 달라지고, 과거 집계와 이어지지 않는다.

이 방법은 식별자가 이메일 하나일 때까지만 통한다. 전화번호로만 들어오는 POS 고객은 같은 사람이어도 다른 ID를 받는다. 이럴 때는 "ERP 번호와 이메일", "CRM 번호와 이메일", "CRM 번호와 전화번호"처럼 함께 관측된 식별자 쌍을 선으로 잇고, 연결된 묶음(connected component)마다 ID 하나를 준다.

이 방식에서는 다른 사람이 하나로 합쳐지는 일(over-merge)이 생기기 쉽다. 매장 직원이 전화번호 칸에 `010-0000-0000`을 넣기 시작하면 서로 모르는 고객 수천 명이 한 ID로 묶인다. 식별자 하나에 연결된 고객 수의 상한을 정해 두고, 넘는 값은 연결에 쓰지 않는다. 나뉜 고객을 나중에 합치기는 쉽지만, 잘못 합쳐진 고객을 떼어 내려면 과거 집계를 전부 다시 해야 한다. 확신이 없으면 합치지 않는 쪽을 고른다.

매핑이 없는 주문은 `canonical_customer_id`가 `NULL`로 남고 고객 수에서 빠진다. 이 비율도 같이 지켜본다.

## 지표는 한 번만 정의하기 (Gold 2-Tier)

마케팅 마트와 재무 마트가 각자 `SUM(amount)`를 계산하면, 한쪽이 취소를 빼기 시작할 때 두 숫자가 달라진다. 그래서 Gold를 둘로 나눈다. 아래층에는 지표를 한 번씩만 정의하고, 위층의 마트는 그걸 가져다 조립만 한다.

```sql
-- 지표 테이블: GMV의 정의는 여기에만 있다
CREATE OR REPLACE TABLE `proj.gold.metric_gmv` (
  dt DATE,
  source_system STRING,
  gmv NUMERIC OPTIONS (description = '완료 주문 금액 합계. 취소 제외, 부가세 포함, KST 기준')
) AS
SELECT DATE(completed_at, 'Asia/Seoul'), source_system, SUM(amount)
FROM `proj.silver.orders`
WHERE is_completed AND NOT is_cancelled
GROUP BY 1, 2;

-- 마트: 다시 정의하지 않고 더하기만 한다
CREATE OR REPLACE TABLE `proj.gold.mart_marketing` AS
SELECT dt, SUM(gmv) AS total_gmv
FROM `proj.gold.metric_gmv`
GROUP BY dt;
```

더할 수 있는 지표에만 통하는 방법이다. 구매 고객 수를 소스별로 미리 세어 두고 마트에서 더하면, 온라인과 매장에서 모두 산 고객이 두 번 세어진다. 일별 고객 수를 더해도 월간 고객 수가 되지 않는다. 객단가 같은 비율은 평균을 내도 안 맞는다.

비율은 분자와 분모를 따로 저장하고 마지막에 나눈다. 고유 고객 수는 HyperLogLog 스케치(`HLL_COUNT.INIT`)를 저장해 두면 나중에 합칠 수 있다. 근사값이라 오차가 있으므로 정산에는 쓰지 않는다. 정확한 값이 필요하면 고객 단위 테이블을 남겨 두고 그때그때 센다.

## 숫자가 이상할 때 의심할 것

### 일별 매출이 정산과 조금씩 어긋난다

날짜를 무엇으로 잘랐는지 본다. `_ingested_at`으로 집계했다면 자정을 넘겨 적재된 어제 거래가 오늘 매출로 잡힌다. 지표는 발생 시각으로 세고, 적재 시각은 지연을 감시하는 데만 쓴다.

발생 시각을 썼는데도 어긋나면 시간대다. BigQuery의 `DATE(ts)`는 UTC로 자른다. 한국 시간 0시부터 9시까지의 거래가 전날로 넘어간다. 월 합계로 보면 차이가 작아서 한참 뒤에야 발견되기도 한다. `DATE(ts, 'Asia/Seoul')`처럼 항상 시간대를 적는다. 테이블을 날짜로 파티션할 때도 마찬가지라서, 파티션 날짜가 UTC 기준인지 KST 기준인지 컬럼 설명에 남겨 둔다.

### 어느 날부터 완료 주문이 줄었다

ERP가 업그레이드되면서 상태 코드 `CM`이 새로 생기면 `CASE`문의 `ELSE NULL`로 떨어진다. 에러는 나지 않고 완료 주문만 조금 줄어든다.

```sql
ASSERT NOT EXISTS (
  SELECT order_status
  FROM `proj.silver._staged_orders`
  WHERE source_system = 'erp'
    AND order_status NOT IN (SELECT code FROM `proj.ref.erp_order_status` WHERE code IS NOT NULL)
) AS 'ERP에 등록되지 않은 상태 코드가 들어왔다';
```

"미분류 비율이 0.1%를 넘으면 실패"처럼 비율로 거는 경우가 많은데, 하루 주문이 50만 건이면 500건까지 통과한다. 새 코드는 보통 적은 수로 시작하므로 비율보다 처음 보는 값이 있는지를 검사하는 편이 빨리 잡힌다. 값이 `NULL`인 행은 `NOT IN`에 걸리지 않으니 따로 검사한다.

### 백필한 구간의 매출이 두 배다

백필을 `INSERT ... SELECT`로 짰을 가능성이 높다. 기존 행 위에 같은 행이 한 번 더 쌓였다. 날짜 범위를 통째로 지우고 다시 넣는 것이 가장 단순하다.

```sql
BEGIN TRANSACTION;

DELETE FROM `proj.silver.orders`
WHERE source_system = 'erp'
  AND completed_at >= TIMESTAMP('2025-06-01', 'Asia/Seoul')
  AND completed_at <  TIMESTAMP('2025-06-08', 'Asia/Seoul');

INSERT INTO `proj.silver.orders` (order_id, source_system, amount, completed_at)
SELECT order_id, 'erp', amount, event_at
FROM `proj.bronze.erp_orders`
WHERE event_at >= TIMESTAMP('2025-06-01', 'Asia/Seoul')
  AND event_at <  TIMESTAMP('2025-06-08', 'Asia/Seoul')
QUALIFY ROW_NUMBER() OVER (PARTITION BY order_id ORDER BY _ingested_at DESC) = 1;

COMMIT TRANSACTION;
```

`DELETE`에 `source_system` 조건이 빠지면 CRM과 POS 주문까지 지워지고 다시 들어오지 않는다. 지우는 조건과 넣는 조건이 정확히 같은 범위인지 확인한다.

키로 `MERGE`하는 방법도 있지만, 소스에서 삭제된 거래가 target에 그대로 남는다. 삭제까지 맞춰야 하면 범위 교체가 맞고, 일부 행만 고치는 것이면 `MERGE`가 낫다. 백필 전체 절차는 [백필 체크리스트](/adr/data-engineering/2026-003-backfill-checklist/)에 있다.

### 같은 GMV인데 마트마다 1~2% 다르다

양쪽 쿼리의 `WHERE`를 비교하면 대개 취소, 테스트 주문, 부가세 중 하나에서 차이가 난다. 어느 쪽이 맞는지 따지기 전에 둘 다 필요한 숫자인지 먼저 묻는다. 둘 다 필요하면 `gmv`와 `gmv_incl_cancelled`로 이름을 나눈다.

`mart_sales_v7_finance` 같은 테이블이 늘어나는 것도 원인이 같다. 요청이 올 때마다 Silver에서 새로 집계하고 있는 것이다. 새 마트를 만들기 전에 필요한 지표가 이미 있는지 찾아보고, 없으면 마트가 아니라 지표 테이블에 먼저 추가한다.

## 적용 순서

검증 후 게시와 시간대 통일은 작업량이 적으니 먼저 한다. 등급이나 카테고리처럼 덮어쓰고 있는 속성이 있다면 이력 적재를 그다음에 시작한다. 지나간 이력은 되살릴 수 없다. 지표 테이블 분리는 같은 지표를 쓰는 마트가 두 개가 되는 시점이면 충분하다. 고객 ID 통합은 가장 오래 걸리고 틀렸을 때 되돌리기도 어려우니, 고객 수가 실제 의사결정에 쓰이는지부터 확인하고 시작한다.

## 참고

- Kimball & Ross, *The Data Warehouse Toolkit* (Wiley): SCD Type 2, conformed dimension
- Google Cloud, [BigQuery DML: MERGE](https://cloud.google.com/bigquery/docs/reference/standard-sql/dml-syntax#merge_statement)
- Google Cloud, [HyperLogLog++ functions](https://cloud.google.com/bigquery/docs/reference/standard-sql/hll_functions)

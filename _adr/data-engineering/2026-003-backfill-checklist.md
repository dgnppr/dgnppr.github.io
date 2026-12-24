---
layout     : adr
title      : 백필 체크리스트
date       : 2026-04-07 00:00:00 +0900
updated    : 2026-04-16 00:00:00 +0900
tag        : backfill airflow bigquery data-engineering checklist
status     : accepted
public     : true
valid_from : 2026-04-07
relations:
  - { type: references, target: /concept/data-architect/03_medallion_advanced_patterns }
  - { type: references, target: /concept/data-engineering/00_how_to_use_dataform_well }
---

* TOC
{:toc}

## Context

백필은 과거 구간을 다시 계산해 채우는 작업이다. 일반 배치와 달리 누군가 이미 보고에 쓴 숫자를 바꾸고, 정기 배치가 쓰고 있는 테이블에 같이 쓴다. 하루치 비용도 날짜 수만큼 곱해진다.

잘못돼도 에러가 나지 않아서 늦게 발견된다. downstream 테이블을 빠뜨려 upstream과 downstream의 합계가 어긋나거나, 작년 거래를 오늘 환율로 다시 계산하거나, 지난 분기 매출이 바뀐 것을 재무팀이 먼저 알게 되는 식이다.

## Decision

백필은 변경 요청으로 다룬다. 사유, 범위, 실행자를 적고, 숫자가 바뀐다고 미리 알리고, 되돌릴 방법을 준비한 뒤 실행한다. 아래 순서대로 확인한다. 1~3번에서 막히면 실행하지 않는다.

최근 며칠만 다시 돌리고 아직 아무도 쓰지 않은 데이터라면 1, 5, 6번만 확인해도 된다. 생략한 항목은 기록에 남긴다.

## 1. 사유

사유에 따라 무엇이 정상인지가 달라진다. 검증 기준이 여기서 정해지므로 가장 먼저 적는다.

| 사유 | 정상적인 결과 | 의심할 결과 |
|---|---|---|
| 장애 복구 | 비었던 날짜만 채워진다 | 정상이던 날짜의 값이 바뀐다 |
| 로직 변경 | 의도한 만큼 값이 바뀐다 | 아무것도 안 바뀐다 |
| 컬럼 추가 | 새 컬럼만 채워진다 | 기존 컬럼의 값이 바뀐다 |
| 원천 정정 | 정정된 날짜만 바뀐다 | 다른 날짜도 같이 바뀐다 |

- [ ] 사유를 위 넷 중 하나로 정했다. 두 가지가 섞였으면 나눠서 실행한다. 로직 변경과 장애 복구를 한 번에 하면 달라진 값이 어느 쪽 때문인지 알 수 없다.
- [ ] 로직 변경이라면 언제부터 적용할지 업무 담당자가 정했다. 마감이 끝난 분기는 예전 정의로 두는 것이 맞을 수 있다.
- [ ] 장애 복구라면 어느 실행이 어느 날짜를 잘못 썼는지 `_loaded_at`이나 실행 ID로 찾았다. "그즈음 전부"로 잡으면 정상인 날짜까지 다시 쓴다.

## 2. 영향 범위

- [ ] 시작일과 종료일을 양 끝 포함 여부까지 적고 파티션 수를 셌다. `2025-01-01 ~ 2025-12-31, 양 끝 포함, 365개`처럼 적는다.
- [ ] 이 테이블을 읽는 downstream 테이블, 대시보드, 외부 전송을 모두 나열했다. 코드 검색만으로는 부족하다. BI 도구나 사람이 직접 읽는 경우는 쿼리 로그에만 있다.
- [ ] downstream 테이블마다 같이 다시 돌릴지 정했다. 최근 3일만 다시 읽는 증분 모델은 작년 데이터가 바뀌어도 알아채지 못한다.
- [ ] 모델 학습에 쓴 피처 테이블은 다시 쓰지 않는다. 바꾸면 예전 학습 결과를 재현할 수 없다. 새 버전으로 따로 만든다.
- [ ] upstream부터 검증을 끝낸 뒤 downstream을 실행하도록 순서를 정했다.

BigQuery에서 최근 28일 동안 이 테이블을 읽은 쪽을 찾는 쿼리다.

```sql
SELECT
  user_email,
  destination_table.dataset_id AS to_dataset,
  destination_table.table_id AS to_table,
  COUNT(*) AS jobs,
  MAX(creation_time) AS last_read
FROM `region-asia-northeast3`.INFORMATION_SCHEMA.JOBS_BY_PROJECT,
  UNNEST(referenced_tables) AS ref
WHERE creation_time >= TIMESTAMP_SUB(CURRENT_TIMESTAMP(), INTERVAL 28 DAY)
  AND ref.dataset_id = 'mart'
  AND ref.table_id = 'fct_daily_sales'
GROUP BY 1, 2, 3
ORDER BY jobs DESC;
```

다른 프로젝트에서 읽는 경우는 나오지 않는다. 조직 단위 뷰를 볼 권한이 있으면 `JOBS_BY_ORGANIZATION`에서 찾는다.

## 3. Point-in-time 조인

과거를 다시 계산하면서 오늘의 환율, 오늘의 조직도, 오늘의 상품 분류를 쓰면 당시에 없던 정보가 섞인다. 에러는 나지 않는다.

- [ ] 조인하는 테이블 중 시간에 따라 바뀌는 것을 골라냈다. 환율, 등급, 조직, 카테고리, 세율이 대표적이다.
- [ ] 그 값들을 거래 시점 기준으로 조인한다.
- [ ] 이력이 없으면 백필하지 않는다. 현재 등급만 남아 있다면 작년 고객의 당시 등급은 알 수 없다. 현재 값으로 채우는 대신 과거는 그대로 두고 새 로직은 정한 날짜부터 적용한다.
- [ ] 원천 데이터가 그 구간만큼 남아 있는지 확인했다. 보관 기간이 지났으면 있는 날짜까지만 가능하다.

```sql
SELECT
  o.order_date,
  o.amount * fx.rate_to_krw AS amount_krw,
  t.tier
FROM silver.orders AS o
JOIN silver.fx_rate AS fx
  ON fx.currency = o.currency
 AND fx.rate_date = o.order_date
LEFT JOIN silver.customer_tier_history AS t
  ON t.customer_id = o.customer_id
 AND o.ordered_at >= t.valid_from
 AND o.ordered_at < COALESCE(t.valid_to, TIMESTAMP '9999-12-31');
```

환율은 `JOIN`이라서 휴일처럼 환율이 없는 날의 주문은 빠진다. 휴일에는 직전 영업일 환율을 채운 테이블을 써야 한다.

이력을 남기는 테이블을 만드는 방법은 [메달리언 실전 패턴](/concept/data-architect/03_medallion_advanced_patterns/)의 SCD2 부분에 있다.

## 4. 시간과 비용

- [ ] 데이터가 많은 날과 보통 날을 하나씩 실제로 돌려 시간과 스캔량을 쟀다.
- [ ] 거기에 파티션 수를 곱했다. 하루치가 5분이면 365일은 순서대로 30시간이고, 동시에 3개씩 돌리면 10시간이다.
- [ ] downstream 테이블의 비용도 더했다. downstream이 다섯 개면 원래 비용보다 클 수 있다.
- [ ] 정기 배치와 자원을 나눠 쓰는지 확인했다. BigQuery에서 슬롯을 예약해 쓴다면 비용은 그대로여도 아침 배치가 밀린다. 별도 예약을 쓰거나 한가한 시간에 돌린다.
- [ ] 원천이 운영 DB나 외부 API라면 허용되는 요청량을 확인했다.

날짜별로 365번 실행하는 것이 항상 맞지는 않다. 원천이 날짜로 파티션돼 있지 않으면 하루치를 만들 때마다 전체를 스캔하므로 비용이 365배가 된다. 이때는 한 달이나 전체를 한 쿼리로 계산하는 편이 낫다.

## 5. 실행

- [ ] 같은 날짜를 두 번 돌려도 결과가 같다. `INSERT`만 하는 작업이면 재시도할 때 중복이 생긴다. 이것부터 고친다.
- [ ] 정기 배치와 같은 파티션을 동시에 쓰지 않는다. 정기 배치가 최근 며칠을 다시 읽는다면 그 구간까지 겹치는지 본다.
- [ ] 작은 단위로 나눠 실행하고 끝난 구간을 기록한다. 300번째에서 실패하면 301번째부터 이어서 할 수 있어야 한다.
- [ ] 전체를 돌리기 전에 한 구간만 돌려 6번 검증까지 마쳤다.

Airflow 3에서는 `airflow backfill create`를 쓴다. Airflow 2의 `airflow dags backfill`과 이름과 옵션이 다르다.

```bash
airflow backfill create --dag-id sales_mart \
  --from-date 2025-01-01 \
  --to-date 2025-12-31 \
  --reprocess-behavior completed \
  --max-active-runs 3 \
  --dry-run
```

`--reprocess-behavior`를 확인해야 한다. `none`은 이미 실행 기록이 있는 날짜를 건너뛴다. 로직을 바꿔서 성공했던 날짜를 다시 계산하려는데 이 값이 `none`이면 아무것도 안 하고 끝난다. 이때는 `completed`가 필요하다. 실패한 날짜만 다시 돌리려면 `failed`를 쓴다.

`--dry-run`으로 나온 날짜 목록이 2번에서 센 파티션 수와 맞는지 확인한 뒤 빼고 실행한다. 백필의 `--max-active-runs`는 DAG에 설정한 값과 별개로 적용되므로 정기 실행과 합친 동시 실행 수를 계산해야 한다.

DAG 코드에서 `CURRENT_DATE`나 `datetime.now()`를 쓰고 있으면 어떤 날짜로 백필해도 오늘 데이터를 처리한다. 실행 날짜를 인자로 받는지 미리 검색해 본다.

dbt에서는 날짜 범위를 변수로 넘기거나 `microbatch` 전략을 쓴다. `--full-refresh`는 테이블을 처음부터 다시 만들기 때문에, 원천의 보관 기간이 테이블보다 짧으면 오래된 데이터를 잃는다. Dataform에서도 같은 일이 생긴다. 막는 설정은 [Dataform 글](/concept/data-engineering/00_how_to_use_dataform_well/)에 적었다.

## 6. 검증

- [ ] 실행하기 전에 날짜별 건수와 금액 합계를 저장했다. 덮어쓰고 나면 만들 수 없다.
- [ ] 바뀐 날짜와 크기가 1번 표의 정상적인 결과와 맞는다.
- [ ] 하루 이상은 행 단위로 비교했다. 합계가 같아도 한 고객의 매출이 다른 고객에게 옮겨 갔을 수 있다.
- [ ] 백필한 구간과 안 한 구간의 경계에서 지표가 튀지 않는다. 튄다면 백필과 정기 배치의 로직이 다른 것이다.
- [ ] downstream 테이블의 합계가 upstream과 맞는다.

```sql
CREATE TABLE ops.baseline_fct_daily_sales AS
SELECT order_date, COUNT(*) AS row_cnt, SUM(amount_krw) AS amt_sum
FROM mart.fct_daily_sales
WHERE order_date BETWEEN '2025-01-01' AND '2025-12-31'
GROUP BY order_date;
```

```sql
WITH after_run AS (
  SELECT order_date, COUNT(*) AS row_cnt, SUM(amount_krw) AS amt_sum
  FROM mart.fct_daily_sales__backfill
  WHERE order_date BETWEEN '2025-01-01' AND '2025-12-31'
  GROUP BY order_date
)
SELECT
  order_date,
  COALESCE(b.row_cnt, 0) AS before_cnt,
  COALESCE(a.row_cnt, 0) AS after_cnt,
  COALESCE(a.amt_sum, 0) - COALESCE(b.amt_sum, 0) AS amt_diff
FROM ops.baseline_fct_daily_sales AS b
FULL OUTER JOIN after_run AS a USING (order_date)
WHERE b.row_cnt IS DISTINCT FROM a.row_cnt
   OR b.amt_sum IS DISTINCT FROM a.amt_sum
ORDER BY order_date;
```

그냥 `JOIN`으로 비교하면 비어 있다가 채워진 날짜와 있다가 사라진 날짜가 결과에서 빠진다. 장애 복구에서는 그 날짜를 봐야 하므로 `FULL OUTER JOIN`을 쓴다.

## 7. 롤백

- [ ] 되돌리는 명령을 미리 적고 작은 테이블로 한 번 실행해 봤다.
- [ ] 어떤 상황이면 되돌릴지와 누가 정할지 합의했다.
- [ ] 백업을 다음 월 마감이 끝날 때까지 보관한다. BigQuery 타임 트래블은 기본이자 최대가 7일이라, 월말에 발견한 문제는 되돌리지 못한다.

중요한 테이블이면 별도 테이블에 백필하고 검증한 다음 바꾼다. 원본은 교체하는 순간까지 그대로다.

```sql
-- 1. 백업. 원본과 달라진 부분만 저장 비용이 든다
CREATE SNAPSHOT TABLE ops.fct_daily_sales_20260407
CLONE mart.fct_daily_sales
OPTIONS (expiration_timestamp = TIMESTAMP_ADD(CURRENT_TIMESTAMP(), INTERVAL 45 DAY));

-- 2. 작업용 복사본. 이 테이블에 백필하고 6번 검증을 한다
CREATE TABLE mart.fct_daily_sales__backfill
CLONE mart.fct_daily_sales;

-- 3. 교체
CREATE OR REPLACE TABLE mart.fct_daily_sales
COPY mart.fct_daily_sales__backfill;

-- 되돌리기
CREATE OR REPLACE TABLE mart.fct_daily_sales
COPY ops.fct_daily_sales_20260407;
```

`ALTER TABLE ... RENAME`을 두 번 써서 바꾸는 방법도 있지만, 두 문장 사이에 테이블이 없는 순간이 생긴다. 그때 들어온 쿼리는 실패한다. 이름을 바꾸면 검색 인덱스와 벡터 인덱스도 지워진다.

2번과 3번 사이에 정기 배치가 돌면 그날 데이터는 원본에만 들어간다. 그대로 교체하면 어제 매출이 사라진다. 교체할 때까지 정기 배치를 멈추거나, 교체 직전에 최근 날짜를 작업용 테이블에 다시 반영한다. 되돌릴 때도 같은 문제가 있다. 스냅샷을 뜬 뒤에 들어온 날짜는 다시 적재해야 한다.

교체한 뒤에는 row-level access policy와 권한이 그대로인지 확인한다.

## 8. 공지와 기록

- [ ] 실행 전에 언제, 어느 구간의, 어떤 숫자가, 얼마나 바뀌는지 알렸다. 시험 실행에서 나온 실제 차이를 같이 적는다.
- [ ] 정의가 바뀌었다면 예전 값과 새 값을 한동안 함께 보여 준다.
- [ ] 실행 이력을 남겼다.
- [ ] 백필이 필요했던 원인을 고쳤다. 안 고치면 다음 달에 다시 한다.

공지는 이 정도면 된다.

> 4월 7일 14시에 2025년 일별 매출을 다시 계산합니다. 환불이 결제일이 아니라 환불일에서 빠지던 문제를 고칩니다. 연간 합계는 그대로이고 월별로는 최대 0.8% 달라집니다. 예전 값은 5월 22일까지 `ops.fct_daily_sales_20260407`에서 볼 수 있습니다.

```sql
CREATE TABLE IF NOT EXISTS ops.backfill_log (
  target_table  STRING,
  reason_type   STRING OPTIONS (description = 'recovery / logic_change / new_column / source_fix'),
  reason_detail STRING,
  range_start   DATE,
  range_end     DATE OPTIONS (description = '포함'),
  executed_by   STRING,
  executed_at   TIMESTAMP,
  bytes_billed  INT64,
  backup_table  STRING
);
```

## Consequences

작은 백필에도 준비 시간이 든다. 대신 숫자가 왜 바뀌었는지 나중에 답할 수 있고, 잘못됐을 때 되돌릴 수 있다.

어디까지 소급할지, 마감된 숫자를 바꿔도 되는지는 그 숫자를 쓰는 조직이 정해야 한다. 실행 날짜를 인자로 받지 않거나 두 번 돌리면 중복이 생기는 파이프라인은 백필하기 전에 먼저 고친다.

## Alternatives Considered

**정기 배치를 다시 돌리는 것과 똑같이 다룬다.** 가장 빠르지만 downstream 테이블, 시점 문제, 공지가 빠진다. 아무도 쓰지 않은 최근 며칠에만 쓴다.

**오케스트레이터의 백필 기능에 맡긴다.** 실행과 재시도는 맡길 수 있다. 다시 계산해도 되는 구간인지는 도구가 알지 못한다.

**매일 전체를 최신 로직으로 다시 만든다.** 데이터가 작고 과거 값이 바뀌어도 되면 좋은 방법이다. 백필이라는 작업 자체가 없어진다. 마감이 있는 재무 데이터에는 쓸 수 없다.

## 참고

- Apache Airflow, [Backfill](https://airflow.apache.org/docs/apache-airflow/stable/core-concepts/backfill.html)
- BigQuery, [Table snapshots](https://cloud.google.com/bigquery/docs/table-snapshots-intro), [Time travel](https://cloud.google.com/bigquery/docs/time-travel)

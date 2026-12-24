---
layout  : concept
title   : 메달리언 레이어 무엇을 어디에 둘 것인가
date    : 2025-10-23 00:00:00 +0900
updated : 2025-12-04 00:00:00 +0900
tag     : data-architect data-architecture design-pattern medallion
toc     : true
comment : true
public  : true
parent  : [[/data-architect]]
latex   : true
status  : complete
relations:
  - { type: references, target: /concept/data-architect/03_medallion_advanced_patterns }
  - { type: references, target: /adr/data-engineering/2026-003-backfill-checklist }
confidence     : medium
---

* TOC
{:toc}

메달리언 구조를 쓰다 보면 레이어 정의보다 개별 변환의 위치를 두고 의견이 갈린다. 통화 환산은 Silver에 둘 수도 있고 Gold에 둘 수도 있다. 세션화나 여러 팀이 같이 쓰는 GMV도 마찬가지다.

아래 예제는 카드사가 매일 보내는 결제 원장 파일이고, SQL은 BigQuery 문법으로 썼다.

## Bronze: 다시 받아도 되살릴 수 없는 것만 붙인다

Bronze에는 원본과 적재 메타데이터만 둔다. 어떤 컬럼까지 붙여도 되는지는 소스 파일을 다시 받았을 때 그 값을 복원할 수 있느냐로 정한다.

`_ingested_at`, `_source_file`, `_batch_id`는 복원할 수 없다. 언제 어떤 파일로 들어왔는지는 적재하는 순간에만 알 수 있으니 붙여 둔다. 상태 코드 변환이나 금액 보정은 원본만 있으면 언제든 다시 계산할 수 있으므로 Silver로 미룬다.

### 원본을 거르지 않는다

원장에 금액이 음수인 행이 섞여 있으면 적재할 때 `WHERE amount > 0`을 붙이기 쉽다.

```sql
-- 이렇게 하면 안 된다
INSERT INTO `proj.bronze.card_transactions`
SELECT * FROM `proj.landing.card_transactions_raw`
WHERE amount > 0;
```

음수 행은 오류일 수도 있고, 카드사가 부분취소를 음수로 표현한 것일 수도 있다. 적재 시점에는 구분할 근거가 없다. 나중에 정산 담당자가 "우리 건수가 카드사 원장보다 적다"고 물어올 때, 걸러낸 행이 어디에도 없으면 답할 수가 없다. 전량을 넣고 판단은 Silver에 맡긴다.

### 같은 파일이 두 번 와도 결과가 같아야 한다

네트워크 장애로 같은 원장 파일이 두 번 전송되는 일은 흔하다. `INSERT`로만 적재하면 거래가 두 벌 쌓이고, 위쪽 지표가 전부 두 배가 된다. 키를 맞춰 `MERGE`하면 막을 수 있다.

```sql
MERGE `proj.bronze.card_transactions` T
USING (
  SELECT txn_id, card_no, amount, status, txn_at, _source_file
  FROM `proj.landing.card_transactions_raw`
  WHERE _batch_id = @batch_id
) S
ON  T._batch_id = @batch_id
AND T.txn_id    = S.txn_id
AND T.status    = S.status
WHEN NOT MATCHED THEN
  INSERT (txn_id, card_no, amount, status, txn_at, _source_file, _batch_id, _ingested_at)
  VALUES (S.txn_id, S.card_no, S.amount, S.status, S.txn_at, S._source_file,
          @batch_id, CURRENT_TIMESTAMP());
```

이 쿼리가 멱등한지는 `@batch_id`를 어떻게 만드느냐에 달렸다. 적재할 때마다 새 UUID를 발급하면 두 번째 전송은 다른 배치로 취급되고, 거래는 다시 두 벌이 된다. `cardA_20250623_01`처럼 카드사, 영업일, 회차로 만들어서 같은 파일이면 항상 같은 값이 나와야 한다. 같은 이유로 `_ingested_at`을 매칭 키에 넣으면 안 된다. 적재할 때마다 값이 달라지기 때문이다.

키에 `status`를 넣은 이유는 승인과 취소가 같은 `txn_id`로 들어오는 원장이 있어서다. 빼면 취소 행이 에러 없이 빠진다. 자기 소스에서 한 행을 유일하게 만드는 조합이 무엇인지는 원장 명세로 확인해야 한다.

## Silver와 Gold를 나누는 기준

대부분의 변환은 아래 기준으로 위치가 정해진다.

**A. 쓰는 곳이 몇 군데인가.** 여러 마트가 같은 결과를 본다면 Silver에 한 번만 둔다. 한 군데뿐이면 그 마트 안에 둬도 된다.

**B. fact인가, metric인가.** "이 결제는 취소됐다", "이 둘은 같은 고객이다"는 fact라서 Silver에 둔다. "이번 달 취소율은 3%다"는 fact를 집계한 metric이라 Gold에 둔다.

**C. 비즈니스 정의가 바뀌면 같이 바뀌는가.** 부서마다 다르거나 분기마다 손보는 로직이면 Gold다. Silver에 넣으면 정의가 바뀔 때마다 모든 downstream이 영향을 받는다.

**D. 조인의 목적이 무엇인가.** 소스마다 다른 고객 번호를 하나로 묶는 조인(identity resolution)은 Silver, 분석하기 편하게 dimension을 붙이는 조인은 Gold다.

카드 결제에 적용하면 이렇게 나뉜다.

```sql
-- Silver: 카드사마다 다른 코드를 하나로 맞춘다 (B: fact)
CREATE OR REPLACE TABLE `proj.silver.transactions` AS
SELECT
  txn_id,
  txn_at,
  CASE
    WHEN status IN ('CNCL', 'CNCL_REQ') THEN 'cancelled'
    WHEN status = 'APPR'                THEN 'approved'
    ELSE 'unknown'
  END AS txn_status,
  amount
FROM `proj.bronze.card_transactions`
-- 같은 거래의 승인·취소 행 중 마지막 상태만 남긴다
QUALIFY ROW_NUMBER() OVER (PARTITION BY txn_id ORDER BY txn_at DESC, _ingested_at DESC) = 1;

-- Gold: 집계한다 (B: metric)
SELECT
  DATE(txn_at, 'Asia/Seoul') AS dt,
  SAFE_DIVIDE(COUNTIF(txn_status = 'cancelled'), COUNT(*)) AS cancel_rate
FROM `proj.silver.transactions`
GROUP BY dt;
```

`CNCL_REQ`를 취소로 볼지는 따져 볼 문제다. 요청만 되고 아직 확정되지 않은 건을 취소로 세는지는 회계와 합의해야 한다. 이런 결정은 코드에 주석으로라도 남겨 둔다.

### 기준끼리 부딪힐 때

네 기준이 서로 다른 레이어를 가리키는 변환도 있다.

| 변환 | 갈리는 지점 | 결론 |
|------|------------|------|
| 세 마트가 같이 쓰는 GMV | A는 Silver, B는 Gold | Gold. 단 마트마다 만들지 않고 공용 metric 테이블로 한 번만 정의한다 |
| 통화 환산 | 환율 기준이 하나인가 | 거래일 환율로 고정이면 Silver. 월말 환율 같은 회계 기준이 따로 있으면 그쪽은 Gold |
| 세션화 | 30분이라는 기준을 모두 받아들이는가 | 합의됐으면 Silver. 마케팅과 프로덕트가 다른 값을 쓰면 Silver에는 원본 이벤트만 두고 Gold에서 각자 자른다 |
| VIP 여부 | fact처럼 보이지만 계산 기준이 있는 값이다 | 멤버십 시스템이 부여한 등급이면 Silver. "최근 90일 50만 원 이상"처럼 우리가 계산하는 기준이면 Gold |

이럴 때는 B와 C를 우선한다. 같은 결과를 여러 번 저장하는 비용보다, 정의가 바뀌었을 때 고칠 곳이 늘어나는 비용이 크기 때문이다. GMV는 쓰는 곳이 셋이어도 metric이고 정의가 바뀔 수 있으니 Gold에 둔다. 공용 metric 테이블을 나누는 방법은 [메달리언 실전 패턴과 안티패턴](/concept/data-architect/03_medallion_advanced_patterns/)의 Gold 2-Tier에 있다.

## 레이어 간 의존 관계

### 역방향 참조와 건너뛰기

의존은 Bronze, Silver, Gold 순서로만 흐른다. Gold에서 계산한 고객 등급을 Silver의 고객 테이블이 다시 읽으면 순환 참조가 생긴다. 무엇을 먼저 돌려도 한쪽은 어제 값을 보고, 재처리 순서에 따라 결과가 달라진다. 이럴 때는 등급 계산을 별도 테이블로 빼서 양쪽이 그걸 읽게 한다.

Gold가 Silver를 건너뛰고 Bronze를 읽는 것도 막아야 한다. 급하게 만든 리포트가 `bronze.card_transactions`의 `status`를 바로 집계하고 있으면 카드사가 코드 체계를 바꿀 때 문제가 된다. Silver를 읽는 마트들은 `CASE` 문 하나만 고치면 되지만 이 리포트는 에러 없이 틀린 숫자를 낸다. Gold 쿼리의 `FROM`에 `bronze`가 들어가면 CI에서 실패하게 해 두는 편이 리뷰에서 찾는 것보다 확실하다.

### 증분 처리에서 누락되는 행

데이터가 커지면 매번 전부 다시 만들 수 없어서, 마지막으로 처리한 시각 이후만 읽게 된다.

```sql
WHERE _ingested_at > (SELECT MAX(_ingested_at) FROM `proj.silver.transactions_raw`)
```

이 조건으로는 빠지는 행이 생긴다. 적재 잡 두 개가 동시에 돌면 먼저 시작한 잡이 나중에 커밋할 수 있다. 10:00에 시작해 10:07에 커밋한 행의 `_ingested_at`은 10:00이다. 그사이 10:05짜리 행까지 이미 처리했다면 10:00 행은 다시는 읽히지 않는다. 범위를 한두 시간 겹쳐 읽고 키로 `MERGE`하면 막을 수 있다. 겹친 만큼 더 읽지만 결과는 같다.

로직을 바꿔서 과거까지 새로 계산해야 한다면 증분이 아니라 백필 문제다. 이때 확인할 것은 [백필 체크리스트](/adr/data-engineering/2026-003-backfill-checklist/)에 따로 정리했다.

## 품질 검사를 어디에 거는가

검사는 다음 레이어로 넘어가기 직전에 건다. 이미 적재한 뒤에 검사하면, 실패를 알았을 때는 downstream이 그 데이터를 읽은 뒤일 수 있다.

검사가 실패하면 전체를 멈추거나 문제 행만 빼고 진행한다. 어느 쪽으로 할지는 지표가 얼마나 틀어지는지를 보고 정한다. `txn_id`가 비었거나 중복이거나 모르는 상태 코드가 들어왔다면 취소율과 매출을 믿을 수 없으니 멈춘다. 가맹점 업종이 비어 있는 정도라면 그 행만 따로 빼 두고 나머지는 보낸다.

```sql
-- staged: 이번 배치를 변환해 둔 임시 테이블. 아직 silver에 반영하지 않았다
IF EXISTS (
  SELECT 1 FROM `proj.silver._staged_transactions`
  WHERE txn_id IS NULL OR txn_status = 'unknown'
) OR EXISTS (
  SELECT txn_id FROM `proj.silver._staged_transactions`
  GROUP BY txn_id HAVING COUNT(*) > 1
) THEN
  RAISE USING MESSAGE = 'silver.transactions: 식별자 누락·중복 또는 미등록 상태 코드';
END IF;

-- 업종 누락은 quarantine 테이블로 빼고, 나머지는 진행한다
INSERT INTO `proj.silver.transactions_quarantine`
SELECT *, 'merchant_category_missing' AS _reason, CURRENT_TIMESTAMP() AS _quarantined_at
FROM `proj.silver._staged_transactions`
WHERE merchant_category IS NULL;
```

`RAISE`는 스크립트를 거기서 끝낸다. 알림만 보내고 다음 문장으로 넘어가면 틀린 데이터가 Gold까지 간다.

quarantine 테이블은 만들어 놓고 아무도 안 보는 경우가 많다. 건수가 며칠째 늘고 있어도 모른다. 최소한 일별 quarantine 건수에 알림을 걸고, 누가 처리할지 이름을 정해 둔다. 맡을 사람이 없으면 quarantine을 두지 말고 전체를 멈춘다.

## 세 단계가 다 필요한가

소스가 하나고 쓰는 마트도 하나라면 Silver가 `SELECT *`에 가까워진다. 그럴 때는 Bronze와 Gold만 두고 시작해도 된다. 쓰는 마트가 하나 더 생기거나 소스가 하나 더 붙는 시점에 공통 부분을 Silver로 뺀다. Bronze는 처음부터 둔다. 소스가 지난 파일을 다시 주지 않으면 원본을 복구할 방법이 없다.

## 참고

- Databricks, [What is a medallion architecture?](https://www.databricks.com/glossary/medallion-architecture)
- Google Cloud, [BigQuery procedural language: RAISE](https://cloud.google.com/bigquery/docs/reference/standard-sql/procedural-language)

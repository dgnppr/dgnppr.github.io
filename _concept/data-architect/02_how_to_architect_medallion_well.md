---
layout  : concept
title   : 메달리언 레이어 무엇을 어디에 둘 것인가
date    : 2026-06-23 00:00:00 +0900
updated : 2026-12-25 00:00:00 +0900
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

Bronze, Silver, Gold의 정의를 외우는 데는 5분이면 된다. 막히는 건 그다음이다. 통화 환산은 Silver인가 Gold인가. 세션화는? 세 팀이 같이 쓰는 GMV는? 정의만으로는 답이 안 나온다.

이 글은 변환 하나를 놓고 어느 레이어에 둘지 정하는 기준을 다룬다. 레이어의 정의는 안다고 가정한다. 예시는 카드사가 매일 보내는 결제 원장 파일이고, SQL은 BigQuery 문법이다.

## Bronze: 다시 받아도 되살릴 수 없는 것만 붙인다

Bronze에는 원본과 적재 메타데이터만 둔다. 어떤 컬럼을 붙여도 되는지 헷갈리면 이렇게 물어보면 된다. 소스 파일을 다시 받았을 때 이 값을 복원할 수 있는가?

`_ingested_at`, `_source_file`, `_batch_id`는 복원할 수 없다. 언제 어떤 파일로 들어왔는지는 적재하는 순간에만 알 수 있다. 그래서 붙인다. 상태 코드 변환이나 금액 보정은 원본만 있으면 언제든 다시 계산할 수 있다. 그래서 Bronze에서 하지 않는다.

### 원본을 거르지 않는다

원장에 금액이 음수인 행이 섞여 있다고 하자. 적재하면서 `WHERE amount > 0`을 붙이고 싶어진다.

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

이 쿼리가 멱등한지는 `@batch_id`를 어떻게 만드느냐에 달렸다. 적재할 때마다 새 UUID를 발급하면 두 번째 전송은 다른 배치로 취급되고, 거래는 다시 두 벌이 된다. `cardA_20260623_01`처럼 카드사, 영업일, 회차로 만들어서 같은 파일이면 항상 같은 값이 나와야 한다. 같은 이유로 `_ingested_at`을 매칭 키에 넣으면 안 된다. 적재할 때마다 값이 달라지기 때문이다.

키에 `status`를 넣은 이유는 승인과 취소가 같은 `txn_id`로 들어오는 원장이 있어서다. 빼면 취소 행이 조용히 버려진다. 자기 소스에서 한 행을 유일하게 만드는 조합이 무엇인지는 원장 명세로 확인해야 한다.

## Silver와 Gold: 네 가지 질문

여기서부터 판단이 갈린다. 네 가지를 물어보면 대부분 정리된다.

**A. 쓰는 곳이 몇 군데인가.** 여러 마트가 같은 결과를 본다면 Silver에 한 번만 둔다. 한 군데뿐이면 그 마트 안에 둬도 된다.

**B. "무엇인가"인가, "얼마인가"인가.** "이 결제는 취소됐다", "이 둘은 같은 고객이다"는 사실을 맞추는 일이라 Silver다. "이번 달 취소율은 3%다"는 세는 일이라 Gold다.

**C. 비즈니스 정의가 바뀌면 같이 바뀌는가.** 부서마다 다르거나 분기마다 손보는 로직이면 Gold다. Silver에 넣으면 정의가 바뀔 때마다 모든 하류가 영향을 받는다.

**D. 조인이 신원을 합치는가, 화면을 조립하는가.** 흩어진 고객 번호를 하나로 묶는 조인은 Silver, 분석하기 편하게 차원을 옆에 붙이는 조인은 Gold다.

카드 결제에 적용하면 이렇게 나뉜다.

```sql
-- Silver: 카드사마다 다른 코드를 하나로 맞춘다 (B: 무엇인가)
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

-- Gold: 센다 (B: 얼마인가)
SELECT
  DATE(txn_at, 'Asia/Seoul') AS dt,
  SAFE_DIVIDE(COUNTIF(txn_status = 'cancelled'), COUNT(*)) AS cancel_rate
FROM `proj.silver.transactions`
GROUP BY dt;
```

`CNCL_REQ`를 취소로 볼지는 따져 볼 문제다. 요청만 되고 아직 확정되지 않은 건을 취소로 세는지는 회계와 합의해야 한다. 이런 결정은 코드에 주석으로라도 남겨 둔다.

### 질문끼리 답이 다를 때

네 질문이 서로 다른 답을 주는 경우가 있다. 실제로 논쟁이 되는 건 이런 변환들이다.

| 변환 | 갈리는 지점 | 결론 |
|------|------------|------|
| 세 마트가 같이 쓰는 GMV | A는 Silver, B는 Gold | Gold. 단 마트마다 만들지 않고 공용 지표 테이블로 한 번만 정의한다 |
| 통화 환산 | 환율 기준이 하나인가 | 거래일 환율로 고정이면 Silver. 월말 환율 같은 회계 기준이 따로 있으면 그쪽은 Gold |
| 세션화 | 30분이라는 기준을 모두 받아들이는가 | 합의됐으면 Silver. 마케팅과 프로덕트가 다른 값을 쓰면 Silver에는 원본 이벤트만 두고 Gold에서 각자 자른다 |
| VIP 여부 | 사실처럼 보이지만 정의다 | 멤버십 시스템이 부여한 등급이면 Silver. "최근 90일 50만 원 이상"처럼 우리가 계산하는 기준이면 Gold |

부딪히면 B와 C를 먼저 본다. A는 저장 위치를 줄이는 기준이고, B와 C는 정의가 바뀔 때 어디까지 고쳐야 하는지를 정하는 기준이다. 나중에 비용이 큰 쪽은 후자다. GMV는 쓰는 곳이 셋이어도 "얼마"이고 정의가 바뀔 수 있으니 Gold에 둔다. 공용 지표 테이블을 어떻게 나누는지는 [메달리언 실전 패턴과 안티패턴](/concept/data-architect/03_medallion_advanced_patterns/)의 Gold 2-Tier에서 다룬다.

## 레이어 사이로 데이터를 흘릴 때

### 역방향 참조와 건너뛰기

의존은 Bronze, Silver, Gold 순서로만 흐른다. Gold에서 계산한 고객 등급을 Silver의 고객 테이블이 다시 읽으면 순환이 생긴다. 무엇을 먼저 돌려도 한쪽은 어제 값을 보고, 재처리 순서에 따라 결과가 달라진다. 이럴 때는 등급 계산을 별도 테이블로 빼서 양쪽이 그걸 읽게 한다.

Gold가 Silver를 건너뛰고 Bronze를 읽는 것도 막아야 한다. 리포트 하나가 급해서 `bronze.card_transactions`의 `status`를 바로 집계했다고 하자. 카드사가 코드 체계를 바꾸면 Silver를 읽는 마트들은 `CASE` 문 하나만 고치면 되는데, 이 리포트는 에러도 없이 틀린 숫자를 낸다. Gold 쿼리의 `FROM`에 `bronze`가 들어가면 CI에서 실패하게 해 두는 편이 리뷰에서 찾는 것보다 확실하다.

### 증분 처리에서 새는 행

데이터가 커지면 매번 전부 다시 만들 수 없어서, 마지막으로 처리한 시각 이후만 읽게 된다.

```sql
WHERE _ingested_at > (SELECT MAX(_ingested_at) FROM `proj.silver.transactions_raw`)
```

이 조건에는 구멍이 있다. 적재 잡 두 개가 동시에 돌면 먼저 시작한 잡이 나중에 커밋할 수 있다. 10:00에 시작해 10:07에 커밋한 행의 `_ingested_at`은 10:00이다. 그사이 10:05짜리 행까지 이미 처리했다면 10:00 행은 다시는 읽히지 않는다. 범위를 한두 시간 겹쳐 읽고 키로 `MERGE`하면 막을 수 있다. 겹친 만큼 더 읽지만 결과는 같다.

로직을 바꿔서 과거까지 새로 계산해야 한다면 증분이 아니라 백필 문제다. 이때 확인할 것은 [백필 체크리스트](/adr/data-engineering/2026-003-backfill-checklist/)에 따로 정리했다.

## 품질 검사를 어디에 거는가

검사는 다음 레이어로 넘어가기 직전에 건다. 이미 적재한 뒤에 검사하면, 실패를 알았을 때는 하류가 그 데이터를 읽은 뒤일 수 있다.

어떤 검사가 실패했을 때 무엇을 할지는 둘 중 하나다. 전체를 멈추거나, 문제 행만 빼고 진행한다. 기준은 그 문제가 숫자를 얼마나 틀리게 만드느냐다. `txn_id`가 비었거나 중복이거나 모르는 상태 코드가 들어왔다면 취소율과 매출을 믿을 수 없으니 멈춘다. 가맹점 업종이 비어 있는 정도라면 그 행만 따로 빼 두고 나머지는 보낸다.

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

-- 업종 누락은 격리하고, 나머지는 진행한다
INSERT INTO `proj.silver.transactions_quarantine`
SELECT *, 'merchant_category_missing' AS _reason, CURRENT_TIMESTAMP() AS _quarantined_at
FROM `proj.silver._staged_transactions`
WHERE merchant_category IS NULL;
```

`RAISE`는 스크립트를 거기서 끝낸다. 알림만 보내고 다음 문장으로 넘어가면 검사를 한 의미가 없다.

격리 테이블은 만들어 놓고 아무도 안 보는 경우가 많다. 건수가 며칠째 늘고 있어도 모른다. 최소한 일별 격리 건수에 알림을 걸고, 누가 처리할지 이름을 정해 둔다. 그럴 사람이 없다면 격리하지 말고 멈추는 편이 낫다.

## 세 단계가 다 필요한가

소스가 하나고 쓰는 마트도 하나라면 Silver가 `SELECT *`에 가까워진다. 그럴 때는 Bronze와 Gold만 두고 시작해도 된다. 두 번째 소비처가 생기거나 소스가 하나 더 붙는 시점에 공통 부분을 Silver로 뺀다. 반대로 Bronze는 처음부터 있어야 한다. 원본은 나중에 만들 수 없다.

변환을 추가할 때 확인하는 순서를 적으면 이렇다.

1. 원본만으로 다시 만들 수 있는 값인가. 그렇다면 Bronze에 두지 않는다.
2. 세는 일인가, 정의가 바뀔 수 있는가. 둘 중 하나라도 그렇다면 Gold다.
3. 같은 지표가 이미 다른 Gold에 있는가. 있으면 새로 만들지 말고 그걸 읽는다.
4. 나머지는 Silver다. 쓰는 곳이 하나뿐이면 마트 안에 둬도 된다.

## 참고

- Databricks, [What is a medallion architecture?](https://www.databricks.com/glossary/medallion-architecture)
- Google Cloud, [BigQuery procedural language: RAISE](https://cloud.google.com/bigquery/docs/reference/standard-sql/procedural-language)

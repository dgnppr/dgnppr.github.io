---
layout  : concept
title   : Dataform을 잘 사용하는 방법
date    : 2026-06-26 00:00:00 +0900
updated : 2026-12-24 00:00:00 +0900
tag     : dataform bigquery sql data-engineering
toc     : true
comment : true
latex   : true
status  : complete
public  : true
parent  : [[/data-engineering]]
relations:
  - { type: references, target: /concept/data-architect/02_how_to_architect_medallion_well }
  - { type: references, target: /concept/data-architect/03_medallion_advanced_patterns }
confidence     : medium
valid_from     : 2026-06-26
---

{% raw %}
* TOC
{:toc}

Dataform은 BigQuery용 SQL 변환 도구다. `.sqlx` 파일에 `SELECT`를 쓰고 다른 테이블을 `ref()`로 부르면, 실행 순서를 정하고 테이블을 만들고 검사까지 돌려 준다.

그런데 증분 테이블로 바꿔도 스캔 비용이 그대로거나, assertion이 실패했는데 downstream 마트가 갱신되거나, SCD2 테이블에 현재 행이 두 개씩 생기는 경우가 있다. 기본 동작을 잘못 알고 쓰면 생기는 문제들이다. (Dataform core 3.x 기준)

## 파일 하나가 테이블 하나

```sql
config {
  type: "table",
  schema: "mart",
  description: "사용자·일자별 주문 요약",
  tags: ["daily"],
  bigquery: {
    partitionBy: "order_date",
    clusterBy: ["user_id"],
    requirePartitionFilter: true
  }
}

SELECT
  user_id,
  DATE(created_at, 'Asia/Seoul') AS order_date,
  COUNT(*)    AS order_count,
  SUM(amount) AS total_amount
FROM ${ref("stg_orders")}
GROUP BY user_id, order_date
```

`type`은 결과를 어떻게 저장할지 정한다. `view`는 정의만 저장하므로 참조할 때마다 원천을 다시 읽는다. downstream에서 한 번만 읽는 가벼운 정제라면 충분하지만, 마트 다섯 개가 같은 집계 view를 읽으면 그 집계를 다섯 번 한다. 이때는 `table`로 바꾼다. `incremental`은 매번 다시 만들기 부담스러울 때 쓴다.

다른 테이블은 반드시 `ref()`로 부른다. `proj.staging.stg_orders`라고 직접 적으면 Dataform은 의존 관계를 모르고, 개발 환경에서 돌려도 운영 테이블을 읽는다. `resolve()`는 경로만 돌려주고 의존 관계는 만들지 않는다. 순환을 피하려고 일부러 관계를 끊을 때가 아니면 쓸 일이 드물다. 외부에서 적재되는 원천 테이블은 `type: "declaration"`으로 선언해 두고 `ref()`로 부르면 된다.

## 증분 테이블

### 비용이 줄지 않는 증분

증분 테이블은 흔히 이렇게 쓴다.

```sql
config { type: "incremental", uniqueKey: ["event_id"] }

SELECT event_id, event_at, user_id, event_type
FROM ${ref("raw_events")}
${when(incremental(), `WHERE event_at > (SELECT MAX(event_at) FROM ${self()})`)}
```

결과는 맞는데 비용은 거의 안 줄어든다. `raw_events`가 `event_at`으로 파티션돼 있어도 그렇다. BigQuery는 쿼리를 실행하기 전에 상수로 정해지는 조건만 partition pruning에 쓴다. 서브쿼리의 `MAX`는 실행해 봐야 아는 값이라 전체 파티션을 읽는다.

그래서 값을 먼저 변수에 담는다. `pre_operations`에 선언한 변수는 본 쿼리가 시작될 때 이미 값이 정해져 있다.

```sql
config {
  type: "incremental",
  uniqueKey: ["event_id"],
  bigquery: {
    partitionBy: "DATE(event_at)",
    clusterBy: ["user_id"],
    updatePartitionFilter: "event_at >= TIMESTAMP_SUB(CURRENT_TIMESTAMP(), INTERVAL 4 DAY)"
  }
}

pre_operations {
  DECLARE checkpoint DEFAULT (
    ${when(incremental(),
      `SELECT TIMESTAMP_SUB(
         COALESCE(MAX(event_at), TIMESTAMP_SUB(CURRENT_TIMESTAMP(), INTERVAL 30 DAY)),
         INTERVAL 3 DAY)
       FROM ${self()}
       WHERE event_at >= TIMESTAMP_SUB(CURRENT_TIMESTAMP(), INTERVAL 30 DAY)`,
      `SELECT TIMESTAMP '2020-01-01'`)}
  );
}

SELECT event_id, event_at, user_id, event_type
FROM ${ref("raw_events")}
WHERE event_at >= checkpoint
QUALIFY ROW_NUMBER() OVER (PARTITION BY event_id ORDER BY _ingested_at DESC) = 1
```

`COALESCE`는 최근 30일 데이터가 하나도 없을 때를 위한 것이다. `MAX`가 `NULL`이 되면 `event_at >= NULL`은 어떤 행도 통과시키지 않고, 실행은 0행으로 성공한다.

`checkpoint`는 원천에서 읽는 양을 줄이고, `updatePartitionFilter`는 `MERGE`할 때 대상 테이블에서 읽는 양을 줄인다. `uniqueKey`를 지정하면 Dataform이 `MERGE`를 만드는데, 이 필터가 없으면 이벤트 하나를 갱신하려고 대상 테이블 전체를 훑는다.

`updatePartitionFilter`의 범위는 `checkpoint`가 읽는 범위보다 넓어야 한다. 원천에서 5일 전 이벤트를 읽어 왔는데 대상은 4일치만 본다면, 이미 있는 행을 못 찾아서 새 행으로 넣는다. 중복이 생긴다. 파이프라인이 며칠 멈췄다가 다시 도는 날이 위험하다. `checkpoint`는 마지막 적재 시점을 기준으로 뒤로 물러나 있는데 필터는 오늘을 기준으로 4일이기 때문이다. 그런 날은 필터를 넓혀서 한 번 돌리거나 전체를 다시 만든다.

Dataform은 필터 문자열 앞에 대상 테이블의 별칭만 붙여서 `ON` 절에 넣는다. 그래서 반드시 컬럼 이름으로 시작해야 한다. `DATE(event_at) >= ...`처럼 함수로 시작하면 깨진다.

`dataform compile --json`을 실행하면 필터와 쿼리가 어떻게 들어갔는지 볼 수 있다. 실제로 스캔이 줄었는지는 BigQuery job 정보의 `total_bytes_billed`로 확인한다.

### 늦게 오는 데이터

`checkpoint`를 `MAX(event_at)`에서 3일 뒤로 물린 건 늦게 도착하는 이벤트 때문이다. 최댓값 이후만 읽으면, 어제 발생했지만 오늘 도착한 이벤트를 놓친다. 겹쳐 읽는 만큼 같은 행이 다시 들어오므로 `uniqueKey`가 꼭 있어야 한다. 없으면 Dataform은 `INSERT`만 하고 중복이 쌓인다.

source 안의 중복도 직접 없애야 한다. 같은 `event_id`가 한 번의 실행에 두 번 들어 있으면 `MERGE`가 실패한다. 위 쿼리의 `QUALIFY`가 그 역할을 한다.

### 컬럼을 추가했을 때

증분 테이블의 `SELECT`에 컬럼을 추가해도 기본 설정에서는 대상 테이블에 생기지 않는다. `onSchemaChange`의 기본값이 `IGNORE`라서 에러도 안 난다. 자동으로 늘어나길 원하면 `EXTEND`, 스키마가 달라졌을 때 멈추길 원하면 `FAIL`을 지정한다. `SYNCHRONIZE`는 빠진 컬럼을 삭제하므로, 이름만 바꾼 경우에도 옛 컬럼의 데이터가 사라진다.

과거 행까지 새 로직으로 채우려면 `--full-refresh`로 다시 만든다. 이때 원천의 보관 기간을 먼저 확인한다. 원천이 90일만 보관하는데 증분 테이블에는 3년치가 있다면, 다시 만드는 순간 2년 9개월치가 없어진다. 그런 테이블에는 `protected: true`를 명시한다. 3.3 버전은 `protected`를 적지 않으면 켜진 것으로 처리해서, 반대로 `--full-refresh`를 줬는데 다시 만들어지지 않는 경우도 있다. 어느 쪽을 원하는지 명시해 두면 버전에 따라 헷갈릴 일이 없다.

## Assertion이 실패해도 downstream은 돈다

```sql
config {
  type: "table",
  assertions: {
    uniqueKey: ["user_id", "order_date"],
    nonNull: ["user_id", "order_date"],
    rowConditions: ["total_amount >= 0"]
  }
}
```

이렇게 적으면 검사가 자동으로 만들어진다. 그런데 A 테이블의 assertion이 실패해도 A를 읽는 B는 기본적으로 그대로 실행된다. 틀린 데이터로 downstream 마트가 갱신되고, 실행 로그에만 실패가 남는다.

막으려면 B 쪽에서 A의 assertion에 의존한다고 알려야 한다.

```sql
-- mart/revenue_daily.sqlx
config {
  type: "table",
  dependOnDependencyAssertions: true
}

SELECT order_date, SUM(total_amount) AS revenue
FROM ${ref("user_summary")}
GROUP BY order_date
```

모든 테이블에 켜면 사소한 검사 하나가 전체를 세운다. 매출처럼 틀리면 안 되는 마트에만 켜고, 특정 upstream의 검사만 제외하고 싶으면 `dependencies: [{name: "actionB", includeDependentAssertions: false}]`로 뺀다.

assertion은 테이블을 만든 다음에 돈다. 검사가 실패했을 때 그 테이블에는 이미 틀린 데이터가 들어 있다. 사람들이 직접 조회하는 테이블이라면 검사할 테이블과 공개할 테이블을 나누고, 공개 테이블이 검사에 의존하게 만든다. [검증한 다음에 게시하기](/concept/data-architect/03_medallion_advanced_patterns/)와 같은 구조다.

### 데이터가 없어도 통과하는 검사

직접 만드는 assertion은 "문제가 되는 행을 돌려주는 쿼리"다. 0행이면 통과다. 그래서 데이터가 아예 없을 때도 통과한다. 주문과 결제 합계를 비교한다면 이렇게 쓴다.

```sql
config { type: "assertion", tags: ["daily"] }

WITH o AS (
  SELECT SUM(amount) AS total FROM ${ref("orders")}
  WHERE order_date = DATE_SUB(CURRENT_DATE('Asia/Seoul'), INTERVAL 1 DAY)
),
p AS (
  SELECT SUM(amount) AS total FROM ${ref("payments")}
  WHERE payment_date = DATE_SUB(CURRENT_DATE('Asia/Seoul'), INTERVAL 1 DAY)
)
SELECT o.total AS orders_total, p.total AS payments_total
FROM o CROSS JOIN p
WHERE o.total IS NULL
   OR p.total IS NULL
   OR ABS(o.total - p.total) > 0.01 * o.total
```

`IS NULL` 두 줄이 없으면, 어제 주문이 한 건도 적재되지 않은 날 `SUM`이 `NULL`이 되고 비교 결과도 `NULL`이 되어 검사가 통과한다.

건수 검사도 같은 이유로 필요하다. 전날보다 절반 이하로 줄면 실패하게 두는 방법이 흔한데, 주말과 평일 차이가 큰 서비스라면 전날 말고 지난주 같은 요일과 비교한다.

## SCD2 테이블을 증분으로 만들 때

변경 이력 원천에서 `LEAD()`로 유효기간을 계산하는 테이블을 증분으로 바꾸면 이렇게 된다.

```sql
config {
  type: "incremental",
  uniqueKey: ["user_id", "valid_from"],
  bigquery: { clusterBy: ["user_id"] }
}

WITH history AS (
  SELECT
    user_id,
    tier,
    updated_at AS valid_from,
    LEAD(updated_at) OVER (PARTITION BY user_id ORDER BY updated_at) AS valid_to
  FROM ${ref("stg_user_history")}
)
SELECT
  h.user_id,
  h.tier,
  h.valid_from,
  COALESCE(h.valid_to, TIMESTAMP '9999-12-31') AS valid_to,
  h.valid_to IS NULL AS is_current
FROM history h
${when(incremental(), `
LEFT JOIN (
  SELECT user_id, MAX(valid_from) AS last_valid_from
  FROM ${self()}
  GROUP BY user_id
) t USING (user_id)
WHERE t.last_valid_from IS NULL
   OR h.valid_from >= t.last_valid_from`)}
```

마지막 줄이 `>`면 틀린다. GOLD였던 사용자가 VIP가 됐을 때 새로 생긴 VIP 행만 가져오고, 이미 들어 있던 GOLD 행은 갱신하지 않는다. 그러면 `is_current = TRUE`인 행이 둘이 된다. `>=`로 두면 마지막 행도 다시 읽혀서, 새로 계산된 `valid_to`로 덮어써진다.

이런 오류는 `uniqueKey` 검사로 안 잡힌다. `(user_id, valid_from)`은 여전히 유일하기 때문이다. 사용자마다 현재 행이 하나인지 따로 확인해야 한다.

```sql
config { type: "assertion" }

SELECT user_id, COUNTIF(is_current) AS current_rows
FROM ${ref("dim_users_scd2")}
GROUP BY user_id
HAVING current_rows != 1
```

증분으로 바꿔도 `history`는 전체 이력을 읽는다. `LEAD()`가 다음 변경을 알아야 해서다. 이력이 수천만 행 정도라면 `type: "table"`로 매번 다시 만드는 편이 단순하고, 현재 행이 둘 생기는 문제도 없다.

## 파티션과 클러스터

파티션은 조회할 때 거의 항상 붙는 날짜 컬럼으로 잡는다. `partitionBy`에는 문자열 표현식을 준다. 타임스탬프면 `"DATE(event_at)"`, 숫자 범위면 `"RANGE_BUCKET(region_id, GENERATE_ARRAY(0, 100, 10))"`처럼 쓴다.

`requirePartitionFilter: true`를 켜면 파티션 조건이 없는 쿼리가 거부된다. 실수로 전체를 스캔하는 일을 막아 주지만 내 쿼리도 같은 제한을 받는다. 위의 `checkpoint` 쿼리에 30일 조건을 붙인 이유가 이것이다. `SELECT MAX(event_at) FROM ${self()}`만 쓰면 두 번째 실행부터 실패한다. `uniqueKey`와 `nonNull` 같은 내장 검사도 전체 테이블을 읽으므로, 이 옵션을 켠 테이블에서는 날짜 조건을 넣은 assertion을 직접 만든다.

클러스터 컬럼은 최대 네 개까지 지정하고, 필터에 자주 쓰는 컬럼을 앞에 둔다. 카디널리티 순서로 놓을 필요는 없다. 앞에 있는 컬럼이 조건에 없으면 뒤 컬럼으로는 block pruning이 잘 되지 않는다. `[user_id, event_type]`으로 묶은 테이블을 `event_type`만으로 조회하면 효과가 거의 없다.

## 개발 환경과 운영 환경 나누기

`schema: dataform.projectConfig.vars.env === "prod" ? "mart" : "mart_dev"`를 파일마다 쓰는 방식은 권하지 않는다. 한 파일만 빠뜨려도 개발 실행이 운영 테이블을 덮어쓴다.

schema suffix를 쓰면 코드를 건드리지 않아도 된다. SQLX에는 `schema: "mart"`라고만 쓰고 실행하는 쪽에서 suffix를 준다.

```bash
dataform run --schema-suffix=dev_yh --tags=daily
```

`ref()`도 함께 바뀌므로 개발 실행은 `mart_dev_yh`에 쓰고 `staging_dev_yh`에서 읽는다. GCP 콘솔에서 쓴다면 워크스페이스 compilation override에 `${workspaceName}`을 넣어서 워크스페이스마다 다른 suffix가 붙게 하고, 운영 release configuration에는 suffix를 비워 둔다.

권한도 나눠 둔다. 개발자 계정에 운영 데이터셋 쓰기 권한이 없으면 설정을 잘못해도 덮어쓸 수 없다.

개발 환경에서 전체 데이터를 읽지 않게 하려면 staging 한 곳에서만 자른다.

```sql
FROM ${ref("raw_events")}
WHERE event_at >= ${dataform.projectConfig.vars.env === "prod"
  ? `TIMESTAMP '2020-01-01'`
  : `TIMESTAMP_SUB(CURRENT_TIMESTAMP(), INTERVAL 7 DAY)`}
```

마트마다 따로 자르면 테이블마다 기간이 달라져서, 조인 결과가 이상한 게 코드 때문인지 샘플링 때문인지 구분하기 어렵다.

## 컴파일은 SQL을 검사하지 않는다

`dataform compile`이 확인하는 건 JavaScript 문법, `ref()` 대상이 있는지, 순환 참조가 있는지까지다. BigQuery에 연결하지 않으므로 컬럼 이름을 틀려도 통과한다.

SQL까지 보려면 `--dry-run`을 쓴다. BigQuery가 문법과 컬럼, 권한을 확인하고 스캔 예상량도 알려 준다. 실제로 실행하지는 않아서 비용이 들지 않는다.

```yaml
name: dataform
on:
  pull_request:
    paths: ["definitions/**", "includes/**", "workflow_settings.yaml"]

permissions:
  contents: read
  id-token: write

jobs:
  check:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with: { node-version: "22" }
      - run: npm install -g @dataform/cli
      - uses: google-github-actions/auth@v2
        with:
          workload_identity_provider: ${{ vars.WIF_PROVIDER }}
          service_account: ${{ vars.CI_SERVICE_ACCOUNT }}
      - run: echo '{"projectId":"my-ci-project","location":"asia-northeast3"}' > .df-credentials.json
      - run: dataform compile
      - run: dataform run --dry-run
```

서비스 계정 키를 시크릿에 넣는 대신 Workload Identity Federation으로 인증했다. 키 파일을 보관할 필요가 없다.

다만 이번 PR에서 새로 만든 테이블을 다른 파일이 참조하면, 그 테이블이 아직 BigQuery에 없어서 dry-run이 실패한다. 이때는 `--schema-suffix=ci_${PR번호}`를 붙여 바뀐 부분만 실제로 돌리고, CI용 데이터셋에는 만료 시간을 걸어 둔다.

## 비용과 실패를 테이블 단위로 보기

Dataform이 실행한 BigQuery job에는 라벨이 붙는다. 어느 테이블이 돈을 쓰는지 바로 집계할 수 있다.

```sql
SELECT
  (SELECT value FROM UNNEST(labels)
   WHERE key = 'dataform_workflow_execution_action_id_name') AS target_table,
  COUNT(*)                                    AS runs,
  COUNTIF(error_result IS NOT NULL)           AS failed,
  ROUND(SUM(total_bytes_billed) / POW(1024, 4), 3) AS tib_billed
FROM `region-asia-northeast3`.INFORMATION_SCHEMA.JOBS
WHERE creation_time >= TIMESTAMP_SUB(CURRENT_TIMESTAMP(), INTERVAL 7 DAY)
  AND statement_type != 'SCRIPT'
  AND EXISTS (
    SELECT 1 FROM UNNEST(labels) WHERE key = 'dataform_repository_id'
  )
GROUP BY target_table
ORDER BY tib_billed DESC;
```

`statement_type != 'SCRIPT'`를 넣은 이유는 이중 집계 때문이다. `pre_operations`가 있는 테이블은 여러 문장짜리 스크립트로 실행되고, parent job과 child job에 같은 바이트가 각각 잡힌다. child job에 라벨이 보이지 않는 환경이라면 `parent_job_id IS NULL` 조건으로 parent job만 세는 쪽으로 바꾼다.

증분으로 바꾼 테이블이 이 목록의 위쪽에 그대로 있다면 partition pruning이 안 되고 있는 것이다. 앞의 `checkpoint`와 `updatePartitionFilter`를 다시 본다.

실행 실패 알림은 Cloud Logging의 `dataform.googleapis.com/workflow_invocation_completion` 로그에서 `terminalState`가 `FAILED`인 것에 건다.

## 스케줄 쿼리에서 옮겨 올 때

이미 쌓인 스케줄 쿼리를 옮긴다면 `ref()`로 의존 관계를 잇는 것부터 한다. 그다음 schema suffix로 개발 환경을 분리하고, 매출처럼 중요한 마트에 assertion과 `dependOnDependencyAssertions`를 붙인다. 증분은 전체를 다시 만드는 비용이 실제로 부담이 되는 테이블만, 마지막에 바꾼다. 증분 테이블 하나마다 늦은 데이터, 스키마 변경, 중복을 따로 신경 써야 하기 때문이다.

## 참고

- Google Cloud, [Create table partitions and clusters](https://cloud.google.com/dataform/docs/partitions-clusters)
- Google Cloud, [Set assertions as dependencies](https://cloud.google.com/dataform/docs/dependencies)
- Google Cloud, [Configure compilation](https://cloud.google.com/dataform/docs/configure-compilation)
- Google Cloud, [Query partitioned tables](https://cloud.google.com/bigquery/docs/querying-partitioned-tables)
- [dataform-co/dataform](https://github.com/dataform-co/dataform) 소스 코드
{% endraw %}

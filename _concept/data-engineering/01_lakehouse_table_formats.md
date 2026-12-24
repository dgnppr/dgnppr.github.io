---
layout      : concept
title       : Lakehouse 테이블 포맷 (Iceberg·Delta·Hudi)
date        : 2026-05-10 00:00:00 +0900
updated     : 2026-12-25 00:00:00 +0900
tag         : lakehouse iceberg delta-lake hudi data-engineering
toc         : true
comment     : true
latex       : true
status      : complete
public      : true
parent      : [[/data-engineering]]
confidence  : medium
valid_from  : 2026-07-10
relations:
  - { type: references, target: /concept/data-engineering/02_file_and_memory_formats }
---

* TOC
{:toc}

S3에 Parquet 파일을 날짜별 폴더로 쌓고 쿼리 엔진으로 읽는 구조는 시작하기 쉽다. 그러다 파일 40개를 쓰던 잡이 25개째에서 죽는다. 다음 쿼리는 25개만 읽고 에러 없이 틀린 합계를 낸다. 재시도하면 이번에는 65개가 된다.

테이블 포맷은 "지금 이 테이블에 속한 파일이 무엇인가"를 기록하는 메타데이터다. 폴더에 있는 파일을 전부 읽는 대신 목록에 있는 파일만 읽는다. 그러면 40개를 다 쓴 다음 목록을 한 번에 바꿀 수 있고, 중간에 죽은 잡의 파일은 목록에 없으니 보이지 않는다.

Iceberg, Delta Lake, Hudi가 이 일을 한다. 데이터는 셋 다 대개 [Parquet](/concept/data-engineering/02_file_and_memory_formats/)으로 저장한다. 그래서 고를 때 봐야 할 것은 파일 형식보다 메타데이터를 관리하는 방식과 지금 쓰는 엔진이다.

## 커밋은 포인터 하나를 바꾸는 일이다

셋 다 한 번 쓴 데이터 파일은 고치지 않는다. 행을 수정하면 새 파일을 쓰고, 목록에서 옛 파일을 뺀다. 커밋은 새 목록을 가리키도록 바꾸는 한 번의 동작이다. 성공하면 전부 보이고 실패하면 아무것도 안 바뀐다.

옛 목록을 지우지 않으면 과거 시점의 테이블을 그대로 읽을 수 있다. 이것이 타임 트래블이다.

두 잡이 동시에 쓰면 먼저 커밋한 쪽이 이긴다. 나중 쪽은 그사이 바뀐 내용이 자기 작업과 겹치는지 확인한다. 안 겹치면 새 목록 위에 다시 커밋하고, 겹치면 실패한다. 잠그지 않고 마지막에 확인하는 방식이라 낙관적 동시성 제어라고 부른다.

이 방식 때문에 운영에서 자주 겪는 일이 있다. 5분마다 도는 `MERGE`와 한 시간 걸리는 컴팩션이 같은 파티션을 건드리면, 컴팩션은 끝날 때마다 충돌로 실패한다. 한 시간 동안 쓴 비용은 버려진다. 해결책은 겹치지 않게 하는 것이다. 컴팩션은 더 이상 쓰지 않는 어제까지의 파티션만 대상으로 하고, `MERGE`의 조건에는 파티션 컬럼을 넣는다.

```sql
MERGE INTO db.orders t
USING updates s
ON t.order_id = s.order_id
   AND t.order_date = s.order_date
   AND t.order_date >= DATE '2026-12-18'
WHEN MATCHED THEN UPDATE SET *
WHEN NOT MATCHED THEN INSERT *;
```

마지막 조건이 없으면 엔진은 `order_id`가 어느 날짜에 있는지 모르므로 테이블 전체를 충돌 범위로 볼 수 있다. 읽는 양도 줄어든다. 대신 그보다 오래된 주문의 수정이 들어오면 매칭되지 않고 새 행으로 들어간다. 원천에서 얼마나 오래된 데이터가 수정되는지 확인하고 범위를 정하고, 그보다 오래된 것은 미리 걸러 따로 처리한다.

## 행 하나를 고칠 때 무엇을 다시 쓰는가

Copy-on-Write는 그 행이 들어 있는 파일을 통째로 다시 쓴다. 행 하나 때문에 128MB를 다시 쓰지만 읽을 때는 할 일이 없다. 하루 한 번 갱신하고 여러 번 읽는 테이블에 맞는다.

Merge-on-Read는 원본을 두고 "이 행은 지워졌다"는 기록만 따로 남긴다. 쓰기는 빠르다. 읽을 때마다 원본과 기록을 합쳐야 하므로 기록이 쌓일수록 느려진다. 몇 분마다 갱신하는 테이블에 맞지만, 컴팩션을 돌리지 않으면 며칠 만에 읽기가 느려진다.

수정이 얼마나 흩어져 있는지도 중요하다. 1만 행이 최근 파일 3개에 모여 있으면 Copy-on-Write도 괜찮다. 같은 1만 행이 파일 5천 개에 흩어져 있으면 테이블 전체를 다시 쓰게 된다. 수정 건수만 보고 정하면 안 되고, 건드리는 파일 수를 봐야 한다.

## Iceberg

메타데이터가 나무 모양이다.

```
catalog
  └─▶ metadata.json          스키마, 파티션 규칙, 스냅샷 목록
         └─▶ manifest list    스냅샷 하나를 이루는 manifest 목록
                └─▶ manifest   데이터 파일 목록과 컬럼별 min/max
                       └─▶ data files
```

쿼리를 계획할 때 위에서 내려오며 관계없는 가지를 버린다. 폴더 목록을 조회하지 않으므로 파일이 많아도 계획이 빠르다.

파티션을 쓰는 사람이 몰라도 되는 점이 편하다.

```sql
CREATE TABLE db.events (id bigint, ts timestamp, payload string)
USING iceberg
PARTITIONED BY (day(ts));

SELECT count(*) FROM db.events
WHERE ts >= TIMESTAMP '2026-07-10 00:00:00';
```

`ts`로만 걸러도 날짜 파티션이 걸러진다. Hive 방식에서는 `dt = '2026-07-10'`을 같이 적어야 했고, 빠뜨리면 전체를 읽었다. 나중에 데이터가 늘어 `hour(ts)`로 바꿔도 옛 파일은 그대로 두고 새 파일에만 적용된다. 반대로 말하면 옛 데이터는 다시 쓰기 전까지 예전 단위로 남는다.

컬럼을 이름이 아니라 번호로 관리해서, 이름을 바꾸거나 지웠다가 같은 이름으로 다시 만들어도 옛 데이터가 섞이지 않는다.

행 단위 삭제는 버전에 따라 방식이 다르다. v2는 "이 파일의 몇 번째 행"을 적는 position delete와 "키가 이 값인 행"을 적는 equality delete를 쓴다. v3에서는 position delete 파일을 새로 만들 수 없고 deletion vector가 그 자리를 대신한다. `variant` 타입과 행 추적도 v3에 들어갔다. v4는 아직 개발 중이고, 현재 초안은 equality delete를 새로 쓰는 것도 막는다.

equality delete는 쓰는 쪽이 원본 위치를 찾지 않아도 돼서 스트리밍에 유리하지만, 읽는 쪽이 매번 키를 대조해야 한다. Flink로 CDC를 받는다면 이 파일이 얼마나 쌓이는지 지켜봐야 한다.

버전을 올리기 전에 이 테이블을 읽는 엔진을 모두 확인한다. Spark가 v3로 올린 테이블을 다른 엔진이 못 읽을 수 있고, 버전은 다시 내릴 수 없다.

## Delta Lake

테이블 폴더 안에 커밋을 번호 순서로 쌓는다.

```
_delta_log/
  00000000000000000000.json    add A, add B
  00000000000000000001.json    remove A, add C
  00000000000000000010.checkpoint.parquet    여기까지의 상태
```

현재 상태는 마지막 체크포인트에 그 뒤의 JSON을 적용한 결과다. 커밋은 다음 번호의 파일을 "이미 있으면 실패"하는 조건으로 만드는 일이다.

그래서 스토리지가 그 조건을 지켜 줘야 한다. 오픈소스 Delta를 S3에서 쓸 때 이 부분이 문제가 된다. 문서에 따르면 기본 설정은 한 Spark 드라이버에서만 동시에 쓰는 것을 보장한다. 서로 다른 클러스터 두 개가 같은 테이블에 쓰면 데이터를 잃을 수 있고, 이를 막으려면 DynamoDB를 쓰는 LogStore를 따로 설정해야 한다. 에러로 드러나지 않으므로 Airflow 잡마다 클러스터를 띄우는 구조라면 꼭 확인한다. Databricks 안에서만 쓰거나 GCS, ADLS를 쓴다면 해당하지 않는다.

`OPTIMIZE`로 작은 파일을 합치고, liquid clustering으로 자주 거르는 컬럼 기준으로 데이터를 모은다. 파티션 컬럼을 미리 정할 필요가 없고 나중에 바꿀 수 있어서, 새 테이블이라면 날짜 파티션과 Z-order보다 먼저 검토할 만하다. deletion vector를 켜면 Merge-on-Read처럼 동작한다.

UniForm을 켜면 Delta로 쓰면서 Iceberg 메타데이터를 같이 만든다. Iceberg 엔진에서 읽을 수 있지만 쓰지는 못한다. 메타데이터를 비동기로 만들기 때문에 Iceberg 쪽에서는 최신 커밋이 조금 늦게 보인다.

## Hudi

Uber에서 스트리밍 upsert를 처리하려고 만들었다. 레코드마다 키가 있고, 그 키가 어느 파일에 있는지를 인덱스로 관리한다. 다른 두 포맷은 `MERGE`할 때 대상 행이 있을 만한 파일을 읽어 조인해야 하는데, Hudi는 인덱스에서 바로 찾는다. 큰 테이블의 여기저기를 조금씩 고치는 CDC에서 차이가 난다.

```python
(df.write.format("hudi")
   .option("hoodie.table.name", "orders")
   .option("hoodie.datasource.write.table.type", "MERGE_ON_READ")
   .option("hoodie.datasource.write.recordkey.field", "order_id")
   .option("hoodie.datasource.write.precombine.field", "updated_at")
   .option("hoodie.datasource.write.operation", "upsert")
   .option("hoodie.metadata.global.record.level.index.enable", "true")
   .mode("append")
   .save("s3://bucket/orders"))
```

`precombine.field`는 같은 키가 여러 번 들어왔을 때 어느 것을 남길지 정한다. 여기에 적재 시각을 넣으면 늦게 도착한 옛 변경이 최신 값을 덮는다. 원천에서 바뀐 시각이나 로그 위치를 써야 한다.

예전 설정 이름인 `hoodie.metadata.record.index.enable`을 쓰는 예제가 아직 많다. 지금은 위 이름으로 바뀌었고, 파티션 안에서만 키가 유일한 테이블을 위한 인덱스가 따로 생겼다.

Merge-on-Read 테이블은 읽는 방법이 두 가지다. snapshot 쿼리는 최신 상태를 읽고, read optimized 쿼리는 컴팩션된 부분만 읽는다. 후자는 빠르지만 최근 변경이 빠져 있다. 대시보드가 어느 쪽으로 연결돼 있는지 모르면 "데이터가 늦게 들어온다"는 문의를 받고 엉뚱한 곳을 찾게 된다.

설정과 백그라운드 작업이 셋 중 가장 많다. 이걸 맡을 사람이 없으면 장점보다 부담이 크다.

## 무엇을 고를까

하루 몇 번 배치로 쓰는 분석 테이블이라면 셋 중 무엇이든 된다. 기능 비교표보다 먼저 볼 것이 있다.

| 상황 | 선택 |
|---|---|
| Databricks가 플랫폼의 중심이다 | Delta |
| Spark, Trino, Snowflake, BigQuery 등 여러 엔진이 같은 테이블을 읽고 쓴다 | Iceberg |
| 큰 테이블을 몇 분 간격으로 여기저기 고친다 | Hudi. 먼저 Iceberg나 Delta의 Merge-on-Read로 되는지 시험 |
| 엔진이 BigQuery 하나다 | 테이블 포맷이 필요 없다. 네이티브 테이블을 쓴다 |

마지막 줄도 자주 맞는 답이다. 테이블 포맷은 스토리지와 엔진을 분리하려고 쓰는 것이라, 엔진이 하나면 컴팩션과 스냅샷 정리를 직접 떠안을 이유가 적다.

Iceberg를 고르면 카탈로그를 하나 더 정해야 한다. 현재 메타데이터가 어디 있는지 아는 것은 카탈로그이고, 커밋도 카탈로그를 거친다. 엔진마다 다른 카탈로그를 쓰면 같은 파일을 두고 서로 다른 상태를 보게 된다. REST 카탈로그 규격을 지원하는 것을 고르면 나중에 엔진을 추가하기 쉽다.

지원 여부는 읽기와 쓰기를 나눠 확인한다. "Iceberg 지원"이라고 적혀 있어도 읽기만 되거나, v2까지만 되거나, 특정 카탈로그에서만 쓸 수 있는 경우가 있다. 실제로 쓸 엔진 조합으로 테이블을 하나 만들어 삭제와 스키마 변경까지 해 보는 것이 빠르다.

## 도입한 뒤에 해야 하는 일

테이블 포맷을 쓰면 정기 작업이 세 가지 생긴다. 만들 때 같이 등록하지 않으면 몇 달 뒤 쿼리가 느려지고 스토리지 비용이 늘어난 다음에야 하게 된다.

첫째, 작은 파일을 합친다. 5분마다 파티션 10개에 쓰면 하루에 2,880개가 생긴다.

```sql
CALL catalog.system.rewrite_data_files(
  table => 'db.events',
  where => "ts >= TIMESTAMP '2026-12-23 00:00:00' AND ts < TIMESTAMP '2026-12-24 00:00:00'",
  options => map('partial-progress.enabled', 'true')
);
```

`partial-progress`를 켜면 나눠서 커밋하므로 중간에 충돌이 나도 전부 버리지 않는다.

둘째, 오래된 스냅샷을 지운다. 컴팩션은 새 파일을 만들 뿐 옛 파일을 지우지 않는다. 스냅샷이 가리키고 있어서다. 그래서 컴팩션만 돌리면 저장 용량이 오히려 늘어난다.

```sql
CALL catalog.system.expire_snapshots(
  table => 'db.events',
  older_than => TIMESTAMP '2026-12-18 00:00:00',
  retain_last => 10
);
```

Delta에서는 `VACUUM`이 이 일을 한다. 기본 보관 기간은 7일이고 자동으로 돌지 않는다. 지운 구간은 타임 트래블로 돌아갈 수 없으므로, 장애를 며칠 안에 알아채는지를 기준으로 기간을 정한다. 월 마감처럼 오래 남겨야 하는 시점은 태그를 달거나 따로 복사한다.

셋째, 어느 목록에도 없는 파일을 지운다. 커밋 전에 죽은 잡이 남긴 파일이다. Iceberg의 `remove_orphan_files`는 기본으로 3일 지난 것만 지운다. 이 값을 줄이면 지금 쓰고 있는 잡의 파일을 지울 수 있다.

개인정보 삭제 요청에도 같은 순서가 필요하다. `DELETE`를 실행하면 쿼리에서는 안 보이지만 파일에는 남아 있다. 파일을 다시 쓰고, 옛 스냅샷까지 만료시켜야 실제로 지워진다.

## 참고

- Apache Iceberg, [Table Spec](https://iceberg.apache.org/spec/), [Spark Procedures](https://iceberg.apache.org/docs/latest/spark-procedures/)
- Delta Lake, [Storage Configuration](https://docs.delta.io/delta-storage/), [Concurrency Control](https://docs.delta.io/concurrency-control/), [UniForm](https://docs.delta.io/delta-uniform/)
- Apache Hudi, [Indexes](https://hudi.apache.org/docs/indexes), [SQL Queries](https://hudi.apache.org/docs/sql_queries)

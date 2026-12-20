---
layout      : concept
title       : Lakehouse 테이블 포맷 (Iceberg·Delta·Hudi)
date        : 2026-05-10 00:00:00 +0900
updated     : 2026-12-20 00:00:00 +0900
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
  - { type: references, target: /concept/data-architect/00_what_is_medaliion_architecture }
  - { type: references, target: /concept/spark/00_what_is_pyspark }
---

* TOC
{:toc}

## 개요

테이블 포맷(table format)은 object storage에 흩어져 있는 파일들을 하나의 테이블처럼 다룰 수 있게 해 주는 메타데이터 계층이다. Iceberg, Delta Lake, Hudi가 모두 여기에 속한다.

테이블 포맷은 파일 포맷이나 카탈로그와 자주 혼동되므로 먼저 셋을 구분해 둔다. 파일 포맷은 Parquet, ORC, Avro처럼 파일 하나 안에서 컬럼을 어떻게 배치하고 압축할지를 정한다. 테이블 포맷은 여러 파일을 하나의 트랜잭션 단위로 묶는 메타데이터다. 카탈로그는 Hive Metastore, Glue, REST catalog, Unity Catalog처럼 테이블 이름을 받아 그 테이블의 현재 메타데이터가 어디 있는지 알려 주는 저장소다.

그래서 Iceberg·Delta·Hudi는 Parquet를 대체하지 않는다. 데이터는 대부분 그대로 Parquet로 저장되고, 그 위에 "지금 이 테이블에 속한 파일이 무엇인가"를 기록하는 메타데이터가 추가된다.

## data lake만으로 부족한 이유

data lake는 S3나 GCS 같은 object storage에 Parquet 파일을 쌓아 두는 구조다. 파일은 `s3://bucket/orders/dt=2026-07-10/part-0001.parquet`처럼 디렉토리로 나뉘고, 쿼리 엔진은 디렉토리 아래에 있는 파일 전부를 테이블로 본다(Hive 방식). 구조가 단순한 대신 몇 가지 문제가 있다.

먼저 커밋이라는 개념이 없다. 파일 여러 개를 쓰는 도중 잡이 죽으면 일부만 쓰인 결과가 그대로 쿼리에 보인다. 동시에 쓰는 작업 사이의 격리도 없어서, 두 잡이 같은 파티션을 덮어쓰면 한쪽 결과가 에러 없이 사라진다.

행 단위로 고치거나 지우기도 어렵다. GDPR 삭제 요청 한 건을 처리하려면 그 행이 들어 있는 파티션 전체를 다시 써야 하고, CDC upsert도 같은 문제를 겪는다.

쿼리 플래닝도 느리다. 엔진은 읽을 파일을 디렉토리 목록으로 찾는데, object storage의 LIST 연산은 느리고 과거에는 결과가 바로 일관되지도 않았다(eventually consistent). 파일이 수백만 개면 플래닝에만 몇 분이 걸린다.

마지막으로 스키마와 이력을 안전하게 다룰 방법이 없다. 컬럼 이름이나 순서, 타입을 바꿀 때 파일 포맷 수준에는 안전장치가 없어서 데이터가 에러 없이 잘못 읽힐 수 있다. 덮어쓴 이전 상태도 남지 않으므로 결과를 재현하거나 감사하거나 되돌릴 수 없다.

세 테이블 포맷은 파일 위에 메타데이터(또는 로그) 계층을 두는 방식으로 이 문제들을 해결한다.

## 세 포맷의 공통 구조

세부 구현은 다르지만 세 포맷이 동작하는 방식은 같다. 이 공통 구조를 먼저 이해해 두면 뒤에 나오는 차이는 구현 방식의 차이로 읽을 수 있다.

출발점은 한 번 쓴 데이터 파일을 수정하지 않는다는 원칙이다. 행을 고치거나 지울 때는 새 파일을 쓰고, 메타데이터에서 옛 파일을 빼는 식으로 처리한다. 그러면 테이블의 현재 상태는 메타데이터가 가리키는 파일들의 집합이 되고, 엔진은 디렉토리를 훑는 대신 메타데이터를 읽어 파일을 찾는다.

커밋은 메타데이터 포인터를 원자적으로 바꾸는 것이다. 새 상태를 모두 만들어 둔 뒤 최상위 포인터 하나만 교체하고, 교체가 성공하면 커밋이 끝나며 실패하면 아무것도 바뀌지 않는다. ACID의 원자성은 여기서 나온다. 동시에 쓰는 writer 사이의 격리는 낙관적 동시성 제어(OCC)로 처리한다. 각 writer는 자신이 읽은 버전을 기억해 두었다가, 커밋 직전에 그사이 다른 writer가 테이블을 바꿨는지 확인하고, 바뀌었으면 충돌로 보고 다시 시도한다. 그 결과 스냅샷 격리(snapshot isolation)가 보장된다.

옛 메타데이터는 바로 지우지 않으므로 커밋할 때마다 스냅샷이 남는다. 그래서 특정 버전 시점의 테이블을 그대로 조회하는 time travel이 가능하다.

세 포맷이 갈리는 지점은 두 가지다. 하나는 메타데이터를 어떤 형태로 저장하는지이고, 다른 하나는 수정 내용을 쓰는 시점에 반영할지(읽기 최적화) 읽는 시점에 반영할지(쓰기 최적화)다.

## Copy-on-Write와 Merge-on-Read

세 포맷 모두에서 가장 중요한 튜닝 선택은 행 하나를 수정할 때 무엇을 다시 쓰느냐다.

Copy-on-Write(CoW)는 수정할 행이 들어 있는 데이터 파일을 통째로 다시 쓴다. 수정본이 담긴 새 파일이 생기고 옛 파일은 메타데이터에서 빠진다. 파일이 곧 최신 상태이므로 읽을 때 따로 할 일이 없어 읽기가 빠르다. 대신 행 하나를 고치려고 128MB 파일을 다시 써야 하는 쓰기 증폭(write amplification)이 생긴다. 자주 읽고 가끔 쓰는 배치 테이블에 맞는 방식이다.

Merge-on-Read(MoR)는 원본 파일을 건드리지 않고 수정 내용을 별도의 delta 파일이나 delete 파일에 적어 둔다. 작은 파일 하나를 추가하면 쓰기가 끝나므로 빠르다. 대신 읽을 때마다 base 파일과 delta 파일을 합쳐야 하고, delta가 쌓일수록 읽기가 느려진다. 그래서 base와 delta를 주기적으로 합쳐 새 base를 만드는 compaction을 반드시 돌려야 한다. upsert나 스트리밍처럼 쓰기가 잦은 테이블에 맞는 방식이다.

세 포맷 모두 두 방식을 지원하지만 출발점은 다르다. Delta는 CoW로 시작해 나중에 deletion vector로 MoR 방식을 보강했고, Iceberg는 format v2에서 delete file을 도입하면서 MoR을 지원하기 시작했다. Hudi는 처음부터 MoR과 upsert를 염두에 두고 설계됐다.

## Apache Iceberg

Iceberg는 Netflix의 Ryan Blue가 대규모 분석 테이블에서 Hive 방식의 한계를 넘으려고 시작한 프로젝트로, 지금은 Apache top-level 프로젝트다. 특정 엔진에 묶이지 않도록 설계됐고 스펙이 명확하게 정리돼 있다는 점이 특징이다.

### 메타데이터 구조: 포인터 트리

Iceberg의 메타데이터는 4단계 트리로 되어 있다.

```
catalog
  └─▶ metadata.json         (테이블 메타데이터: 스키마·파티션 스펙·스냅샷 목록)
         └─▶ manifest list   (스냅샷 하나 = manifest 파일들의 목록 + 파티션 통계)
                └─▶ manifest  (data 파일들의 목록 + 컬럼별 min/max 통계)
                       └─▶ data files (Parquet/ORC/Avro)
```

커밋은 새 `metadata.json`을 쓰고 카탈로그가 가리키는 포인터를 원자적으로 바꾸는 것으로 끝난다. 쿼리를 계획할 때는 디렉토리 목록을 읽지 않고, manifest에 담긴 파티션·컬럼 통계만 보고 읽을 필요가 없는 파일을 걸러낸다(pruning). 그래서 파일이 수백만 개여도 플래닝이 빠르다.

### hidden partitioning과 파티션 진화

Hive에서는 쿼리에 `WHERE dt = '2026-07-10'`처럼 파티션 컬럼을 직접 써야 파티션 프루닝이 된다. Iceberg는 "ts를 날짜 단위로 자른다" 같은 파티션 변환(transform) 규칙을 메타데이터에 저장하므로, 사용자는 파티션 구조를 몰라도 원래 컬럼으로 필터하면 된다.

```sql
-- ts(timestamp)를 day 단위로 파티션. 물리 컬럼 'dt'를 따로 안 만든다
CREATE TABLE db.events (id bigint, ts timestamp, payload string)
USING iceberg
PARTITIONED BY (day(ts));

-- 사용자는 파티션을 몰라도 됨. ts로만 필터해도 day 파티션이 프루닝됨
SELECT * FROM db.events WHERE ts >= '2026-07-10';
```

파티션 전략을 나중에 바꿀 수도 있다(partition evolution). `day(ts)`를 `hour(ts)`로 바꿔도 과거 데이터는 다시 쓰지 않는다. 옛 데이터는 옛 규칙으로, 새 데이터는 새 규칙으로 각각 프루닝된다. 세 포맷 중 이 기능을 스펙 수준에서 지원하는 것은 Iceberg뿐이다.

### 스키마 진화: 컬럼 ID 기반

Iceberg는 컬럼을 이름이 아니라 내부 ID로 추적한다. 그래서 컬럼을 추가하거나 지우거나 이름과 순서를 바꾸거나 타입을 넓히는 작업을 파일 재작성 없이 할 수 있다. 컬럼 이름을 바꿔도 옛 파일의 데이터가 다른 컬럼과 뒤섞이지 않는다.

### 행 단위 수정 (format v2)

format v2에서 delete file이 도입되면서 MoR 방식의 수정이 가능해졌다. delete file은 두 종류다. position delete는 "어느 파일의 몇 번째 행"을 지웠는지 기록하고, equality delete는 "키가 이 값인 행"을 지웠다고 기록한다. CoW도 계속 쓸 수 있으며, 엔진 설정에서 `copy-on-write`와 `merge-on-read` 중 하나를 고른다.

format v3에는 deletion vector, variant 같은 새 타입, row lineage 등이 추가되고 있고, 2026년 기준으로 엔진들이 지원을 넓혀 가는 단계다. 이 부분은 시점에 따라 달라지므로, 쓰려는 기능을 내 엔진이 지원하는지 직접 확인하는 것이 좋다.

### 카탈로그: REST catalog

Iceberg는 Hive, JDBC, Glue, Nessie 등 여러 카탈로그 구현을 지원한다. 그중 눈여겨볼 것은 REST catalog 스펙이다. 카탈로그 API를 HTTP로 표준화해 두었기 때문에, 엔진은 특정 벤더의 카탈로그 구현에 묶이지 않고 이 스펙을 따르는 어떤 카탈로그와도 연결할 수 있다. 이 내용은 뒤의 생태계 동향에서 다시 다룬다.

지원하는 엔진도 세 포맷 중 가장 많다. Spark, Flink, Trino, Presto, Dremio, Snowflake, BigQuery(BigLake), Athena 등에서 Iceberg 테이블을 읽고 쓸 수 있다.

## Delta Lake

Delta Lake는 Databricks가 만들어 Linux Foundation 프로젝트로 공개했다. Spark와 Databricks 안에서 쓸 때 기능과 운영 도구가 가장 잘 갖춰져 있다.

### 메타데이터 구조: 순차 트랜잭션 로그

Delta는 테이블 디렉토리 안의 `_delta_log/`에 커밋을 번호순으로 쌓는다.

```
_delta_log/
  00000000000000000000.json    (커밋 0: add file A, add file B)
  00000000000000000001.json    (커밋 1: remove A, add C)
  ...
  00000000000000000010.checkpoint.parquet   (10개 커밋을 접은 스냅샷)
  _last_checkpoint
data files: part-0001.parquet, part-0002.parquet ...
```

JSON 커밋 하나에는 파일을 추가하거나(`add`) 빼는(`remove`) 동작이 적혀 있고, 테이블의 현재 상태는 이 로그를 처음부터 차례로 적용한 결과다. 로그가 길어지면 처음부터 적용하는 데 시간이 오래 걸리므로, 주기적으로 Parquet 형식의 checkpoint에 그때까지의 상태를 접어 둔다. 읽을 때는 마지막 checkpoint와 그 이후의 JSON만 적용하면 된다.

커밋은 `N.json` 파일을 "이미 있으면 실패"하는 조건(put-if-absent)으로 만드는 것이다. 이 연산이 원자적이어야 커밋이 안전한데, S3는 오랫동안 이 연산을 지원하지 않아서 과거에는 DynamoDB 락으로 우회했다. 지금은 S3도 조건부 쓰기를 지원해 사정이 나아졌고, GCS와 ADLS는 원래부터 지원했다.

### 최적화 기능

`OPTIMIZE`는 작은 파일들을 합쳐 small file 문제를 줄이고 읽기 성능을 높인다. Z-ordering은 여러 컬럼을 함께 고려해 데이터를 정렬하므로, 필터 조건에 맞지 않는 파일을 더 많이 건너뛸 수 있게 해 준다(data skipping). liquid clustering은 파티션과 Z-order를 대신하는 새 클러스터링 방식으로, 파티션 컬럼을 미리 정해야 하는 부담을 줄여 준다.

deletion vector는 행을 지우거나 고칠 때 파일을 다시 쓰지 않고 "이 행은 더 이상 유효하지 않다"는 표시만 남긴다. MoR과 같은 원리로 CoW의 쓰기 증폭을 줄이는 기능이다.

`VACUUM`은 더 이상 참조되지 않는 옛 데이터 파일을 실제로 삭제한다. 지운 만큼 time travel로 돌아갈 수 있는 범위도 줄어든다는 점에 주의해야 한다.

### 행 단위 수정

```sql
-- upsert의 표준. CDC 반영에 흔히 쓴다
MERGE INTO target t
USING source s ON t.id = s.id
WHEN MATCHED THEN UPDATE SET *
WHEN NOT MATCHED THEN INSERT *;

-- time travel
SELECT * FROM target VERSION AS OF 5;
SELECT * FROM target TIMESTAMP AS OF '2026-07-01';
```

기본 동작은 CoW이고, deletion vector를 켜면 MoR처럼 동작한다.

### 상호운용: UniForm

UniForm은 Delta로 쓰면서 Iceberg(와 Hudi) 메타데이터를 함께 만들어 두는 기능이다. 이렇게 하면 Iceberg를 읽는 엔진도 같은 데이터를 읽을 수 있다. Iceberg를 쓰는 곳이 늘어나자 Delta 쪽에서 내놓은 대응으로 볼 수 있다. Spark 밖에서 Delta를 읽고 쓸 수 있도록 delta-rs(Rust)와 Delta Kernel도 개발되고 있다.

## Apache Hudi

Hudi는 Uber에서 시작했고, 이름은 Hadoop Upserts Deletes and Incrementals의 약자다. 이름 그대로 스트리밍 적재, upsert, 증분 처리를 위해 만들어졌으며, 세 포맷 중 쓰기가 많고 데이터가 빨리 반영돼야 하는 워크로드에 가장 잘 맞는다.

### 타임라인과 레코드 인덱스

테이블 디렉토리의 `.hoodie/`에는 commit, deltacommit, compaction, clean 같은 작업 기록(instant)이 시간순으로 쌓이는데, 이것을 timeline이라고 부른다. Delta의 트랜잭션 로그와 비슷한 역할이다.

Iceberg·Delta와 가장 크게 다른 점은 레코드 단위 인덱스다. Hudi는 레코드마다 record key를 두고, 각 key가 어느 파일에 들어 있는지를 인덱스(bloom, simple, HBase, record-level index)로 관리한다. 업데이트할 레코드가 어느 파일에 있는지 전체를 스캔하지 않고도 찾을 수 있어서 upsert가 빠르다.

### 테이블 타입: CoW와 MoR

Hudi에서는 CoW와 MoR을 테이블을 만들 때 테이블 타입으로 정한다. Copy-on-Write 테이블은 base 파일만 가지며, 읽기에 유리하고 쓰기 비용이 크다. Merge-on-Read 테이블은 base 파일과 행 단위 log(delta) 파일을 함께 가지며, 쓰기가 빠르고 compaction으로 주기적으로 둘을 합친다.

MoR 테이블은 읽는 방식도 고를 수 있다. snapshot query는 base와 log를 합쳐 최신 상태를 읽는다. read-optimized query는 base만 읽어서 빠르지만, 아직 compaction되지 않은 최근 변경은 보이지 않는다. 세 번째인 incremental query는 다음 절에서 설명한다.

### 증분 쿼리 (incremental query)

증분 쿼리는 특정 커밋 이후에 바뀐 레코드만 읽는다. 전체를 다시 스캔하지 않고 변경분만 다음 단계로 넘길 수 있어서, 증분 ETL이나 CDC 파이프라인을 만들 때 많이 쓰인다.

```python
# Spark로 Hudi MoR 테이블에 upsert
(df.write.format("hudi")
   .option("hoodie.table.name", "orders")
   .option("hoodie.datasource.write.table.type", "MERGE_ON_READ")
   .option("hoodie.datasource.write.recordkey.field", "order_id")
   .option("hoodie.datasource.write.precombine.field", "updated_at")  # 같은 키 충돌 시 최신 선택
   .option("hoodie.datasource.write.operation", "upsert")
   .mode("append").save("s3://bucket/orders"))

# 증분 조회: 특정 커밋 이후 변경분만
(spark.read.format("hudi")
   .option("hoodie.datasource.query.type", "incremental")
   .option("hoodie.datasource.read.begin.instanttime", "20260701000000")
   .load("s3://bucket/orders"))
```

### 테이블 서비스

compaction, clustering, cleaning, indexing 같은 관리 작업은 쓰기와 함께 실행(inline)할 수도 있고 별도로 실행(async)할 수도 있다. 선택지가 많아 유연하지만, 그만큼 운영하면서 조정해야 할 설정도 세 포맷 중 가장 많다.

## 세 포맷 비교

| 축 | Iceberg | Delta Lake | Hudi |
|----|---------|-----------|------|
| 출신 | Netflix / Apache | Databricks / LF | Uber / Apache |
| 설계 방향 | 대규모 분석, 엔진 중립 | Spark 생태계 안에서의 완성도 | 스트리밍 upsert·증분 처리 |
| 메타데이터 | 포인터 트리(manifest) | 순차 로그 + checkpoint | 타임라인 + 레코드 인덱스 |
| 커밋 원자성 | 카탈로그 포인터 교체 | 로그 파일 put-if-absent | 타임라인 instant |
| 기본 쓰기 모드 | v2에서 MoR 도입 | CoW(+ deletion vector) | 테이블 타입으로 CoW/MoR 선택 |
| upsert 성능 | 보통 | MERGE로 양호 | 가장 빠름(record index) |
| 파티션 진화 | 지원(셋 중 유일) | liquid clustering으로 대체 | clustering |
| 증분 쿼리 | 제한적 | CDF(change data feed) | 기본 기능 |
| 스키마 진화 | 컬럼 ID 기반 | 지원 | 지원 |
| 지원 엔진 | 가장 많음 | Spark 중심(확대 중) | Spark/Flink 중심 |
| 운영 복잡도 | 중간 | 낮음(관리형 기능이 많음) | 높음 |

## 무엇을 선택할까

순수하게 배치로 분석만 하는 테이블이라면 셋 중 어느 것을 골라도 대체로 충분하다. 실제로 선택을 가르는 것은 보통 두 가지다. 지금 어떤 엔진과 카탈로그를 쓰고 있는지, 그리고 워크로드가 읽기 위주인지 쓰기·upsert 위주인지다.

같은 테이블을 여러 엔진에서 읽어야 하거나, 특정 벤더에 묶이고 싶지 않거나, 테이블이 매우 커서 나중에 파티션 전략을 바꿀 가능성이 있다면 Iceberg가 맞다. 지원하는 엔진이 가장 많고 파티션을 다시 쓰지 않고도 전략을 바꿀 수 있기 때문이다. 아래 절에서 보듯 2026년 현재 업계도 Iceberg를 중심으로 모이고 있다.

이미 Databricks나 Spark를 중심으로 플랫폼을 운영하고 있고, 그 안에서 liquid clustering이나 관리형 `OPTIMIZE` 같은 기능을 쓰고 싶다면 Delta가 맞다. 같은 환경 안에서는 운영 부담이 가장 적다.

CDC나 스트리밍 upsert가 워크로드의 대부분이고, 증분 쿼리와 레코드 단위 인덱스가 필요하며, 변경이 몇 분 안에 반영돼야 한다면 Hudi가 맞다. 다만 테이블 서비스를 조정하는 데 드는 운영 비용은 감안해야 한다.

## 2026년 생태계 동향

이 절은 2026년 시점의 동향이라 시간이 지나면 달라질 수 있다.

세 포맷 사이의 경쟁은 두 방향으로 진행되고 있다. 하나는 Iceberg 쪽으로 모이는 흐름이고, 다른 하나는 서로의 메타데이터를 변환해 함께 쓰는 흐름이다.

카탈로그에서는 Iceberg REST catalog가 사실상 표준 인터페이스가 되어 가고 있다. 엔진이 특정 벤더의 카탈로그에 묶이지 않게 해 주기 때문이다. 메타데이터에서는 변환 도구가 늘고 있다. 앞에서 본 Delta UniForm은 Delta로 쓰면서 Iceberg 메타데이터를 함께 만든다. Apache XTable(이전 이름 OneTable)은 데이터 파일은 그대로 두고 Iceberg, Delta, Hudi의 메타데이터만 서로 변환해 준다.

벤더들의 움직임도 같은 방향이다. Databricks는 Iceberg를 상용화하던 회사인 Tabular를 인수했고, Snowflake는 자사의 Iceberg REST catalog 구현인 Polaris를 Apache Polaris로 오픈소스화했다. 시장의 중심이 Iceberg 쪽으로 옮겨 가고 있다고 볼 수 있는 근거다.

이대로 가면 데이터 파일은 Parquet로 같고, 카탈로그는 REST 스펙으로 표준화되고, 테이블 메타데이터는 UniForm이나 XTable로 변환할 수 있게 된다. 처음에 고른 포맷을 나중에 바꾸기 어려워지는 위험이 예전보다 줄고 있다는 뜻이다.

## 한계와 주의점

테이블 포맷을 도입해도 small file 문제는 남는다. 스트리밍이나 잦은 커밋은 작은 파일을 계속 만들고, compaction이나 `OPTIMIZE`를 돌리지 않으면 읽기 성능이 점점 나빠진다. 세 포맷 모두 마찬가지이고, MoR을 쓰면 더 두드러진다. 쓰기를 싸게 만든 대신 그 비용을 읽기 성능과 compaction 운영이 떠안기 때문이다.

메타데이터도 계속 커진다. 커밋이 쌓일수록 manifest, 로그, 타임라인이 늘어나므로 Iceberg는 expire snapshots, Delta는 `VACUUM`, Hudi는 clean으로 정리해야 한다. 정리한 만큼 time travel로 돌아갈 수 있는 범위가 줄어들기 때문에, 이력을 얼마나 오래 보관할지 기준을 정해 두어야 한다.

커밋의 원자성은 object storage의 기능에 기대고 있다. S3 위에서 Delta 테이블에 여러 writer가 동시에 쓰는 경우, 과거에는 DynamoDB 같은 외부 락이 필요했다. 사용하는 스토리지가 조건부 쓰기를 지원하는지 확인해야 한다.

포맷이 오픈소스라고 해서 벤더 중립인 것은 아니다. 포맷 자체는 공개돼 있어도 가장 좋은 성능과 기능은 특정 벤더의 관리형 서비스에서만 제공되는 경우가 많다. 카탈로그나 관리형 서비스에 묶이는 부분은 따로 따져 봐야 한다.

세부 기능은 스펙 버전과 엔진 지원 범위에 따라 달라진다. Iceberg v2/v3, Delta deletion vector, Hudi 인덱스 종류 같은 기능은 포맷이 지원한다고 해서 내가 쓰는 엔진도 그 기능을 읽고 쓸 수 있다는 보장이 없다.

## 정리

Iceberg, Delta, Hudi는 모두 Parquet 파일 위에 트랜잭션 메타데이터를 얹어 파일 묶음을 ACID 테이블로 만든다. 데이터 파일을 수정하지 않고, 메타데이터 포인터를 원자적으로 바꿔 커밋하고, OCC로 동시 쓰기를 격리한다는 기본 구조도 같다.

차이는 메타데이터를 저장하는 방식과, CoW와 MoR 중 어느 쪽에서 출발했는지에서 생긴다. Iceberg는 여러 엔진에서 쓰기 좋고 파티션 전략을 바꾸기 쉽다. Delta는 Spark와 Databricks 안에서 가장 편하게 운영할 수 있다. Hudi는 upsert와 증분 처리에 강하다. 포맷 사이의 변환 도구가 늘면서 한 번 고른 포맷에 묶이는 부담은 줄고 있으므로, 지금 쓰는 엔진과 워크로드의 읽기·쓰기 비중을 기준으로 고르면 된다.

---
layout      : concept
title       : Spark 성능 튜닝 느린 잡 진단과 최적화
date        : 2026-07-14 00:00:00 +0900
updated     : 2026-12-25 00:00:00 +0900
tag         : spark performance tuning data-engineering
toc         : true
comment     : true
latex       : true
status      : complete
public      : true
parent      : [[/spark]]
confidence  : medium
relations:
  - { type: references, target: /concept/spark/01_structured_streaming }
  - { type: references, target: /concept/data-engineering/01_lakehouse_table_formats }
  - { type: references, target: /concept/data-engineering/02_file_and_memory_formats }
---

* TOC
{:toc}

어제까지 12분 걸리던 잡이 오늘은 한 시간째 돌고 있다. 태스크 200개 중 199개는 끝났고 하나만 40분째다. 여기서 `spark.executor.memory`를 두 배로 올리고 다시 돌리면, 대개 비용만 두 배가 되고 결과는 같다.

느린 이유는 몇 가지로 나뉘고 고치는 방법이 서로 다르다. 그래서 먼저 Spark UI에서 어떤 경우인지 가려야 한다. 이 글은 그 순서와, 원인별로 무엇을 바꾸는지를 다룬다. 설정 기본값은 Spark 4.x 문서를 기준으로 했고, 본문의 측정값은 Spark 4.3 로컬 모드에서 얻은 것이다. 절대 시간보다 비율을 보면 된다.

## 가장 느린 스테이지부터 연다

실행 중이면 드라이버의 4040 포트, 끝난 잡이면 History Server에서 Stages 탭을 연다. 가장 오래 걸린 스테이지 하나를 골라 Summary Metrics를 본다. 태스크 시간의 중앙값과 최댓값을 비교하는 것이 첫 번째 갈림길이다.

최댓값이 중앙값의 몇 배라면 데이터가 한쪽에 몰린 것이다. 익스큐터를 늘려도 소용없다. 스테이지는 마지막 태스크가 끝나야 끝나고, 그 태스크는 여전히 코어 하나에서 돈다.

둘이 비슷한데 전체가 느리면 모든 태스크가 고르게 느린 것이다. 이때는 Spill (Disk), GC Time, Input Size를 차례로 본다.

| 보이는 것 | 의심할 것 |
|---|---|
| 최댓값이 중앙값보다 훨씬 크다 | 데이터 쏠림 |
| Spill (Disk)이 크다 | 파티션이 메모리에 비해 크다 |
| GC Time이 태스크 시간의 10%를 넘는다 | 힙이 부족하거나 캐시가 너무 많다 |
| Input Size가 예상보다 크다 | 파티션이나 컬럼이 걸러지지 않았다 |
| 태스크는 수만 개인데 하나하나는 금방 끝난다 | 작은 파일 |
| 스테이지 사이에 빈 시간이 길다 | 드라이버가 바쁘다. 파일 목록 조회, `collect()`, 커밋 |

마지막 줄은 놓치기 쉽다. Stages 탭에서는 모든 스테이지가 빨라 보이는데 잡은 오래 걸린다. Jobs 탭의 타임라인에서 아무것도 실행되지 않는 구간을 찾아야 한다. 이 시간은 익스큐터를 늘려도 줄지 않는다.

## 쏠림

### 집계와 조인은 다르게 봐야 한다

쏠림이라고 하면 키에 난수를 붙이는 솔팅부터 떠올리는데, `sum`이나 `count` 같은 집계에는 대개 필요 없다. Spark가 셔플하기 전에 각 태스크 안에서 먼저 부분 집계를 하기 때문이다. `user_id = 'guest'`가 800만 행이어도 태스크마다 한 행으로 줄어든 뒤에 셔플된다.

2천만 행 중 40%가 `guest`인 데이터를 `user_id`별로 합산해 봤다. 차이가 잘 보이도록 AQE는 끄고 셔플 파티션은 16개로 뒀다.

| 방식 | 셔플한 행 수 | 파티션당 행 수 (중앙값 / 최댓값) |
|---|---|---|
| 그냥 `groupBy().sum()` | 160만 | 99,926 / 101,132 |
| 난수 16개로 솔팅 | 958만 + 203만 | 598,848 / 601,876 (첫 셔플) |

원래부터 쏠림이 없다. 솔팅하면 키 종류가 16배로 늘어 부분 집계 효과가 줄고, 셔플할 행이 일곱 배가 된다.

문제가 되는 건 행을 줄이지 못하고 그대로 보내야 하는 연산이다. 조인, `row_number()` 같은 윈도우 함수, `collect_list`가 그렇다. 같은 분포의 데이터 800만 행을 사용자 테이블과 조인하면 이렇게 된다.

| 방식 | 파티션당 행 수 (중앙값 / 최댓값) | 가장 느린 태스크 |
|---|---|---|
| 일반 조인 | 313,442 / 3,511,092 | 1.59초 |
| `guest`만 솔팅 | 512,714 / 915,597 | 0.40초 |

### 조인 쏠림은 이 순서로 푼다

먼저 그 키가 필요한 데이터인지 본다. `guest`나 `NULL`, 빈 문자열처럼 조인해도 의미 없는 값인 경우가 많다. 따로 떼어 처리하고 `unionByName`으로 합치면 끝난다.

다음은 브로드캐스트다. 한쪽이 충분히 작으면 셔플 자체가 없어지고 쏠림도 사라진다. 자동 기준은 10MB(`spark.sql.autoBroadcastJoinThreshold`)인데, 수백 MB까지도 익스큐터 메모리가 허락하면 힌트로 지정할 수 있다. 다만 테이블 전체가 드라이버를 거쳐 모든 익스큐터에 올라가므로 크기가 계속 자라는 테이블에는 쓰지 않는다.

둘 다 안 되면 AQE를 확인한다. 적응형 실행(AQE)은 소트 머지 조인에서 큰 파티션을 찾아 쪼갠다. 기본으로 켜져 있는데도 동작하지 않는다면 조건에 안 맞은 것이다. 파티션이 중앙값의 5배를 넘고 동시에 256MB를 넘어야 쏠림으로 본다. 200MB짜리 파티션이 중앙값의 50배여도 건드리지 않는다.

```python
spark.conf.set("spark.sql.adaptive.skewJoin.skewedPartitionThresholdInBytes", "64MB")
spark.conf.set("spark.sql.adaptive.advisoryPartitionSizeInBytes", "32MB")
```

쪼갠 뒤에 셔플이 하나 더 필요해지는 계획이면 AQE가 포기하기도 한다. `spark.sql.adaptive.forceOptimizeSkewedJoin`을 켜면 셔플을 추가해서라도 쪼갠다.

그래도 안 되면 솔팅한다. 이때 모든 키에 난수를 붙이면 반대쪽 테이블 전체를 16배로 복제해야 한다. 몰린 키에만 붙인다.

```python
from pyspark.sql import functions as F

SALT = 16
hot = F.col("user_id").isin("guest")

left = events.withColumn(
    "salt", F.when(hot, (F.rand() * SALT).cast("int")).otherwise(F.lit(0))
)
right = users.withColumn(
    "salt",
    F.explode(
        F.when(hot, F.sequence(F.lit(0), F.lit(SALT - 1))).otherwise(F.array(F.lit(0)))
    ),
)
joined = left.join(right, ["user_id", "salt"]).drop("salt")
```

위 표에서 솔팅 후에도 최댓값이 중앙값보다 큰 이유는, 난수 16개가 파티션 16개에 하나씩 고르게 들어가지 않고 해시에 따라 겹치기 때문이다. 완벽하게 나누는 게 목적이 아니니 가장 느린 태스크가 병목에서 벗어나면 충분하다.

## 디스크로 넘치는 경우 (spill)

태스크는 파티션 하나를 맡는다. 그 파티션을 정렬하거나 해시 테이블을 만들 메모리가 부족하면 중간 결과를 디스크에 쓴다. 결과는 맞지만 느리다.

태스크 하나가 쓸 수 있는 메모리는 대략 이렇게 계산한다.

```text
(익스큐터 힙 - 300MB) × 0.6 ÷ 동시에 도는 태스크 수

힙 8GB, 코어 4개라면
(8192 - 300) × 0.6 ÷ 4 ≈ 1.2GB
```

`0.6`은 `spark.memory.fraction`이고, 이 영역을 연산과 캐시가 나눠 쓴다. 연산은 캐시를 밀어낼 수 있지만 반대는 안 된다. 그래도 캐시의 절반(`spark.memory.storageFraction`)까지는 보호되므로, 캐시를 가득 채워 두면 태스크당 메모리는 위 계산보다 작아진다.

디스크에 있을 때 200MB인 파티션도 압축이 풀려 메모리에 올라오면 몇 배로 커진다. 그래서 1.2GB가 넉넉해 보여도 넘친다. UI의 Spill (Memory)와 Spill (Disk)의 비율이 그 배수를 짐작하게 해 준다.

고칠 때는 파티션을 잘게 나누는 것부터 한다.

```python
spark.conf.set("spark.sql.shuffle.partitions", "2000")
```

기본값 200은 데이터 크기와 상관없는 숫자다. 셔플하는 데이터가 400GB라면 파티션 하나가 2GB다. 목표 크기를 200MB로 잡으면 2,000개가 된다. UI의 Shuffle Read 합계를 목표 크기로 나누면 바로 나온다.

너무 크게 잡아도 괜찮다고들 한다. AQE가 작은 파티션을 합쳐 주기 때문이다. 절반만 맞다. `coalescePartitions.parallelismFirst`의 기본값이 `true`라서, AQE는 권장 크기 64MB를 무시하고 최소 1MB만 지키며 합친다. 병렬로 많이 도는 쪽을 택하는 것이다. 연산에는 문제가 없지만, 그 결과를 바로 파일로 쓰면 몇 MB짜리 파일이 쏟아진다. 클러스터를 다른 잡과 나눠 쓰거나 마지막에 파일을 쓰는 잡이라면 `false`로 바꿔 64MB를 지키게 한다.

파티션 수를 늘려도 spill이 그대로면 쏠림이다. 키 하나는 아무리 나눠도 한 파티션에 남는다.

### 익스큐터가 죽을 때

`OutOfMemoryError: Java heap space`와 `Container killed by YARN for exceeding memory limits`(쿠버네티스라면 종료 코드 137)는 원인이 다르다.

앞의 것은 JVM 힙이 모자란 것이다. 파티션을 줄이거나 동시에 도는 태스크 수를 줄인다. 코어를 4개에서 2개로 낮추면 태스크당 메모리가 두 배가 된다.

뒤의 것은 힙 바깥에서 넘친 것이다. PySpark에서 UDF나 pandas UDF를 쓰면 Python 프로세스가 힙 밖의 메모리를 쓴다. 힙을 키우면 컨테이너에 남는 자리가 줄어들 수 있으므로 `spark.executor.memoryOverhead`를 올려야 한다. 내장 함수로 바꿀 수 있는 UDF라면 바꾸는 쪽이 더 확실하다.

## 너무 많이 읽는 경우

Input Size가 예상보다 크면 셔플을 손보기 전에 읽기부터 줄인다. 실행 계획에서 `PartitionFilters`와 `PushedFilters`를 본다.

```python
orders.where(F.to_date("created_at") == "2026-07-01").explain("formatted")
```

테이블이 `order_date`로 파티션돼 있는데 `created_at`으로 거르면 `PartitionFilters`가 비어 있다. Spark는 두 컬럼이 관련 있다는 것을 모르기 때문에 모든 날짜를 읽는다. 파티션 컬럼 조건을 같이 적어야 한다. UDF로 거르는 조건도 파일 쪽으로 내려가지 않는다.

`select("*")`로 시작하는 코드도 확인한다. Parquet은 필요한 컬럼만 읽을 수 있는데, 중간에 전체 컬럼을 캐시하거나 UDF에 행 전체를 넘기면 그 이점이 없어진다. 파일 레이아웃이 읽는 양에 주는 영향은 [파일과 메모리 형식](/concept/data-engineering/02_file_and_memory_formats/)에서 측정해 봤다.

## 작은 파일

태스크가 수만 개인데 각각 0.1초면 끝난다면, 데이터를 읽는 시간보다 파일을 여는 시간이 길다. 1MB 파일 10만 개는 100GB 테이블이지만 요청은 최소 10만 번이다.

쓰는 쪽에서 고쳐야 한다. 날짜별로 파티션하면서 `repartition("order_date")`를 쓰는 코드가 흔한데, 날짜 하나가 태스크 하나로 가므로 파일은 하루에 하나가 된다. 데이터가 큰 날에는 그 태스크만 오래 걸리고 파일도 수십 GB가 된다. 쏠림을 직접 만드는 셈이다.

```python
(mart
  .hint("rebalance", "order_date")
  .write.partitionBy("order_date")
  .parquet("gs://my-bucket/mart/"))
```

`rebalance` 힌트를 쓰면 AQE가 큰 날짜는 쪼개고 작은 것은 합쳐서 목표 크기에 맞춘다. AQE가 켜져 있어야 동작한다.

스트리밍처럼 작은 파일이 계속 생기는 경우에는 쓰는 쪽에서 막기 어렵다. Iceberg나 Delta 같은 [테이블 포맷](/concept/data-engineering/01_lakehouse_table_formats/)을 쓰고 컴팩션을 따로 돌린다.

`coalesce(1)`로 파일을 하나로 만드는 코드도 조심한다. `coalesce`는 셔플을 하지 않는 대신 앞 단계의 병렬도까지 같이 줄인다. 마지막에 붙였는데 앞의 무거운 집계까지 태스크 하나로 돌게 될 수 있다. 파일을 꼭 하나로 만들어야 하면 `repartition(1)`이 낫다.

## 캐시

같은 DataFrame에 액션을 두 번 실행하면 처음부터 두 번 계산한다. 이때 `cache()`가 도움이 된다.

```python
completed = orders.where("status = 'completed'").select("user_id", "region", "amount")
completed.cache()

by_region = completed.groupBy("region").sum("amount")
by_user = completed.groupBy("user_id").sum("amount")
by_region.write.parquet("gs://my-bucket/by_region/")
by_user.write.parquet("gs://my-bucket/by_user/")

completed.unpersist()
```

두 번 쓴다고 항상 이득은 아니다. Parquet에서 필터만 걸어 읽는 정도면 다시 읽는 편이 빠를 수 있다. 캐시한 뒤에 거는 필터와 컬럼 선택은 Parquet 파일까지 내려가지 못하고, 캐시는 앞에서 본 연산용 메모리도 차지한다. 비싼 조인이나 집계 바로 뒤에 두고, 필요한 컬럼만 남긴 다음 캐시한다. UI의 Storage 탭에서 Fraction Cached가 100%가 아니면 일부는 매번 다시 계산되고 있는 것이다.

## 튜닝으로 안 되는 것

매일 8억 행을 전부 읽어 어제 숫자를 만드는 잡은 아무리 튜닝해도 데이터가 늘어나는 만큼 느려진다. 이때는 바뀐 부분만 처리하도록 구조를 바꿔야 한다. [Structured Streaming](/concept/spark/01_structured_streaming/)의 `availableNow` 트리거를 쓰면 상시 클러스터 없이도 증분 처리를 할 수 있다.

설정을 바꿀 때는 한 번에 하나씩만 바꾸고 같은 입력으로 비교한다. 세 개를 동시에 바꿔서 빨라졌다면 무엇 덕분인지 알 수 없고, 다음 잡에 필요 없는 설정까지 복사하게 된다.

## 참고

- Apache Spark, [Performance Tuning](https://spark.apache.org/docs/latest/sql-performance-tuning.html): AQE, 쏠림 조인, 파티션 병합 기본값
- Apache Spark, [Tuning Spark](https://spark.apache.org/docs/latest/tuning.html): 메모리 영역
- Apache Spark, [Web UI](https://spark.apache.org/docs/latest/web-ui.html)

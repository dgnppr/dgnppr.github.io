---
layout      : concept
title       : Structured Streaming으로 스트림 처리하기
date        : 2026-07-11 00:00:00 +0900
updated     : 2026-12-25 00:00:00 +0900
tag         : spark structured-streaming kafka data-engineering streaming
toc         : true
comment     : true
latex       : true
status      : complete
public      : true
parent      : [[/spark]]
confidence  : medium
relations:
  - { type: references, target: /concept/data-engineering/01_lakehouse_table_formats }
  - { type: references, target: /adr/data-engineering/2026-003-backfill-checklist }
---

* TOC
{:toc}

하루 한 번 도는 배치라면 방금 들어온 주문이 마트에 보이기까지 최대 24시간이 걸린다. 5분마다 돌리면 될 것 같지만, 매번 8억 행을 다시 읽어 몇천 행을 더하는 셈이라 데이터가 늘면 5분 안에 끝나지 않는다.

Structured Streaming은 마지막으로 처리한 지점 이후만 읽어 이전 집계에 더한다. 코드는 배치와 거의 같은데 운영은 많이 다르다. 상태가 계속 커지고, 늦게 온 데이터가 말없이 버려지고, 체크포인트를 잘못 다루면 처음부터 다시 읽는다. 이 글은 동작 원리와 함께 그런 문제가 어디서 생기는지를 다룬다.

## 코드는 배치와 거의 같다

Spark는 스트림을 행이 계속 추가되는 테이블로 다룬다. 그래서 `read`를 `readStream`으로, `write`를 `writeStream`으로 바꾸면 같은 집계 코드가 돌아간다. 등급별 5분 매출을 내는 예제다.

```python
from pyspark.sql import SparkSession, functions as F

spark = SparkSession.builder.appName("revenue-5m").getOrCreate()

raw = (
    spark.readStream.format("kafka")
    .option("kafka.bootstrap.servers", "broker:9092")
    .option("subscribe", "orders")
    .option("startingOffsets", "earliest")
    .option("maxOffsetsPerTrigger", 500_000)
    .load()
)

schema = "order_id STRING, tier STRING, amount LONG, event_time TIMESTAMP"
orders = (
    raw.select(F.from_json(F.col("value").cast("string"), schema).alias("o"))
    .select("o.*")
)

revenue = (
    orders
    .withWatermark("event_time", "10 minutes")
    .groupBy(F.window("event_time", "5 minutes"), "tier")
    .agg(F.sum("amount").alias("revenue"), F.count("*").alias("order_count"))
)
```

`from_json`은 스키마에 안 맞는 메시지를 만나도 멈추지 않는다. 모든 컬럼이 `NULL`인 행을 만들고 지나간다. 운영에서는 `order_id`나 `event_time`이 `NULL`인 메시지를 원본 `value`와 함께 따로 저장해야 유실을 알 수 있다.

## 상태: 이전 결과를 기억하는 비용

Spark는 짧은 배치를 반복해서 돌린다. 배치 사이에 집계 중간값을 들고 있어야 하는데, 이걸 상태(state)라고 한다. 새 주문 300건이 오면 8억 행을 다시 읽지 않고 상태에 있던 합계에 300건만 더한다.

비용은 전체 데이터가 아니라 이번에 들어온 양과 상태의 크기에 따라 정해진다. 상태의 크기는 키의 개수다. 등급 3개로만 묶으면 상태는 세 줄이다. 5분 윈도우와 등급으로 묶으면 하루에 864줄씩 늘어난다. `order_id`로 묶으면 주문 수만큼 끝없이 쌓인다.

상태가 커지면 기본 저장소는 JVM 힙에 들고 있기 때문에 GC가 길어진다. 상태가 수백만 키를 넘기 시작하면 RocksDB로 바꾼다.

```python
spark.conf.set(
    "spark.sql.streaming.stateStore.providerClass",
    "org.apache.spark.sql.execution.streaming.state.RocksDBStateStoreProvider",
)
```

저장소를 바꿔도 상태가 줄어드는 건 아니다. 오래된 상태를 버리는 기준이 필요하고, 그게 워터마크다.

## 워터마크: 언제까지 기다릴 것인가

모바일 앱이 오프라인이었다가 복구되면 9시 2분 주문이 9시 47분에 도착할 수 있다. 발생 시각으로 집계하려면 9시 윈도우를 열어 두고 기다려야 한다. 영원히 기다릴 수는 없으니 한도를 정한다.

`withWatermark("event_time", "10 minutes")`는 지금까지 본 가장 늦은 발생 시각에서 10분을 뺀 값을 기준선으로 삼는다. 끝나는 시각이 기준선보다 앞선 윈도우는 확정하고 상태에서 지운다.

실제로 돌려 보면 이렇게 움직인다. 배치마다 파일 하나씩 넣고 `StreamingQueryProgress`를 찍은 결과다.

| 들어온 주문의 발생 시각 | 처리 후 워터마크 | 결과 |
|---|---|---|
| 09:01, 09:03 | 08:53 | 09:00 윈도우 집계 중 |
| 09:47 | 09:37 | 09:00 윈도우 확정, 300원 출력 |
| 09:02 (지각) | 09:37 | 버려짐. 에러 없음 |

### 시계가 틀린 단말 하나

이어서 발생 시각이 2036년으로 찍힌 주문 하나를 넣어 봤다.

| 들어온 주문의 발생 시각 | 처리 후 워터마크 | 결과 |
|---|---|---|
| **2036**-07-01 09:50 | 2036-07-01 09:40 | 열려 있던 윈도우가 전부 확정됨 |
| 09:51, 09:52 (정상) | 2036-07-01 09:40 | 둘 다 버려짐 |

워터마크는 뒤로 가지 않는다. 시계가 틀린 단말이 이벤트 하나를 보내면 이후의 정상 주문이 10년 동안 전부 지각 처리된다. 쿼리는 계속 성공하고 결과만 비어 간다. 체크포인트에 워터마크가 저장되므로 재시작해도 낫지 않는다.

집계 전에 걸러야 한다.

```python
valid = orders.where(
    F.col("event_time").between(
        F.expr("current_timestamp() - INTERVAL 7 DAYS"),
        F.expr("current_timestamp() + INTERVAL 5 MINUTES"),
    )
)
```

클라이언트 시계를 믿을 수 없다면 서버가 받은 시각을 같이 싣고, 차이가 큰 이벤트는 따로 모은다.

### 버려지는 양을 본다

지각으로 버려진 행은 로그에 남지 않는다. 진행 정보의 지표를 직접 꺼내야 한다.

```python
p = query.lastProgress
if p:
    dropped = sum(op["numRowsDroppedByWatermark"] for op in p["stateOperators"])
    state_rows = sum(op["numRowsTotal"] for op in p["stateOperators"])
    print(p["eventTime"].get("watermark"), dropped, state_rows)
```

숫자는 정확한 유실 건수가 아니다. 부분 집계가 끝난 다음에 세기 때문에, 같은 윈도우와 등급에 속한 주문 두 건이 버려져도 1로 잡힌다. 위 실험에서도 정상 주문 두 건이 사라졌는데 지표는 1이었다. 0이 아닌지, 갑자기 늘지 않는지를 보는 용도로 쓴다.

한도를 몇 분으로 할지는 실제 지연 분포를 보고 정한다. 원본을 저장해 두고 있다면 도착 시각과 발생 시각의 차이에서 99퍼센타일을 구하면 된다. 길게 잡으면 덜 버리는 대신 상태가 커지고 확정이 늦어진다. 꼬리에 남는 지각분은 하루 한 번 배치로 다시 집계해 덮어쓰는 편이 현실적이다.

## 출력 모드

매 배치가 끝날 때 무엇을 내보낼지를 정한다.

`append`는 확정된 윈도우만 한 번 내보낸다. 결과를 고칠 일이 없어서 파일로 쓰기 좋다. 대신 5분 윈도우에 워터마크 10분이면 결과가 15분쯤 뒤에 나온다. 뒤따르는 데이터가 와야 워터마크가 움직이므로, 새벽처럼 주문이 끊기면 마지막 윈도우는 다음 주문이 올 때까지 안 나온다.

`update`는 값이 바뀐 윈도우를 매번 내보낸다. 대시보드처럼 아직 확정되지 않은 숫자도 바로 보여 줘야 할 때 쓴다. 같은 윈도우가 여러 번 나오므로 받는 쪽에서 덮어써야 한다.

`complete`는 전체 결과를 매번 내보낸다. 상태를 지우지 않기 때문에 워터마크가 있어도 계속 커진다. 등급별 누적 합계처럼 키가 몇 개 안 될 때만 쓴다.

워터마크 없이 윈도우 집계를 `append`로 시작하면 `AnalysisException`이 난다. 언제 확정할지 알 수 없어서다. `update`는 워터마크 없이도 시작되지만 상태가 끝없이 늘어난다. 에러가 안 나는 쪽이 더 위험하다.

## 체크포인트와 중복

```python
def upsert(batch_df, batch_id):
    batch_df.createOrReplaceTempView("batch")
    batch_df.sparkSession.sql("""
        MERGE INTO mart.revenue_5m t
        USING (SELECT window.start AS window_start, tier, revenue, order_count FROM batch) s
        ON t.window_start = s.window_start AND t.tier = s.tier
        WHEN MATCHED THEN UPDATE SET
          revenue = s.revenue, order_count = s.order_count
        WHEN NOT MATCHED THEN INSERT (window_start, tier, revenue, order_count)
          VALUES (s.window_start, s.tier, s.revenue, s.order_count)
    """)

query = (
    revenue.writeStream
    .outputMode("update")
    .foreachBatch(upsert)
    .option("checkpointLocation", "gs://my-bucket/_chk/revenue-5m/v1/")
    .trigger(processingTime="30 seconds")
    .start()
)
```

체크포인트에는 어디까지 읽었는지와 상태가 들어 있다. 잡이 죽었다 살아나면 여기서 이어진다. 그런데 결과를 쓰고 나서 완료를 기록하기 직전에 죽으면, 재시작한 뒤 같은 배치를 한 번 더 쓴다. `foreachBatch`가 기본으로 보장하는 건 최소 한 번이다.

위 코드가 안전한 이유는 `MERGE`가 합계를 더하지 않고 덮어쓰기 때문이다. `revenue = t.revenue + s.revenue`로 썼다면 재시작할 때마다 매출이 부풀려진다. 덮어쓸 키가 없는 싱크라면 `batch_id`를 함께 저장하고 이미 처리한 번호는 건너뛴다.

운영하면서 자주 걸리는 부분이 세 가지 있다.

`startingOffsets`는 체크포인트가 없는 첫 실행에만 적용된다. 이미 돌던 쿼리에서 이 값을 바꿔도 아무 일도 안 일어난다.

집계 키나 집계 함수를 바꾸면 기존 체크포인트로 재시작할 수 없다. 상태의 구조가 달라지기 때문이다. `groupBy`에 컬럼 하나를 추가하는 배포도 여기에 해당한다. 새 경로에서 다시 시작해야 하므로 경로에 `v1`, `v2`를 붙여 두면 편하다. 필터를 추가하는 정도는 같은 체크포인트로 이어서 돌 수 있다.

Kafka의 보관 기간보다 오래 멈춰 있었다면 이어서 읽을 데이터가 이미 지워졌다. 기본 설정(`failOnDataLoss=true`)에서는 쿼리가 실패한다. 이걸 `false`로 바꿔 넘어가면 그 구간은 영영 비므로, 먼저 원본 저장소에서 [백필](/adr/data-engineering/2026-003-backfill-checklist/)할 수 있는지 확인한다.

## 얼마나 자주 돌릴 것인가

| 트리거 | 동작 | 맞는 경우 |
|---|---|---|
| 지정 안 함 | 끝나면 바로 다음 배치 | 가능한 한 빨리 |
| `processingTime="30 seconds"` | 30초마다 | 분 단위 대시보드 |
| `availableNow=True` | 밀린 것만 처리하고 종료 | 시간 단위 이상 |
| 실시간 모드 (Spark 4.1부터) | 배치 경계를 기다리지 않고 처리 | 이상 거래 탐지처럼 밀리초가 필요할 때 |

많은 경우 `availableNow`면 된다. 크론으로 한 시간에 한 번 실행하면 체크포인트 이후의 데이터만 처리하고 꺼진다. 전체를 다시 읽지 않는다는 이점은 그대로고, 클러스터는 하루에 몇십 분만 떠 있다. 나중에 더 빨라야 하면 트리거만 바꾸면 된다.

실시간 모드는 4.3부터 집계와 중복 제거를 지원하지만 스트림끼리의 조인은 아직 안 된다. 쓰기 전에 지원 목록을 확인해야 한다.

30초마다 파일을 쓰면 하루에 2,880번이다. 파티션 수까지 곱하면 작은 파일이 수만 개 생기고 이걸 읽는 쪽이 느려진다. [테이블 포맷](/concept/data-engineering/01_lakehouse_table_formats/)을 쓰고 컴팩션을 같이 돌리거나, 트리거 간격을 늘린다.

## 지켜봐야 할 숫자

스트리밍 잡은 실패보다 "성공하는데 결과가 이상한" 상황이 더 오래 간다. 최소한 네 가지에 알림을 건다.

- 배치 처리 시간이 트리거 간격보다 길다. 30초마다 도는데 40초가 걸리면 계속 밀린다.
- 워터마크와 현재 시각의 차이. 벌어지면 데이터가 안 들어오는 것이고, 미래로 가 있으면 시계가 틀린 이벤트가 들어온 것이다.
- 상태 행 수. 며칠 동안 계속 늘기만 하면 워터마크가 동작하지 않는 것이다.
- 워터마크로 버려진 수.

## 참고

- Apache Spark, [Structured Streaming Programming Guide](https://spark.apache.org/docs/latest/streaming/index.html)
- Apache Spark, [APIs on DataFrames and Datasets](https://spark.apache.org/docs/latest/streaming/apis-on-dataframes-and-datasets.html): 워터마크 보장 범위, 재시작 시 허용되는 변경, `foreachBatch`
- Apache Spark, [Real-time Mode](https://spark.apache.org/docs/latest/streaming/real-time-mode.html)
- Apache Spark, [Kafka Integration Guide](https://spark.apache.org/docs/latest/streaming/structured-streaming-kafka-integration.html)

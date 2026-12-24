---
layout      : concept
title       : 파일과 메모리 형식 (CSV·Parquet·Avro·Arrow)
date        : 2026-08-01 00:00:00 +0900
updated     : 2026-12-22 00:00:00 +0900
tag         : parquet file-format data-engineering
toc         : true
comment     : true
latex       : true
status      : complete
public      : true
parent      : [[/data-engineering]]
confidence  : high
valid_from  : 2026-08-19
relations:
  - { type: references, target: /concept/data-engineering/01_lakehouse_table_formats }
---

* TOC
{:toc}

## 글을 쓰게 된 계기

데이터를 어떤 형식으로 저장할지 이야기할 때 Parquet, Avro, Arrow가 같은 층위에 놓인 선택지처럼 언급되는 경우를 자주 보았다. 나도 한동안 그렇게 이해했고, 그러다 보니 "Arrow가 Parquet보다 빠르면 그냥 Arrow로 저장하면 되지 않나" 같은 질문에서 막혔다.

정리해 보니 두 가지 질문이 섞여 있었다. 디스크나 네트워크로 데이터를 어떻게 내보낼지와, 메모리에서 어떻게 계산할지다. 앞쪽은 파일 크기와 I/O가 성능을 좌우하고 뒤쪽은 CPU 캐시와 명령어가 좌우한다. CSV, Avro, Parquet은 앞쪽 용도이고 Arrow는 뒤쪽 용도다.

차이를 숫자로 보려고 같은 데이터를 형식별로 저장해 크기와 읽는 시간을 쟀다. 여러 파일을 테이블 하나로 묶는 [테이블 포맷](/concept/data-engineering/01_lakehouse_table_formats/)은 따로 정리했다.

## 예제 데이터와 측정 결과

예제 데이터는 주문 이벤트다.

| order_id | country | amount | ts |
|---|---|---|---|
| 1001 | KR | 12000 | 2026-08-19T10:00:00 |
| 1002 | KR | 8500 | 2026-08-19T10:00:03 |
| 1003 | JP | 30000 | 2026-08-19T10:00:07 |
| 1004 | KR | 12000 | 2026-08-19T10:00:11 |

같은 모양으로 200만 행을 만들어 저장했다. `order_id`는 1씩 증가하고 `country`는 5종류, `ts`는 시간순이다. pyarrow 27과 fastavro로 쓴 결과다.

| 형식 | 크기 |
|---|---|
| CSV | 84.3MB |
| CSV + gzip | 19.4MB |
| Avro, 압축 없음 | 30.5MB |
| Avro + deflate | 15.2MB |
| Parquet, 압축 없음 | 41.1MB |
| Parquet + snappy | 26.9MB |
| Parquet + zstd | 14.7MB |
| Parquet + zstd, 컬럼별 인코딩 지정 | **6.5MB** |
| Arrow IPC, 압축 없음 | 60.0MB |

압축하지 않은 Parquet이 Avro보다 크고, zstd를 써도 Avro + deflate와 비슷하다. 같은 zstd인데 14.7MB와 6.5MB로 갈린 건 컬럼별 인코딩 때문이다.

직접 만든 데이터라 비율은 데이터마다 다르다. 실제 테이블에서 하루치만 떼어 같은 비교를 해 보는 데 몇 분이면 된다.

## CSV

CSV가 아직 널리 쓰이는 건 어디서나 열리기 때문이다. 엑셀도 열고 BI 도구도 읽고 텍스트 에디터로도 볼 수 있다. 개발자가 아닌 사람에게 파일을 건네는 용도라면 CSV면 충분하다.

파이프라인 중간 형식으로는 맞지 않는다. 우선 타입이 없어서 읽는 쪽이 추측한다. 매장 코드 `007`이 숫자 `7`이 된다. 추론할 때 앞부분만 보는 도구가 많아서, 뒤쪽에서 다른 값이 나오면 읽다가 실패하거나 컬럼 전체가 문자열로 바뀐다.

컬럼 하나만 필요해도 전체를 읽고 파싱해야 한다. gzip으로 묶으면 중간부터 읽을 수도 없다. 10GB짜리 `csv.gz` 하나는 Spark에서 태스크 하나가 처음부터 끝까지 읽는다. 익스큐터를 몇 대 붙여도 같다.

값 안에 줄바꿈이 들어가면 한 줄이 한 레코드라는 전제도 깨진다. 고객 메모 같은 자유 입력 컬럼이 있을 때 흔하다. Spark에서는 `multiLine` 옵션을 켜야 읽히는데, 그러면 파일을 나눠 읽지 못한다.

## Row-oriented와 column-oriented

Row-oriented 포맷은 한 레코드의 필드를 붙여 놓는다.

```
[1001, KR, 12000, 10:00:00][1002, KR, 8500, 10:00:03][1003, JP, 30000, 10:00:07]...
```

Column-oriented 포맷은 같은 컬럼의 값을 붙여 놓는다.

```
order_id: [1001, 1002, 1003, 1004]
country : [KR, KR, JP, KR]
amount  : [12000, 8500, 30000, 12000]
ts      : [10:00:00, 10:00:03, 10:00:07, 10:00:11]
```

Column-oriented 포맷에서 `sum(amount)`는 `amount` 부분만 읽으면 된다. 위 200만 행에서 재 보면 CSV는 24ms, Parquet은 4ms가 걸린다. Parquet도 컬럼을 전부 읽으면 9ms다. 이 예제는 컬럼이 네 개뿐이고, 컬럼이 100개인 테이블에서 세 개만 쓴다면 차이는 더 벌어진다.

대신 레코드 하나를 쓰려면 컬럼 수만큼 떨어진 자리에 나눠 써야 한다. 그래서 column-oriented 포맷은 수만 행 이상을 메모리에 모았다가 한 번에 쓴다. 이벤트가 하나씩 들어오는 곳에는 row-oriented 포맷이 맞다.

## Parquet

[Parquet](https://parquet.apache.org/)은 행을 먼저 Row Group으로 나누고, 그 안에서 컬럼별로 나눈다.

```
파일
 ├─ Row Group 0
 │    ├─ Column Chunk: order_id  (여러 Page로 구성)
 │    ├─ Column Chunk: country
 │    ├─ Column Chunk: amount
 │    └─ Column Chunk: ts
 ├─ Row Group 1
 └─ Footer   ← 스키마, 각 Column Chunk의 위치와 min/max, null 개수
```

읽는 쪽은 파일 끝의 footer부터 읽고 어디를 읽을지 정한다. 필요한 컬럼의 위치만 찾아가고, min/max를 보고 조건에 맞는 값이 있을 수 없는 Row Group은 건너뛴다.

### 정렬과 Row Group skipping

200만 행을 20만 행씩 Row Group 10개로 나눠 저장하고 `amount > 100000`(16,699행)을 찾아 봤다. 주문이 들어온 순서대로 저장한 파일은 10개를 모두 읽는다. 비싼 주문이 모든 Row Group에 조금씩 섞여 있어서 어느 Row Group도 최댓값이 10만을 넘는다. `amount`로 정렬해 저장하면 1개만 읽는다.

그런데 파일은 14.7MB에서 17.2MB로 커졌다. `amount`로 정렬하면서 `order_id`와 `ts`의 순서가 흐트러져 압축이 덜 되기 때문이다. 정렬 기준은 하나만 잘 고를 수 있으므로 가장 자주 거르는 컬럼으로 정한다. 대부분의 분석 테이블에서는 날짜다.

### 컬럼별 인코딩

Parquet은 zstd 같은 압축을 하기 전에 컬럼별로 인코딩을 한다. `country`처럼 값의 종류가 적으면 dictionary encoding이 잘 맞는다. dictionary `{0: KR, 1: JP}`를 만들고 `[0, 0, 1, 0]`만 저장하는데, 값이 둘이면 하나에 1비트면 된다.

pyarrow는 모든 컬럼에 dictionary encoding을 먼저 시도한다. 전부 다른 값인 `order_id`에서는 손해다. dictionary에 모든 값을 적고 index까지 따로 저장하다가, dictionary가 한도를 넘으면 포기하고 원래 값을 쓴다. 측정해 보면 8바이트 정수 하나를 저장하는 데 9.36바이트를 썼다.

1씩 증가하는 값은 앞 값과의 차이만 저장하는(delta encoding) 편이 훨씬 작다.

```python
import pyarrow as pa
import pyarrow.csv as pcsv
import pyarrow.parquet as pq

table = pcsv.read_csv(
    "orders.csv",
    convert_options=pcsv.ConvertOptions(column_types={"ts": pa.timestamp("ms")}),
)

pq.write_table(
    table, "orders.parquet",
    compression="zstd",
    row_group_size=200_000,
    use_dictionary=["country", "amount"],
    column_encoding={
        "order_id": "DELTA_BINARY_PACKED",
        "ts": "DELTA_BINARY_PACKED",
    },
)

big = pq.read_table(
    "orders.parquet",
    columns=["country", "amount"],
    filters=[("amount", ">", 100_000)],
)
```

이렇게 저장한 파일이 표의 6.5MB다. 압축을 안 해도 7.0MB였으니 거의 전부가 인코딩 덕분이다. 코드에서 `ts`를 밀리초로 지정한 것도 크기에 영향을 준다. 원래 밀리초까지만 있는 값을 나노초로 저장하면 차이값이 백만 배로 커져서 파일이 10.9MB가 된다. pyarrow가 CSV의 소수점 시각을 읽을 때 고르는 기본 단위가 나노초다.

증가하는 ID와 시간 컬럼은 이벤트 테이블에 늘 있으므로 큰 테이블이라면 해 볼 만하다. 다만 오래된 리더는 delta encoding을 못 읽을 수 있다. 읽는 쪽 엔진에서 먼저 확인해야 한다.

어떤 인코딩이 적용됐는지는 메타데이터에서 볼 수 있다.

```python
meta = pq.ParquetFile("orders.parquet").metadata.row_group(0)
for i in range(meta.num_columns):
    c = meta.column(i)
    print(c.path_in_schema, c.encodings, c.total_uncompressed_size, c.statistics.min, c.statistics.max)
```

### Row Group 크기

크게 잡으면 압축과 순차 읽기에 유리하고, 작게 잡으면 건너뛸 수 있는 단위가 촘촘해진다. 쓰는 쪽은 Row Group 하나를 메모리에 모아야 하므로 파티션 여러 개에 동시에 쓰면 메모리를 많이 쓴다. pyarrow의 `row_group_size`는 바이트가 아니라 행 수다. Spark에서 쓰던 128MB 같은 감각으로 넣으면 안 된다.

[ORC](https://orc.apache.org/)도 구조가 거의 같은 column-oriented 포맷이다. Hive를 오래 쓴 환경이 아니라면 지원하는 도구가 더 많은 Parquet을 고르면 된다.

## Avro

[Avro](https://avro.apache.org/)는 row-oriented 바이너리 포맷이다. 파일 헤더에 스키마가 들어 있고, 값은 필드 이름 없이 스키마 순서대로 기록된다.

```json
{
  "type": "record",
  "name": "Order",
  "fields": [
    {"name": "order_id", "type": "long"},
    {"name": "country",  "type": "string", "default": "??"},
    {"name": "amount",   "type": "long"},
    {"name": "ts",       "type": {"type": "long", "logicalType": "timestamp-millis"}}
  ]
}
```

Avro를 쓰는 이유는 크기보다 스키마 변경 규칙이다. 읽을 때 쓰는 쪽 스키마와 읽는 쪽 스키마를 맞춰 보며 변환한다. Kafka에서는 메시지를 보내는 서비스와 받는 서비스가 따로 배포되므로 둘의 스키마가 다른 기간이 반드시 생긴다.

필드를 추가할 때 기본값을 주면, 새 스키마로 예전 메시지를 읽어도 그 자리가 기본값으로 채워진다.

필드를 지울 때는 예전 컨슈머 쪽에서 문제가 생긴다. 아직 배포하지 않은 컨슈머는 예전 스키마로 새 메시지를 읽는다. 지운 필드에 기본값이 있었다면 그 값으로 채워진다. 위 스키마에서 `country`를 지우면 예전 컨슈머는 `"??"`를 받는다. 기본값이 없는 `amount`를 지우면 읽다가 실패한다. fastavro로 확인하면 `SchemaResolutionError`가 난다. 그래서 나중에 지울 가능성이 있는 필드에는 처음부터 기본값을 줘야 한다.

Schema Registry를 같이 쓰면 이런 변경을 등록하는 시점에 막을 수 있다. 호환성 모드가 어느 방향을 검사하는지 확인해야 한다. `BACKWARD`는 새 스키마로 예전 데이터를 읽을 수 있는지만 본다. 프로듀서를 먼저 배포한다면 `FORWARD`나 `FULL`이 필요하다.

분석용으로는 맞지 않는다. 컬럼 하나를 읽으려 해도 모든 레코드를 풀어야 한다. Kafka에서 Avro로 받아 원본을 저장하고, 분석용 테이블은 Parquet으로 바꾸는 구성이 흔하다.

## Arrow

Arrow는 메모리에 컬럼을 어떻게 놓을지 정한 표준이다. Parquet을 메모리에 그대로 올려 계산할 수는 없다. 인코딩과 압축을 풀기 전에는 i번째 값이 어디 있는지 모른다.

Arrow는 고정 길이 타입을 그 폭 그대로 늘어놓는다. int64의 i번째 값은 항상 `시작 주소 + 8 × i`에 있다. null은 행마다 1비트짜리 validity bitmap으로 따로 표시하고, 문자열은 글자를 한 버퍼에 이어 붙인 뒤 시작 위치를 offset 버퍼에 둔다. 이렇게 하면 CPU가 여러 값을 한 번에 처리하기 쉽다. 앞의 `sum(amount)`를 메모리에 있는 Arrow 테이블에서 실행하면 1ms가 안 걸린다.

압축하지 않으니 파일은 크다. 위 표에서 Arrow IPC는 60MB로 Parquet의 4배다. Arrow로 저장하면 읽을 때 디코딩은 안 해도 되지만, 네트워크 너머 스토리지에서 네 배를 받아 와야 한다. 같은 장비의 프로세스끼리 잠깐 주고받을 때는 유리하고, 오브젝트 스토리지에 오래 둘 때는 불리하다.

### 도구 사이의 데이터 전달

도구마다 메모리 레이아웃이 다르면 데이터를 넘길 때마다 변환해야 한다. 같은 레이아웃을 쓰면 복사 없이 주소만 넘기면 된다(zero-copy).

```python
import duckdb
import pandas as pd
import polars as pl
import pyarrow.parquet as pq

orders = pq.read_table("orders.parquet")

by_country = duckdb.sql(
    "SELECT country, sum(amount) AS revenue FROM orders GROUP BY country"
)
df_polars = pl.from_arrow(orders)
df_pandas = orders.to_pandas(types_mapper=pd.ArrowDtype)
```

PySpark도 pandas UDF와 `toPandas()`에서 JVM과 Python 사이를 Arrow로 오간다. 일반 Python UDF를 pandas UDF로 바꾸면 빨라지는 이유 중 하나다.

`to_pandas()`를 옵션 없이 부르면 NumPy 배열로 변환하면서 복사가 일어날 수 있다. null이 있는 정수 컬럼이 `float64`로 바뀌는 것도 이때다. 큰 ID가 있으면 뒷자리가 달라지므로 `ArrowDtype`을 쓴다.

네트워크 너머로 Arrow를 그대로 보내는 프로토콜이 Arrow Flight다. JDBC처럼 행 단위로 바꿨다가 다시 컬럼으로 모으는 과정이 없어서 큰 결과를 옮길 때 유리하다.

## 용도별 선택

| 상황 | 선택 |
|---|---|
| 개발자가 아닌 사람에게 파일 전달 | CSV |
| 분석용 저장 | Parquet + zstd |
| Kafka 메시지 | Avro + Schema Registry |
| 도구나 프로세스 사이 전달 | Arrow |
| 수정, 삭제, 동시 쓰기가 필요한 테이블 | Parquet + 테이블 포맷 |

## 형식을 옮길 때 생기는 문제

타임스탬프는 정밀도와 시간대가 자주 달라진다. pandas는 나노초를 기본으로 써 왔고 BigQuery의 `TIMESTAMP`는 마이크로초다. Spark는 시간대가 있는 타입과 없는 타입을 구분하므로, 어느 쪽으로 저장됐는지에 따라 9시간이 어긋날 수 있다.

`decimal`이 `double`로 바뀌면 금액 합계가 1원씩 틀어진다. 중간에 pandas를 거치는 파이프라인에서 생기기 쉽다.

스트리밍에서 30초마다 Parquet을 쓰면 파일 하나에 몇백 행만 들어간다. 그러면 footer가 데이터만큼 커지고 인코딩도 효과가 없다. 원본은 Avro로 받고 Parquet은 모아서 쓰거나, 주기적으로 합쳐야 한다.

읽고 쓰는 곳마다 스키마를 코드로 적어 두면 타입이 달라졌을 때 바로 드러난다.

```python
import pyarrow as pa

schema = pa.schema([
    ("order_id", pa.int64()),
    ("country", pa.string()),
    ("amount", pa.decimal128(18, 2)),
    ("ts", pa.timestamp("us", tz="UTC")),
])
```

## 참고

- [Parquet File Format](https://parquet.apache.org/docs/file-format/), [Encodings](https://parquet.apache.org/docs/file-format/data-pages/encodings/)
- [Avro Specification: Schema Resolution](https://avro.apache.org/docs/++version++/specification/#schema-resolution)
- [Arrow Columnar Format](https://arrow.apache.org/docs/format/Columnar.html)

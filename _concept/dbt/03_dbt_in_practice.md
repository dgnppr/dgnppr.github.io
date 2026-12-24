---
layout      : concept
title       : dbt 실전 프로젝트 구조와 배포 파이프라인
date        : 2025-06-05 00:00:00 +0900
updated     : 2026-12-25 00:00:00 +0900
tag         : dbt project-structure ci-cd orchestration data-engineering
toc         : true
comment     : true
latex       : true
status      : complete
public      : true
parent      : [[/dbt]]
confidence  : high
relations:
  - { type: references, target: /concept/data-architect/02_how_to_architect_medallion_well }
  - { type: references, target: /adr/data-engineering/2026-003-backfill-checklist }
---

{% raw %}
* TOC
{:toc}

dbt로 첫 모델을 만드는 데는 10분이면 된다. 모델이 서른 개를 넘고 두세 명이 같이 쓰기 시작하면 다른 문제가 생긴다. `orders_v2.sql`과 `orders_final.sql` 중 무엇이 진짜인지 모르고, 로컬에서 돌린 `dbt run`이 운영 테이블을 덮어쓰고, PR이 안전한지는 머지해 봐야 안다.

이 글은 그 시점에 필요한 것들을 순서대로 다룬다. 폴더 구조, 환경 분리, CI, 스케줄링, 문서화다. 예시는 dbt Core와 BigQuery 기준이다.

## 폴더 구조

dbt Labs가 권하는 세 단계를 그대로 쓰면 된다.

```text
models/
├── staging/
│   └── stripe/
│       ├── _stripe__sources.yml
│       ├── _stripe__models.yml
│       ├── stg_stripe__payments.sql
│       └── stg_stripe__customers.sql
├── intermediate/
│   └── finance/
│       └── int_payments_pivoted_to_orders.sql
└── marts/
    └── finance/
        ├── _finance__models.yml
        ├── fct_orders.sql
        └── dim_customers.sql
```

`staging`은 원천 테이블 하나에 모델 하나를 둔다. 컬럼 이름과 타입을 맞추는 데서 멈추고 조인하지 않는다. `marts`는 주문, 고객처럼 업무에서 부르는 단위로 만든다. `intermediate`는 같은 로직이 두 군데서 필요할 때만 만든다. 비어 있어도 괜찮다.

이렇게 나누는 가장 큰 이득은 원천이 바뀔 때 드러난다. Stripe가 컬럼 이름을 바꾸면 `stg_stripe__payments.sql` 하나만 고친다. 마트에서 원천을 직접 읽고 있었다면 어디를 고쳐야 하는지부터 찾아야 한다.

YAML은 루트에 하나로 모으지 않고 폴더마다 둔다. 한 파일에 몰면 서로 다른 모델을 고친 PR끼리 계속 충돌한다.

규칙은 `dbt_project.yml`에 적어 둔다.

```yaml
models:
  analytics:
    staging:
      +materialized: view
      +schema: staging
    intermediate:
      +materialized: ephemeral
    marts:
      +materialized: table
      +schema: marts
      finance:
        +tags: ["finance"]
```

`ephemeral`은 테이블을 만들지 않고 쿼리 안에 CTE로 들어간다. 깔끔하지만 결과를 직접 조회할 수 없어서, 숫자가 틀렸을 때 중간값을 보기 어렵다. 디버깅이 잦은 모델은 `view`로 바꿔 둔다.

## 개발과 운영 분리

접속 정보는 `profiles.yml`에 target별로 둔다.

```yaml
analytics:
  target: dev
  outputs:
    dev:
      type: bigquery
      method: oauth
      project: my-gcp-dev
      dataset: "dbt_{{ env_var('USER') | replace('.', '_') }}"
      threads: 4
    ci:
      type: bigquery
      method: oauth
      project: my-gcp-ci
      dataset: "pr_{{ env_var('PR_NUMBER', 'local') }}"
      threads: 8
    prod:
      type: bigquery
      method: oauth
      project: my-gcp-prod
      dataset: analytics
      threads: 8
```

기본 target은 `dev`다. 운영에 쓰려면 `--target prod`를 직접 적어야 한다. 개발자마다 dataset이 다르니 서로의 테이블을 덮어쓰지 않고, CI는 PR 번호마다 dataset이 따로라 동시에 돌아도 섞이지 않는다.

`method: oauth`는 실행 환경의 인증을 그대로 쓴다. 로컬은 `gcloud auth application-default login`, CI와 운영은 Workload Identity나 서비스 계정 연결로 인증하면 되므로 키 파일을 만들 필요가 없다. 개발자 계정에는 운영 프로젝트 쓰기 권한을 주지 않는다. 설정 실수는 언젠가 일어나고, 그때 막아 주는 건 권한이다.

### 스키마 이름이 예상과 다를 때

`dataset: analytics`에 `+schema: marts`를 주면 테이블이 `marts`가 아니라 `analytics_marts`에 생긴다. dbt가 두 이름을 이어 붙이기 때문이다. 개발자가 서로 덮어쓰지 않게 하려는 기본 동작이다. 운영에서만 짧은 이름을 쓰고 싶으면 매크로를 재정의한다.

```sql
-- macros/generate_schema_name.sql
{% macro generate_schema_name(custom_schema_name, node) -%}
    {%- if target.name == 'prod' and custom_schema_name is not none -%}
        {{ custom_schema_name | trim }}
    {%- else -%}
        {{ target.schema }}
    {%- endif -%}
{%- endmacro %}
```

`else` 쪽이 중요하다. 조건 없이 `custom_schema_name`만 돌려주게 만들면, 개발 환경에서도 모두가 `marts`라는 같은 곳에 쓰게 된다.

이 매크로를 쓰면 개발 환경에서는 모든 모델이 한 dataset에 모인다. 폴더가 달라도 모델 이름이 같으면 부딪히는데, dbt는 프로젝트 안에서 모델 이름이 겹치는 것을 허용하지 않으므로 문제가 되지 않는다.

## CI

### 처음에는 전부 돌린다

```yaml
name: dbt CI
on:
  pull_request:
    branches: [main]

permissions:
  contents: read
  id-token: write

concurrency:
  group: dbt-ci-${{ github.event.pull_request.number }}
  cancel-in-progress: true

jobs:
  build:
    runs-on: ubuntu-latest
    env:
      DBT_PROFILES_DIR: ./
      PR_NUMBER: ${{ github.event.pull_request.number }}
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-python@v5
        with: { python-version: "3.12" }
      - uses: google-github-actions/auth@v2
        with:
          workload_identity_provider: ${{ vars.WIF_PROVIDER }}
          service_account: ${{ vars.CI_SERVICE_ACCOUNT }}
      - run: pip install -r requirements.txt
      - run: dbt deps
      - run: dbt build --target ci --fail-fast
```

`dbt run` 뒤에 `dbt test`를 부르지 않고 `dbt build`를 쓴다. `build`는 모델 하나를 만들면 바로 그 모델의 테스트를 돌리고, 실패하면 하류를 건너뛴다. `run`과 `test`를 나누면 전부 만든 다음에야 첫 모델이 틀렸다는 것을 안다.

dbt 버전은 `requirements.txt`에 고정한다. 버전을 적지 않으면 아무도 코드를 안 고쳤는데 어느 날 CI가 깨진다.

### 느려지면 바뀐 것만 돌린다

모델이 수백 개가 되면 컬럼 하나 고친 PR에도 전체 빌드 비용이 든다. 이때 바뀐 모델과 그 하류만 돌린다.

```bash
gsutil cp gs://my-dbt-artifacts/prod/manifest.json ./prod-state/manifest.json

dbt build --target ci \
  --select state:modified+ \
  --defer --state ./prod-state
```

`state:modified+`는 운영의 `manifest.json`과 비교해 달라진 모델과 하류를 고른다. `--defer`는 이번에 만들지 않은 상류를 운영 테이블에서 읽게 한다. 그래서 CI 계정에 운영 데이터셋 읽기 권한이 있어야 한다.

운영 배포가 끝날 때마다 `manifest.json`을 올려 두는 단계도 필요하다. 배포가 실패했는데 새 manifest가 올라가면, 다음 PR은 운영에 없는 상태와 비교하게 된다. 업로드는 빌드가 성공한 다음에만 한다.

써 보면 안 바뀐 모델이 자꾸 선택되는 경우가 있다. 대개 환경에 따라 달라지는 설정 때문이다. `dbt_project.yml`에 `target.name`으로 갈리는 설정이 있으면 CI와 운영이 다르게 보인다. `state_modified_compare_more_unrendered_values` 플래그를 켜면 렌더링하기 전 값을 비교해서 줄어든다. 반대로 `var`나 `env_var`의 값만 바뀐 경우에는 바뀐 것으로 안 잡힐 수 있다.

데이터 없이 SQL만 확인하고 싶으면 `--empty`를 붙인다. 모든 `ref()`와 `source()`를 0행으로 읽어서, 컬럼 이름이나 타입 오류를 거의 공짜로 잡는다. 테스트는 빈 테이블에서 대부분 통과하므로 검증을 대신하지는 못한다. 먼저 `--empty`로 빠르게 실패시키고 통과하면 실제 데이터로 돌리는 두 단계로 쓰면 좋다.

CI가 만든 `pr_123` 같은 dataset은 PR을 닫아도 남는다. CI 프로젝트의 dataset에 기본 테이블 만료를 3일쯤 걸어 두면 따로 지우지 않아도 된다.

## 스케줄링

처음에는 하루 한 번 `dbt build --target prod`면 된다. 모델마다 갱신 주기가 달라지면 태그나 그래프로 골라 돌린다.

```bash
dbt build --select tag:finance      # 재무 태그만
dbt build --select +fct_orders      # fct_orders와 그 상류 전부
dbt build --select fct_orders+      # fct_orders와 그 하류 전부
dbt build --select @fct_orders      # 하류 전부와, 그 하류를 만드는 데 필요한 모든 상류
```

Airflow를 이미 쓰고 있다면 dbt 실행도 거기에 맡긴다. 태스크를 어떻게 쪼갤지가 고민인데, 세 가지 방법이 있다.

`dbt build`를 태스크 하나로 두는 게 가장 단순하다. 순서는 dbt가 알아서 한다. 중간에 실패하면 전부 다시 돌려야 할 것 같지만, dbt에는 `dbt retry`가 있다. 직전 실행의 `run_results.json`을 읽어 실패한 지점부터 이어서 돌린다. 단 재시도하는 워커에 그 파일이 남아 있어야 한다. 쿠버네티스처럼 태스크마다 컨테이너가 새로 뜨는 환경이면 `target/` 폴더를 외부 저장소에 보관해야 한다.

도메인별로 태스크를 나누면 재무와 마케팅을 따로 재시도하고 따로 스케줄할 수 있다. 대신 두 태그가 같은 상류를 공유할 때 누가 먼저 만들지를 Airflow에 직접 적어야 한다. dbt가 이미 아는 순서를 손으로 한 번 더 관리하는 셈이라, 모델이 늘면 어긋나기 쉽다.

모델마다 태스크를 만들고 싶으면 astronomer-cosmos 같은 도구가 `manifest.json`을 읽어 DAG를 만들어 준다. 어느 모델에서 실패했는지 Airflow 화면에서 바로 보이지만, 모델이 수백 개면 태스크도 수백 개가 되고 스케줄러 부담이 커진다.

순서대로 시도해 보고 불편할 때 다음으로 넘어가면 된다. 처음부터 모델 단위로 쪼갤 이유는 별로 없다.

어느 쪽이든 다시 실행했을 때 결과가 같아야 한다. `table` 모델은 통째로 바뀌므로 괜찮다. `incremental` 모델은 `unique_key`가 없으면 재시도할 때마다 행이 늘어난다. Airflow의 `retries`를 켜기 전에 증분 모델부터 확인한다. 과거 구간을 다시 채울 때 주의할 점은 [백필 체크리스트](/adr/data-engineering/2026-003-backfill-checklist/)에 있다.

## 문서와 테스트를 모델 옆에 두기

```yaml
# models/marts/finance/_finance__models.yml
models:
  - name: fct_orders
    description: >
      주문 1건이 1행. 결제 완료 기준이고 취소 주문은 제외한다.
    columns:
      - name: order_id
        description: 주문 번호
        data_tests: [unique, not_null]
      - name: customer_id
        description: dim_customers의 고객 번호
        data_tests:
          - relationships:
              arguments:
                to: ref('dim_customers')
                field: customer_id
```

테스트 키가 `tests:`에서 `data_tests:`로 바뀌었다. 옛 이름도 동작하지만 한 리소스에 둘을 섞어 쓸 수는 없다. `relationships`의 인자를 `arguments:` 아래에 적는 문법은 1.10.5부터다. 그 전 버전에서는 `to`와 `field`를 한 단계 위에 바로 적는다.

설명에는 컬럼 이름을 풀어 쓰지 말고 이름만 봐서는 모르는 것을 적는다. "주문 금액"보다 "부가세 포함, 쿠폰 차감 후"가 쓸모 있다. 모든 컬럼을 채우려 하면 대부분 이름을 반복하게 되니, 한 행이 무엇인지와 헷갈리는 컬럼부터 적는다.

이 설명은 기본적으로 dbt 문서 사이트에서만 보인다. `persist_docs`를 켜면 BigQuery 콘솔의 테이블과 컬럼 설명으로도 들어간다. 분석가는 대개 콘솔을 먼저 열기 때문에 이쪽이 더 많이 읽힌다.

```yaml
models:
  analytics:
    +persist_docs: { relation: true, columns: true }
```

`dbt docs generate`가 만드는 문서 사이트는 모델 단위 계보까지 보여 준다. 컬럼 단위 계보는 dbt 플랫폼의 유료 기능이다. dbt Core만 쓴다면 별도 도구가 필요하다.

모델을 어떤 대시보드가 쓰는지는 dbt가 모른다. `exposures`에 적어 두면 계보에 나타난다.

```yaml
exposures:
  - name: finance_weekly_dashboard
    type: dashboard
    url: https://looker.example.com/dashboards/42
    depends_on: [ref('fct_orders'), ref('dim_customers')]
    owner: { name: Finance Analytics, email: finance@example.com }
```

모델을 고치기 전에 `dbt ls --select fct_orders+ --resource-type exposure`를 실행하면 영향받는 대시보드가 나온다. 사람이 직접 적는 목록이라 빠지기 쉬우니, 경영진 보고나 정산처럼 틀리면 곤란한 것만 적고 그것만큼은 최신으로 유지한다.

## 실행 기록 남기기

dbt는 실행할 때마다 `target/run_results.json`에 모델별 상태와 소요 시간을 남긴다. 다음 실행이 덮어쓰므로 어딘가에 쌓아 두지 않으면 사라진다.

```python
import json

with open("target/run_results.json") as f:
    run = json.load(f)

for r in run["results"]:
    if r["status"] in ("error", "fail", "runtime error"):
        print("실패", r["unique_id"], r["message"])

slowest = sorted(run["results"], key=lambda r: r["execution_time"], reverse=True)[:10]
for r in slowest:
    print(f'{r["execution_time"]:7.1f}s  {r["unique_id"]}')
```

처음엔 이 정도로 충분하다. 결과를 BigQuery 테이블에 하루치씩 쌓기 시작하면 "이 모델이 언제부터 느려졌나"에 답할 수 있다. 직접 만들기 번거로우면 `dbt_artifacts`나 `elementary` 패키지가 적재를 대신해 준다.

## 어디서부터 손댈까

이미 돌아가는 프로젝트라면 환경 분리가 먼저다. 운영 테이블을 실수로 덮어쓰는 일이 가장 비싸다. 그다음이 전체 빌드 CI, 그다음이 폴더 정리다. 폴더를 옮기면서 모델 이름을 바꾸면 하류 쿼리와 대시보드가 깨지므로, CI가 있어야 안심하고 할 수 있다. 바뀐 것만 돌리는 CI와 태스크 분할은 실제로 느리다고 느낄 때 해도 늦지 않다.

## 참고

- dbt, [How we structure our dbt projects](https://docs.getdbt.com/best-practices/how-we-structure/1-guide-overview)
- dbt, [Caveats to state comparison](https://docs.getdbt.com/reference/node-selection/state-comparison-caveats)
- dbt, [Defer](https://docs.getdbt.com/reference/node-selection/defer), [The empty flag](https://docs.getdbt.com/docs/build/empty-flag)
- dbt, [Data tests](https://docs.getdbt.com/docs/build/data-tests)
{% endraw %}

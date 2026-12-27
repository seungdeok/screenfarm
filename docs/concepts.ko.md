# 개념

> 이 문서는 번역본입니다. 기준은 영어 원문 [concepts.md](concepts.md)이며, 두 문서가 다르면 원문을 따릅니다.

API 뒤에 있는 개념을 설명합니다. 정확한 규칙은 [명세](spec/SPEC.ko.md#5-개념)에 있고, 이 문서와 명세가 다르면 명세를 따릅니다.

## Run, 화면, pool

- **run**은 에이전트 하나가 맡은 작업 하나입니다. 스크립트가 `POST /runs`로 만들고, `complete`나 `cancel`로 끝냅니다.
- **화면(screen)**은 run에 딸린 브라우저 하나입니다. v0.1에서 화면은 headless Chromium이고, server가 WebKit을 허용하면 headless WebKit(Safari의 엔진)일 수도 있습니다. run 하나가 화면을 여러 개 가질 수 있습니다.
- **pool**은 화면이 실행되는 곳입니다. `{web_slot: 4}` 같은 용량을 가집니다. server에는 pool이 두 개 있습니다. Chromium 화면용 `web`은 슬롯이 `MAX_WEB_SCREENS`개이고, WebKit 화면용 `webkit`은 `MAX_WEBKIT_SCREENS`개입니다. `webkit` pool은 `MAX_WEBKIT_SCREENS`가 0보다 클 때만 생깁니다. run은 모든 화면이 한꺼번에 들어갈 자리가 있어야 시작하고, 그 전까지는 대기열에서 기다립니다([스케줄링](spec/SPEC.ko.md#6-스케줄링)).

에이전트는 사용자 자신의 프로세스입니다. 화면의 `connect_url`로 바깥에서 붙습니다. Chromium 화면에는 Playwright든 다른 CDP 클라이언트든 상관없고, WebKit 화면에는 Playwright의 `webkit.connect`로 붙습니다. ScreenFarm 안에서 실행되는 일은 없습니다.

### Run 상태

```mermaid
stateDiagram-v2
    [*] --> queued: POST /runs
    queued --> reserving: 필요한 것의 일부를 확보
    queued --> booting: 전부 확보
    reserving --> booting: 전부 확보
    reserving --> queued: 60초 안에 나머지를 못 얻음
    booting --> running: 모든 화면이 live
    running --> needs_human: 에이전트가 사람을 부름
    needs_human --> running: 잡힌 화면이 더 없거나 resume
    running --> completed: complete
    needs_human --> completed: complete
    booting --> failed: 화면이 실패하거나 브라우저가 종료됨
    running --> failed
    needs_human --> failed
    completed --> [*]
    failed --> [*]
    cancelled --> [*]
    ended_by_human --> [*]
```

그림에 없는 것: 끝나지 않은 run은 어느 상태에서든 `DELETE /runs/:id`를 받거나 10분 동안 활동이 없으면 `cancelled`가 됩니다. 사람이 제어 페이지의 **작업 끝내기** 버튼으로 끝내면(`POST /runs/:id/end`) `ended_by_human`이 됩니다. 활동이란 run의 admin 토큰으로 부른 API 호출, 열려 있는 `connect_url` 연결, 그리고 열려 있는 조작 페이지를 말합니다. 조작 페이지는 사람이 마지막으로 입력한 뒤 30분까지 활동으로 칩니다. SDK는 기다리는 동안 long-poll을 하므로, 기다리는 run이 취소되지는 않습니다.

`completed`, `failed`, `cancelled`, `ended_by_human`은 끝난 상태입니다. 화면이 멈추고, run은 기본으로 한 시간(`RUN_RETENTION_MINUTES`) 동안 조회만 되다가 지워집니다.

### 화면 상태

`pending → booting → live → released`. 화면이 뜨지 못하거나 브라우저가 종료되면 `failed`가 되고, 그 run도 `failed`가 됩니다.

## 토큰과 lease

둘은 서로 다른 것이고, 이 둘을 나눠 둔 것이 설계의 핵심입니다([원칙 2](spec/SPEC.ko.md#3-원칙)).

- **토큰**은 무언가를 *요청할* 권리입니다. 링크에 들어 있고, 서명되어 있으며, 24시간 유효합니다.
- **lease**는 *지금* 화면에서 누가 일하는지를 나타냅니다. 에이전트이거나 사람입니다.

### 토큰

`POST /runs`는 두 종류의 링크를 돌려줍니다. 링크마다 범위(scope)가 정해진 토큰이 들어 있습니다.

| 링크 | 범위 | 할 수 있는 것 |
|---|---|---|
| `control_url` | `screen:control` | 화면 하나를 보고 조작하기, run 전체를 끝내기 |
| `connect_url` | `run:admin` | Playwright로 브라우저 조작하기. 응답의 `token`과 같은 토큰이라, `resume`을 포함한 run의 모든 호출에 Bearer 토큰으로도 씁니다. |

보기 전용 링크는 없습니다([ADR 0029](adr/0029-one-person-per-screen-and-the-screen-switches-between-agent-and-person-by-itself.md)).

화면은 한 번에 한 사람만 엽니다. 다른 사람이 같은 화면의 링크를 열면 누가 쓰고 있는지만 보이고 화면은 보이지 않습니다. 쓰던 사람이 페이지를 닫고 10초가 지나면 열 수 있습니다. 링크 하나는 세션 하나이기도 해서, 같은 링크를 다른 곳에서 또 열면 세션이 그쪽으로 옮겨 가고 이전 페이지에는 "이 링크를 다른 탭이나 브라우저에서 열었어요"가 뜹니다. 화면을 여러 사람에게 번갈아 맡기려면 `POST /runs/:id/links`(또는 SDK의 `createLink`)로 사람마다 이름 붙인 링크를 발급하세요.

페이지 링크는 토큰을 `#token=` fragment에 담습니다. 브라우저는 fragment를 server로 보내지 않습니다. `connect_url`은 `chromium.connectOverCDP(connectUrl)`와 `webkit.connect(connectUrl)`가 헤더 없이 동작하도록 토큰을 `?token=` query에 담습니다. 그래서 이 query가 프록시 로그에 남지 않게 해야 합니다.

run 조회는 run이 있는 동안, 끝난 뒤에도 됩니다. 변경은 끝나지 않은 run에만 됩니다.

### Lease

```mermaid
stateDiagram-v2
    agent --> human: 조작 페이지의 사람이 클릭하거나 입력
    human --> agent: 프로그램이 resume을 부름
```

- 버튼은 없습니다. 사람이 처음 입력하는 순간 화면이 그 사람 차례가 되고, `running`이던 run은 `needs_human`이 됩니다.
- 화면을 돌려주는 건 프로그램의 `resume`뿐입니다(예: 채팅 봇이 새 지시를 받았을 때). 페이지를 닫아도 돌아가지 않습니다.
- 사람에게 시간 제한은 없습니다.

### 함께 동작하는 방식

1. 에이전트가 사람만 할 수 있는 일을 만나면 `needsHuman`(`POST /runs/:id/needs-human`)을 부릅니다. run은 `needs_human`이 됩니다.
2. 스크립트가 사람에게 `control_url`을 보여 줍니다. 사람이 링크를 열고 화면에 입력하거나 클릭합니다. 페이지에는 "사람이 조작 중이에요"가 뜹니다.
3. 입력은 그 화면에만, 그 사람의 페이지에서만 들어갑니다.
4. 일을 마치면 사람이 에이전트에게 이어서 하라고 말하고, 프로그램이 `resume`을 부릅니다. run은 다시 `running`이 되고, `needsHuman`이 반환되어 스크립트가 이어서 진행합니다.

부르지 않았을 때도 사람은 에이전트가 일하는 중에 끼어들 수 있습니다. 첫 입력이 같은 방식으로 run을 멈춥니다.

일시정지는 협조에 기댑니다. 사람이 일하는 동안 에이전트가 `connect_url`로 보내는 입력을 ScreenFarm이 막지는 않습니다([ADR 0004](adr/0004-cooperative-pause-for-human-takeover.md)). SDK의 `needsHuman`은 그저 기다릴 뿐이고, 여러 단계를 진행하는 에이전트는 단계마다 먼저 `waitUntilRunning`을 부릅니다.

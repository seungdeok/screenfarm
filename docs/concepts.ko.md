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

그림에 없는 것: 끝나지 않은 run은 어느 상태에서든 `DELETE /runs/:id`를 받거나 10분 동안 활동이 없으면 `cancelled`가 됩니다. 사람이 조작 링크로 끝내면(`POST /runs/:id/end`) `ended_by_human`이 됩니다. 활동이란 run의 admin 토큰으로 부른 API 호출이나, 열려 있는 `connect_url` 연결을 말합니다. SDK는 기다리는 동안 long-poll을 하므로, 기다리는 run이 취소되지는 않습니다.

`completed`, `failed`, `cancelled`, `ended_by_human`은 끝난 상태입니다. 화면이 멈추고, run은 한 시간 동안 조회만 되다가 지워집니다.

### 화면 상태

`pending → booting → live → released`. 화면이 뜨지 못하거나 브라우저가 종료되면 `failed`가 되고, 그 run도 `failed`가 됩니다.

## 토큰과 lease

둘은 서로 다른 것이고, 이 둘을 나눠 둔 것이 설계의 핵심입니다([원칙 2](spec/SPEC.ko.md#3-원칙)).

- **토큰**은 무언가를 *요청할* 권리입니다. 링크에 들어 있고, 서명되어 있으며, 24시간 유효합니다.
- **lease**는 *지금* 화면을 누가 조작하는지를 나타냅니다. 에이전트이거나 사람 한 명입니다.

조작 링크를 가졌다고 조작하고 있는 것은 아닙니다. 먼저 lease를 얻어야 하고, lease는 한 사람만 가질 수 있습니다.

### 토큰

`POST /runs`는 네 종류의 링크를 돌려줍니다. 링크마다 범위(scope)가 정해진 토큰이 들어 있습니다.

| 링크 | 범위 | 할 수 있는 것 |
|---|---|---|
| `board_url` | `run:view` | run의 모든 화면 보기 |
| `view_url` | `screen:view` | 화면 하나 보기 |
| `control_url` | `screen:control` | 화면 하나를 보고, 넘겨받고, 입력하고, run을 재개하거나 run 전체를 끝내기 |
| `connect_url` | `run:admin` | Playwright로 브라우저 조작하기. 응답의 `token`과 같은 토큰이라, run의 모든 호출에 Bearer 토큰으로도 씁니다. |

![실행 중인 run의 보드 페이지. 상태는 "The agent is working"이고, 로그인 양식이 뜬 화면 하나 아래에 "Screen"과 "1 watching"이 적혀 있습니다.](images/board.png)

링크 하나는 세션 하나입니다. 한 사람이 페이지 하나로 씁니다. 같은 링크를 다른 곳에서 또 열면 세션이 그쪽으로 옮겨 가고, 이전 페이지에는 "This link was opened in another tab or browser"가 뜹니다. run을 여러 사람과 함께 보려면 `POST /runs/:id/links`(또는 SDK의 `createLink`)로 사람마다 링크를 따로 발급하세요.

페이지 링크는 토큰을 `#token=` fragment에 담습니다. 브라우저는 fragment를 server로 보내지 않습니다. `connect_url`은 `chromium.connectOverCDP(connectUrl)`와 `webkit.connect(connectUrl)`가 헤더 없이 동작하도록 토큰을 `?token=` query에 담습니다. 그래서 이 query가 프록시 로그에 남지 않게 해야 합니다.

run 조회는 run이 있는 동안, 끝난 뒤에도 됩니다. 변경은 끝나지 않은 run에만 됩니다.

### Lease

```mermaid
stateDiagram-v2
    agent --> human: 사람이 얻음 (10분 유효)
    human --> grace: viewer 소켓이 닫히거나 ping에 응답하지 않음
    grace --> human: 같은 조작 링크가 10초 안에 다시 연결
    human --> agent: 반납하거나 10분이 지남
    grace --> agent: 10초가 지남
```

- 사람은 viewer WebSocket(`/ws`)으로 lease를 얻고, lease는 그 소켓에 묶입니다. 입력은 그 소켓에서 온 것만 받습니다.
- 누군가 lease를 가지고 있거나 10초 grace 중이면 다른 사람은 가져갈 수 없습니다(`lease_held`).
- 같은 조작 링크를 다른 탭에서 또 열면 lease는 가장 최근 탭으로 옮겨 가고, 이전 탭은 닫힙니다.
- lease는 최대 10분입니다. 그 뒤에는 사람이 끝내지 못했어도 조작이 에이전트에게 돌아갑니다.

### 함께 동작하는 방식

1. 에이전트가 사람만 할 수 있는 일을 만나면 `needsHuman`(`POST /runs/:id/needs-human`)을 부릅니다. run은 `needs_human`이 됩니다.
2. 스크립트가 사람에게 `control_url`을 보여 줍니다. 사람이 링크를 열고 **조작하기**를 누르면 lease를 얻습니다. 브라우저 언어가 한국어가 아니면 페이지가 영어로 나오고, 버튼 이름은 **Take control**입니다.
3. 사람이 입력하고 클릭합니다. 입력은 그 화면에만, 그 사람의 소켓에서만 들어갑니다.
4. **다 했어요**(영어로는 **Done**)를 누르면 lease를 반납합니다. 조작이 에이전트에게 돌아가고, run의 화면을 잡은 사람이 더 없으면 run은 다시 `running`이 됩니다. `needsHuman`이 반환되고 스크립트가 이어서 진행합니다.

![조작을 넘겨받은 조작 페이지. 상태는 "The agent needs help"이고 요청은 "Enter the code"입니다. 채워진 Done 버튼 옆에 텍스트를 보내는 입력란이 있고, 화면 위에는 입력이 화면으로 간다는 안내와 조작이 에이전트에게 돌아가기까지 남은 시간이 적혀 있습니다. 사람이 페이지에 123456을 입력했고, 화면 아래에는 "1 watching · You are in control"이 적혀 있습니다.](images/control.png)

일시정지는 협조에 기댑니다. 사람이 조작하는 동안 에이전트가 `connect_url`로 보내는 입력을 ScreenFarm이 막지는 않습니다([ADR 0004](adr/0004-cooperative-pause-for-human-takeover.md)). SDK의 `needsHuman`은 그저 기다릴 뿐입니다.

> 이 문서는 규범이 아닌 번역본입니다. 기준은 영어 원문 [SPEC.md](SPEC.md)이며, 두 문서가 다르면 원문을 따릅니다.

# ScreenFarm 명세

- Status: Draft
- Version: 0.1
- Last updated: 2026-12-27

원문 SPEC.md가 규범 명세입니다. 명세는 ADR을 통해서만 바뀝니다([docs/adr/README.md](../adr/README.md) 참고).

## 1. 요약

ScreenFarm은 자동화 에이전트가 쓸 화면을 직접 호스팅해서 띄워 주는 서비스입니다. 화면은 에이전트가 조작하는 브라우저입니다(v0.1에서는 headless Chromium). 화면의 링크는 한 번에 한 사람이 열어 실시간으로 보고 조작할 수 있습니다. 그동안 에이전트는 멈춥니다.

`docker compose up`으로 띄웁니다. 스크립트가 HTTP 호출 한 번으로 run을 만들면 화면마다 링크 두 개를 바로 받습니다. 사람용 조작 링크와 Playwright용 `connect_url`입니다. 자리가 날 때까지 run은 큐에서 기다릴 수 있습니다. 에이전트는 막히면 사람을 부르고 기다립니다. 에이전트의 프로그램이 resume을 부르면 이어서 진행합니다. 예를 들어 누군가 에이전트에게 새로 지시했을 때입니다.

## 2. 동기

실제 화면을 조작하는 에이전트는 자주 막힙니다. captcha, 로그인, 2단계 인증, 사람이 판단해야 하는 순간 같은 것들입니다. 누군가 에이전트가 보는 화면을 보고 잠깐 끼어들어야 하고, 그 뒤에는 에이전트가 계속 이어 가야 합니다.

호스팅형 디바이스 팜은 분 단위로 과금하고 남의 하드웨어에서 돕니다. 모든 팀에 맞지는 않습니다.

- iOS는 Apple 하드웨어가 필요합니다. Apple의 macOS 라이선스는 호스트 한 대에 macOS VM을 두 개까지만 허용합니다. 공유 하드웨어에서 분 단위로 과금하는 팜은 이 조건과 맞지 않습니다.
- 내부망 밖으로 나갈 수 없는 사내 앱을 테스트하는 팀이 있습니다.
- 이미 Mac mini나 서버를 갖고 있는데 놀리고 있는 팀이 많습니다.

ScreenFarm은 이미 가진 하드웨어에서 돌아갑니다. v0.1은 웹 화면만 다룹니다. 다만 core는 저마다 다른 자원을 쓰는 여러 종류의 화면을 염두에 두고 만들었기 때문에, 모바일 드라이버는 나중에 설계를 갈아엎지 않고 붙일 수 있습니다.

## 3. 원칙

아래는 반드시 지켜야 하는 규칙입니다. 바꾸려면 ADR이 필요합니다.

1. **에이전트는 화면에 붙을 뿐, 화면 안에 살지 않는다.** 에이전트는 사용자의 프로세스입니다. `connect_url`과 API를 통해 바깥에서 연결합니다.
2. **토큰은 화면을 열 권리이고, lease는 *지금* 화면에서 일하는 주체다.** 조작 링크를 연다고 에이전트가 멈추지는 않습니다. 사람이 화면에 입력해야 멈춥니다.
3. **core는 순수하고 결정적이다. 시계, ID, 서명은 주입받는다.** [Core purity](#core-purity)를 참고하세요.
4. **링크는 화면이 준비되기 전부터 유효하다.** `POST /runs`는 run이 아직 큐에 있어도 모든 링크를 한 번에 돌려줍니다.
5. **배우기 쉬워야 한다. Docker만 있으면 된다.** `docker.sock`, VM, UDP 포트 대역, 외부 데이터베이스를 쓰지 않습니다. 직접 운영하는 사람이 알아야 할 것은 Docker, `.env` 파일, URL뿐입니다. 예외가 둘 있고, 둘 다 기기 화면입니다. iOS 화면과 Mac에서 도는 Android 화면에는 Docker 밖의 Mac에서 도는 프로그램인 device host가 필요합니다([ADR 0033](../adr/0033-ios-simulator-screens-through-a-mac-host.md), [ADR 0034](../adr/0034-android-screens-run-an-emulator-each-on-linux-kvm-or-a-mac-device-host.md)). 컨테이너 안에서 도는 Android 화면에는 KVM이 있는 Linux x86-64 호스트가 필요하고, `/dev/kvm`을 컨테이너에 넘겨야 합니다([ADR 0034](../adr/0034-android-screens-run-an-emulator-each-on-linux-kvm-or-a-mac-device-host.md)).
6. **기본값이 안전해야 한다.** run을 만들려면 API key가 있어야 합니다. 토큰은 범위가 정해져 있고 수명이 짧습니다.

### Core purity

`packages/core`에는 스케줄러, run과 lease 상태, 토큰 로직이 들어 있습니다. core는 I/O를 하지 않고 바깥 상태를 읽지 않습니다. 필요한 것은 모두 주입받습니다.

```ts
export interface FarmDeps {
  now(): number; // server: Date.now
  newId(): string; // server: crypto.randomUUID
  sign(data: string): string; // server: base64url(HMAC-SHA256(TOKEN_SECRET, data))
  verify(data: string, sig: string): boolean; // server: timingSafeEqual
}
```

두 가지 검사로 이 규칙을 강제하고, `test/purity.test.ts`가 둘 다 확인합니다.

- Biome은 `packages/core/src`에서 `node:*`, `ws`, `@screenfarm/*` import와 전역 `Date`, `setTimeout`, `setInterval`, `setImmediate`, `fetch`, `WebSocket`, `process`, `crypto`, `performance`를 거부합니다.
- core는 `"types": []`로, DOM lib 없이 컴파일하며 `@types/node`에 의존하지 않습니다. Node 전역을 쓰면 타입 검사에서 실패합니다.

core 메서드는 동기입니다. 상태를 바꾸고 effect 목록(`start_screen`, `stop_screen`, `run_changed`, `run_dropped`)을 돌려줍니다. server는 effect를 순서대로 적용합니다. 드라이버 결과는 이후 이벤트 루프 턴에서 새로운 core 호출로 돌아옵니다. core 호출 안에서 core를 다시 부르는 일은 없습니다.

## 4. 범위

### v0.1

- 웹 화면. 화면마다 headless Chromium 하나, 또는 headless WebKit(Safari 엔진, Playwright 빌드) 하나.
- 외부 에이전트(예: Playwright 스크립트)가 run을 만들고, `running`이 될 때까지 기다린 뒤 `connect_url`로 조작합니다.
- 브라우저에서 실시간 보기와 사람의 조작 인계. 화면마다 조작 페이지 하나, 한 번에 한 사람([ADR 0029](../adr/0029-one-person-per-screen-and-the-screen-switches-between-agent-and-person-by-itself.md)).
- 여러 pool에 걸친 다중 화면 run. 자원 요구량으로 스케줄링합니다.
- 이 저장소 안에서 쓰는 JavaScript SDK와 예제 프로젝트 하나.
- 화면의 조작 링크 추가 발급. 사람마다 하나씩, 표시 이름은 선택([ADR 0015](../adr/0015-one-link-is-one-session-with-one-socket.md), [ADR 0029](../adr/0029-one-person-per-screen-and-the-screen-switches-between-agent-and-person-by-itself.md)).
- 환경 변수로 설정하는 multi-arch Docker 이미지 하나.
- Mac에서 도는 iOS Simulator 화면. Docker 밖의 device host를 거칩니다([ADR 0033](../adr/0033-ios-simulator-screens-through-a-mac-host.md)).
- Android 에뮬레이터 화면. 화면마다 에뮬레이터 하나를 Mac에서 device host를 거쳐 돌립니다([ADR 0034](../adr/0034-android-screens-run-an-emulator-each-on-linux-kvm-or-a-mac-device-host.md)). KVM이 있는 Linux x86-64 호스트의 컨테이너 안에서 돌리는 것은 정해졌지만 아직 만들지 않았습니다.
- 화면마다 녹화 영상과 스크린샷을, run마다 디버깅용 로그를 run이 지워질 때까지 메모리에 둡니다([ADR 0040](../adr/0040-the-server-keeps-each-run-s-recording-and-log-in-memory-until-the-run-is-removed.md)).

### 나중에

- 실제 iPhone.
- 멀티테넌트 격리. 화면별 uid 분리 또는 화면별 컨테이너.
- 예약 타임아웃 때 큐 위치 유지, 또는 aging.
- 영속화(Postgres).
- WebRTC 실시간 보기(neko).
- `npx create-screenfarm`. compose 파일과 `.env.example`을 복사하고 키를 만들어 주는 scaffold.

### 범위 밖

- 내장 LLM 에이전트.
- Webhook.
- 화면을 잠재우거나 run 사이에 유지하기.
- 상태를 공유하는 여러 인스턴스.
- 다중 화면 run에서 화면 하나만 일시정지하기.
- 인계 중 에이전트 입력을 막는 프록시([ADR 0004](../adr/0004-cooperative-pause-for-human-takeover.md)).
- npm 패키지, 설정 파일, 관리 UI([ADR 0005](../adr/0005-self-hosted-docker-image-is-the-only-distribution.md)).

## 5. 개념

- **run**은 에이전트 하나가 맡은 작업 하나입니다. 화면을 하나 이상 가집니다.
- **screen**은 브라우저 하나입니다. 어느 pool에서 드라이버가 띄웁니다. v0.1에서는 화면 하나가 정확히 run 하나에 속합니다. 모델 자체는 나중에 화면을 공유할 수 있게 되어 있습니다.
- **pool**에는 용량과 실행할 수 있는 드라이버 목록이 있습니다. 용량은 `{web_slot: 4}`나 `{kvm: 2}` 같은 자원 벡터입니다. 화면마다 요구량이 있습니다(기본값 `{web_slot: 1}`). 기본 pool은 둘입니다. `web` 드라이버용 `web: {web_slot: N}`, 그리고 `webkit` 드라이버용 `webkit: {webkit_slot: N}`입니다. `webkit` pool은 `MAX_WEBKIT_SCREENS`가 0보다 클 때만 있습니다. `webkit` 화면의 요구량은 `{webkit_slot: 1}`입니다([ADR 0022](../adr/0022-webkit-screens-through-playwright.md)). `ios` 드라이버용 `ios: {ios_slot: N}` pool과 `android` 드라이버용 `android: {android_slot: N}` pool도 있습니다. 각각 `MAX_IOS_SCREENS`나 `MAX_ANDROID_SCREENS`가 0보다 클 때만 있습니다. device host의 가장 최근 hello가 돌릴 수 없다고 한 종류가 필요한 run은 `422 unsatisfiable`을 받습니다. device host는 아직 돌릴 수 없는 종류를 30초마다 다시 확인하고, 달라지면 hello를 다시 보냅니다([ADR 0044](../adr/0044-the-device-host-checks-again-and-the-server-follows-its-newest-hello.md)). 화면의 요구량은 `{ios_slot: 1}`과 `{android_slot: 1}`입니다. 이 화면들은 **device host**에서 돕니다. device host는 이 저장소의 프로그램으로, Docker 밖의 Mac에서 돌고, server는 공유 키로 인증한 WebSocket 하나로 [device host의 메시지](../../packages/device-host/README.md#messages)를 주고받으며 이를 부립니다([ADR 0033](../adr/0033-ios-simulator-screens-through-a-mac-host.md)). 이 연결이 끊기면 그 위의 화면은 실패하고 server가 이유를 로그에 남깁니다. 끊긴 동안 시작한 화면은 바로 실패합니다. `DEVICE_HOST_TEST_SCREENS=1`이면 화면은 테스트 패턴을 보여 주는 테스트 화면입니다. 그렇지 않으면 `ios` 화면은 iOS Simulator이고 `android` 화면은 Android 에뮬레이터입니다. Android 화면은 `ANDROID_HOST`가 정한 곳에서 돌고, 지금은 `device-host`만 만들었습니다([ADR 0034](../adr/0034-android-screens-run-an-emulator-each-on-linux-kvm-or-a-mac-device-host.md)). 정해졌지만 아직 만들지 않은 것: `ANDROID_HOST=container`면 `android` 화면이 컨테이너 안에서 돕니다.
- **device**: 화면은 Playwright 기기 목록에 있는 기기(`iPhone 15`, `Pixel 7` 등)로 시작할 수 있습니다. 그러면 그 기기의 viewport, 배율, user agent, 터치를 갖습니다. 기기를 정하지 않으면 1280×800 데스크톱입니다. ([ADR 0023](../adr/0023-a-target-can-start-its-screen-as-a-device.md))
- **lease**는 지금 화면에서 누가 일하는지 나타냅니다. 에이전트이거나 사람입니다.

### Run 상태

| 이전                                | 이벤트                                                                                                                                                                                                                   | 다음                                   |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------- |
| —                                   | 제출                                                                                                                                                                                                                     | `queued`                               |
| `queued`                            | 스케줄러가 필요한 자원 일부를 예약                                                                                                                                                                                       | `reserving`                            |
| `queued`, `reserving`               | 스케줄러가 전부 예약                                                                                                                                                                                                     | `booting` (화면 시작)                  |
| `reserving`                         | 예약 타임아웃(60초)                                                                                                                                                                                                      | `queued`, 큐 맨 뒤로. 예약은 전부 반납 |
| `booting`                           | 모든 화면이 live                                                                                                                                                                                                         | `running`                              |
| `booting`, `running`, `needs_human` | 화면 시작 실패 또는 프로세스 종료                                                                                                                                                                                        | `failed`                               |
| `running`                           | 에이전트가 사람을 요청, 또는 사람의 입력이 run의 화면에 도착                                                                                                                                                             | `needs_human`                          |
| `needs_human`                       | 에이전트를 돌리는 프로그램이 resume 호출. 모든 화면의 lease가 에이전트에게 돌아감([ADR 0029](../adr/0029-one-person-per-screen-and-the-screen-switches-between-agent-and-person-by-itself.md))                                                                                                                       | `running`                              |
| `running`, `needs_human`            | complete                                                                                                                                                                                                                 | `completed`                            |
| terminal이 아닌 모든 상태           | cancel                                                                                                                                                                                                                   | `cancelled`                            |
| terminal이 아닌 모든 상태 | 사람이 조작 링크로 끝냄([ADR 0027](../adr/0027-a-person-with-the-control-link-can-end-the-run.md)) | `ended_by_human` |
| terminal이 아닌 모든 상태           | 10분간 활동 없음(idle reaping)                                                                                                                                                                                           | `cancelled`                            |
| terminal                            | 끝난 지 `RUN_RETENTION_MINUTES` 경과(기본 1시간) | 삭제                                   |

`completed`, `failed`, `cancelled`, `ended_by_human`이 terminal 상태입니다. terminal로 넘어가면 run의 화면을 모두 멈추고 자원을 전부 반납합니다.

활동이란 run의 admin 토큰으로 들어온 API 호출, 열려 있는 `/cdp`, `/pw`, `/adb` 연결, `/wda` 요청, 올리는 중인 앱([ADR 0037](../adr/0037-an-agent-installs-its-app-by-uploading-it-to-the-screen.md)), 그리고 run의 화면을 연 조작 페이지를 말합니다. 페이지는 그 화면에서 사람이 마지막으로 입력한 뒤(입력이 없었으면 페이지를 연 뒤) 최대 30분까지 활동으로 칩니다. 페이지가 스스로 다시 연결돼도 30분은 다시 시작되지 않습니다. 그래서 아무도 입력하지 않는 페이지만 열려 있는 run은 마지막 입력 40분 뒤에 취소됩니다([ADR 0030](../adr/0030-an-open-control-page-counts-as-activity-for-up-to-30-minutes-after-its-last-input.md)). SDK는 기다리는 동안 long-poll을 하므로, 자리를 기다리거나 사람을 기다리는 run은 정리되지 않습니다.

### Screen 상태

`pending → booting → live → released`. 시작하지 못하거나 프로세스가 끝나면 `failed`가 됩니다. 화면을 멈출 때는 먼저 `released`로 표시하므로, 그 뒤의 프로세스 종료는 실패로 치지 않습니다.

### Lease 상태

([ADR 0029](../adr/0029-one-person-per-screen-and-the-screen-switches-between-agent-and-person-by-itself.md))

| 이전  | 이벤트                                | 다음                                        |
| ----- | ------------------------------------- | ------------------------------------------- |
| agent | 화면을 연 조작 링크에서 입력이 도착   | human. `running` run은 `needs_human`으로 감 |
| human | resume                                | agent                                       |

페이지가 닫혀도 lease는 바뀌지 않습니다. 시간 제한은 없습니다.

### 누가 화면을 열었나

[토큰과 lease](#7-토큰과-lease)를 참고하세요.

| 이전           | 이벤트                                    | 다음                       |
| -------------- | ----------------------------------------- | -------------------------- |
| 비어 있음      | 조작 링크가 `/ws`에서 인증                | 그 링크가 엶               |
| 열림           | 다른 링크가 인증                          | 거부: `screen_in_use`      |
| 열림           | socket이 닫히거나 ping에 응답하지 않음    | 열림, 10초 grace 시작      |
| 열림 (grace 중) | 같은 링크가 다시 인증                     | 열림, grace 해제           |
| 열림 (grace 중) | grace 종료                                | 비어 있음                  |

## 6. 스케줄링

([ADR 0008](../adr/0008-head-of-line-gang-reservation-scheduling.md), [ADR 0014](../adr/0014-place-the-head-against-a-fixed-target-placement.md))

**예약**은 아무것도 띄우지 않고 run 몫의 용량을 잡아 두는 것입니다. **할당**은 예약이 다 차서 화면을 띄운 상태입니다. 스케줄러는 상태가 바뀔 때마다, 그리고 tick마다 돕니다.

1. pool과 키별 여유 용량은 용량에서 예약분과 할당분을 뺀 값입니다.
2. 큐(`queued`와 `reserving` run, 오래된 순)의 맨 앞 run은 매번 처음부터 다시 배치합니다. 여유 용량에 자기가 잡고 있던 몫을 더한 용량을 기준으로 합니다. 화면은 그 드라이버를 실행하는 pool로만 갈 수 있고, pool을 지정했다면 그 pool로만 갑니다([ADR 0018](../adr/0018-a-named-pool-must-run-the-screens-driver.md)).
   - 모든 화면이 한꺼번에 들어가는 배치가 있으면 그 배치를 받고 `booting`이 됩니다.
   - 없으면 목표 배치를 씁니다. 목표 배치는 pool이 모두 비어 있다고 보고 run 전체를 넣은 배치입니다(제출 규칙 덕분에 항상 있습니다). 목표 pool에 지금 자리가 있는 화면만 그 pool에 예약하고, 나머지는 예약하지 않습니다. 일부만 예약되면 `reserving`입니다. 목표 배치는 run과 pool에만 달려 있어 매번 같으므로, 맨 앞 run이 잡아 둔 몫이 목표 배치의 나머지를 가로막는 일은 없습니다.
3. 맨 앞 run이 아직 필요로 하는 pool별 키가 경합 키입니다.
4. 맨 앞 뒤의 run은 모든 화면이 한꺼번에 들어가면서 경합 키를 건드리지 않는 배치가 있을 때만 시작합니다.
5. run이 할당되면 새 맨 앞 run에 대해 반복합니다.

규칙:

- 부분 예약은 맨 앞 run만 가질 수 있으므로 run끼리 교착 상태에 빠지지 않습니다.
- 맨 앞 run이 60초 안에 예약을 마치지 못하면 전부 반납하고 큐 맨 뒤로 갑니다.
- run은 `booting`으로 넘어갈 때 한 번만 자원을 받습니다. 그 뒤에 더 받는 일은 없습니다.
- 제출할 때 run 전체가 빈 pool에 한꺼번에 들어갈 수 있어야 합니다. 모든 화면이 허용된 pool 중 하나에 들어가고, 어느 pool도 용량의 어떤 키를 넘지 않아야 합니다. 그렇지 않으면 `POST /runs`가 `422 unsatisfiable`로 실패합니다. 예를 들어 `MAX_WEB_SCREENS=4`일 때 web 화면 5개짜리 run은 거부되고, `{kvm: 3}`이 필요한 화면은 `{kvm: 2}` pool이 두 개 있어도 거부됩니다. pool 여러 개를 나눠 써야만 들어가는 run은 받아들입니다. 이 검사는 정확합니다([ADR 0013](../adr/0013-reject-a-run-that-cannot-fit-as-a-whole.md)).
- run 하나의 target은 16개까지입니다.
- `queue_position`은 `queued`와 `reserving` run 중 몇 번째인지를 1부터 센 값입니다.

## 7. 토큰과 lease

([ADR 0009](../adr/0009-human-lease-bound-to-viewer-websocket.md))

### 토큰

토큰은 `sf1.<base64url(claims JSON)>.<signature>` 형태입니다. claims는 `{v: 1, scp, run, scr?, exp, jti, name?}`입니다. `name`은 조작 링크의 표시 이름입니다. 토큰 수명은 24시간입니다. core는 주입받은 `verify`로 서명과 만료를 확인합니다. server는 `TOKEN_SECRET`으로 HMAC-SHA256 서명을 합니다.

| Scope                       | 허용 범위                                          |
| --------------------------- | -------------------------------------------------- |
| `run:admin` (run R)         | R에 대한 모든 것. 단, `/ws`에서 화면 열기는 제외   |
| `screen:control` (screen S) | `/ws`에서 S 열기(한 번에 한 사람): S의 프레임, 소속 run의 상태, S 입력, S를 연 동안 소속 run 끝내기 |

- 읽기(run 상태, `/wait`)는 run이 존재하기만 하면 됩니다. terminal run도 지워지기 전(`RUN_RETENTION_MINUTES`)까지는 읽을 수 있습니다.
- 변경(needs-human, resume, complete, cancel, end, 입력, `/cdp`, `/pw`, `/wda`, `/adb`, 앱 올리기)은 run이 terminal이 아니어야 합니다.
- 이미 삭제된 run의 토큰은 `run_not_found`를 받습니다.
- 입력은 화면을 연 조작 링크가 그 socket으로 보내야 합니다.

`POST /runs`가 돌려주는 링크:

| 링크                             | 토큰 scope       | 토큰 위치          |
| -------------------------------- | ---------------- | ------------------ |
| `control_url` (`/c/:screenId`)   | `screen:control` | `#token=` fragment |
| `connect_url` (`/cdp/:screenId`, WebKit 화면은 `/pw/:screenId`) | `run:admin`      | `?token=` query    |

페이지 토큰은 fragment에 두므로 server로 전송되지 않고 로그에도 남지 않습니다. viewer WebSocket은 토큰을 첫 메시지로만 받고 query로는 받지 않습니다. `connect_url`은 `chromium.connectOverCDP(connect_url)`와 `webkit.connect(connect_url)`가 헤더 없이 동작하도록 토큰을 query에 둡니다.

### Lease

([ADR 0029](../adr/0029-one-person-per-screen-and-the-screen-switches-between-agent-and-person-by-itself.md))

- 화면 하나에 한 사람. 화면에 대해 `/ws`에서 먼저 인증한 조작 링크가 그 화면을 엽니다. 다른 링크(다른 `jti`)는 화면이 열려 있는 동안, 그리고 그 socket이 닫힌 뒤 10초 동안 `screen_in_use`로 거부됩니다. 그래서 새로고침하면 화면을 되찾습니다.
- server는 15초마다 ping을 보내고, 다음 ping 때까지 응답하지 않은 socket은 끊습니다.
- 토큰 하나에는 socket이 하나뿐입니다([`/ws` 메시지](#ws-메시지)). 같은 `jti`로 새 socket이 연결되면 이전 socket을 바로 대신합니다. 마지막에 연 탭이 이깁니다.
- 화면을 연 페이지에서 처음 입력이 오면 lease가 사람에게 갑니다. `running` run은 이유 없이 `needs_human`이 되므로, 에이전트의 프로그램은 사람이 작업 중임을 알 수 있습니다. lease 메시지는 없습니다.
- admin 토큰으로 `POST /runs/:id/resume`을 부르면 run의 모든 화면이 에이전트에게 돌아가고 run은 `running`이 됩니다. 다른 방법은 없습니다. 페이지가 닫혀도, 시간이 지나도 돌아가지 않습니다.
- 링크는 페이지가 닫히고 grace가 끝나거나, 토큰이 만료되거나, 스크립트가 admin 토큰으로 `POST /runs/:id/screens/:screenId/release`를 불러 풀어 줄 때까지 화면을 가집니다. 풀어 주면 그 링크의 페이지는 `4411`로 닫히고 화면은 다른 링크가 열 수 있게 됩니다. lease는 바뀌지 않습니다. 유휴 타임아웃은 없습니다. 페이지가 열려 있으면 화면을 계속 가집니다. 다만 run을 살려 두는 것은 마지막 입력 뒤(입력이 없었으면 페이지를 연 뒤) 30분까지입니다([ADR 0030](../adr/0030-an-open-control-page-counts-as-activity-for-up-to-30-minutes-after-its-last-input.md)).

## 8. HTTP/WS API

에러 형식은 `{error: {code, message}}`이고, 코드는 [에러 코드](#에러-코드)에 있습니다. 요청 본문은 64 KB까지이며, 빈 본문은 `{}`로 봅니다. 돌려주는 URL은 `PUBLIC_URL`을 기준으로 만듭니다. 설정하지 않았다면 `http://`와 요청의 `Host` 헤더로 만들고, 이때 `Host`가 잘못된 형식이거나 요청에 `X-Forwarded-Proto`, `X-Forwarded-Host`, `Forwarded`가 있으면 `400 bad_request`입니다([ADR 0026](../adr/0026-links-follow-the-request-host-when-public-url-is-unset.md)).

| 메서드와 경로                                                | 인증                                          | 요청                                                                                                | 응답                                                                                                                       |
| ------------------------------------------------------------ | --------------------------------------------- | --------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `GET /healthz`                                               | 없음                                          |                                                                                                     | `200 {ok: true, recording_bytes}`                                                                                          |
| `POST /runs`                                                 | `Bearer <SCREENFARM_API_KEY>`                 | `{targets: [{driver: "web" \| "webkit" \| "ios" \| "android", device?, pool?, start_url?}], label?, agent?: {type: "external"}, pause_policy?: "run"}` | `202` RunView에 `{token, control_url, connect_url}`를 더한 것, 또는 `400`, `401`, `422 unsatisfiable` |
| `GET /runs/:id`                                              | Bearer, 그 run의 아무 토큰(terminal 가능)     |                                                                                                     | `200 RunView`, 또는 `404 run_not_found`                                                                                    |
| `GET /runs/:id/wait?version=&timeout_ms=`                    | Bearer, 그 run의 아무 토큰(terminal 가능)     |                                                                                                     | `200 RunView`. 아래 참고                                                                                                   |
| `POST /runs/:id/needs-human`                                 | `run:admin`                                   | `{reason}`                                                                                          | `200 RunView`. `running`이 아니면 `409 invalid_state`                                                                      |
| `POST /runs/:id/resume`                                      | `run:admin`                                   |                                                                                                     | `200 RunView`. 모든 화면의 lease가 에이전트에게 돌아감. `running`이면 그대로. `running`도 `needs_human`도 아니면 `409 invalid_state` |
| `POST /runs/:id/complete`                                    | `run:admin`                                   |                                                                                                     | `200 RunView`                                                                                                              |
| `DELETE /runs/:id`                                           | `run:admin`                                   |                                                                                                     | `200 RunView` (cancelled)                                                                                                  |
| `POST /runs/:id/screens/:screenId/release` | `run:admin` | | `200 RunView`. 화면을 다른 링크가 열 수 있게 풀고, 화면을 가졌던 페이지를 `4411`로 닫습니다([§7](#lease)). 다른 run의 화면이면 `403 forbidden` |
| `POST /runs/:id/end` | `run:admin` 또는 `screen:control` | | `200 RunView` (`ended_by_human`). run 전체가 끝나고 화면이 모두 멈춥니다. control 링크는 자기 화면을 열고 있어야 하며, 아니면 `403 forbidden`입니다([ADR 0027](../adr/0027-a-person-with-the-control-link-can-end-the-run.md)) |
| `POST /runs/:id/links`                                       | `run:admin`                                   | `{screen_id, name?, scope?}`                                                                        | `201 {url, screen_id}`. 아래 참고                                                                                  |
| `GET /runs/:id/screens/:screenId/recording` | `run:admin`(terminal 가능) | | `200 video/mp4`. 아래 참고. 처음 2초가 녹화되기 전에는 `404 not_recorded`, `ffmpeg`가 없으면 `503 recording_unavailable` |
| `GET /runs/:id/screens/:screenId/screenshot?at=` | `run:admin`(terminal 가능) | | `200 image/jpeg`. 아래 참고. 그 시점에 프레임이 없으면 `404 not_recorded` |
| `GET /runs/:id/log` | `run:admin`(terminal 가능) | | `200 {entries: [{at, kind, message}]}`. 아래 참고 |
| `GET /c/:screenId`, `/assets/*`                              | 없음(토큰은 fragment에)                       |                                                                                                     | 조작 페이지                                                                                                                |
| `WS /ws`                                                     | 첫 메시지                                     | 아래 참고                                                                                           | 아래 참고                                                                                                                  |
| `WS /cdp/:screenId?token=`                                   | `run:admin`, run이 terminal 아님, 화면이 live | raw CDP                                                                                             | raw CDP. 화면 Chromium의 DevTools pipe로 연결. 이 연결이 붙이지 않은 세션에 대한 호출은 거부. 업그레이드를 거부하면 HTTP 에러 응답을 보냄                            |
| `WS /pw/:screenId?token=` | `run:admin`, run이 terminal 아님, 화면이 live | Playwright 프로토콜 | Playwright 프로토콜. 화면의 WebKit으로 필터 없이 그대로 중계. 업그레이드를 거부하면 HTTP 에러 응답을 보냄 |
| `WS /adb/:screenId?token=` | `run:admin`, run이 terminal 아님, 화면이 live | adb 프로토콜 | adb 프로토콜. device host를 거쳐 화면의 에뮬레이터로 필터 없이 그대로 넘김([ADR 0034](../adr/0034-android-screens-run-an-emulator-each-on-linux-kvm-or-a-mac-device-host.md)). 업그레이드를 거부하면 HTTP 에러 응답을 보냄 |
| `GET /wda/:screenId/:token/*`와 다른 모든 메서드 | 경로에 `run:admin`, run이 terminal 아님, 화면이 live | WebDriverAgent HTTP API | 화면 Simulator의 WebDriverAgent 응답을 거르지 않고 그대로 전달([ADR 0033](../adr/0033-ios-simulator-screens-through-a-mac-host.md)) |
| `PUT /runs/:id/screens/:screenId/app` | `run:admin`, run이 terminal 아님, live인 `ios`나 `android` 화면 | 앱: Simulator용 `.app` 하나를 담은 zip(`application/zip`)이나 `.apk`(`application/vnd.android.package-archive`) | 설치되면 `204`, 아래 참고([ADR 0037](../adr/0037-an-agent-installs-its-app-by-uploading-it-to-the-screen.md)) |

- `GET /healthz`: `recording_bytes`는 지금 남아 있는 모든 녹화가 차지하는 바이트 수입니다. live인 화면과 끝난 화면을 모두 셉니다([ADR 0045](../adr/0045-settings-for-the-recording-cap-and-how-long-an-ended-run-is-kept.md)).
- `POST /runs`: `agent`와 `pause_policy`는 빼도 됩니다. 넣는다면 위에 적힌 값이어야 하며, v0.1에는 그 값뿐입니다. `targets`는 1개에서 16개까지입니다. `start_url`은 절대 URL이어야 합니다. `device`는 server에 들어 있는 Playwright 버전의 기기 목록에 있는 이름이고, `android`가 아닌 모든 드라이버에 쓸 수 있습니다. 목록에 없는 이름은 `400`을 받습니다. `android` 대상에 `device`나 `start_url`을 주어도 `400`을 받습니다. `device`가 없으면 1280×800 데스크톱 화면입니다. 터치 기기에서는 사람의 클릭이 탭으로 전달됩니다. `label`은 응답에 담긴 조작 링크의 표시 이름이며, 64자 이하의 문자열입니다. 최상위 링크는 첫 화면의 것이고, `screens`의 각 항목에도 자기 `control_url`과 `connect_url`이 있습니다.
- `WS /cdp`: 에이전트는 Playwright의 `chromium.connectOverCDP(connect_url)`이나 다른 CDP 클라이언트로 붙습니다. 메시지는 하나씩 그대로 전달하며, NUL 바이트가 든 메시지를 받으면 소켓을 닫습니다. 화면 하나에는 `/cdp` 연결이 한 번에 하나만 붙습니다. 새 연결이 오면 이전 연결은 닫히고 새 연결로 바뀝니다. 연결이 닫히면 그 연결이 붙인 세션은 분리되고, 만든 브라우저 컨텍스트는 정리되며, 자동 연결, 대상 탐색, 요청 가로채기, 권한 허용, 인증서 오류 무시는 꺼지고, 다운로드는 다시 막힙니다([ADR 0025](../adr/0025-web-screens-serve-devtools-over-a-pipe.md)).
- `WS /pw`: 에이전트는 server와 같은 Playwright major.minor 버전으로 `webkit.connect(connect_url)`을 써서 붙습니다. 메시지는 하나씩 그대로 전달하며, NUL 바이트가 든 메시지를 받으면 소켓을 닫습니다. 다른 드라이버의 화면에 `/pw`로, WebKit 화면에 `/cdp`로 접속하면 `404 not_found`를 받습니다.
- `/wda`: iOS 화면의 `connect_url`은 그 base URL로, Appium이나 WebdriverIO 같은 WebDriver 클라이언트에 넘깁니다. WebDriver 클라이언트는 base URL에 자기 경로를 붙이면서 query를 버리므로 토큰을 경로에 둡니다. `/wda/:screenId/:token/status`는 WebDriverAgent의 `/status`로, query까지 그대로 갑니다. 연결에 딸린 헤더는 넘기지 않고, WebDriverAgent가 보는 `Host`는 `127.0.0.1`입니다. 응답에는 `X-Content-Type-Options: nosniff`와 `Content-Security-Policy: sandbox; default-src 'none'`도 붙습니다. iOS 화면에 `/cdp`나 `/pw`로, 다른 드라이버의 화면에 `/wda`로 접속하면 `404 not_found`를 받습니다. `502 bad_gateway`는 WebDriverAgent에 닿지 못했다는 뜻입니다.
- `WS /adb`: Android 화면의 `connect_url`입니다. `adb`는 WebSocket을 열 수 없으므로, SDK의 `adbTunnel(connect_url)`이 `adb connect`용 로컬 포트를 열고 adb 연결마다 WebSocket을 하나씩 엽니다. 바이트는 binary 메시지로 양쪽 모두 거르지 않고 그대로 갑니다. 어느 한쪽이 닫거나 run이 끝나면 연결이 닫힙니다. Android 화면에 `/cdp`, `/pw`, `/wda`로, 다른 드라이버의 화면에 `/adb`로 접속하면 `404 not_found`를 받습니다. `502 bad_gateway`는 화면의 adb에 닿지 못했다는 뜻입니다.
- `PUT /runs/:id/screens/:screenId/app`: 본문에는 1 GiB 이하의 `Content-Length`가 있어야 합니다. 64 KB 제한의 유일한 예외입니다. Android 앱은 `.apk` 하나이고, split APK와 `.aab` 번들은 받지 않습니다. 앱이 설치되면 에이전트가 직접 띄웁니다. SDK에서는 `@screenfarm/sdk/app`의 `installApp(sf, run, screenId, path)`이 `.app` 폴더, `.zip`, `.apk`를 보내고, `ScreenFarm.installApp(run, screenId, blob)`이 `Blob`을 보냅니다. 본문을 읽기 전에 차례로 확인합니다: 다른 경로와 같은 토큰 확인(URL의 run이 토큰의 run이 아니면 `403 forbidden`, 토큰의 run이 지워졌으면 `404 run_not_found`), 다른 run의 화면이면 `403 forbidden`, 다른 드라이버의 화면이면 `404 not_found`, 끝난 run이나 live가 아닌 화면이면 `409 invalid_state`. content type이 틀리거나 `Content-Length`가 없으면 `400`, 1 GiB를 넘으면 `413`, 압축 파일이 검사를 통과하지 못하거나 기기가 앱을 거부하면 `422 install_failed`, device host에 닿지 못하면 `502 bad_gateway`, 같은 화면에서 다른 설치가 진행 중이거나 디스크가 모자라면 `409 invalid_state`(device host는 진행 중인 설치가 잡아 둔 양 말고도 5 GiB를 비워 둡니다. zip은 길이에 4 GiB를 더한 만큼, `.apk`는 길이의 네 배에 1 GiB를 더한 만큼 잡습니다. [ADR 0049](../adr/0049-an-app-upload-reserves-disk-for-what-its-zip-can-unpack-to.md)), 요청이 10분을 넘기거나 설치 단계가 2분을 넘기거나 30초 동안 1 MiB도 올라오지 않으면 `408 install_timeout`입니다. run이 끝나거나 화면이 멈추면 올리기와 설치도 멈추고 `409 invalid_state`를 받습니다. 화면에 설치한 앱은 화면이 멈추면 함께 사라집니다.
- iOS 화면의 `/ws` 입력: 좌표는 point 단위입니다. 눌렀다 떼면 탭, 눌러서 움직이고 떼면 스와이프이고, 휠은 같은 거리의 스와이프로 스크롤합니다. US 키보드로 칠 수 없는 글자는 Simulator의 pasteboard를 거쳐 붙여넣습니다.
- 녹화([ADR 0040](../adr/0040-the-server-keeps-each-run-s-recording-and-log-in-memory-until-the-run-is-removed.md)): server는 live인 화면을 보는 사람이 없어도 모두 녹화합니다. 화면이 live가 된 때부터 그 run들이 지워지거나 server가 재시작될 때까지 두고, 디스크에는 아무것도 쓰지 않습니다.
  - `recording`은 fragmented MP4입니다. 최대 60fps의 H.264로, 각 프레임은 들어온 시각에 놓이고, 멈춘 화면은 마지막 프레임을 250ms마다 다시 넣습니다. 키프레임은 2초마다 시작하고, 화면당 `MAX_RECORDING_MIB`(기본 256 MiB)를 넘으면 가장 오래된 2초를 버립니다. 크기가 다른 프레임은 첫 프레임 크기로 맞춥니다.
  - `at` 없는 `screenshot`은 드라이버가 보낸 그대로의 가장 최근 프레임입니다. `at`은 화면이 live가 된 뒤의 ms를 정수로 준 것이고, 녹화에서 그 시점의 프레임을 잘라냅니다. 그 밖의 값은 `400`입니다.
  - server의 `PATH`에 `ffmpeg`가 없거나 `MAX_RECORDING_MIB=0`이면 시작할 때 로그에 남기고, 화면마다 가장 최근 프레임만 두며, `recording`과 `screenshot?at=`은 `503 recording_unavailable`을 받습니다([ADR 0045](../adr/0045-settings-for-the-recording-cap-and-how-long-an-ended-run-is-kept.md)).
- `log`([ADR 0040](../adr/0040-the-server-keeps-each-run-s-recording-and-log-in-memory-until-the-run-is-removed.md)): run의 최신 항목 1000개를 오래된 것부터 줍니다. run이 지워질 때까지 메모리에 둡니다. `at`은 ISO 8601 시각입니다. `kind`는 다음 중 하나입니다.
  - `state`: run의 상태가 바뀜. `needs_human`이 된 이유와 run이 끝난 이유도 담깁니다.
  - `screen`: 화면이 live가 되거나, 멈추거나, 실패하거나, 종료됨.
  - `person`: 사람이 화면을 잡거나, 화면이 에이전트에게 돌아감.
  - `driver`: 화면이 시작하거나 멈추는 데 실패함.
  - 화면의 페이지에서 난 오류([ADR 0041](../adr/0041-a-chromium-screen-s-log-leaves-out-its-console-so-the-page-can-t-tell-it-is-watched.md)). `web` 화면은 `network`(불러오기 실패), `browser`(Chromium이 남긴 그 밖의 오류), `crash`. `webkit` 화면은 `console`(`console.error`), `exception`(잡히지 않은 예외), `crash`이고, 화면 자신의 context에 있는 페이지만 봅니다. 에이전트가 만든 context는 보지 않습니다. `web` 화면의 로그에는 console 메시지와 예외가 없습니다. 페이지가 알아챌 수 있어서 드라이버가 CDP의 `Runtime` 도메인을 켜지 않기 때문입니다.
- Android 화면의 `/ws` 입력([ADR 0034](../adr/0034-android-screens-run-an-emulator-each-on-linux-kvm-or-a-mac-device-host.md)): 좌표는 프레임의 픽셀 단위이고, 드라이버가 기기의 픽셀로 바꿉니다. 눌렀다 떼면 탭, 눌러서 움직이고 떼면 스와이프이고, 휠은 같은 거리의 스와이프로 스크롤합니다. 스와이프는 휠이 터치가 스와이프로 쳐지는 거리보다 더 움직였을 때 보냅니다. 키는 하드웨어 키로 들어갑니다. 글자는 에뮬레이터의 클립보드를 거쳐 붙여넣으므로 어떤 언어든 들어갑니다.
- `POST /runs/:id/links`는 `screen_id`의 조작 링크를 새 토큰(새 `jti`)으로 하나 더 발급합니다. 모양은 `POST /runs`의 링크와 같습니다. `name`은 표시 이름으로, 64자 이하의 문자열입니다. 이 링크가 화면을 연 동안 거부된 사람에게 보여 줍니다. `scope`는 빼도 되고, `screen:control`이 아닌 값이면 `400`입니다. 다른 run의 화면이면 `403 forbidden`, 끝난 run이면 `409 invalid_state`입니다. 새 토큰은 발급을 요청한 admin 토큰보다 늦게 만료되지 않습니다. 링크 하나가 세션 하나이므로([`/ws` 메시지](#ws-메시지)), 사람마다 따로 발급해 주세요.
- `/wait`: `version`은 필수입니다. run의 `version`이 그 값과 달라지는 즉시 돌아오고, 이미 다르면 바로 돌아옵니다. `timeout_ms`(기본값이자 최댓값 30000)가 지나면 바뀌지 않은 RunView를 돌려줍니다.

`RunView`는 `{id, state, queue_position, reason, version, screens: [{id, state, lease: {holder}}]}`입니다. `holder`는 `agent`나 `human`입니다.

- `queue_position`은 run이 `queued`나 `reserving`일 때 값이 있고, 그 밖에는 `null`입니다.
- `reason`은 needs-human에 준 이유입니다. run이 `running`으로 돌아가면 지워지고, `needs_human`인 채로 끝난 run에는 남습니다. 그 밖에는 `null`이며, 사람의 입력으로 run이 `needs_human`이 된 때도 `null`입니다.
- `version`은 RunView에 보이는 값(`state`, `queue_position`, `reason`, 화면의 `state`나 `lease.holder`)이 바뀔 때마다 올라갑니다. 그래서 사람을 부른 run의 화면에서 사람이 작업을 시작해도 `/wait`가 돌아옵니다([ADR 0038](../adr/0038-a-run-s-version-goes-up-on-every-change-to-its-runview.md)).

API key는 SHA-256 digest끼리 `timingSafeEqual`로 비교합니다.

### 에러 코드

`HTTP`는 REST 호출이나 거부된 WebSocket 업그레이드가 그 코드를 돌려줄 때의 상태 코드입니다. `/ws`는 `{type: "error"}` 메시지에 실릴 수 있는 코드를 표시합니다.

| 코드                | HTTP | `/ws` | 뜻                                                                                           |
| ------------------- | ---- | ----- | -------------------------------------------------------------------------------------------- |
| `bad_request`       | 400  |       | 본문이나 query 형식이 틀렸습니다.                                                            |
| `bad_message`       |      | 예    | `/ws` 메시지 형식이 틀렸거나 모르는 메시지입니다.                                            |
| `unauthorized`      | 401  | 예    | 키나 토큰이 없거나, 틀렸거나, 만료됐습니다.                                                  |
| `forbidden`         | 403  | 예    | 토큰이 이 작업을 허용하지 않거나, 다른 run·화면의 토큰입니다.                                |
| `run_not_found`     | 404  |       | run이 없거나 지워졌습니다. `/ws`에서는 `invalid_state`로 알립니다.                           |
| `not_found`         | 404  |       | 그런 경로가 없습니다.                                                                        |
| `not_recorded` | 404 | | 화면에 그에 맞는 녹화가 없습니다. 아직 프레임이 없거나, 둔 범위 밖의 시점이거나, 녹화가 2초가 안 됩니다. |
| `invalid_state`     | 409  | 예    | run이나 화면이 이 작업을 할 수 있는 상태가 아닙니다.                                         |
| `screen_in_use`     | 409  | 예    | 다른 조작 링크가 화면을 열어 두었습니다.                                                     |
| `input_busy`        |      | 예    | 화면에 처리 중인 입력이 이미 32개이거나 브라우저가 입력을 더 받지 못해서, 입력을 버렸습니다. |
| `install_timeout` | 408 | | 앱 올리기와 설치가 10분을 넘겼거나, 설치 단계가 2분을 넘겼거나, 30초 동안 1 MiB도 올라오지 않았습니다. |
| `payload_too_large` | 413  |       | 본문이 64 KB를 넘거나, 앱이 1 GiB를 넘습니다.                                                |
| `unsatisfiable`     | 422  |       | pool이 모두 비어 있어도 run이 들어가지 않습니다.                                             |
| `install_failed` | 422 | | 앱의 압축 파일이 검사를 통과하지 못했거나, 기기가 앱을 거부했습니다. |
| `internal`          | 500  |       | server의 버그입니다.                                                                         |
| `bad_gateway`       | 502  |       | `/cdp`, `/pw`, `/wda`, `/adb`: 화면의 브라우저, WebDriverAgent, adb에 닿지 못했습니다. 앱 올리기: device host에 닿지 못했습니다. |
| `recording_unavailable` | 503 | | server에 `ffmpeg`가 없어서 아무것도 녹화하지 않습니다. |

`screen_in_use`의 HTTP 상태 코드는 빠짐없이 적어 둔 것일 뿐이고, 이 코드는 `/ws`만 보냅니다.

### `/ws` 메시지

클라이언트에서 server로:

- `{type: "auth", token}`: 반드시 첫 메시지여야 하고 5초 안에 와야 합니다. `screen:control` 토큰만 됩니다. 다른 토큰은 `4401`을 받습니다. 토큰 하나로 인증된 소켓은 하나뿐입니다. 새 소켓이 들어오면 이전 소켓을 `4409`로 닫은 뒤에 새 소켓에 `hello`를 보냅니다. 다른 링크가 화면을 열어 두었다면([§7](#lease)) 소켓은 `{type: "error", code: "screen_in_use", name?}`만 받고 `4423`으로 닫힙니다. `name`은 화면을 연 링크의 표시 이름이며, 있을 때만 담깁니다.
- `{type: "input", screenId, event}`. `event`는 다음 중 하나입니다.
  - `{kind: "mouse", type: "mousePressed" | "mouseReleased" | "mouseMoved", x, y, button, clickCount, modifiers}`
  - `{kind: "wheel", x, y, deltaX, deltaY}`
  - `{kind: "key", type: "keyDown" | "keyUp", key, code, text?, modifiers}`
  - `{kind: "text", text}`
  - `{kind: "composition", text}`: IME가 조합 중인 글자입니다. 화면에는 이전 조합 대신 이 글자가 보입니다. 이어서 오는 `text` 입력이 조합을 확정하고, `""`는 조합을 지웁니다. `text`는 UTF-16 코드 단위로 256개까지이며, 넘으면 `bad_message`입니다([ADR 0031](../adr/0031-the-screen-shows-the-letter-being-composed.md)).

첫 입력이 화면을 사람에게 넘깁니다([§7](#lease)). 에이전트 차례일 때 온 `mouseMoved`는 버립니다. 포인터가 지나가는 것은 화면을 만진 것이 아니기 때문입니다. run이 `running`이나 `needs_human`이 되기 전의 입력은 `invalid_state`를 받습니다. 마우스 좌표는 페이지의 CSS 픽셀 기준입니다. server는 좌표를 화면의 최신 프레임 크기 안으로 잘라 내므로, 첫 프레임이 오기 전의 마우스·휠 입력은 `invalid_state`를 받습니다. 화면마다 처리 중인 입력은 32개까지입니다. server가 입력을 브라우저에 넘긴 때부터 브라우저가 답하거나 30초가 지날 때까지를 처리 중으로 봅니다. 그보다 많이 들어온 입력은 버리고 `input_busy`를 보냅니다. 브라우저가 입력을 더 받지 못하는 상태여도 입력을 버리고 `input_busy`를 보내는데, 이때는 1초에 한 번까지만 보냅니다([ADR 0021](../adr/0021-at-most-32-inputs-in-flight-per-screen.md)).

server에서 클라이언트로:

- `{type: "hello", scope, runId, screenIds}`: 인증에 성공한 직후. `screenIds`는 링크의 화면 하나입니다.
- `{type: "run", run: RunView}`: `hello` 직후에 한 번, 이후 lease 변경을 포함해 바뀔 때마다.
- `{type: "frame", screenId, data, metadata: {deviceWidth, deviceHeight, offsetTop, pageScaleFactor}}`: `data`는 base64 JPEG입니다.
- `{type: "error", code}`: 위 표에서 `/ws`로 표시한 코드 중 하나입니다. `screen_in_use`에는 `name?`도 담깁니다.

| close 코드 | 언제                                                                                                                                                     |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `4401`     | 인증에 실패했거나 5초 안에 오지 않았을 때, 또는 연결 중에 토큰이 만료됐을 때(ping마다 확인).                                                             |
| `4409`     | 같은 토큰으로 인증한 새 소켓이 이 소켓을 대신했을 때. 이제 새 소켓이 화면을 가집니다. 다시 연결하지 마세요. 세션을 도로 빼앗게 됩니다. |
| `4410`     | run이 끝났을 때. 마지막 `run` 메시지를 보낸 뒤에 닫습니다.                                                                                               |
| `4411`     | 스크립트가 화면을 다른 링크에게 풀어 줬을 때(`POST /runs/:id/screens/:screenId/release`). 알아서 다시 연결하지 마세요. |
| `4423`     | 다른 조작 링크가 화면을 열어 두었을 때. `screen_in_use` 에러를 보낸 뒤에 닫습니다. 알아서 다시 연결하지 말고, 사람이 원할 때 다시 시도하세요.             |

제한: 인증된 소켓은 1000개까지이고, 그보다 많이 인증하려 하면 close 코드 없이 끊습니다. `auth`를 기다리는 소켓은 100개까지입니다. 그 상태에서 소켓이 또 열리면 가장 오래 기다린 소켓을 끊어 자리를 냅니다([ADR 0019](../adr/0019-unauthenticated-sockets-have-their-own-cap.md)). 소켓은 인증하거나 연결이 끊길 때까지 기다리는 상태로 칩니다. 아직 닫히는 중인 소켓도 인증된 소켓 수에 들어가며, 이번 인증이 대신하는 소켓만 빼고 셉니다. 닫히는 중인 소켓이 남아 있는 토큰은 그동안 다시 인증할 수 없습니다. 프레임이 아닌 메시지가 4 MiB 넘게 밀린 소켓도 끊습니다. viewer가 프레임을 따라가지 못하면(버퍼에 1 MiB 넘게 쌓이면) server는 그 viewer에게 프레임을 건너뛰고, 나중에 가장 최신 프레임만 보냅니다. 프레임은 항상 순서대로 도착합니다.

## 9. 설정

환경 변수로만 설정합니다. 설정 파일은 없습니다.

| 변수                 | 기본값                                       | 의미                                                                                                                                                |
| -------------------- | -------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PUBLIC_URL`         | 미설정: 요청이 들어온 주소(`http://` + `Host`) | 돌려주는 모든 URL의 기준. 리버스 프록시 뒤라면 외부 URL을 넣습니다. `X-Forwarded-*`와 `Forwarded`로 기준을 정하지 않습니다. 설정하지 않은 동안 이 헤더가 붙은 요청은 `400`을 받습니다. `ws`/`wss`는 scheme을 따릅니다. |
| `PORT`               | `8080`                                       | listen할 포트.                                                                                                                                      |
| `SCREENFARM_API_KEY` | `~/.screenfarm/api-key`의 키. 처음 시작할 때 생성 | `POST /runs`의 Bearer 키. 32자 이상. 설정하지 않으면 `~/.screenfarm/api-key`(이미지: compose 파일의 `api-key` 볼륨에 있는 `/home/screenfarm/.screenfarm/api-key`)를 쓰고, 파일이 없으면 무작위 키로 만듭니다(모드 `0600`). 키는 로그에 남기지 않고, 위치만 알려 줍니다. ([ADR 0024](../adr/0024-a-generated-api-key-is-kept-in-a-file-and-never-logged.md)) |
| `SCREENFARM_API_KEY_FILE` | 설정 안 함                             | 키가 든 파일의 경로. Docker secret 등. 앞뒤 공백은 버립니다. `SCREENFARM_API_KEY`와 함께 설정하면 오류입니다.                                       |
| `TOKEN_SECRET`       | 시작할 때마다 무작위 생성                    | 토큰 HMAC 키. 거의 필요 없습니다. 상태가 메모리에 있어서 재시작하면 어차피 링크가 무효가 됩니다.                                                    |
| `MAX_WEB_SCREENS`    | `4`                                          | 기본 pool `web: {web_slot: N}`의 용량.                                                                                                              |
| `MAX_WEBKIT_SCREENS` | `0` | `webkit` pool `webkit: {webkit_slot: N}`의 용량. `0`이면 pool을 만들지 않으므로 WebKit 화면을 쓸 수 없습니다. |
| `DEVICE_HOST_URL` | 비어 있음 | server가 device host를 찾는 `ws://`나 `wss://` URL. 같은 Mac의 Docker라면 `ws://host.docker.internal:<port>`입니다. server는 `DEVICE_HOST_KEY`로 인증한 WebSocket 하나로 host를 부립니다([ADR 0033](../adr/0033-ios-simulator-screens-through-a-mac-host.md)). 비워 두면 device host를 쓰지 않습니다. |
| `DEVICE_HOST_KEY` | 비어 있음 | server와 device host가 공유하는 키. 32자 이상. `DEVICE_HOST_URL`과 함께 필수입니다. 로그에 남기지 않습니다. |
| `MAX_IOS_SCREENS` | `0` | device host의 `ios` pool `ios: {ios_slot: N}`의 용량. `0`보다 크면 `DEVICE_HOST_URL`이 필요합니다. `0`이면 pool을 만들지 않습니다. device host의 가장 최근 hello가 iOS 화면을 돌릴 수 없다고 하는 동안에는 iOS 화면이 필요한 run이 host가 댄 이유와 함께 `422 unsatisfiable`을 받고, server는 hello를 받을 때마다 로그에 남깁니다. 첫 hello 전에는, 시작할 때 host에 닿지 못한 경우처럼, run을 받습니다([ADR 0033](../adr/0033-ios-simulator-screens-through-a-mac-host.md), [ADR 0044](../adr/0044-the-device-host-checks-again-and-the-server-follows-its-newest-hello.md)). |
| `MAX_ANDROID_SCREENS` | `0` | `android` pool `android: {android_slot: N}`의 용량. `MAX_IOS_SCREENS`와 같은 방식입니다. `0`보다 크면 `ANDROID_HOST`가 필요합니다([ADR 0034](../adr/0034-android-screens-run-an-emulator-each-on-linux-kvm-or-a-mac-device-host.md)). |
| `ANDROID_HOST` | 비어 있음 | Android 화면이 도는 곳. `device-host`면 device host에서, `container`면 KVM이 있는 Linux 호스트의 컨테이너 안에서 돕니다. `MAX_ANDROID_SCREENS`가 `0`보다 크면 꼭 설정해야 하므로, 나중에 기본값이 생겨도 누구의 화면도 몰래 옮겨 가지 않습니다. `container`는 정해졌지만 아직 만들지 않았고, 이 값으로는 server가 시작하지 않습니다. |
| `MAX_RECORDING_MIB` | `256` | 화면마다 녹화를 메모리에 최대 얼마나 둘지, MiB 단위로 `0`부터 `4096`까지. 넘으면 가장 오래된 2초를 버립니다. `0`이면 녹화하지 않고 화면마다 가장 최근 프레임만 둡니다. 모든 녹화가 차지하는 양은 `GET /healthz`에 나옵니다([ADR 0045](../adr/0045-settings-for-the-recording-cap-and-how-long-an-ended-run-is-kept.md)). |
| `RUN_RETENTION_MINUTES` | `60` | 끝난 run을 얼마나 둘지, `1`부터 `1440`분까지. 그 뒤 run은 상태, 로그, 스크린샷, 녹화와 함께 지워집니다([ADR 0045](../adr/0045-settings-for-the-recording-cap-and-how-long-an-ended-run-is-kept.md)). |
| `CHROMIUM_PATH`      | `chromium` (이미지: `/usr/bin/chromium`)     | 스크린마다 띄울 Chromium 실행 파일. 이미지에 이미 설정돼 있습니다. ([ADR 0010](../adr/0010-chromium-path-and-data-dir-are-image-level-settings.md)) |
| `DATA_DIR`           | OS 임시 디렉터리 (이미지: `/tmp/screenfarm`) | 서버가 시작할 때마다 이 아래에 자기 디렉터리를 만들어 스크린의 브라우저 프로필을 두고, 종료할 때 지웁니다. 이미지에 이미 설정돼 있습니다.           |

타임아웃은 설정이 아니라 코드 상수입니다. 예약 60초, 재연결 grace 10초, idle 정리 10분, 조작 페이지를 활동으로 치는 시간 30분(마지막 입력부터), 토큰 수명 24시간입니다. 끝난 run을 얼마나 둘지는 `RUN_RETENTION_MINUTES`로 정합니다.

iOS용으로 device host는 `IOS_DEVICE`(화면마다 복제할 기기 종류)와 `IOS_WDA_XCTESTRUN`(WebDriverAgent 빌드)을 받습니다. [README](../../packages/device-host/README.md#ios)를 보세요([ADR 0033](../adr/0033-ios-simulator-screens-through-a-mac-host.md)).

Android용으로 정해졌지만 아직 만들지 않은 설정([ADR 0034](../adr/0034-android-screens-run-an-emulator-each-on-linux-kvm-or-a-mac-device-host.md)): 에뮬레이터를 컨테이너 안에서 돌리고 `/dev/kvm`이 필요한 `ANDROID_HOST=container`, 그리고 `ANDROID_SDK_LICENSE`(컨테이너가 Google에서 Android 에뮬레이터와 시스템 이미지를 내려받기 전에 `accept`여야 합니다)입니다. device host에서는 직접 운영하는 사람이 Android SDK를 설치하고 라이선스에 직접 동의합니다. `ANDROID_SDK_LICENSE`는 server가 읽게 되면 위 표와 `.env.example`에 들어갑니다.

## 10. 한계

- **인스턴스 하나는 신뢰 도메인 하나입니다.** `connect_url`을 가진 사람은 사실상 컨테이너 사용자와 같은 권한을 가집니다. server의 환경 변수(API key와 `TOKEN_SECRET` 포함), 생성된 API 키 파일, 다른 화면의 브라우저 프로필, `file://`을 통한 컨테이너 파일시스템까지 볼 수 있습니다. `connect_url`은 비밀번호처럼 다루세요. WebKit 화면의 `connect_url`을 가진 사람은 Playwright의 로컬 파일 기능으로 컨테이너 사용자 권한으로 파일을 읽고 쓸 수도 있습니다. 이것도 같은 신뢰 도메인입니다. 서로 신뢰하지 않는 사람들은 인스턴스를 따로 띄우세요. ([ADR 0002](../adr/0002-per-screen-chromium-process-isolation-in-one-container.md), [ADR 0022](../adr/0022-webkit-screens-through-playwright.md))
- **Chromium은 샌드박스 없이(`--no-sandbox`) 실행됩니다.** 화면이 연 페이지에서 렌더러 취약점이 터지면 `connect_url`을 가진 사람과 똑같이 인스턴스 전체에 닿습니다. server의 환경 변수, 다른 화면의 프로필, 컨테이너 파일 시스템까지요. 인스턴스의 비밀을 맡겨도 될 만한 사이트만 여세요. 그렇지 않다면 신뢰 도메인마다 인스턴스를 따로 띄우세요. ([ADR 0011](../adr/0011-chromium-runs-without-its-sandbox.md))
- **취약점이 없어도 페이지는 호스트의 loopback 포트로 응답을 볼 수 없는 요청을 보낼 수 있습니다.** server도 포함됩니다. 요청은 나가지만 페이지는 응답을 읽을 수 없고, 토큰 없이는 server에서 아무것도 얻지 못합니다. 열린 포트와 닫힌 포트는 구분할 수 있습니다. 화면은 DevTools를 어떤 포트로도 열지 않으므로, 페이지는 어느 화면의 DevTools에도 닿을 수 없습니다([ADR 0020](../adr/0020-what-a-page-in-a-screen-can-reach-without-an-exploit.md), [ADR 0025](../adr/0025-web-screens-serve-devtools-over-a-pipe.md)).
- **WebKit 화면은 TCP 포트를 열지 않습니다.** 에이전트 연결은 `/pw` 뒤의 Unix socket이라 다른 화면의 페이지가 닿을 수 없습니다. web process는 Chromium처럼 샌드박스 없이 실행됩니다. ([ADR 0022](../adr/0022-webkit-screens-through-playwright.md))
- **WebKit 에이전트의 Playwright 버전은 server의 버전에 묶입니다.** server와 Playwright major.minor가 같아야 하므로, 이미지의 Playwright를 올리면 WebKit 에이전트에게는 호환이 깨지는 변경입니다. ([ADR 0022](../adr/0022-webkit-screens-through-playwright.md))
- **재시작하면 전부 사라집니다.** 모든 run이 끝나고 모든 링크가 무효가 됩니다. ([ADR 0003](../adr/0003-in-memory-single-process-state.md))
- **일시정지는 협조에 기댑니다.** 사람이 화면에서 일하는 동안에도 에이전트는 `connect_url`로 입력을 보낼 수 있고, ScreenFarm은 이를 막지 않습니다. 에이전트는 단계마다 먼저 run 상태를 확인해야 합니다(SDK의 `waitUntilRunning()`). ([ADR 0004](../adr/0004-cooperative-pause-for-human-takeover.md), [ADR 0029](../adr/0029-one-person-per-screen-and-the-screen-switches-between-agent-and-person-by-itself.md))
- **`connect_url`은 토큰을 query에 담습니다.** 프록시나 access log에 기록될 수 있습니다. 프록시가 `/cdp`, `/pw`, `/adb`의 query string을 로그에 남기지 않도록 설정하세요. iOS 화면의 `connect_url`은 토큰을 경로에 담으므로 `/wda` 경로도 남기지 마세요. run이 끝나면 그 토큰으로는 더 이상 변경을 할 수 없습니다.
- **iOS 화면.** 여기서도 일시정지는 협조에 기댑니다. 사람이 화면에서 일하는 동안에도 WebDriverAgent는 에이전트의 명령을 받습니다. server와 device host는 `DEVICE_HOST_KEY`로 서로를 완전히 신뢰하고, Mac에 셸로 들어온 사람은 그 Mac의 Simulator를 모두 조작할 수 있습니다. US 키보드로 칠 수 없는 글자는 앱에 타이핑이 아니라 붙여넣기로 들어갑니다. iOS 26.5의 iPhone 17 화면 하나는 Mac 메모리를 4 GB쯤 씁니다. ([ADR 0033](../adr/0033-ios-simulator-screens-through-a-mac-host.md))
- **Android 화면.** device host를 돌리는 Apple Silicon Mac이 필요합니다. Docker Desktop 안, Linux arm64, Intel Mac에서는 돌지 않습니다. 화면 하나는 Android 12 이미지에서 Mac 메모리를 2.3 GB쯤 쓰고(부팅 직후 `ps`의 상주 메모리로는 1.8~4.1 GB로 보입니다), Android 15 이미지에서는 4.9~5.3 GB를 씁니다. 화면은 device host가 만든 템플릿의 스냅샷을 읽기 전용으로 띄우고, Android 12 이미지에서 시작한 지 12초쯤 뒤에 live가 됩니다. 한 화면에서 사람이나 에이전트가 한 일은 다음 화면에 남지 않습니다. 에뮬레이터나 이미지가 바뀐 뒤 처음 시작할 때는 템플릿부터 만들므로 몇 분 걸립니다([ADR 0046](../adr/0046-android-screens-start-from-a-read-only-snapshot-the-device-host-makes-at-start.md)). 에뮬레이터의 네트워크 10.0.2.0/24와 `fec0::/64`는 10.0.2.2, `fec0::2`, `fec0::3`에서 Mac의 loopback으로 이어지고, 거기서 모든 에뮬레이터의 adb가 인증 없이 열려 있습니다. 그래서 device host가 에뮬레이터마다 안쪽에 IPv4 DNS만 빼고 두 네트워크와 Mac 자신의 주소를 막는 방화벽 규칙을 넣고, 안에서 확인해 규칙이 허용하는 대조용 연결은 되고 Mac의 loopback에는 닿지 않을 때에만 화면을 live로 둡니다. 확인은 몇 초마다 다시 합니다. 막은 곳이 열려 있거나, 확인이 두 번 잇달아 답이 없거나, 재부팅하거나, Mac의 주소가 바뀌면 화면을 멈춥니다. 재부팅한 guest는 host가 규칙을 다시 넣기 전에 네트워크가 먼저 올라오므로 앱이 돌기 전에 규칙을 되돌려 놓을 수 없고, 새 Mac 주소는 규칙에 없기 때문입니다. 규칙에는 `adb root`가 필요해서 Google Play 시스템 이미지는 쓸 수 없습니다. 에뮬레이터 안에서 누구든 root를 가지면 규칙과 확인은 최선을 다할 뿐입니다. root는 규칙을 지우거나 확인에 대신 답할 수 있고, 확인은 구멍이 열린 뒤에야 찾습니다. root인 guest를 막는 경계는 Mac 자체이므로, 그 Mac은 ScreenFarm에만 쓰세요(ADR 0034). adb의 root는 에뮬레이터 안의 root이지, Mac의 root가 아닙니다. 글자는 에뮬레이터의 클립보드를 거쳐 들어가고, 클립보드는 1초 뒤에 비웁니다. Android는 "붙여넣음" 알림을 띄웁니다([ADR 0047](../adr/0047-android-text-is-still-pasted-and-the-clipboard-is-emptied-a-second-later.md)). `/adb`로 들어오는 에이전트의 adb는 run의 에이전트에게 그 에뮬레이터의 root를 줍니다. 사람이 화면에서 일하는 동안에도 adb는 에이전트의 명령을 받으므로 일시정지는 협조에 기댑니다. 정해졌지만 아직 만들지 않은 것: KVM이 있는 Linux x86-64 호스트의 컨테이너 안에서 도는 Android 화면(처음 시작할 때 Google에서 1.1~2.3 GB쯤 내려받습니다). ([ADR 0034](../adr/0034-android-screens-run-an-emulator-each-on-linux-kvm-or-a-mac-device-host.md), [ADR 0043](../adr/0043-an-android-guest-is-kept-off-the-host-s-whole-slirp-network.md))
- **설치한 iOS 앱은 Mac에서 돕니다.** Simulator 앱은 device host 사용자로 도는 macOS 프로세스입니다. 다른 화면의 WebDriverAgent와 idb, 다른 Android 화면의 adb, `DEVICE_HOST_KEY`가 든 device host의 환경, 그 사용자의 파일에 닿을 수 있습니다. 그래서 Mac도 server처럼 run 토큰을 가진 모두에게 하나의 신뢰 영역입니다. 이런 앱은 템플릿 Simulator처럼 run이 끝나도 남는 것을 바꿀 수 있고, run을 끝내도 되돌려지지 않습니다. Mac은 이 용도로만 쓰세요. ([ADR 0037](../adr/0037-an-agent-installs-its-app-by-uploading-it-to-the-screen.md))
- **실시간 보기는 가장 최근에 열린 페이지를 보여 줍니다.** 팝업이나 새 탭이 열리면 화면과 사람의 입력이 그쪽으로 옮겨 가고, 닫히면 이전 페이지로 돌아옵니다. WebKit에서는 에이전트가 직접 만든 브라우저 컨텍스트의 페이지는 보이지 않습니다. ([ADR 0028](../adr/0028-the-live-view-follows-the-newest-page.md))
- **기기는 흉내일 뿐 실제 폰이 아닙니다.** iPhone 프로필을 쓴 WebKit 화면은 iPhone의 Safari가 아니고, Pixel 프로필을 쓴 Chromium 화면도 Android의 Chrome이 아닙니다. 에이전트가 직접 만든 브라우저 컨텍스트의 페이지는 기기처럼 동작하지 않습니다. 다만 Chromium에서는 에이전트가 따로 정하지 않으면 기기의 user agent를 씁니다. Chromium에서 팝업이나 새 탭은 열린 직후에야 기기의 크기, 터치, 클라이언트 힌트(`Sec-CH-UA-Mobile`, `Sec-CH-UA-Platform`)를 받으므로, 첫 요청과 첫 스크립트에는 아직 데스크톱 값이 보일 수 있습니다. 에이전트가 만든 컨텍스트에서는 클라이언트 힌트가 계속 데스크톱입니다. 모바일 WebKit에서는 휠을 스크립트로 스크롤하기 때문에 페이지에 스크롤은 일어나지만 `wheel` 이벤트는 오지 않습니다. ([ADR 0023](../adr/0023-a-target-can-start-its-screen-as-a-device.md), [ADR 0036](../adr/0036-a-chromium-device-screen-sets-the-device-s-user-agent-for-the-whole-browser.md))
- **다운로드는 기본 브라우저 context에서만 막힙니다.** 에이전트가 새 context를 만들어 다운로드를 허용할 수 있습니다.
- **live인 화면은 보는 사람이 없어도 모두 녹화합니다.** 화면마다 `ffmpeg`가 하나씩 돕니다. Apple M1 Pro에서 10초 동안 재 보니, Chromium 화면 하나의 인코더가 정적인 페이지에서 코어의 1.7%, 60fps로 다시 그리는 캔버스에서 23.7%를 썼습니다. 여기에 스트림 자체의 비용(Chromium은 코어의 약 10분의 1, [ADR 0022](../adr/0022-webkit-screens-through-playwright.md))이 더해집니다. 녹화는 화면당 최대 `MAX_RECORDING_MIB`(기본 256 MiB)를 메모리에 두고, run이 지워질 때까지 둡니다. 모든 녹화가 차지하는 양은 `GET /healthz`에 나옵니다([ADR 0045](../adr/0045-settings-for-the-recording-cap-and-how-long-an-ended-run-is-kept.md)). 사람이 입력한 내용까지 화면에 보인 것은 모두 담기고, run의 admin 토큰을 가진 사람은 누구나 받을 수 있습니다. ([ADR 0040](../adr/0040-the-server-keeps-each-run-s-recording-and-log-in-memory-until-the-run-is-removed.md))
- **활동이 없는 run은 10분 뒤 취소되고, 끝난 run은 `RUN_RETENTION_MINUTES`(기본 1시간) 뒤 삭제됩니다.** 열려 있는 조작 페이지는 마지막 입력 뒤 30분까지 활동으로 칩니다.
- **화면 하나에 한 사람.** 누군가 화면을 열어 두면 다른 사람은 볼 수 없습니다. 링크는 페이지가 열려 있는 동안, 토큰이 유효한 동안(최대 24시간) 화면을 가집니다. 스크립트가 `POST /runs/:id/screens/:screenId/release`로 풀어 주면 예외입니다.

## 11. 기술

- Node 26 위의 TypeScript([ADR 0006](../adr/0006-node-26.md)).
- npm workspaces, Biome, Vitest, `tsc -b`, `node:http`와 `ws`([ADR 0007](../adr/0007-npm-workspaces-biome-vitest-node-http-ws.md)).
- 컨테이너 하나 안에서 화면마다 Chromium 프로세스와 프로필 하나([ADR 0002](../adr/0002-per-screen-chromium-process-isolation-in-one-container.md)).
- Playwright를 통한 WebKit(`playwright-core`, Linux에서는 WebKit의 WPE 포트). 화면마다 프로세스와 프로필 하나([ADR 0022](../adr/0022-webkit-screens-through-playwright.md)).
- 실시간 보기: WebSocket 하나로 중계하는 CDP screencast([ADR 0001](../adr/0001-cdp-screencast-for-live-view.md)).
- 상태는 메모리에, 프로세스 하나([ADR 0003](../adr/0003-in-memory-single-process-state.md)).
- 배포는 `ghcr.io/seungdeok/screenfarm`의 multi-arch Docker 이미지 하나뿐([ADR 0005](../adr/0005-self-hosted-docker-image-is-the-only-distribution.md)).
- iOS Simulator는 `simctl`, `idb_companion`(실시간 화면, 사람의 입력), WebDriverAgent(에이전트)로, Docker 밖의 device host `packages/device-host`에서 돕니다([ADR 0033](../adr/0033-ios-simulator-screens-through-a-mac-host.md)).
- Android 에뮬레이터. 화면마다 에뮬레이터 하나씩이고, 각각 템플릿 AVD 하나의 스냅샷을 읽기 전용으로 띄웁니다([ADR 0046](../adr/0046-android-screens-start-from-a-read-only-snapshot-the-device-host-makes-at-start.md)). device host에서는 Hypervisor.framework 위의 arm64입니다. 컨테이너의 KVM 위 x86_64는 정해졌지만 아직 만들지 않았습니다. 실시간 화면과 사람의 입력은 에뮬레이터의 gRPC API(`@grpc/grpc-js`)로 들어오고, 프레임은 `sharp`로 JPEG로 만듭니다([ADR 0048](../adr/0048-android-frames-are-encoded-with-sharp-and-the-emulator-s-gpu-mode-is-a-setting.md)). 에이전트는 adb로 들어오며, 이것은 정해졌지만 아직 만들지 않았습니다([ADR 0034](../adr/0034-android-screens-run-an-emulator-each-on-linux-kvm-or-a-mac-device-host.md)).

패키지: `core`(순수 로직), `server`(HTTP, WebSocket, runtime), `drivers/web`(Chromium), `drivers/webkit`(WebKit), `viewer`(브라우저 페이지, 의존성 없음), `sdk-js`, `examples/playwright-byo`.

## 12. 버전

- 제품 버전은 루트 `package.json`의 `version`입니다. 릴리스 태그는 `v<version>`이고, 이미지는 `:<version>`과 `:latest`로 게시합니다.
- 이 명세는 헤더에 자체 버전이 있습니다. 명세를 바꾸려면 ADR을 거쳐야 합니다.
- 1.0 전까지는 API와 이 명세가 어느 릴리스에서든 바뀔 수 있습니다.

## 13. 열린 질문

질문은 ADR을 통해서만 이 표에서 빠집니다.

| #   | 질문                                                                                                                                              | 메모                                                                                                             |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| 1   | 교착 상태 요구사항은 "`kvm` 용량 2에서 화면 세 개짜리 run 두 개"입니다. 우리는 각 run을 `kvm × 2 + web × 1`로 해석했습니다. 의도한 해석이 맞나요? | 글자 그대로 화면 세 개가 모두 `kvm`이라면, 그 run은 `{kvm: 2}` pool에 들어갈 수 없어 unsatisfiable로 거부됩니다. |
| 2   | 하드코딩한 타임아웃이 적절한가요?                                                                                                                 | 예약 60초, grace 10초, idle 10분, 조작 페이지 30분. 설정으로 바꿀 수 없습니다. 보존 기간은 `RUN_RETENTION_MINUTES`로 바꿉니다([ADR 0045](../adr/0045-settings-for-the-recording-cap-and-how-long-an-ended-run-is-kept.md)).                             |

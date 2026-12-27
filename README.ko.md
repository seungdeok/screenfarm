# ScreenFarm

> 이 문서는 번역본입니다. 기준은 영어 원문 [README.md](README.md)이며, 두 문서가 다르면 원문을 따릅니다.

AI 에이전트에게 격리된 브라우저 화면을 내주고, 사람이 실시간으로 보다가 넘겨받을 수 있는 링크를 줍니다.

![run이 대기열에 있을 때 조작 페이지를 열면 "Waiting for a free screen (1st in line)"이 표시되고, 저절로 화면이 나타나며 "The agent is working"으로 바뀝니다. 스크립트가 코드 입력을 사람에게 부탁하면 상태가 "The agent needs help"로 바뀝니다. 사람이 코드 칸을 클릭해 123456을 입력하면 상태가 "A person is working"이 됩니다. 프로그램이 run을 재개하면 상태가 다시 "The agent is working"으로 돌아갑니다.](docs/images/demo.gif)

## 아키텍처

![ScreenFarm 아키텍처: 외부 에이전트와 사람의 뷰어가 서비스 계층에 연결됩니다. 순수한 core는 스케줄링, run, lease와 토큰을 관리하고, runtime은 화면 드라이버를 통해 그 효과를 실행합니다. 에이전트의 자동화 연결은 연결 프록시를 거쳐 화면 풀에 닿습니다.](docs/images/architecture.png)

각 상자는 논리적 구성요소입니다. core가 결정을 내리고 효과를 반환하면 runtime이 실행합니다. 화면 트래픽은 core를 거치지 않습니다. 사람이 화면에 처음 입력하면 화면이 그 사람 차례가 되고, 프로그램이 resume을 부를 때까지 에이전트는 협조적으로 일시정지합니다.

## 호스트 요구 사항

- Docker와 **Compose v2.24 이상**
- linux/amd64 또는 linux/arm64
- 화면을 돌릴 CPU와 메모리. 모자라 보이면 server가 시작할 때 경고합니다([자세히](docs/self-hosting.ko.md#요구-사항))
- TCP 포트 하나

리버스 프록시 뒤에 둔다면 WebSocket 업그레이드를 켜야 합니다. [docs/self-hosting.ko.md](docs/self-hosting.ko.md#리버스-프록시)를 보세요.

## 빠른 시작

빈 디렉터리에 [`docker-compose.yml`](docker-compose.yml)을 복사한 뒤 실행합니다.

```sh
docker compose up -d --wait
curl http://localhost:8080/healthz
```

server는 루프백 인터페이스의 `http://localhost:8080`에서만 요청을 받습니다. API 키는 처음 한 번 만들어져 `api-key` 볼륨에 보관되고, 로그에는 나오지 않습니다. 읽는 방법은 [API 키](docs/self-hosting.ko.md#api-키)를 보세요. 키를 직접 정하거나, 포트를 네트워크에 열거나, 다른 기본값을 바꾸려면 compose 파일 옆 `.env` 파일에 한 줄을 넣으세요([셀프 호스팅](docs/self-hosting.ko.md#compose)).

compose 파일은 `ghcr.io/seungdeok/screenfarm:latest`를 띄웁니다. 대신 `.env`에서 `SCREENFARM_IMAGE`를 버전(`ghcr.io/seungdeok/screenfarm:0.1.0`)이나 digest(`...@sha256:...`)로 고정하세요. 그래야 원할 때만 업데이트됩니다([이미지](docs/self-hosting.ko.md#이미지)).

## 스크립트에서 쓰기

이 저장소의 JS SDK([`packages/sdk-js`](packages/sdk-js))와 Playwright로 이렇게 씁니다.

```ts
const sf = new ScreenFarm({ baseUrl: "http://localhost:8080", apiKey: process.env.SCREENFARM_API_KEY });
const run = await sf.createRun({ targets: [{ driver: "web", startUrl: "https://example.com" }] });
await sf.waitUntilRunning(run);
const browser = await chromium.connectOverCDP(run.connectUrl);
await sf.needsHuman(run, { reason: "log in for me" }); // 사람이 run.controlUrl을 열어 넘겨받습니다
```

`createRun`은 run이 대기열에 있어도 모든 링크를 바로 돌려줍니다. 전체 예제는 [`examples/playwright-byo`](examples/playwright-byo)에 있고, [`examples/slack-bot`](examples/slack-bot)은 Slack 스레드에서 사람에게 화면을 넘기는 예제입니다.

Safari의 엔진인 WebKit으로 테스트하려면 `driver: "webkit"`으로 요청하고 `webkit.connect(run.connectUrl)`로 붙으세요. 스크립트의 Playwright는 server와 major.minor 버전이 같아야 합니다. WebKit 화면은 `MAX_WEBKIT_SCREENS`를 설정해야 켜집니다. 자세한 내용은 [WebKit 화면](docs/self-hosting.ko.md#webkit-화면)을 보세요.

## 설정

없어도 되는 `.env`의 환경 변수로만 설정합니다. 각 변수의 정확한 의미는 [명세](docs/spec/SPEC.ko.md#9-설정)에 있습니다.

| 변수 | 기본값 | |
|---|---|---|
| `SCREENFARM_API_KEY` | 한 번 생성해 보관 | `POST /runs`용 키. 32자 이상. 설정하지 않았다면 `docker compose exec screenfarm cat /home/screenfarm/.screenfarm/api-key`로 생성된 키를 읽습니다. |
| `SCREENFARM_API_KEY_FILE` | 설정 안 함 | `SCREENFARM_API_KEY` 대신 키가 든 파일. |
| `PUBLIC_URL` | 호출한 주소 | server가 돌려주는 링크의 기준. 프록시 뒤라면 설정하세요. |
| `PORT` | `8080` | 컨테이너 안의 포트. |
| `TOKEN_SECRET` | 시작할 때 무작위 생성 | 토큰 서명 키. 32바이트 이상. 거의 필요 없습니다. |
| `MAX_WEB_SCREENS` | `4` | 동시에 띄울 브라우저 화면 수. |
| `MAX_WEBKIT_SCREENS` | `0` | 동시에 띄울 WebKit 화면 수. `0`이면 WebKit을 쓰지 않습니다. |
| `DEVICE_HOST_URL` | 비어 있음 | server가 Mac의 device host에 닿는 주소. 예: `ws://host.docker.internal:8090`. 비워 두면 device host를 쓰지 않습니다. |
| `DEVICE_HOST_KEY` | 비어 있음 | device host를 시작할 때 준 키. `DEVICE_HOST_URL`을 설정하면 필요합니다. |
| `MAX_IOS_SCREENS` | `0` | device host에서 동시에 띄울 iOS 화면 수. `0`이면 iOS를 쓰지 않습니다. |
| `MAX_ANDROID_SCREENS` | `0` | device host에서 동시에 띄울 Android 화면 수. `0`이면 Android를 쓰지 않습니다. |
| `ANDROID_HOST` | 비어 있음 | Android 화면이 도는 곳. `MAX_ANDROID_SCREENS`와 함께 `device-host`로 설정하세요. `container`는 아직 만들지 않았습니다. |
| `MAX_RECORDING_MIB` | `256` | 화면마다 녹화를 메모리에 최대 얼마나 둘지(MiB). `0`이면 녹화하지 않습니다. |
| `RUN_RETENTION_MINUTES` | `60` | 끝난 run을 녹화와 로그까지 얼마나 둘지(분). |
| `CHROMIUM_PATH` | 이미지가 설정 | Chromium 실행 파일. Docker 밖에서만 씁니다. |
| `DATA_DIR` | 이미지가 설정 | 브라우저 프로필을 둘 곳. Docker 밖에서만 씁니다. |

## 한계

- 상태는 메모리에만 있습니다. 재시작하면 모든 run과 링크가 끝납니다.
- 일시정지는 협조에 기댑니다. 사람이 조작하는 동안에도 에이전트는 입력을 보낼 수 있습니다.
- 인스턴스 하나는 신뢰 도메인 하나입니다. `connect_url`을 가진 사람도, 화면이 연 페이지도 인스턴스의 비밀과 다른 화면에 닿을 수 있습니다. 서로 믿는 사람(과 사이트)끼리 인스턴스를 하나씩 쓰세요.
- 실시간 보기는 가장 최근에 열린 탭이나 팝업을 보여 주고, 그게 닫히면 이전 페이지로 돌아옵니다.

전체 목록은 [명세](docs/spec/SPEC.ko.md#10-한계)에 있습니다.

## 문서

- [셀프 호스팅](docs/self-hosting.ko.md): 요구 사항, compose, 설정, 외부 공개, 리버스 프록시
- [개념](docs/concepts.ko.md): run, 화면, lease, 토큰
- [API](docs/api.ko.md): REST 경로, viewer WebSocket, 오류
- [명세](docs/spec/SPEC.ko.md)와 [결정 기록](docs/adr/README.md)
- [기여하기](CONTRIBUTING.ko.md), [보안](SECURITY.md), [릴리스](docs/releasing.md)

## 라이선스

[Apache-2.0](LICENSE)

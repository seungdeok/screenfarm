# API

> 이 문서는 [api.md](api.md)의 번역본입니다. 두 문서가 다르면 영어 원문을 따릅니다.

server의 HTTP·WebSocket API를 호출하는 방법입니다. 계약, 곧 모든 경로·필드·에러 코드·close 코드는 [명세 §8](spec/SPEC.ko.md#8-httpws-api)에 있습니다. 이 문서는 그 내용을 되풀이하지 않고 명세로 연결합니다. REST 부분은 [`packages/sdk-js`](../packages/sdk-js)의 JS SDK가 감싸고 있습니다. run, 토큰, lease는 [개념](concepts.ko.md)을 보세요.

## 기본

- 요청과 응답은 JSON입니다. 본문은 64KB까지입니다.
- server가 돌려주는 링크는 모두 `PUBLIC_URL`로 시작합니다. 설정하지 않았다면 호출한 주소로 시작합니다.
- 인증은 `Authorization: Bearer <token>`입니다. `POST /runs`는 API 키를 받고, 나머지 호출은 그 run의 토큰을 받습니다. `POST /runs`가 돌려준 `token`(`run:admin`)이나 run 링크에 든 토큰이면 됩니다.
- 에러는 `{"error": {"code": "...", "message": "..."}}` 형태입니다. 분기는 message가 아니라 `code`로 하세요. 코드와 상태 코드는 [에러 코드](spec/SPEC.ko.md#에러-코드)에 있습니다.

## run을 만들고 기다리기

```sh
curl -s -X POST http://localhost:8080/runs \
  -H "Authorization: Bearer $SCREENFARM_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"targets": [{"driver": "web", "start_url": "https://example.com"}]}'
```

`202` 응답은 run이 대기열에 있어도 바로 옵니다. RunView에 run의 `token`과 링크를 더한 것입니다.

```json
{
  "id": "…",
  "state": "booting",
  "queue_position": null,
  "reason": null,
  "version": 1,
  "screens": [
    { "id": "…", "state": "booting", "lease": { "holder": "agent" },
      "control_url": "…", "connect_url": "…" }
  ],
  "token": "sf1.…",
  "control_url": "http://localhost:8080/c/…#token=…",
  "connect_url": "ws://localhost:8080/cdp/…?token=…"
}
```

`running`이 되기를 기다리려면 가지고 있는 `version`으로 `/wait`를 long-poll하고, 원하는 상태가 될 때까지 반복합니다.

```sh
curl -s "http://localhost:8080/runs/$ID/wait?version=1" -H "Authorization: Bearer $TOKEN"
```

호출은 version이 바뀌는 즉시, 아니면 30초 뒤에 같은 RunView로 돌아옵니다. `run:admin` 토큰으로 부르면 활동으로도 쳐서, 기다리는 run이 idle로 취소되지 않습니다.

그다음 `chromium.connectOverCDP(connect_url)`로 Playwright를 붙입니다. WebKit 화면(`"driver": "webkit"`)이면 server와 major.minor 버전이 같은 Playwright로 `webkit.connect(connect_url)`를 씁니다([§8](spec/SPEC.ko.md#8-httpws-api)). 다 쓰면 `POST /runs/:id/complete`나 `DELETE /runs/:id`로 run을 끝냅니다. `control_url`을 가진 사람도 `POST /runs/:id/end`로 끝낼 수 있고, 그러면 run은 `ended_by_human`이 됩니다.

### Playwright MCP로 WebKit 화면 쓰기

[`@playwright/mcp`](https://github.com/microsoft/playwright-mcp)는 원격 브라우저를 환경 변수가 아니라 설정 파일로만 받습니다. WebKit 화면이면 `browserName`과, `remoteEndpoint`로 화면의 `connect_url`을 줍니다.

```json
{ "browser": { "browserName": "webkit", "remoteEndpoint": "ws://localhost:8080/pw/…?token=…" } }
```

```sh
npx @playwright/mcp@<version> --config screenfarm.json
```

`isolated`는 넣지 않습니다. 넣으면 에이전트가 따로 만든 새 컨텍스트에서 일하는데, 그 컨텍스트는 실시간 보기와 녹화에 나오지 않아 사람이 보거나 넘겨받을 수 없습니다. 버전은 `playwright-core`가 server와 major.minor가 같은 것으로 고릅니다(`npm view @playwright/mcp@<version> dependencies.playwright-core`). 파일에 run의 토큰이 들어 있으니 본인만 읽을 수 있게 둡니다.

## Android 화면

SDK로 `android` 화면을 요청하고 그 `connectUrl`을 `@screenfarm/sdk/adb`의 `adbTunnel`에 넘깁니다. `adbTunnel`이 로컬 포트를 열면 그 주소로 `adb connect`합니다.

```ts
import { ScreenFarm } from "@screenfarm/sdk";
import { adbTunnel } from "@screenfarm/sdk/adb";

const sf = new ScreenFarm({ baseUrl: "http://localhost:8080", apiKey });
const run = await sf.createRun({ targets: [{ driver: "android" }] });
await sf.waitUntilRunning(run);
const tunnel = await adbTunnel(run.connectUrl);
// adb connect <tunnel.address> 뒤에는 adb shell, adb install, Appium, Maestro를 평소처럼 씁니다.
await tunnel.close();
await sf.complete(run);
```

`ios` 화면도 같은 식으로 요청합니다. 다만 `connectUrl`은 WebDriver server의 기본 URL입니다.

### 앱 설치하기

iOS와 Android 화면에는 처음에 여러분의 앱이 없습니다. `@screenfarm/sdk/app`의 `installApp`이 앱을 화면에 올리고, 설치가 끝나면 resolve합니다([§8](spec/SPEC.md#8-httpws-api)). Simulator용 `.app` 폴더(`-sdk iphonesimulator`로 빌드한 것. `ditto`로 압축하므로 macOS에서만 됩니다), 그것을 담은 `.zip`, 또는 `.apk` 하나를 넘깁니다.

```ts
import { installApp } from "@screenfarm/sdk/app";

await installApp(sf, run, run.screens[0].id, "build/MyApp.apk");
```

앱은 직접 띄웁니다. Android에서는 `adb shell am start -W -n <package>/<launcher activity>`(`monkey`는 앱을 백그라운드에 둘 수 있습니다), iOS에서는 bundle id로 WebDriverAgent의 `activateApp`을 부르거나 `bundleId`로 새 세션을 엽니다. 설치는 되는데 뜨지 않는 앱은 대개 실기기용으로 빌드했거나, Apple Silicon Mac에서 x86_64 전용으로 빌드한 것입니다. 앱은 run이 끝나면 화면과 함께 사라지므로 run마다 다시 설치합니다.

## 사람 부르기

1. `{"reason": "..."}`를 담아 `POST /runs/:id/needs-human`을 부릅니다. run이 `needs_human`이 됩니다.
2. 사람에게 `control_url`을 줍니다. 사람이 화면을 처음 클릭하거나 키를 누르면 화면은 그 사람 차례가 되고, 페이지에는 사람이 조작 중이라고 나옵니다.
3. 사람이 일을 마치면 `POST /runs/:id/resume`으로 모든 화면을 에이전트에게 돌려주고 run을 다시 `running`으로 만듭니다. 채팅 봇이라면 새 지시를 받았을 때 부르면 됩니다. `/wait`로 기다리면 됩니다.

run이 `running`일 때도 사람은 부르지 않아도 클릭하거나 입력할 수 있습니다. 그러면 `resume`까지 run이 `needs_human`이 됩니다. ScreenFarm은 에이전트를 멈추지 못하므로, 단계마다 run이 `running`인지 먼저 확인하세요. SDK의 `needsHuman`이 1번과 3번의 기다림을, `resume`이 화면 돌려주기를, `waitUntilRunning`이 사람이 작업하는 동안 기다리기를 해 줍니다.

## 화면 하나에 한 사람

화면은 한 번에 한 사람만 엽니다. 같은 화면의 다른 링크는 `screen_in_use`와 close `4423`으로 거절되고, 그 페이지에는 누가 화면을 쓰고 있는지 나옵니다. 먼저 연 페이지가 닫히고 10초가 지나면 열 수 있습니다. 링크 하나는 세션 하나이기도 해서, 같은 링크를 또 열면 새 탭이 세션을 가져가고 이전 탭은 `4409`로 닫힙니다.

화면을 여러 사람에게 번갈아 맡기려면 run의 admin 토큰으로 사람마다 이름 붙인 링크를 발급하세요. `POST /runs`의 `label`은 그 응답의 링크에 이름을 붙입니다.

```sh
curl -s -X POST "http://localhost:8080/runs/$ID/links" \
  -H "Authorization: Bearer $TOKEN" \
  -d '{"screen_id": "'"$SCREEN_ID"'", "name": "alice"}'
```

`201` 응답은 `{"url": "http://localhost:8080/c/…#token=…", "screen_id": "…"}`입니다. SDK의 `createLink`도 같은 일을 합니다.

링크는 페이지가 열려 있는 동안 화면을 가집니다. 페이지가 열린 채로 화면을 다른 사람에게 넘기려면 admin 토큰으로 `POST /runs/$ID/screens/$SCREEN_ID/release`를 부르세요(SDK의 `releaseScreen`). 화면을 가졌던 페이지는 닫히면서 그 사실을 알려 줍니다. 규칙은 [명세 §8](spec/SPEC.ko.md#8-httpws-api)에 있습니다.

## 무슨 일이 있었는지 보기

server는 화면이 live인 동안 계속 녹화하고, run마다 로그를 남깁니다. 둘 다 run이 끝나고 지워질 때까지, 기본으로 한 시간(`RUN_RETENTION_MINUTES`) 둡니다. run이 끝난 뒤에도 run의 admin 토큰으로 받을 수 있습니다.

```sh
curl -s -H "Authorization: Bearer $TOKEN" "http://localhost:8080/runs/$ID/screens/$SCREEN_ID/recording" -o run.mp4
curl -s -H "Authorization: Bearer $TOKEN" "http://localhost:8080/runs/$ID/screens/$SCREEN_ID/screenshot" -o now.jpg
curl -s -H "Authorization: Bearer $TOKEN" "http://localhost:8080/runs/$ID/log"
```

`screenshot?at=3000`은 화면이 live가 되고 3초 뒤의 프레임입니다. 로그는 `{"entries": [{"at", "kind", "message"}]}`이고, 상태 변화와 run이 끝난 이유, 누가 화면을 잡았는지, 화면 실패, 페이지 오류가 들어갑니다. SDK의 `recording`, `screenshot`, `log`도 같은 일을 합니다. 각각에 무엇이 담기는지는 [명세 §8](spec/SPEC.ko.md#8-httpws-api)에 있습니다.

## viewer WebSocket

viewer 페이지는 `WS /ws`를 씁니다. 직접 viewer를 만들거나, [`examples/playwright-byo/src/human.ts`](../examples/playwright-byo/src/human.ts)처럼 테스트에서 사람 역할을 할 때만 필요합니다. 한 세션은 이렇게 흘러갑니다.

```text
→ {"type": "auth", "token": "<control token>"}
← {"type": "hello", "scope": "screen:control", "runId": "…", "screenIds": ["…"]}
← {"type": "run", "run": {…}}
← {"type": "frame", "screenId": "…", "data": "<base64 JPEG>", "metadata": {…}}
→ {"type": "input", "screenId": "…", "event": {"kind": "text", "text": "123456"}}
← {"type": "run", "run": {…}}
```

토큰은 URL이 아니라 첫 메시지에 넣습니다. 모든 메시지, 에러 코드, close 코드, 제한은 [`/ws` 메시지](spec/SPEC.ko.md#ws-메시지)에 있습니다.

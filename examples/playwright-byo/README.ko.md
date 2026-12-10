# Playwright 예제: 직접 만든 스크립트 연결하기

Playwright 스크립트가 ScreenFarm 화면을 조작하다가, 사람만 알 수 있는 일회용 코드 앞에서 막히면 사람을 부르고, 사람이 일을 마치면 이어서 진행합니다. LLM은 쓰지 않습니다.

## 실행하기

ScreenFarm 서버를 띄운 다음, 저장소 루트에서 실행합니다.

```sh
npm run build
SCREENFARM_URL=http://localhost:8080 SCREENFARM_API_KEY=<내 키> \
  npm start -w @screenfarm/example-playwright-byo
```

스크립트가 `control:` 링크를 출력합니다. 링크를 열고 페이지에 코드를 입력하세요. 처음 클릭하거나 키를 누르는 순간 화면은 내 차례가 되고, 에이전트는 기다립니다. 그다음 터미널에서 Enter를 누르세요. 에이전트에게 새로 지시하는 일을 대신하는 것입니다. 스크립트가 `resume`을 호출하고, 입력된 코드를 읽어 온 뒤 런을 완료합니다.

Chromium 대신 Safari의 엔진인 WebKit 화면에서 돌리려면 `SF_DRIVER=webkit`을 설정하세요. server에는 `MAX_WEBKIT_SCREENS`가 1 이상으로 설정되어 있어야 합니다. 예제의 `playwright-core`는 `webkit.connect`가 요구하는 대로 server와 같은 버전입니다([WebKit 화면](../../docs/self-hosting.ko.md#webkit-화면)).

CI처럼 사람 없이 돌리려면 `SF_AUTO_HUMAN=1`을 설정하세요. 그러면 스크립트가 Node 내장 `WebSocket`으로 사람 역할까지 직접 합니다. control 링크의 토큰으로 인증하고 `123456`을 입력하면, 스크립트가 `resume`을 호출합니다.

## 데스크톱 화면과 폰 화면

`npm run devices -w @screenfarm/example-playwright-byo`를 실행하면 화면 네 개짜리 런 하나를 띄웁니다. Chromium과 WebKit을 각각 데스크톱과 폰(`Pixel 7`, `iPhone 15`)으로 띄웁니다. 타깃에 `device`로 Playwright 기기 목록의 이름을 넣으면 폰 화면이 됩니다. 스크립트는 화면마다 `control` 링크를 출력하고, 각 페이지의 너비를 확인한 뒤 런을 끝냅니다. 터미널에서 실행하면 끝내기 전에 Enter를 기다리므로 그동안 링크를 열어 볼 수 있습니다. server에는 `MAX_WEBKIT_SCREENS`가 2 이상으로 설정되어 있어야 합니다. 폰 화면은 흉내일 뿐 실제 폰이 아닙니다([한계](../../docs/spec/SPEC.ko.md#10-한계)).

## 하는 일

1. `createRun`으로 화면 하나짜리 런을 만듭니다. 런이 대기열에 있어도 링크는 바로 열립니다.
2. `waitUntilRunning`이 화면이 뜰 때까지 롱폴링합니다.
3. `chromium.connectOverCDP(run.connectUrl)`로 Playwright를 화면의 브라우저에 붙입니다. WebKit 화면이면 `webkit.connect(run.connectUrl)`를 씁니다.
4. `needsHuman(run, { reason })`이 사람을 부르고, 런이 다시 `running`이 되면 끝납니다. `resume`을 호출했을 때입니다.
5. `resume(run)`이 화면을 에이전트에게 돌려줍니다.
6. `complete`로 런을 끝내면 화면의 브라우저도 종료됩니다.

## 사람은 언제든 끼어들 수 있습니다

control 링크를 가진 사람은 에이전트가 부르지 않았을 때도 언제든 화면을 클릭하거나 입력할 수 있습니다. 그러면 `resume`까지 런이 멈춥니다. ScreenFarm은 에이전트를 직접 멈추지 못하므로, 여러 단계를 진행하는 에이전트는 단계마다 먼저 `waitUntilRunning(run)`을 호출하세요. 에이전트 차례면 바로 돌아오고, 사람이 작업 중이면 기다립니다.

사람에게 시간 제한은 없습니다. `needsHuman`은 기다리는 동안 런이 끝나면 `RunEndedError`를 던지고, `timeoutMs`를 주면 그 시간이 지났을 때 `NeedsHumanTimeoutError`를 던집니다. 시간 초과가 나도 런은 그대로 사람을 기다리는 상태로 남습니다.

## 화면 하나에 한 사람

화면은 한 번에 한 사람만 엽니다. 다른 사람이 같은 화면의 링크를 열면 누가 쓰고 있는지만 보이고 화면은 보이지 않습니다. 쓰던 사람이 페이지를 닫고 10초가 지나면 열 수 있습니다. 링크 하나는 세션 하나여서, 같은 링크를 두 번째 탭에서 열면 세션이 그쪽으로 옮겨 갑니다. 여러 사람이 번갈아 쓰게 하려면 사람마다 이름 붙인 링크를 따로 만들어 주세요.

```ts
const control = await sf.createLink(run, {
  screenId: run.screens[0].id,
  name: "alice",
});
```

## 링크는 비밀로 지키세요

`connectUrl`을 가진 사람은 누구나 화면의 브라우저를 조작할 수 있습니다. [한계](../../docs/spec/SPEC.ko.md#10-한계)를 참고하세요. control 링크와 `SCREENFARM_API_KEY`도 비밀입니다. 여러 사람이 보는 로그에 붙여 넣지 마세요.

서버가 localhost에 있는 게 아니라면 `SCREENFARM_URL`은 `https://`로 쓰세요.

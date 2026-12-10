# Playwright 예제: 직접 만든 스크립트 연결하기

Playwright 스크립트가 ScreenFarm 화면을 조작하다가, 사람만 알 수 있는 일회용 코드 앞에서 막히면 사람을 부르고, 사람이 일을 마치면 이어서 진행합니다. LLM은 쓰지 않습니다.

## 실행하기

ScreenFarm 서버를 띄운 다음, 저장소 루트에서 실행합니다.

```sh
npm run build
SCREENFARM_URL=http://localhost:8080 SCREENFARM_API_KEY=<내 키> \
  npm start -w @screenfarm/example-playwright-byo
```

스크립트가 `control:` 링크를 출력합니다. 링크를 열고 **Take control**을 누른 뒤 페이지에 코드를 입력하고 **Done**을 누르세요. 스크립트가 입력된 코드를 읽어 오고 런을 완료합니다.

Chromium 대신 Safari의 엔진인 WebKit 화면에서 돌리려면 `SF_DRIVER=webkit`을 설정하세요. server에는 `MAX_WEBKIT_SCREENS`가 1 이상으로 설정되어 있어야 합니다. 예제의 `playwright-core`는 `webkit.connect`가 요구하는 대로 server와 같은 버전입니다([WebKit 화면](../../docs/self-hosting.ko.md#webkit-화면)).

CI처럼 사람 없이 돌리려면 `SF_AUTO_HUMAN=1`을 설정하세요. 그러면 스크립트가 Node 내장 `WebSocket`으로 사람 역할까지 직접 합니다. control 링크의 토큰으로 인증하고, 리스를 잡고, `123456`을 입력한 다음 리스를 놓습니다. 리스를 놓으면 런이 재개됩니다.

## 하는 일

1. `createRun`으로 화면 하나짜리 런을 만듭니다. 런이 대기열에 있어도 링크는 바로 열립니다.
2. `waitUntilRunning`이 화면이 뜰 때까지 롱폴링합니다.
3. `chromium.connectOverCDP(run.connectUrl)`로 Playwright를 화면의 브라우저에 붙입니다. WebKit 화면이면 `webkit.connect(run.connectUrl)`를 씁니다.
4. `needsHuman(run, { reason })`이 사람을 부르고, 런이 다시 `running`이 되면 끝납니다.
5. `complete`로 런을 끝내면 화면의 브라우저도 종료됩니다.

## 리스는 최대 10분

사람은 최대 10분 동안 제어권을 가집니다. 리스가 만료되면 제어권은 스크립트로 돌아가고, 사람이 일을 다 마치지 않았더라도 `needsHuman`이 끝납니다. 스크립트가 아직 진행할 수 없다면 페이지 상태를 확인하고 `needsHuman`을 다시 호출하세요.

`needsHuman`은 기다리는 동안 런이 끝나면 `RunEndedError`를 던지고, `timeoutMs`를 주면 그 시간이 지났을 때 `NeedsHumanTimeoutError`를 던집니다. 시간 초과가 나도 런은 그대로 사람을 기다리는 상태로 남습니다.

## 링크는 한 사람에 하나씩

링크 하나는 세션 하나입니다. 같은 링크를 두 번째 탭이나 다른 사람이 또 열면 새 페이지가 세션을 가져가고, 이전 페이지에는 "This link was opened somewhere else"가 뜹니다. 여러 사람이 함께 보거나 도와야 한다면 사람마다 링크를 따로 만들어 주세요.

```ts
const url = await sf.createLink(run, { scope: "run:view" });
const control = await sf.createLink(run, {
  scope: "screen:control",
  screenId: run.screens[0].id,
});
```

## 링크는 비밀로 지키세요

`connectUrl`을 가진 사람은 누구나 화면의 브라우저를 조작할 수 있습니다. [한계](../../docs/spec/SPEC.ko.md#10-한계)를 참고하세요. control 링크와 `SCREENFARM_API_KEY`도 비밀입니다. 여러 사람이 보는 로그에 붙여 넣지 마세요.

서버가 localhost에 있는 게 아니라면 `SCREENFARM_URL`은 `https://`로 쓰세요.

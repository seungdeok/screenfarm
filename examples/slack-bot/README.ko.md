# Slack 봇 예제: 스레드에서 사람에게 화면 넘기기

누가 Slack 봇을 멘션하면 봇이 ScreenFarm 런을 시작하고, 스레드의 사람마다 각자의 control 링크를 주고, 에이전트가 사람에게 도움을 청할 수 있게 합니다. 스레드 하나가 런 하나입니다. [`@slack/bolt`](https://docs.slack.dev/tools/bolt-js/)를 Socket Mode로 쓰기 때문에 공개 URL이 필요 없습니다.

에이전트는 자리만 채운 예시입니다. 일회용 코드 입력란이 있는 페이지를 열고, 사람에게 코드를 입력해 달라고 한 다음, 몇 글자가 들어왔는지 알려 줍니다. 실제 작업은 [`src/bot.ts`](src/bot.ts)의 `work()`에 넣으세요.

## Slack 앱 설정

1. <https://api.slack.com/apps>에서 앱을 만듭니다.
2. **Socket Mode**를 켭니다. `connections:write` 스코프로 앱 수준 토큰을 만드세요. 이것이 `SLACK_APP_TOKEN`(`xapp-...`)입니다.
3. **OAuth & Permissions**에서 봇 스코프 `app_mentions:read`, `chat:write`, `files:write`, `users:read`를 추가하고 워크스페이스에 앱을 설치합니다. 봇 토큰이 `SLACK_BOT_TOKEN`(`xoxb-...`)입니다.
4. **Event Subscriptions**를 켜고 봇 이벤트 `app_mention`을 구독합니다.
5. 채널에 봇을 초대합니다: `/invite @your-bot`.

## 실행하기

ScreenFarm 서버를 띄운 다음, 저장소 루트에서 실행합니다.

```sh
npm run build
SLACK_BOT_TOKEN=xoxb-... SLACK_APP_TOKEN=xapp-... \
SCREENFARM_URL=http://localhost:8080 SCREENFARM_API_KEY=<내 키> \
  npm start -w @screenfarm/example-slack-bot
```

`SCREENFARM_URL`은 채널 사람들도 열 수 있는 주소여야 합니다. 서버에 `PUBLIC_URL`이 없으면 링크가 이 주소로 만들어지기 때문입니다([ADR 0026](../../docs/adr/0026-links-follow-the-request-host-when-public-url-is-unset.md)).

## 쓰는 법

- `@bot 예제 사이트에 로그인해 줘`로 새 스레드에서 런을 시작합니다. 봇이 스레드에 답하고, 나만 볼 수 있는 control 링크를 보내 줍니다.
- 스레드에서 `@bot link`라고 하면 내 control 링크를 따로 보내 줍니다.
- 에이전트가 사람을 필요로 하면 봇이 스레드에 알립니다. 내 링크를 열고 화면에 입력하세요. 처음 클릭하거나 키를 누르는 순간 화면은 내 차례가 되고, 에이전트는 기다립니다.
- `@bot resume`은 화면을 에이전트에게 돌려줍니다.
- `@bot free`는 누가 페이지를 열어 둔 채 떠났을 때 화면을 비워서, 다른 사람의 링크로 열 수 있게 합니다.
- `@bot end`는 런을 취소합니다. 화면을 열고 있는 사람은 control 페이지에서도 런을 끝낼 수 있습니다([ADR 0027](../../docs/adr/0027-a-person-with-the-control-link-can-end-the-run.md)).
- `@bot screenshot`, `@bot video`, `@bot log`는 화면의 가장 최근 프레임, 녹화 영상, 런의 로그를 파일로 스레드에 올립니다. 런이 끝난 뒤에도 server가 런을 지울 때까지 됩니다. 기본으로 한 시간 뒤입니다(`RUN_RETENTION_MINUTES`, [ADR 0040](../../docs/adr/0040-the-server-keeps-each-run-s-recording-and-log-in-memory-until-the-run-is-removed.md)).

## 이런 봇이 꼭 지켜야 할 것

1. **`connect_url`을 Slack에 올리지 마세요.** 화면의 브라우저를 마음대로 조작할 수 있는 주소입니다. 봇의 Playwright만 씁니다.
2. **Slack에 빨리 응답하고, 런이 끝날 때까지 핸들러를 붙잡지 마세요.** Slack은 제때 ack를 받지 못하면 같은 이벤트를 다시 보냅니다. `app_mention`은 Bolt가 핸들러 실행 전에 ack하지만, 슬래시 명령이나 버튼은 내 코드가 ack합니다. 런의 작업은 백그라운드에서 시작하고, 이벤트 ID마다 한 번만 처리하세요. 다시 온 이벤트로 런이 하나 더 시작되면 안 됩니다.
3. **사람마다 각자의 control 링크를, 그 사람만 보는 메시지로 보내세요**(`chat.postEphemeral`). 화면은 한 번에 한 사람만 엽니다. 두 번째 사람이 링크를 열면 누가 쓰고 있는지만 보이고 화면은 보이지 않습니다([ADR 0029](../../docs/adr/0029-one-person-per-screen-and-the-screen-switches-between-agent-and-person-by-itself.md)). 링크에 그 사람 이름을 붙여 두면 다른 사람이 누구에게 물어볼지 압니다. 링크는 페이지가 열려 있는 동안 화면을 쥐고 있고, `releaseScreen`으로 풀 수 있습니다.
4. **화면은 저절로 넘어갑니다.** 사람이 처음 입력하면 사람 차례가 되고 런이 멈춥니다. 누가 에이전트에게 계속하라고 하면 `resume`으로 돌려줍니다. 사람에게 시간 제한은 없습니다. 에이전트는 단계마다 먼저 `waitUntilRunning`을 호출하세요.
5. **런이 대기열에 있거나 부팅 중이면 `complete`는 거절됩니다.** 어떤 상태에서든 런을 닫으려면 `cancel`을 쓰세요.
6. **아무 활동이 없는 런은 취소됩니다.** 활동이란 런의 admin 토큰으로 한 API 호출, 열려 있는 `/cdp`나 `/pw` 연결, 그리고 화면을 열어 둔 control 페이지(사람이 마지막으로 입력한 뒤 한동안, [ADR 0030](../../docs/adr/0030-an-open-control-page-counts-as-activity-for-up-to-30-minutes-after-its-last-input.md))입니다. SDK는 기다리는 동안 롱폴링합니다([SPEC](../../docs/spec/SPEC.ko.md#run-상태)).
7. **ScreenFarm을 재시작하면 모든 런과 링크가 끝납니다.** 이 봇은 스레드를 메모리에만 두므로, 봇을 재시작해도 스레드를 잊습니다.
8. **봇이 메시지를 포매팅하거나 비밀값을 가린다면, 링크는 그다음에 붙이세요.** 링크 속 토큰이 비밀값처럼 보여 가려지거나 깨질 수 있습니다.

라이브 뷰는 가장 최근에 열린 페이지를 따라가므로, 에이전트가 팝업이나 새 탭을 열어도 됩니다([ADR 0028](../../docs/adr/0028-the-live-view-follows-the-newest-page.md)).

## 테스트

[`test/bot.e2e.test.ts`](test/bot.e2e.test.ts)는 실제 서버와 가짜 Slack을 두고 Bolt를 거쳐 봇을 돌립니다. 가짜 Socket Mode 연결은 이벤트를 보내고, 3초 동안 ack를 기다렸다가 Slack처럼 다시 보냅니다. 가짜 Web API는 봇이 올린 것을 모두 기록합니다. 사람 역할은 [Playwright 예제](../playwright-byo/README.ko.md)와 같은 방식으로 합니다. CI는 `scripts/smoke.sh`에서 돌리고, 로컬에서는 이렇게 돌립니다.

```sh
SCREENFARM_URL=http://localhost:8080 SCREENFARM_API_KEY=<내 키> \
  npx vitest run --config vitest.e2e.config.ts examples/slack-bot
```

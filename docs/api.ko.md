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
  "version": 2,
  "screens": [
    { "id": "…", "state": "booting", "lease": { "holder": "agent" },
      "view_url": "…", "control_url": "…", "connect_url": "…" }
  ],
  "token": "sf1.…",
  "board_url": "http://localhost:8080/b/…#token=…",
  "view_url": "…",
  "control_url": "…",
  "connect_url": "ws://localhost:8080/cdp/…?token=…"
}
```

`running`이 되기를 기다리려면 가지고 있는 `version`으로 `/wait`를 long-poll하고, 원하는 상태가 될 때까지 반복합니다.

```sh
curl -s "http://localhost:8080/runs/$ID/wait?version=2" -H "Authorization: Bearer $TOKEN"
```

호출은 version이 바뀌는 즉시, 아니면 30초 뒤에 같은 RunView로 돌아옵니다. `run:admin` 토큰으로 부르면 활동으로도 쳐서, 기다리는 run이 idle로 취소되지 않습니다.

그다음 `chromium.connectOverCDP(connect_url)`로 Playwright를 붙입니다. WebKit 화면(`"driver": "webkit"`)이면 server와 major.minor 버전이 같은 Playwright로 `webkit.connect(connect_url)`를 씁니다([§8](spec/SPEC.ko.md#8-httpws-api)). 다 쓰면 `POST /runs/:id/complete`나 `DELETE /runs/:id`로 run을 끝냅니다. `control_url`을 가진 사람도 `POST /runs/:id/end`로 끝낼 수 있고, 그러면 run은 `ended_by_human`이 됩니다.

## 사람 부르기

1. `{"reason": "..."}`를 담아 `POST /runs/:id/needs-human`을 부릅니다. run이 `needs_human`이 됩니다.
2. 사람에게 `control_url`을 줍니다. 페이지가 lease를 얻어 사람의 입력을 보내고, **Done**을 누르면 lease를 반납합니다.
3. lease를 반납하거나 10분이 지나 만료되면 run은 다시 `running`이 됩니다. 화면이 여러 개인 run은 마지막 사람이 손을 뗄 때 그렇게 됩니다. `/wait`로 기다리면 됩니다.

아무도 화면을 잡지 않았다면 `POST /runs/:id/resume`으로도 되돌릴 수 있습니다. 누군가 화면을 잡고 있으면 `409 lease_held`를 돌려줍니다. SDK의 `needsHuman`이 1번과 3번을 해 줍니다.

## 사람마다 링크 따로 주기

링크 하나는 소켓 하나짜리 세션 하나입니다. 같은 링크를 또 열면 새 탭이 세션을 가져가고, 이전 탭은 `4409`로 닫히면서 그 사실을 알려 줍니다. run을 여러 사람과 함께 보려면 run의 admin 토큰으로 사람마다 링크를 하나씩 발급하세요.

```sh
curl -s -X POST "http://localhost:8080/runs/$ID/links" \
  -H "Authorization: Bearer $TOKEN" \
  -d '{"scope": "screen:control", "screen_id": "'"$SCREEN_ID"'"}'
```

`201` 응답은 `{"url": "http://localhost:8080/c/…#token=…", "scope": "screen:control", "screen_id": "…"}`입니다. `scope`는 `screen:view`(`screen_id` 필요)나 `run:view`(`screen_id` 없이, board 링크)도 됩니다. SDK의 `createLink`도 같은 일을 합니다. 규칙은 [명세 §8](spec/SPEC.ko.md#8-httpws-api)에 있습니다.

## viewer WebSocket

viewer 페이지는 `WS /ws`를 씁니다. 직접 viewer를 만들거나, [`examples/playwright-byo/src/human.ts`](../examples/playwright-byo/src/human.ts)처럼 테스트에서 사람 역할을 할 때만 필요합니다. 한 세션은 이렇게 흘러갑니다.

```text
→ {"type": "auth", "token": "<control token>"}
← {"type": "hello", "scope": "screen:control", "runId": "…", "screenIds": ["…"]}
← {"type": "run", "run": {…}}
← {"type": "frame", "screenId": "…", "data": "<base64 JPEG>", "metadata": {…}}
→ {"type": "lease.acquire", "screenId": "…"}
← {"type": "lease", "screenId": "…", "leaseId": "…"}
→ {"type": "input", "screenId": "…", "leaseId": "…", "event": {"kind": "text", "text": "123456"}}
→ {"type": "lease.release", "screenId": "…", "leaseId": "…"}
← {"type": "run", "run": {…}}
```

토큰은 URL이 아니라 첫 메시지에 넣습니다. 모든 메시지, 에러 코드, close 코드, 제한은 [`/ws` 메시지](spec/SPEC.ko.md#ws-메시지)에 있습니다.

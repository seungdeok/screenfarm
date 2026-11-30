# API

> 이 문서는 번역본입니다. 기준은 영어 원문 [api.md](api.md)이며, 두 문서가 다르면 원문을 따릅니다.

server의 HTTP·WebSocket API입니다. 기준은 [명세](spec/SPEC.ko.md#8-httpws-api)이고, 이 문서는 실제로 호출할 때 필요한 내용을 덧붙입니다. REST 부분은 [`packages/sdk-js`](../packages/sdk-js)의 JS SDK가 감싸고 있습니다. run, 토큰, lease는 [개념](concepts.ko.md)을 보세요.

## 기본

- 요청과 응답은 JSON입니다. 요청 본문은 64KB까지이고, 빈 본문은 `{}`로 봅니다.
- server가 돌려주는 링크는 모두 `PUBLIC_URL`로 시작합니다.
- 인증은 `Authorization: Bearer <token>`입니다. `POST /runs`는 API 키를 받고, 나머지 호출은 그 run의 토큰을 받습니다. `POST /runs`가 돌려준 `token`(`run:admin`)이나 run 링크에 든 토큰이면 됩니다.

## 오류

오류는 모두 `{"error": {"code": "...", "message": "..."}}` 형태입니다. 분기는 `code`로 하세요. message는 사람이 읽으라고 있는 것입니다.

| 상태 | `code` | 언제 |
|---|---|---|
| 400 | `bad_request` | 본문이나 query 형식이 틀림 |
| 401 | `unauthorized` | 키나 토큰이 없거나, 틀렸거나, 만료됨 |
| 403 | `forbidden` | 토큰은 맞지만 이 작업을 허용하지 않거나, 다른 run·화면의 토큰임 |
| 404 | `run_not_found` | 그런 run이 없음. 끝난 run은 한 시간 뒤 지워짐 |
| 404 | `not_found` | 그런 경로가 없음 |
| 409 | `invalid_state` | run이나 화면이 이 작업을 할 수 있는 상태가 아님. 예: 끝난 run을 바꾸려 함 |
| 413 | `payload_too_large` | 본문이 64KB를 넘음 |
| 422 | `unsatisfiable` | 어떤 pool에도 들어가지 않는 target이 있음 |
| 500 | `internal` | 버그. server가 로그에 남깁니다 |
| 502 | `bad_gateway` | `/cdp`에서만: 화면의 브라우저가 연결을 거부함 |

`lease_held`와 `no_lease`도 있지만 viewer WebSocket으로만 옵니다.

## REST

| 경로 | 인증 | 성공 |
|---|---|---|
| `GET /healthz` | 없음 | `200 {"ok": true}` |
| `POST /runs` | API 키 | `202` 링크가 담긴 run |
| `GET /runs/:id` | run의 아무 토큰 | `200` RunView |
| `GET /runs/:id/wait?version=N&timeout_ms=T` | run의 아무 토큰 | `200` RunView |
| `POST /runs/:id/needs-human` | `run:admin` | `200` RunView |
| `POST /runs/:id/resume` | `run:admin` 또는 `screen:control` | `200` RunView |
| `POST /runs/:id/complete` | `run:admin` | `200` RunView |
| `DELETE /runs/:id` | `run:admin` | `200` RunView, `cancelled` 상태 |
| `GET /b/:runId`, `/v/:screenId`, `/c/:screenId` | 없음. 페이지가 `#token=`을 읽음 | viewer 페이지 |
| `GET /assets/:file` | 없음 | viewer의 스크립트와 스타일시트 |

조회(`GET /runs/:id`, `/wait`)는 run이 지워질 때까지, 즉 끝나고 한 시간 동안 됩니다. 변경은 끝나지 않은 run에만 되고, 아니면 `409 invalid_state`가 옵니다.

### RunView

```json
{
  "id": "…",
  "state": "running",
  "queue_position": null,
  "reason": null,
  "version": 3,
  "screens": [
    { "id": "…", "state": "live", "lease": { "holder": "agent" } }
  ]
}
```

- `state`: `queued`, `reserving`, `booting`, `running`, `needs_human`, `completed`, `failed`, `cancelled` 중 하나.
- `queue_position`: 자리를 기다리는 동안은 1부터 시작하는 순번, 아니면 `null`.
- `reason`: `needs-human`에 준 이유. run이 `running`으로 돌아가면 지워집니다. `needs_human` 상태에서 끝난 run은 그대로 남습니다. 그 밖에는 `null`.
- `version`: run 상태가 바뀔 때마다 올라갑니다. `/wait`에 씁니다.
- `screens[].state`: `pending`, `booting`, `live`, `released`, `failed` 중 하나.
- `screens[].lease`: `{"holder": "agent"}` 또는 `{"holder": "human", "expires_at": <epoch ms>}`.

### `POST /runs`

```json
{
  "targets": [{ "driver": "web", "start_url": "https://example.com" }],
  "agent": { "type": "external" }
}
```

- `targets`: 하나 이상. `driver`는 `"web"`입니다. `pool`은 생략할 수 있고, pool은 `"web"` 하나뿐입니다. `start_url`도 생략할 수 있으며, 쓴다면 절대 URL이어야 합니다.
- `agent`와 `pause_policy`는 생략할 수 있습니다. 쓴다면 v0.1에서 유일한 값인 `{"type": "external"}`과 `"run"`이어야 합니다.

`202` 응답은 RunView에 링크를 더한 것이고, run이 대기열에 있어도 바로 옵니다.

- `token`: `run:admin` 토큰. run의 다른 호출에 Bearer 토큰으로 씁니다.
- `board_url`, `view_url`, `control_url`, `connect_url`: 첫 화면의 링크(board는 run 전체를 보여 줍니다).
- `screens[]`: 화면마다 자기 `view_url`, `control_url`, `connect_url`이 있습니다.

### `GET /runs/:id/wait`

변경을 long-poll로 기다립니다. `version`은 꼭 넣어야 하며, 가지고 있는 `version`을 넘깁니다. run의 `version`이 그 값과 달라지는 즉시 RunView를 돌려주고, `timeout_ms`(기본값이자 최댓값 30000)가 지나면 바뀌지 않은 RunView를 돌려줍니다. 반복해서 부르면 됩니다. 이미 `version`이 다르면 바로 돌아옵니다.

### `POST /runs/:id/needs-human`

본문은 `{"reason": "..."}`이고 `reason`은 문자열입니다. `running`인 run을 `needs_human`으로 바꿉니다. 다른 상태에서는 `409 invalid_state`입니다. 사람의 lease가 에이전트에게 돌아오거나 `resume`을 받으면 run은 다시 `running`이 됩니다.

### `POST /runs/:id/resume`, `complete`, `DELETE /runs/:id`

`resume`은 `needs_human`인 run을 `running`으로 돌립니다. 이미 `running`이면 아무 일도 하지 않습니다. `complete`는 `running`이나 `needs_human`인 run을 `completed`로 끝냅니다. `DELETE`는 끝나지 않은 run을 어느 상태에서든 취소합니다. run이 끝나면 화면도 멈춥니다.

## `WS /cdp/:screenId?token=`

`connect_url`입니다. 화면의 Chromium에 그대로 이어지는 CDP WebSocket으로, `chromium.connectOverCDP(connectUrl)`에 씁니다. `run:admin` 토큰, 끝나지 않은 run, `live` 상태의 화면이 필요합니다. 업그레이드가 거부되면 위의 JSON 본문을 담은 일반 HTTP 오류 응답이 옵니다. run이 끝나면 연결도 닫힙니다. 연결이 열려 있는 동안 run은 활동 중으로 봅니다.

## `WS /ws`: viewer 소켓

viewer 페이지가 run 상태, 프레임, lease, 입력을 주고받는 소켓입니다. 토큰은 URL이 아니라 첫 메시지로만 받습니다.

### 클라이언트 → server

| 메시지 | |
|---|---|
| `{"type": "auth", "token": "..."}` | 첫 메시지여야 하고, 5초 안에 와야 합니다. run의 아무 토큰이나 됩니다. |
| `{"type": "lease.acquire", "screenId": "..."}` | 화면을 넘겨받습니다. `screen:control`(또는 `run:admin`)이 필요합니다. |
| `{"type": "lease.release", "screenId": "...", "leaseId": "..."}` | 조작을 에이전트에게 돌려줍니다. |
| `{"type": "input", "screenId": "...", "leaseId": "...", "event": {...}}` | 화면에 입력합니다. lease를 가진 소켓에서 온 것만 받습니다. |

`event`는 다음 중 하나입니다.

- `{"kind": "mouse", "type": "mousePressed" | "mouseReleased" | "mouseMoved", "x", "y", "button", "clickCount", "modifiers"}`. `button`은 `none`, `left`, `middle`, `right`, `back`, `forward` 중 하나.
- `{"kind": "wheel", "x", "y", "deltaX", "deltaY"}`. delta는 10000 이하.
- `{"kind": "key", "type": "keyDown" | "keyUp", "key", "code", "text"?, "modifiers"}`
- `{"kind": "text", "text"}`

좌표는 페이지의 CSS 픽셀 단위이고, 프레임 안으로 보정됩니다. 화면이 프레임을 한 번도 보내지 않았으면 마우스와 휠 입력은 `invalid_state`로 거부됩니다.

### server → 클라이언트

| 메시지 | 언제 |
|---|---|
| `{"type": "hello", "scope", "runId", "screenIds", "lease"?}` | `auth`가 통과한 뒤. 이 토큰이 이미 lease를 가지고 있어서 이 소켓이 넘겨받았다면 `lease`에 `{screenId, leaseId}`가 들어 있습니다. |
| `{"type": "run", "run": RunView}` | `hello` 바로 다음, 그리고 lease 변경을 포함해 바뀔 때마다. |
| `{"type": "lease", "screenId", "leaseId"}` | lease를 얻었을 때, 또는 이 소켓이 같은 토큰의 lease를 넘겨받았을 때. |
| `{"type": "frame", "screenId", "data", "metadata": {"deviceWidth", "deviceHeight", "offsetTop", "pageScaleFactor"}}` | `live` 화면의 base64 JPEG. 새로 붙은 viewer는 최신 프레임을 바로 받습니다. |
| `{"type": "error", "code"}` | 메시지가 거부됨. `lease_moved` 뒤가 아니면 소켓은 열린 채로 있습니다. |

오류 `code`: `unauthorized`, `forbidden`, `lease_held`(다른 사람이 가지고 있음), `no_lease`(이 소켓이 가지고 있지 않음), `lease_moved`(같은 링크를 연 더 새 탭이 가져감. 이 소켓은 닫힘), `bad_message`, `invalid_state`.

뒤처진 viewer(버퍼에 1MiB 넘게 쌓임)는 프레임을 건너뛰고, 나중에 최신 프레임만 받습니다. 프레임 순서는 항상 지켜집니다.

### 종료 코드

| 코드 | 뜻 |
|---|---|
| `4401` | 5초 안에 올바른 `auth`가 오지 않음, 쓸 수 없는 토큰, 같은 토큰으로 연 소켓이 8개를 넘음, 연결 중에 토큰이 만료됨. |
| `4410` | run이 끝남. 마지막 `run` 메시지 뒤에 보냅니다. |

server는 15초마다 ping을 보내고, ping에 응답하지 않은 소켓은 끊습니다. 그 소켓이 lease를 가지고 있었다면 lease는 같은 링크가 다시 연결되기를 10초 동안 기다립니다([개념](concepts.ko.md#lease)).

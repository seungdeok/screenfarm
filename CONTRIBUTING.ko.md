> 이 문서는 번역본입니다. 기준은 영어 원문 [CONTRIBUTING.md](CONTRIBUTING.md)이며, 두 문서가 다르면 원문을 따릅니다.

# 기여하기

도와주셔서 고맙습니다.

## 준비

설치와 검사 명령은 [AGENTS.md](AGENTS.md#commands)에 있습니다. `npm ci`를 하면 [`lefthook.yml`](lefthook.yml)의 pre-commit 훅도 함께 설치됩니다. CI는 PR마다 같은 검사를 돌립니다.

## 브랜치, 커밋, PR

[작업 규칙](AGENTS.md#working-rules)을 따릅니다. 그 밖에:

- 브랜치 이름은 `<type>/<issue>-<short-title>` 형식입니다. 예: `feat/12-run-queue`
- 커밋 메시지와 PR 제목은 [Conventional Commits](https://www.conventionalcommits.org/)를 따릅니다: `<type>(<area>): <summary>`. type은 `type:*` 라벨과 같고, 여기에 `fix`, `test`, `refactor`를 더 씁니다.
- [PR 템플릿](.github/pull_request_template.md)을 채우고 `Closes #N`으로 이슈를 연결합니다.

명세를 바꿀 때는 [`docs/adr/README.md`](docs/adr/README.md)를 따릅니다.

## 드라이버 추가하기

드라이버는 한 종류의 화면을 띄우고 내립니다. 기준이 되는 구현은 [`packages/drivers/web`](packages/drivers/web)의 web 드라이버입니다. 드라이버를 추가하면 명세의 범위가 바뀌므로, 먼저 이슈를 열고 ADR을 씁니다.

1. **`ScreenDriver`를 구현합니다.** [`packages/core/src/types.ts`](packages/core/src/types.ts)에 있는 인터페이스를 새 워크스페이스 `packages/drivers/<name>`에 구현합니다.
   - `start(screen, onExit)`는 에이전트가 쓸 수 있게 화면이 준비되면 resolve하고, 띄우지 못하면 reject합니다. reject하기 전에 그때까지 띄운 것은 정리합니다.
   - `stop(screenId)`는 화면을 멈추고 데이터를 지웁니다. `start`가 아직 끝나지 않았을 때도 불릴 수 있고, 그때도 아무것도 남기면 안 됩니다.
   - `connectUrl(screenId)`는 화면의 로컬 엔드포인트를 돌려줍니다. `/cdp/:screenId`가 에이전트의 연결을 걸러내지 않고 그대로 여기에 잇습니다.
   - `stream(screenId, onFrame)`은 프레임을 보내기 시작하고, 멈추는 함수를 돌려줍니다. server는 누군가 보고 있는 화면만 스트리밍합니다.
   - `input(screenId, event)`는 `InputEvent` 하나를 적용합니다. lease 확인과 좌표 보정(마지막 프레임 크기 기준)은 server가 이미 해 둔 상태입니다.
2. **`onExit`를 연결합니다.** `start`가 resolve된 뒤에 화면이 스스로 죽으면 한 번 호출합니다. 그러면 run이 실패하고 자원이 반납됩니다. `start`가 실패한 경우(이때는 reject)나 `stop` 뒤에는 호출하지 않습니다(화면이 이미 `released`입니다). web 드라이버가 화면을 죽이기 전에 등록부터 지우는 것도 이 때문입니다.
3. **드라이버와 pool을 등록합니다.** [`packages/server/src/index.ts`](packages/server/src/index.ts)의 `drivers`에, target이 `driver`로 쓸 이름으로 드라이버를 넘깁니다. `startServer`([`packages/server/src/http.ts`](packages/server/src/http.ts))의 pool 목록에 용량 벡터와 `drivers: ["<name>"]`를 가진 pool을 추가하고, 크기를 설정으로 받아야 하면 설정 변수도 추가합니다(명세 변경입니다). 화면의 기본 수요는 `{web_slot: 1}`이고 `POST /runs`는 아직 수요를 받지 않으니, target을 파싱하는 곳에서 새 드라이버의 target에 맞는 수요를 정해 줍니다.
4. **실제 대상에 대고 테스트합니다.** `packages/drivers/web/test/driver.e2e.test.ts`처럼 시작, 스트리밍, 입력, 정지, `onExit`로 알리는 비정상 종료, 시작 중 정지를 확인합니다.

## 문제 알리기

- 버그: [버그 리포트](https://github.com/seungdeok/screenfarm/issues/new?template=bug.yml)를 열어 주세요.
- 보안 문제: 공개 이슈로 올리지 마세요. [SECURITY.md](SECURITY.md)를 보세요.

## 행동 강령

이 프로젝트는 [행동 강령](CODE_OF_CONDUCT.md)을 따릅니다.

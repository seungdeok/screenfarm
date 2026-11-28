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

드라이버 인터페이스가 들어오면 채울 예정입니다.

## 문제 알리기

- 버그: [버그 리포트](https://github.com/seungdeok/screenfarm/issues/new?template=bug.yml)를 열어 주세요.
- 보안 문제: 공개 이슈로 올리지 마세요. [SECURITY.md](SECURITY.md)를 보세요.

## 행동 강령

이 프로젝트는 [행동 강령](CODE_OF_CONDUCT.md)을 따릅니다.

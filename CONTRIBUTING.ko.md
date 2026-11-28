> 이 문서는 번역본입니다. 기준은 영어 원문 [CONTRIBUTING.md](CONTRIBUTING.md)이며, 두 문서가 다르면 원문을 따릅니다.

# 기여하기

도와주셔서 고맙습니다.

## 개발 환경

Node 26(`.nvmrc` 참고)과 npm이 필요합니다.

```sh
npm ci
npm run typecheck
npm run lint
npm test
npm run build
```

`npm ci`를 하면 [lefthook](https://lefthook.dev/) pre-commit 훅도 함께 설치됩니다. 커밋할 때 typecheck와 lint를 돌립니다. CI는 PR마다 위 명령을 모두 실행합니다.

## 브랜치, 커밋, PR

- 이슈에서 시작합니다. 이슈 하나에 브랜치 하나, PR 하나입니다.
- 브랜치 이름은 `<type>/<issue>-<short-title>` 형식입니다. 예: `feat/12-run-queue`
- 커밋 메시지와 PR 제목은 [Conventional Commits](https://www.conventionalcommits.org/)를 따릅니다: `<type>(<area>): <summary>`. type은 `type:*` 라벨과 같습니다(`feat`, `docs`, `ci`, `build`, `chore`, 그리고 `fix`, `test`, `refactor`).
- 동작을 바꿀 때는 테스트를 먼저 씁니다.
- [PR 템플릿](.github/pull_request_template.md)을 채우고 `Closes #N`으로 이슈를 연결합니다.
- 저장소와 GitHub에 올리는 글은 `*.ko.md` 파일을 빼고 모두 영어로 씁니다. `.ko.md` 짝이 있는 영어 문서를 고치면 같은 PR에서 둘 다 고칩니다. 짝 파일이 있는지는 `test/docs.test.ts`가 검사합니다.

## 명세 바꾸기

[`docs/spec/SPEC.md`](docs/spec/SPEC.md)는 ADR을 거쳐서만 바뀝니다. 명세를 고치는 PR에 ADR을 먼저 써서 함께 올립니다. 자세한 내용은 [`docs/adr/README.md`](docs/adr/README.md)를 보세요. ADR 번호와 제목은 `test/adr.test.ts`가 검사합니다.

## 드라이버 추가하기

드라이버 인터페이스가 들어오면 채울 예정입니다.

## 문제 알리기

- 버그: [버그 리포트](https://github.com/seungdeok/screenfarm/issues/new?template=bug.yml)를 열어 주세요.
- 보안 문제: 공개 이슈로 올리지 마세요. [SECURITY.md](SECURITY.md)를 보세요.

## 행동 강령

이 프로젝트는 [행동 강령](CODE_OF_CONDUCT.md)을 따릅니다.

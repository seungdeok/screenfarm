# 셀프 호스팅

> 이 문서는 번역본입니다. 기준은 영어 원문 [self-hosting.md](self-hosting.md)이며, 두 문서가 다르면 원문을 따릅니다.

ScreenFarm은 컨테이너 하나입니다. 이 저장소의 compose 파일과 `.env` 파일만 있으면 됩니다. 데이터베이스도, 볼륨도, `docker.sock`도 필요 없습니다.

## 요구 사항

- Docker와 Compose v2.24 이상. compose 파일이 `env_file`에 `required: false`를 쓰는데, 이전 버전은 이를 거부합니다.
- linux/amd64 또는 linux/arm64. 이미지는 둘 다 빌드됩니다.
- RAM: 첫 화면에 약 500MB, 화면이 하나 늘 때마다 약 180MB. arm64에서 example.com을 열어 두고 잰 값입니다. 무거운 페이지는 더 씁니다. 여기에 맞춰 `MAX_WEB_SCREENS`를 정하세요.
- TCP 포트 하나. compose 파일은 `127.0.0.1:8080`으로 엽니다.

## 이미지

이미지는 첫 릴리스부터 `ghcr.io/seungdeok/screenfarm`에 올라갑니다. 그 전까지는 이 저장소를 받아 직접 빌드합니다.

```sh
docker build -t screenfarm:dev .
```

그리고 compose를 실행할 때 `SCREENFARM_IMAGE=screenfarm:dev`를 설정합니다. 셸에서 지정해도 되고, compose 파일 옆의 `.env`에 넣어도 됩니다. compose는 둘 다 읽습니다.

릴리스가 나온 뒤에는 `:latest` 대신 이미지를 고정하세요.

```sh
SCREENFARM_IMAGE=ghcr.io/seungdeok/screenfarm:0.1.0
# 바이트 단위까지 고정하려면:
SCREENFARM_IMAGE=ghcr.io/seungdeok/screenfarm@sha256:<digest>
```

`:latest`를 쓰면 `docker compose pull` 한 번에 모르는 사이 새 버전으로 바뀔 수 있고, 1.0 전에는 API가 바뀌었을 수도 있습니다.

## Compose

[`docker-compose.yml`](../docker-compose.yml)은 혼자서도 동작합니다. 이 파일과 [`.env.example`](../.env.example)을 빈 디렉터리에 복사하고, `cp .env.example .env`로 만든 뒤 `SCREENFARM_API_KEY`를 넣고 `docker compose up -d --wait`를 실행하세요.

compose 파일이 하는 일은 이렇습니다.

- `127.0.0.1:8080:8080`: 이 호스트에서만 server에 접속할 수 있습니다. 밖에 열려면 앞에 리버스 프록시를 둡니다.
- `env_file: .env`(없어도 됨): 설정은 이 경로로만 들어갑니다.
- `init: true`: 작은 init 프로세스가 Chromium의 자식 프로세스를 거두고 시그널을 전달합니다.
- `no-new-privileges`, `cap_drop: ALL`: server도 Chromium도 capability가 필요 없습니다.
- `tmpfs: /tmp`: 브라우저 프로필은 메모리에만 있고, 재시작하면 남지 않습니다.
- `/healthz` 헬스체크: server가 응답하면 `docker compose up --wait`가 끝납니다.

컨테이너는 root가 아닌 `screenfarm` 사용자로 실행됩니다.

## 설정

환경 변수로만 설정합니다. 기준 문서는 [명세](spec/SPEC.ko.md#9-설정)입니다.

| 변수 | 기본값 | |
|---|---|---|
| `SCREENFARM_API_KEY` | 시작할 때 생성해 로그에 출력 | `POST /runs`용 키. 32자 이상. `openssl rand -hex 32`로 만들 수 있습니다. 설정하지 않으면 `docker compose logs`에 생성된 키가 나오고, 시작할 때마다 바뀝니다. |
| `PUBLIC_URL` | `http://localhost:${PORT}` | server가 돌려주는 모든 링크의 기준. 프록시 뒤라면 `https://farm.example.com`처럼 외부 URL을 넣습니다. `https` URL이면 링크도 `wss`가 됩니다. |
| `PORT` | `8080` | 컨테이너 안의 포트. 바꾸면 포트 매핑도 같이 바꿉니다. |
| `TOKEN_SECRET` | 시작할 때 무작위 생성 | 토큰 서명 키. 32바이트 이상. 재시작하면 어차피 모든 run이 끝나니 거의 필요 없습니다. |
| `MAX_WEB_SCREENS` | `4` | 동시에 띄울 브라우저 화면 수. 넘치는 run은 대기열에서 기다립니다. |
| `MAX_WEBKIT_SCREENS` | `0` | 동시에 띄울 WebKit 화면 수. `MAX_WEB_SCREENS`와 따로 셉니다. `0`이면 WebKit을 쓰지 않고, WebKit 화면을 요청한 run은 `422 unsatisfiable`을 받습니다. |
| `CHROMIUM_PATH` | 이미지가 설정 | Chromium 실행 파일. Docker에서는 비워 둡니다. |
| `DATA_DIR` | 이미지가 설정 | 브라우저 프로필의 상위 디렉터리. Docker에서는 비워 둡니다. |

빈 값은 설정하지 않은 것으로 봅니다.

## 외부에 공개하기 전에

- [ ] `SCREENFARM_API_KEY`를 설정합니다. 생성된 키는 재시작할 때마다 바뀌고 로그에 찍힙니다.
- [ ] 리버스 프록시로 TLS(`https://`, `wss://`)를 씌웁니다. 링크에 토큰이 들어 있습니다.
- [ ] `PUBLIC_URL`을 외부 URL로 설정합니다. 안 그러면 링크가 `localhost`를 가리킵니다.
- [ ] `connect_url`은 자격 증명으로 다룹니다. 인스턴스 안의 브라우저를 마음대로 다룰 수 있고, 그 브라우저를 통해 인스턴스의 비밀에도 닿습니다([한계](spec/SPEC.ko.md#10-한계)).
- [ ] `/cdp?token=`이 access log에 남지 않게 합니다. `connect_url`은 토큰을 query string에 담습니다. 아래 예시가 이를 처리합니다.
- [ ] 인스턴스의 비밀을 맡겨도 될 사이트만 화면에서 엽니다. Chromium은 샌드박스 없이 실행됩니다([ADR 0011](adr/0011-chromium-runs-without-its-sandbox.md)).
- [ ] 서로 믿는 사람들끼리 인스턴스 하나를 씁니다.

## 리버스 프록시

프록시는 WebSocket 업그레이드를 통과시켜야 합니다. 실시간 보기는 `/ws`를, Playwright는 `/cdp/<screen>`을 씁니다. 오래 걸리는 요청도 허용해야 합니다. `GET /runs/:id/wait`는 요청을 최대 30초 붙잡고 있습니다.

### Caddy

`reverse_proxy`는 WebSocket 업그레이드를 알아서 넘깁니다. Caddy는 `log`를 넣지 않으면 access log를 쓰지 않습니다. `log`를 넣는다면 기록되는 query에서 토큰을 빼세요.

```caddyfile
farm.example.com {
	reverse_proxy 127.0.0.1:8080
	log {
		format filter {
			request>uri query {
				delete token
			}
		}
	}
}
```

### nginx

nginx에는 `Upgrade`와 `Connection` 두 줄이 꼭 있어야 합니다. 없으면 `/ws`와 `/cdp`가 실패합니다.

```nginx
location / {
    proxy_pass http://127.0.0.1:8080;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Host $host;
}
```

토큰을 access log에서 빼려면 `$request` 대신 `$uri`(query string을 뺀 경로)를 기록하세요.

```nginx
log_format no_query '$remote_addr [$time_local] "$request_method $uri" $status';
access_log /var/log/nginx/access.log no_query;
```

server는 viewer 소켓마다 15초에 한 번 ping을 보내므로, nginx의 기본 `proxy_read_timeout`(60초) 때문에 가만히 보고만 있는 viewer가 끊기지는 않습니다. 다만 Playwright의 `/cdp` 연결이 그보다 오래 조용하면 끊길 수 있습니다. 스크립트가 몇 분씩 멈춰 있다면 `proxy_read_timeout`을 늘리세요.

## 업데이트

`SCREENFARM_IMAGE`를 새 버전으로 바꾸고 `docker compose up -d --wait`를 실행합니다. 재시작하면 모든 run이 끝나니([ADR 0003](adr/0003-in-memory-single-process-state.md)) 진행 중인 run이 없을 때 하세요.

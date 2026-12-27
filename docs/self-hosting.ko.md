# 셀프 호스팅

> 이 문서는 번역본입니다. 기준은 영어 원문 [self-hosting.md](self-hosting.md)이며, 두 문서가 다르면 원문을 따릅니다.

ScreenFarm은 컨테이너 하나입니다. 이 저장소의 compose 파일만 있으면 되고, 기본값을 바꿀 때만 `.env` 파일을 더합니다. 데이터베이스도 `docker.sock`도 필요 없습니다. 볼륨은 생성된 API 키를 담는 것 하나뿐입니다([API 키](#api-키)).

## 요구 사항

- Docker와 Compose v2.24 이상. compose 파일이 `env_file`에 `required: false`를 쓰는데, 이전 버전은 이를 거부합니다.
- linux/amd64 또는 linux/arm64. 이미지는 둘 다 빌드됩니다.
- 화면을 돌릴 CPU와 메모리. 화면 하나가 브라우저 하나입니다. server는 시작할 때 자기가 보는 CPU와 메모리를 `MAX_WEB_SCREENS`, `MAX_WEBKIT_SCREENS`에 필요한 양과 비교하고, 모자라 보이면 숫자와 함께 경고를 로그에 남깁니다(`docker compose logs`). Docker Desktop이나 Colima에서는 그 대상이 VM입니다. Colima는 VM을 CPU 2개와 2GB로 시작하는데, 화면 3개 정도가 들어가는 크기입니다. VM을 키우거나 `MAX_WEB_SCREENS`를 낮추세요. 몇 개가 들어가는지는 [화면을 몇 개 띄울 수 있나](#화면을-몇-개-띄울-수-있나)를 보세요.
- TCP 포트 하나. compose 파일은 `127.0.0.1:8080`으로 엽니다([Compose](#compose) 참고).

## 이미지

이미지는 `ghcr.io/seungdeok/screenfarm`에 linux/amd64와 linux/arm64용으로 올라가 있습니다. `:latest` 대신 `SCREENFARM_IMAGE`로 이미지를 고정하세요. 셸에서 지정해도 되고, compose 파일 옆의 `.env`에 넣어도 됩니다. compose는 둘 다 읽습니다.

```sh
SCREENFARM_IMAGE=ghcr.io/seungdeok/screenfarm:0.1.0
# 바이트 단위까지 고정하려면:
SCREENFARM_IMAGE=ghcr.io/seungdeok/screenfarm@sha256:<digest>
```

`:latest`를 쓰면 `docker compose pull` 한 번에 모르는 사이 새 버전으로 바뀔 수 있고, 1.0 전에는 API가 바뀌었을 수도 있습니다.

직접 빌드한 이미지를 쓰려면 이 저장소를 받아 `docker build -t screenfarm:dev .`로 빌드하고 `SCREENFARM_IMAGE=screenfarm:dev`를 설정하세요.

## Compose

[`docker-compose.yml`](../docker-compose.yml)은 혼자서도 동작합니다. 빈 디렉터리에 복사하고 실행하세요.

```sh
docker compose up -d --wait
```

옆에 두는 `.env` 파일은 없어도 됩니다. 기본값을 바꿀 때만 만들고, 설정 하나에 한 줄씩 씁니다. 예를 들어 `PUBLIC_URL`이 그렇습니다. `SCREENFARM_IMAGE`([이미지](#이미지))를 뺀 모든 설정이 [`.env.example`](../.env.example)에 있습니다.

compose 파일이 하는 일은 이렇습니다.

- `${SCREENFARM_BIND:-127.0.0.1}:8080:8080`: 기본으로는 이 호스트에서만 server에 접속할 수 있습니다. 밖에 열려면 앞에 TLS를 쓰는 리버스 프록시를 둡니다. `.env`에 `SCREENFARM_BIND=0.0.0.0`을 넣으면 포트가 네트워크에 열리는데, 다른 호스트의 프록시나 믿을 수 있는 네트워크를 위한 것입니다. 평문 HTTP이고, Docker가 연 포트는 ufw 같은 호스트 방화벽을 거치지 않습니다. 그 전에 [체크리스트](#외부에-공개하기-전에)를 먼저 확인하세요.
- `env_file: .env`(없어도 됨): 설정은 이 경로로만 들어갑니다.
- `init: true`: 작은 init 프로세스가 브라우저의 자식 프로세스를 거두고 시그널을 전달합니다.
- `restart: unless-stopped`: server가 스스로 종료되면(크래시나 메모리 부족 등) Docker가 다시 띄웁니다. 진행 중이던 run은 어느 쪽이든 끝나지만([ADR 0003](adr/0003-in-memory-single-process-state.md)) 새 run은 시작할 수 있습니다. `docker compose stop`으로는 그대로 멈춥니다.
- `no-new-privileges`, `cap_drop: ALL`: server도 브라우저도 capability가 필요 없습니다.
- `tmpfs: /tmp`: 브라우저 프로필은 메모리에만 있고, 재시작하면 남지 않습니다.
- `/home/screenfarm/.screenfarm`의 `api-key` 볼륨: 생성된 API 키만 담아서, 재시작해도 키가 유지됩니다.
- `/healthz` 헬스체크: server가 응답하면 `docker compose up --wait`가 끝납니다.

컨테이너는 root가 아닌 `screenfarm` 사용자로 실행됩니다.

## API 키

`POST /runs`에는 API 키가 필요합니다. 따로 설정하지 않으면 server가 처음 시작할 때 키를 만들어 `api-key` 볼륨에 보관합니다. 로그에는 키 값이 나오지 않고 위치만 나옵니다. 키는 이렇게 읽습니다.

```sh
docker compose exec screenfarm cat /home/screenfarm/.screenfarm/api-key
```

`docker compose restart`, `down` 뒤 `up`, 이미지 업데이트를 거쳐도 키는 그대로입니다. `docker compose down -v`는 볼륨을 지우고, 다음 시작 때 새 키가 생깁니다.

키가 재시작 후에도 남기 때문에, 새어 나간 키는 바꿀 때까지 계속 쓸 수 있습니다. 새 키를 받으려면 키 파일을 지우고 재시작합니다.

```sh
docker compose exec screenfarm rm /home/screenfarm/.screenfarm/api-key
docker compose restart
```

`docker compose down -v` 뒤 `docker compose up -d --wait`도 같은 일을 합니다.

키를 직접 정하려면 `.env`에 `SCREENFARM_API_KEY`를 넣거나, `SCREENFARM_API_KEY_FILE`에 키가 든 파일 경로를 넣습니다. [Docker secret](https://docs.docker.com/compose/how-tos/use-secrets/)이 그런 파일입니다. 둘 다 설정하면 오류입니다. Docker 밖에서는 server를 실행한 사용자의 `~/.screenfarm/api-key`에 생성된 키가 있습니다. 이렇게 정한 이유는 [ADR 0024](adr/0024-a-generated-api-key-is-kept-in-a-file-and-never-logged.md)에 있습니다.

## 설정

환경 변수로만 설정합니다. 기준 문서는 [명세](spec/SPEC.ko.md#9-설정)입니다.

| 변수 | 기본값 | |
|---|---|---|
| `SCREENFARM_API_KEY` | 한 번 생성해 보관 | `POST /runs`용 키. 32자 이상. `openssl rand -hex 32`로 만들 수 있습니다. 설정하지 않았을 때는 [API 키](#api-키)를 보세요. |
| `SCREENFARM_API_KEY_FILE` | 설정 안 함 | `SCREENFARM_API_KEY` 대신 키가 든 파일. |
| `PUBLIC_URL` | 호출한 주소 | server가 돌려주는 모든 링크의 기준. 설정하지 않으면 요청이 들어온 주소로 링크를 만듭니다. `http://10.0.0.5:8080`으로 호출하면 링크도 그 주소로 시작합니다. 프록시 뒤라면 `https://farm.example.com`처럼 외부 URL을 넣습니다. 설정하지 않은 동안 `X-Forwarded-*`나 `Forwarded` 헤더가 붙은 요청은 `400`을 받습니다. `https` URL이면 링크도 `wss`가 됩니다. |
| `PORT` | `8080` | 컨테이너 안의 포트. 바꾸면 포트 매핑도 같이 바꿉니다. |
| `TOKEN_SECRET` | 시작할 때 무작위 생성 | 토큰 서명 키. 32바이트 이상. 재시작하면 어차피 모든 run이 끝나니 거의 필요 없습니다. |
| `MAX_WEB_SCREENS` | `4` | 동시에 띄울 브라우저 화면 수. 넘치는 run은 대기열에서 기다립니다. |
| `MAX_WEBKIT_SCREENS` | `0` | 동시에 띄울 WebKit 화면 수. `MAX_WEB_SCREENS`와 따로 셉니다. `0`이면 WebKit을 쓰지 않고, WebKit 화면을 요청한 run은 `422 unsatisfiable`을 받습니다. |
| `DEVICE_HOST_URL` | 비어 있음 | Mac에서 iOS와 Android 화면을 돌리는 프로그램인 device host에 server가 닿는 주소. 같은 Mac의 Docker라면 `ws://host.docker.internal:8090`입니다. 다른 기기에 있다면 `wss://`(TLS)를 쓰세요. `ws://`로는 키가 암호화되지 않은 채 오갑니다. server는 시작할 때 연결하고, host가 어떤 기기 화면을 돌릴 수 있는지와 안 되는 이유를 로그에 남기며, host가 사라지면 다시 연결합니다. 비워 두면 device host를 쓰지 않습니다. |
| `DEVICE_HOST_KEY` | 비어 있음 | device host를 시작할 때 준 키. 32자 이상. `DEVICE_HOST_URL`을 설정하면 필요합니다. 로그에 남기지 않습니다. |
| `MAX_IOS_SCREENS` | `0` | device host에서 동시에 띄울 iOS 화면 수. `0`보다 크면 `DEVICE_HOST_URL`이 필요합니다. `0`이면 iOS를 쓰지 않고, 시작할 때 device host가 iOS 화면을 돌릴 수 없다고 하면 역시 쓰지 않습니다. 이때 server는 host가 댄 이유를 로그에 남깁니다. 어느 쪽이든 iOS 화면을 요청한 run은 `422 unsatisfiable`을 받습니다. |
| `MAX_ANDROID_SCREENS` | `0` | device host에서 동시에 띄울 Android 화면 수. `MAX_IOS_SCREENS`와 같은 방식입니다. `0`보다 크면 `ANDROID_HOST`도 필요합니다. |
| `ANDROID_HOST` | 비어 있음 | Android 화면이 도는 곳. `MAX_ANDROID_SCREENS`가 `0`보다 크면 꼭 설정해야 합니다. `device-host`면 device host에서 돕니다. KVM이 있는 Linux 호스트의 컨테이너 안에서 도는 `container`는 아직 만들지 않았고, 이 값으로는 server가 시작하지 않습니다. |
| `MAX_RECORDING_MIB` | `256` | 화면마다 녹화를 메모리에 최대 얼마나 둘지, MiB 단위로 `0`부터 `4096`까지. 넘으면 가장 오래된 부분부터 버립니다. `0`이면 녹화하지 않습니다. 화면마다 가장 최근 프레임만 두고, 녹화와 시각을 준 스크린샷은 `503`을 받습니다. [녹화와 메모리](#녹화와-메모리)를 보세요. |
| `RUN_RETENTION_MINUTES` | `60` | 끝난 run을 얼마나 둘지, `1`부터 `1440`분까지. 그 뒤 run은 녹화, 로그와 함께 지워지고, 그 링크와 토큰은 `404`를 받습니다. |
| `CHROMIUM_PATH` | 이미지가 설정 | Chromium 실행 파일. Docker에서는 비워 둡니다. |
| `DATA_DIR` | 이미지가 설정 | 브라우저 프로필의 상위 디렉터리. Docker에서는 비워 둡니다. |

빈 값은 설정하지 않은 것으로 봅니다.

## WebKit 화면

WebKit 화면은 Chromium 대신 Safari의 엔진인 WebKit을 띄웁니다. 사이트가 Safari 엔진에서 어떻게 동작하는지 볼 때 씁니다.

WebKit 화면은 기본으로 꺼져 있습니다. 켜려면 `.env`의 `MAX_WEBKIT_SCREENS`에 동시에 띄울 수를 적으세요. WebKit 화면은 자기 슬롯을 따로 쓰고, `MAX_WEB_SCREENS` 슬롯은 차지하지 않습니다. run은 `{"driver": "webkit"}`으로 WebKit 화면을 요청합니다.

드는 비용은 이렇습니다.

- **메모리:** WebKit 화면 하나에 약 200MB입니다. Chromium 화면보다 조금 더 씁니다.
- **CPU:** 컨테이너 안의 WebKit은 GPU 없이 페이지를 그립니다. 움직이지 않는 페이지는 CPU를 거의 쓰지 않지만, 애니메이션은 비쌉니다. 초당 60프레임으로 움직이는 페이지가 WebKit에서는 CPU 코어 약 2.2개를 썼고, Chromium에서는 반 개를 썼습니다.
- **디스크:** 이미지에는 늘 WebKit이 들어 있어 약 750MB가 늘어납니다. `MAX_WEBKIT_SCREENS=0`이어도 마찬가지입니다.

스크립트는 `connectOverCDP`가 아니라 Playwright의 `webkit.connect(connect_url)`로 붙습니다. 이때 스크립트의 Playwright는 server와 major.minor 버전이 같아야 합니다. server의 버전은 [`packages/drivers/webkit/package.json`](../packages/drivers/webkit/package.json)의 `playwright-core` 버전입니다. 버전이 다르면 Playwright가 연결하지 못합니다. 그러니 이미지를 업데이트할 때는 Playwright 버전이 바뀌었는지 확인하세요.

이 화면은 Safari가 아닙니다. Playwright가 손본 WebKit의 Linux 빌드이고, 사이트에는 macOS의 Safari라고 알립니다. 페이지는 Safari와 비슷하게 그려지지만 Apple Pay, 일부 오디오·비디오 형식, 글꼴 같은 플랫폼 기능은 다릅니다. 이렇게 정한 이유와 측정값은 [ADR 0022](adr/0022-webkit-screens-through-playwright.md)에 있습니다.

## 화면을 몇 개 띄울 수 있나

이 저장소를 받은 곳에서 `node scripts/capacity.ts`를 실행하면 이 머신에 화면이 몇 개 들어가는지 알려 줍니다. Docker의 CPU와 메모리(macOS와 Windows에서는 VM의 값)와 셸의 `MAX_WEB_SCREENS`를 읽습니다.

- 각 줄은 경우 하나입니다. 모든 화면을 볼 때, 절반을 볼 때, 10개 중 1개를 볼 때. 화면을 보면 CPU를 쓰므로, 보는 화면이 적을수록 더 많이 들어갑니다.
- 숫자는 CPU가 허용하는 수(CPU의 80%), 메모리가 허용하는 수(85%), `MAX_WEB_SCREENS` 중 가장 작은 값입니다. `limit`이 그중 무엇이었는지 알려 줍니다. `live view`는 그만큼 볼 때 나가는 대역폭입니다.
- `Suggested MAX_WEB_SCREENS`는 화면 절반을 볼 때 머신이 감당하는 수입니다. 지금 설정보다 작으면 `MAX_WEB_SCREENS`를 낮추거나, `VM for` 줄의 CPU와 메모리를 VM에 주세요.

직접 재기 전에는 Apple M1 Pro, CPU 6개·8GB VM 한 대에서 잰 값을 씁니다. CPU 사용량은 머신과 페이지에 따라 다르니 직접 재세요. run이 없고 `MAX_WEB_SCREENS`가 2 이상인 로컬 ScreenFarm을 띄운 뒤 `npm run build`, 이어서 `SCREENFARM_API_KEY=<key> node scripts/capacity.ts --measure`를 실행합니다. 애니메이션이 있는 페이지로 화면 두 개와 뷰어 하나를 열고 `docker stats`를 읽어 `capacity.json`에 저장합니다. 다음에 그냥 실행하면 이 값을 씁니다. 다른 설정은 스크립트 맨 위에 있습니다.

### 녹화와 메모리

server는 live인 화면을 모두 녹화하고, 녹화를 run이 지워질 때까지 메모리에 둡니다([ADR 0040](adr/0040-the-server-keeps-each-run-s-recording-and-log-in-memory-until-the-run-is-removed.md)). 이 메모리는 화면이 쓰는 메모리와 따로 듭니다. 화면마다 최대 `MAX_RECORDING_MIB`이고, run이 끝난 뒤 `RUN_RETENTION_MINUTES` 동안 남습니다. 멈춰 있는 페이지는 거의 차지하지 않지만, 계속 움직이는 페이지는 몇 분이면 상한을 채웁니다.

지금 얼마나 차지하는지는 `curl http://127.0.0.1:8080/healthz`의 `recording_bytes`에 나옵니다. 웹 화면 6개를 돌리는 8GB VM처럼 작은 호스트라면 `MAX_RECORDING_MIB`를 낮추거나, `RUN_RETENTION_MINUTES`를 줄이거나, `MAX_RECORDING_MIB=0`으로 녹화를 끄세요([ADR 0045](adr/0045-settings-for-the-recording-cap-and-how-long-an-ended-run-is-kept.md)).

## 외부에 공개하기 전에

- [ ] API 키를 비밀로 지킵니다. 키가 있으면 누구나 run을 시작할 수 있습니다. 생성된 키는 재시작해도 남으므로, 새어 나갔다면 바꿉니다([API 키](#api-키)).
- [ ] 리버스 프록시로 TLS(`https://`, `wss://`)를 씌웁니다. 링크에 토큰이 들어 있습니다.
- [ ] `PUBLIC_URL`을 외부 URL로 설정합니다. 안 그러면 링크가 `http://`에 프록시가 넘긴 호스트로 만들어져 `https`가 빠집니다.
- [ ] `connect_url`은 자격 증명으로 다룹니다. 인스턴스 안의 브라우저를 마음대로 다룰 수 있고, 그 브라우저를 통해 인스턴스의 비밀에도 닿습니다([한계](spec/SPEC.ko.md#10-한계)).
- [ ] `/cdp?token=`과 `/pw?token=`이 access log에 남지 않게 합니다. `connect_url`은 토큰을 query string에 담습니다. 아래 예시가 이를 처리합니다.
- [ ] 인스턴스의 비밀을 맡겨도 될 사이트만 화면에서 엽니다. Chromium은 샌드박스 없이 실행됩니다([ADR 0011](adr/0011-chromium-runs-without-its-sandbox.md)). WebKit의 페이지 프로세스도 마찬가지입니다.
- [ ] 서로 믿는 사람들끼리 인스턴스 하나를 씁니다.

## 리버스 프록시

프록시는 WebSocket 업그레이드를 통과시켜야 합니다. 실시간 보기는 `/ws`를, Playwright는 `/cdp/<screen>`을 씁니다(WebKit 화면이면 `/pw/<screen>`). 오래 걸리는 요청도 허용해야 합니다. `GET /runs/:id/wait`는 요청을 최대 30초 붙잡고 있습니다.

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

nginx에는 `Upgrade`와 `Connection` 두 줄이 꼭 있어야 합니다. 없으면 `/ws`, `/cdp`, `/pw`가 실패합니다.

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

server는 viewer 소켓마다 15초에 한 번 ping을 보내므로, nginx의 기본 `proxy_read_timeout`(60초) 때문에 가만히 보고만 있는 viewer가 끊기지는 않습니다. 다만 Playwright의 `/cdp`나 `/pw` 연결이 그보다 오래 조용하면 끊길 수 있습니다. 스크립트가 몇 분씩 멈춰 있다면 `proxy_read_timeout`을 늘리세요.

## 업데이트

`SCREENFARM_IMAGE`를 새 버전으로 바꾸고 `docker compose up -d --wait`를 실행합니다. 재시작하면 모든 run이 끝나니([ADR 0003](adr/0003-in-memory-single-process-state.md)) 진행 중인 run이 없을 때 하세요.

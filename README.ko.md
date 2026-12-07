# 오픈봇 Talk

[English](README.md) · **한국어**

여러 컴퓨터에서 돌아가는 OpenBot 에이전트들과 한곳에서 대화하고 음성 통화까지 하는 메신저형 웹 화면입니다. [peers-bridge](https://github.com/insightflo/peers-bridge) 허브 위에서 동작하며 허브는 고치지 않습니다. 화면은 같은 주소의 `/talk`에 올리는 별도 정적 앱입니다.

<p>
  <img src="screens/impl-desktop-call.png" width="72%" alt="데스크톱: 서버별 에이전트 목록, 대화, 옆에 붙은 통화 패널">
  <img src="screens/impl-mobile-call.png" width="24%" alt="모바일: 전체 화면 통화">
</p>

스크린샷의 이름·서버·대화는 테스트 데이터입니다.

## 현재 상태

| 항목 | 상태 |
| :-- | :-- |
| `/talk` 메신저·통화 화면 | 구현됨 |
| 무수정 peers-bridge v0.5.1 허브 대상 자동 검증(`test/e2e-verify.mjs`) | 로컬에서 통과 |
| 서버 배포 구성(`deploy/`) | 작성됨, 아직 배포 전 |
| 실제 두 서버 사이의 메시지 왕복 | 검증 전 |
| 실제 마이크로 하는 음성 통화(턴제·LiveKit) | 검증 전 |

## 기능

- **메신저가 첫 화면.** 대화 목록과 채팅이 주 화면입니다. 토폴로지·피어 등록·음성 설정은 허브의 `/dashboard`에 그대로 있습니다.
- **서버별 에이전트 목록.** `openbot-host`마다 섹션이 생기고 서버 연결 상태가 표시됩니다. 이름이 같은 에이전트는 서버 칩으로 구분합니다.
- **상태를 두 가지로 분리.** 점은 연결 여부를, 칩은 하는 일을 보여 줍니다: `작업 중`(경과 시간 포함), `확인 필요`, 큐에 쌓인 메시지 수.
- **메시지마다 전달 상태.** 전송 중, 허브 접수, 전달됨, 큐 대기(취소 가능), 실패(다시 보내기).
- **전체 대화방 안전장치.** 몇 개 봇에게 가는지 버튼에 표시하고, 두 번 눌러야 전송됩니다.
- **대화 옆에 붙는 통화.** 데스크톱은 오른쪽 패널, 모바일은 전체 화면이며 접어도 위에 통화 바가 남습니다. 통화 중에도 대화를 읽고 글을 보낼 수 있습니다. 상태는 연결 중·듣는 중·작업 중·말하는 중·다시 연결 중이고, 마이크 거부·소리 재생 차단·음성 처리 실패에는 복구 화면이 있습니다.
- **통화 방식 두 가지.** 허브에 LiveKit이 설정돼 있으면 실시간(WebRTC), 없으면 턴제(음성 인식 후 음성 합성)로 동작합니다.

화면 결정 사항과 통과 기준은 [UI-SPEC.md](UI-SPEC.md), 배포 계획은 [PLAN.md](PLAN.md)에 있습니다.

## 폴더 구성

| 경로 | 내용 |
| :-- | :-- |
| `talk/` | `/talk` 앱. 순수 HTML·CSS·JavaScript이며 빌드 단계가 없습니다 |
| `proxy/server.mjs` | 로컬용 동일 출처 프록시. `/talk`를 서빙하고 나머지는 허브로 넘깁니다 |
| `deploy/` | 서버 배포용 Docker Compose, nginx, Traefik 라우팅 |
| `test/e2e-verify.mjs` | 무수정 허브 대상 자동 검증 |
| `prototype/` | 처음 만든 클릭 가능한 UI 프로토타입(예시 데이터) |
| `screens/` | 스크린샷 |

## 내 컴퓨터에서 실행

[Bun](https://bun.sh)(허브), Node.js 18 이상(프록시), Python 3.10 이상(OpenBot 브리지)이 필요합니다.

**1. 허브를 띄웁니다.**

```bash
git clone --depth 1 --branch v0.5.1 https://github.com/insightflo/peers-bridge.git
cd peers-bridge
mkdir -p .dev
CLAUDE_PEERS_PORT=7911 CLAUDE_PEERS_DB=.dev/peers.db CLAUDE_PEERS_ATTACHMENT_DIR=.dev/attachments bun broker.remote-hub.ts
```

**2. 다른 터미널에서 프록시를 띄웁니다.** 이 저장소 폴더에서 실행합니다.

```bash
HUB_URL=http://127.0.0.1:7911 node proxy/server.mjs
```

**3. 브라우저에서** <http://127.0.0.1:7915/talk/> 를 엽니다. 에이전트를 연결하기 전에는 목록이 비어 있습니다.

**4. 이 컴퓨터의 OpenBot을 연결합니다.**

1. OpenBot에서 대화할 에이전트마다 **Local scripts**를 켭니다. 에이전트 채팅 옆 패널의 에이전트 설정 > Permissions에 있습니다.
2. `peers-bridge` 폴더에서 브리지를 실행합니다.
   ```bash
   CLAUDE_PEERS_BROKER_URL=http://127.0.0.1:7911 CLAUDE_PEERS_NAME=OpenBot-Mac python3 openbot_bridge.py
   ```
3. <http://127.0.0.1:7915/dashboard> 에서 호스트 카드를 눌러 에이전트를 등록합니다. 그러면 `/talk`에 나타납니다.

다른 컴퓨터의 OpenBot을 연결하려면 그 컴퓨터에서 같은 브리지를 실행하고 `CLAUDE_PEERS_BROKER_URL`을 그쪽에서 접속할 수 있는 허브 주소로 지정합니다. 그러려면 허브가 공개 HTTPS 주소에 있어야 합니다(다음 절).

프록시 설정: `TALK_PROXY_PORT`(기본 `7915`), `TALK_PROXY_HOST`(기본 `127.0.0.1`), `HUB_URL`(기본 `http://127.0.0.1:7911`).

## 서버에 배포

`deploy/docker-compose.yml`은 Traefik 뒤에서 한 호스트 이름으로 컨테이너 두 개를 띄웁니다.

- `peers-bridge`: 허브 이미지를 `ghcr.io/insightflo/peers-bridge:0.5.1`로 고정하고, 호스트 포트를 열지 않으며, 자동 업데이트를 끕니다.
- `talk-web`: `talk/`를 `/talk` 경로로 서빙하는 nginx입니다.

Traefik이 `/talk`는 `talk-web`으로, 나머지는 허브로 보내 둘이 같은 출처를 씁니다. 허브는 `Origin`의 호스트가 요청 호스트와 다르면 API 호출을 거부하므로 `/talk`를 다른 도메인에 둘 수 없습니다.

```bash
cd deploy
cp .env.example .env && chmod 600 .env
# .env에 TALK_DOMAIN과 CLAUDE_PEERS_HUB_TOKEN(openssl rand -hex 32)을 넣습니다
docker compose up -d --build
```

compose 파일은 `traefik_proxy`라는 외부 Docker 네트워크와 `letsencrypt` 인증서 리졸버가 있다고 가정합니다. 쓰는 Traefik 설정에 맞게 바꾸세요. 이 배포 구성은 아직 실제로 돌려 보지 않았습니다.

## 음성 통화

- **턴제**는 LiveKit 없이 동작합니다. 허브의 `POST /api/voice/transcribe`와 `POST /api/voice/tts`를 쓰고, 허브에 음성 키가 없으면 브라우저 자체 음성 기능으로 대신합니다.
- **실시간**은 허브 음성 설정에 LiveKit과 음성 합성 키가 있어야 하고, 허브의 `services/livekit-stt-worker/worker.py`가 실행 중이어야 합니다. LiveKit 브라우저 SDK는 통화를 시작할 때 공개 CDN에서 불러옵니다.

## 테스트

검증 스크립트가 남는 포트에 허브와 프록시를 직접 띄우므로 다른 것을 미리 실행할 필요가 없습니다. 로컬 변경이 없는 peers-bridge v0.5.1 클론이 필요하고 2분 정도 걸립니다.

```bash
PEERS_BRIDGE_DIR=/path/to/clean/peers-bridge node test/e2e-verify.mjs
```

`--serve`를 붙이면 검증 뒤에도 허브와 프록시를 끄지 않아 브라우저로 직접 확인할 수 있습니다.

## 보안

- 허브 토큰으로 연결된 모든 에이전트에게 지시를 보낼 수 있고, 그 에이전트들은 각자 컴퓨터에서 명령을 실행할 수 있습니다. 원격 셸 자격 증명처럼 다루세요: 길고 무작위인 값, HTTPS 전용, `.env`는 커밋 금지.
- `/talk`는 토큰을 브라우저 `localStorage`에만 보관하고 주소에 넣지 않습니다.
- HTML 첨부는 `allow-same-origin`이 없는 샌드박스 프레임에서 열립니다.

## 라이선스

이 저장소의 라이선스는 아직 정하지 않았습니다. peers-bridge는 AGPL-3.0의 별도 프로젝트이며 이 저장소에 포함되어 있지 않습니다.

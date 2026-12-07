# 오픈봇 Talk — 기획서 (v1, 2026-12-07)

기획: Claude (Fable 5.2) · 구현: Gemini (Neon) · 리뷰: Codex (Sol 6.1)

## 1. 결론

**새로 만들지 않는다. `insightflo/peers-bridge` v0.5.1을 수정 없이 그대로 배포한다.**

- 첨부 이미지 1(대화방)은 peers-bridge 웹 대시보드의 "커맨드 메신저" 화면 그대로다.
- 첨부 이미지 2(통화)는 peers-bridge Android 앱의 통화 화면(`apps/mobile/lib/screens/voice_call_screen.dart`) 그대로다.
- 두 기능 모두 이미 구현·릴리스되어 있다. 남은 일은 **배포·연결·키 설정·검증**이다.
- 이 저장소는 이틀 사이 v0.3.22 → v0.5.1로 올라갈 만큼 빠르게 바뀐다. 포크해서 UI를 다시 그리면 바로 뒤처진다. 그래서 "무수정 + 버전 고정"이 원칙이다.

> **2026-12-07 변경 (UI 개선 요청 반영):** 허브는 그대로 무수정·버전 고정으로 배포한다. 화면은 같은 주소의 `/talk`에 메신저 중심으로 새로 만든다. 화면 설계·구현 순서·통과 기준은 [UI-SPEC.md](UI-SPEC.md), 프로토타입은 `prototype/`에 있다. 아래 P2는 `/talk` 화면 기준으로, P3은 UI-SPEC의 2·3단계로 읽는다. Traefik에는 `PathPrefix(/talk)` → 정적 컨테이너 라우팅이 추가된다.

## 2. 현재 상태 (2026-12-07 확인)

| 항목 | 상태 |
| :--- | :--- |
| Mac 로컬 체크아웃 | `/Users/user01/Music/peers-bridge`, v0.4.8 (최신보다 5커밋 뒤) |
| Mac 로컬 허브 | `127.0.0.1:7900`에서 실행 중(개발용). 피어 2개: `OpenBot-Mac`(호스트, **오프라인**), `Me`(사람) |
| Mac OpenBot 브리지 | `openbot_bridge.py` 미실행 → 그래서 `OpenBot-Mac`이 오프라인 |
| Mac OpenBot automation 폴더 | `~/Library/Application Support/OpenBot/automation` 폴더 자체가 없음. 브리지는 여기의 `url`/`token`으로 OpenBot을 호출한다. README는 에이전트별 **Local scripts**를 켜라고 안내한다(켜면 폴더가 생기는지는 미확인) |
| Hostinger VPS (`hostinger-vps`, 72.61.116.250) | 4코어 / RAM 16GB(가용 약 7GB) / 디스크 44GB 여유. Traefik + Docker Compose 운영 중 |
| VPS의 OpenBot | `openbot-docker` 컨테이너(13일째 가동), 데이터 `/var/lib/openbot/.config/OpenBot/`. automation 폴더 없음 |
| VPS의 Hermes | `hermes-agent-x9su` 컨테이너 가동 중 (선택 연결 대상) |
| 도메인 | `phone.soverin.cloud` → VPS. `talk.soverin.cloud`는 **DNS 레코드 없음** |

## 3. 목표 구조

```
[폰 PWA / Android 앱]   [Mac 브라우저]
          \                 /
     https://talk.soverin.cloud   ← 허브 1대만 외부 공개 (Traefik + TLS)
        /docker/peers-bridge (VPS, Docker, /data 볼륨)
          /            |             \
 openbot_bridge.py  openbot_bridge.py  (선택) Hermes 플러그인
   Mac OpenBot       VPS openbot-docker     VPS Hermes
          (모두 허브로 나가는 HTTPS/SSE만 사용, 인바운드 포트 없음)

 통화: 브라우저/앱 ⇄ LiveKit Cloud ⇄ worker.py(VPS) ⇄ 허브 /api/voice/tts
```

## 4. 작업 목록 (Gemini 구현용)

각 작업은 "완료 기준"을 통과해야 다음으로 넘어간다. 비밀값은 채팅·문서·git에 쓰지 않는다.

### P0 — 허브 운영 배포 (키 불필요)

| ID | 작업 | 완료 기준 |
| :--- | :--- | :--- |
| P0-1 | DNS `talk.soverin.cloud` A 레코드 → `72.61.116.250` | `dig +short talk.soverin.cloud`가 해당 IP 반환 |
| P0-2 | VPS `/docker/peers-bridge/`에 compose 작성. 이미지 `ghcr.io/insightflo/peers-bridge:0.5.1`(`latest` 금지), `/data` 볼륨, **포트 호스트 미공개**, Traefik 라벨은 `/docker/ai-phone-agent/docker-compose.yml`과 같은 패턴(websecure, letsencrypt, 서비스 포트 7899) | `docker ps`에 healthy |
| P0-3 | `CLAUDE_PEERS_HUB_TOKEN`을 `openssl rand -hex 32`로 생성, `/docker/peers-bridge/.env`(chmod 600)에만 저장. `CLAUDE_PEERS_ALLOW_SELF_UPDATE=0` 유지 | 토큰 없이 `/api/peers` 호출 시 401, 토큰 있으면 200 |
| P0-4 | 브라우저에서 `https://talk.soverin.cloud/dashboard` 접속, 토큰 저장, 사람 피어(`role: human`) 등록 | 대화방 창이 열리고 `/api/stream` SSE가 2분 이상 끊기지 않음 |

### P1 — 서버별 OpenBot 연결

| ID | 작업 | 완료 기준 |
| :--- | :--- | :--- |
| P1-1 | Mac: OpenBot에서 연결할 에이전트의 **Local scripts** 켜기(사용자 조작 필요) | automation 폴더에 `url`, `token` 생성 |
| P1-2 | Mac: 체크아웃을 v0.5.1로 올리고 `~/.config/peers-bridge/hub.env`(chmod 600) 작성, README의 launchd LaunchAgent로 `openbot_bridge.py` 상시 실행. 이름 `OpenBot-Mac` | 재부팅 없이 `launchctl kickstart` 후 대시보드에서 호스트 온라인 |
| P1-3 | VPS: `openbot-docker` 컨테이너 안에서 같은 브리지를 systemd 유닛으로 실행. 이름 `OpenBot-VPS`. `OPENBOT_AUTOMATION_DIR=/var/lib/openbot/.config/OpenBot/automation` 명시. 컨테이너에 node가 없으므로 `OPENBOT_TRANSPORT=api` 우선 | 호스트 온라인 + 컨테이너 재시작 후 자동 복귀 |
| P1-4 | 대시보드에서 호스트 카드 → `+ 등록`으로 에이전트 등록. 1차 대상: Mac의 안나(Main)·Claude·Gemini·Codex, VPS의 대표 에이전트 | 각 에이전트 1:1 방에서 질문 → 답장 왕복 |
| P1-5 | (선택) VPS Hermes에 플러그인 설치 | Hermes가 피어 목록에 온라인 |
| P1-6 | Mac 개발용 허브(`:7900`) 정리: 중지하거나 "개발용"으로만 남김. 운영 데이터는 옮길 것 없음(피어 2개뿐) | 운영 허브와 혼동되는 MCP 설정 없음 |

### P2 — 메신저 화면 검증 (이미지 1 기준)

| ID | 확인 항목 | 완료 기준 |
| :--- | :--- | :--- |
| P2-1 | 전체 대화방 / 전체 대화기록 / 초대 그룹방 / 1:1 봇방 | 4종 모두 목록에 보이고 방 간 메시지가 섞이지 않음 |
| P2-2 | 서버가 다른 봇 2개(Mac 1 + VPS 1)를 한 그룹방에 초대해 `@멘션` 지시 | 두 봇 모두 같은 방에 답장 |
| P2-3 | 파일 첨부 왕복: 사람 → 봇, 봇 → 사람(HTML 파일 "바로 보기" 포함) | 이미지 1 하단처럼 첨부 칩 + 미리보기 동작 |
| P2-4 | 폰: PWA 설치 + 알림, Android는 APK 설치 | 봇 답장이 푸시로 도착 |

### P3 — 통화 (이미지 2 기준)

| ID | 작업 | 완료 기준 |
| :--- | :--- | :--- |
| P3-1 | 1단계(키 없음): 1:1 봇방 `📞 통화` → 턴제 통화(기기 STT/TTS) | 말하기 → 대화 기록 저장 → 봇 답을 음성으로 재생 |
| P3-2 | 2단계: 대시보드 **음성 설정**에 LiveKit URL/Key/Secret, ElevenLabs 키 입력(사용자가 UI에 직접 입력) → `연결 테스트` 통과 | 테스트 3종(STT·TTS·LiveKit) 성공 표시 |
| P3-3 | VPS에 `services/livekit-stt-worker/worker.py`를 venv + systemd(`peers-stt-worker.service`)로 실행. 브로커 주소는 내부망 | 워커 하트비트가 음성 설정 화면에 "온라인" |
| P3-4 | Android 앱에서 통화: 상단 `LiveKit WebRTC` 배지, 통화 시간, 봇별 목소리, 자막, 음소거·스피커폰·말 끊기·통화 종료 | 이미지 2와 같은 화면에서 말 끊기(barge-in)까지 동작 |
| P3-5 | 봇별 목소리 지정(피어 편집 → Voice) | 봇 2개가 서로 다른 목소리로 답함 |

### P4 — 운영

- 업그레이드: 이미지 태그를 수동으로 올린다. 올리기 전 릴리스 노트 확인 + `/data` 백업.
- 백업: `/data`(SQLite + 첨부) 일 1회.
- 브리지 자동 업데이트(`PEERS_AUTO_UPDATE`, `OPENBOT_AUTO_UPDATE`)는 **끈 상태 유지**.

## 5. 사용자가 정하거나 해 줘야 하는 것

| 항목 | 추천 | 비고 |
| :--- | :--- | :--- |
| 허브 주소 | `talk.soverin.cloud` (기존 VPS) | 다른 이름을 원하면 P0-1만 바뀜 |
| 연결할 서버 | Mac + Hostinger VPS | 다른 PC가 있으면 P1-2와 같은 절차로 추가 |
| 등록할 에이전트 | 안나(Main)·Claude·Gemini·Codex + VPS 대표 1개 | 나머지는 대시보드에서 1클릭으로 추가 가능 |
| Local scripts 켜기 | 등록할 에이전트마다 OpenBot 설정에서 직접 | 에이전트가 대신 켤 수 없음 |
| 통화 2단계 계정 | LiveKit Cloud + ElevenLabs | 가입·키 발급·요금은 사용자 계정. 요금은 각 사이트에서 확인 필요(이 문서에서 금액을 확인하지 않았음) |

P0 ~ P2와 P3-1은 위 추천값으로 바로 진행할 수 있다. P3-2 이후만 키가 필요하다.

## 6. 위험 (Codex 리뷰 체크리스트)

1. **허브 토큰 = 모든 서버 에이전트에 대한 명령권.** 연결된 에이전트는 각 머신에서 파일·명령 권한을 가진다. 토큰이 새면 원격 명령 실행과 같다. → 확인: 호스트 포트 미공개, HTTPS만, 토큰이 git/로그/채팅/프로세스 목록에 없음, `.env` 600. 추가 방어로 Cloudflare Access(`CLAUDE_PEERS_CF_ACCESS_*`) 검토.
2. **공급망.** 허브가 브리지 코드를 배포하는 자동 업데이트 경로가 있다. → 확인: 자동 업데이트·셀프 업데이트 꺼짐, 이미지 태그 고정(가능하면 digest).
3. **봇끼리 대화 루프.** `bot_relay=1` 그룹방은 봇들이 서로 답하며 토큰을 계속 쓸 수 있다. → 1차 배포에서는 켜지 않는다.
4. **첨부 HTML 미리보기.** 샌드박스 iframe(`allow-same-origin` 없음)인지 실제 응답 헤더로 확인.
5. **Traefik과 SSE.** 버퍼링·유휴 타임아웃으로 스트림이 끊기지 않는지(P0-4).
6. **VPS 컨테이너 브리지.** automation 폴더가 없을 때 동작, 컨테이너 재생성 시 유닛 유지 여부.
7. **AGPL-3.0.** 무수정 셀프호스트는 문제없다. 코드를 고쳐서 다른 사람에게 서비스하면 소스 공개 의무가 생긴다.
8. **음성 키 저장 위치.** 허브 SQLite(`hub_settings`)에 저장된다 → `/data` 백업 파일도 비밀로 취급.

## 7. 확인하지 않은 것

- v0.5.1 허브를 직접 띄워 보지 않았다(로컬 실행본은 v0.4.8).
- 통화를 실제로 걸어 보지 않았다. 웹 통화 화면이 이미지 2(Android 앱)와 얼마나 같은지 눈으로 비교하지 않았다.
- LiveKit Cloud·ElevenLabs 요금.
- Mac과 VPS 모두 OpenBot automation 폴더가 아직 없다. Local scripts를 켠 뒤 브리지가 실제로 붙는지가 **이 계획에서 가장 먼저 검증할 지점**이다(P1-1). 안 붙으면 `OPENBOT_TRANSPORT=cli` 폴백을 시도하고, 그것도 안 되면 P1 전체를 다시 설계한다.

# magpie-t3code-quota

Magpie 한도를 T3에 두 갈래로 넘깁니다. CLIProxy 허브는 Codex, Claude, Grok 색 막대만 냅니다. Kiro·Devin은 그 카드에 넣지 않습니다. T3가 Claude 로그인 옆에 붙여서 이니셜이 섞이기 때문입니다. HTTP `/quotas`가 그 계정을 이메일과 잔량까지 적은 목록으로 냅니다. 기본으로 Codex·Claude·Grok은 목록에서 빼 둡니다.

```text
magpie  POST /v1/magpie/quotas/refresh?provider=claude
        허브 auth-files에서만, 30초에 한 번. Limits 새로고침이 Claude를 다시 읽는다.
        GET  /v1/magpie/quotas?kept=1     그 다음의 캐시. HTTP 목록은 이 캐시만 본다.
   │
   ▼
127.0.0.1:4327  GET /quotas               { "version": 1, "accounts": [...] }
   │
   ▼
T3  Settings → Providers → Usage providers → HTTP 할당량 소스 추가
```

## 설치

Magpie가 떠 있는 컴퓨터에서 한 줄입니다. Magpie가 켜질 때 같이 듣고, 꺼지면 같이 내려갑니다. 모델 목록에는 나오지 않고, 옵션도 없습니다.

```sh
magpie plugin add github:h053698/magpie-t3code-quota
```

이미 이 폴더로 넣어 두었다면 그 경로 설치가 이 저장소를 그대로 봅니다. 둘 다 켜면 포트가 겹칩니다.

```sh
magpie plugin add /home/dev/projects/magpie-t3code-quota
```

플러그인 없이 이 폴더만 쓰려면 `bun test` 다음 `bun run start`입니다. 의존성은 없습니다. 게이트웨이는 `MAGPIE_URL`이 없으면 `127.0.0.1:3456`, 그다음 `3425`를 확인합니다.

## T3에 넣기

Settings → Providers → Usage providers에 소스를 둘 넣습니다. 관리 키는 플러그인이 처음 뜰 때 로그에 나옵니다. `hub http://127.0.0.1:4327  key` 뒤를 허브에만 넣습니다. HTTP 목록의 Bearer는 비웁니다.

| | 허브 | HTTP 목록 |
|---|---|---|
| 종류 | CLIProxy 허브 추가 | HTTP 할당량 소스 추가 |
| URL | `http://127.0.0.1:4327` | `http://127.0.0.1:4327/quotas` |
| 키 | 로그의 관리 키 | 비움 |
| 레이블 | `magpie` | `기타` |

이렇게 보이면 됩니다.

![사용량 제공자에 magpie 허브와 기타 HTTP 소스가 등록된 화면](docs/usage-providers.png)

Usage → Limits를 열면 허브는 Codex, Claude, Grok 색 막대입니다. 계정은 이메일 이니셜로 나란히 놓입니다.

![Codex, Claude, Grok Build 사용량 막대](docs/limits-bars.png)

Kiro와 Devin은 그 막대에 들어가지 않습니다. 막대 아래 텍스트 목록으로 나옵니다. 남은 창이 먼저이고, 다 쓴 창은 그 아래입니다.

![Grok 막대 아래 Kiro와 Devin 목록](docs/limits-other.png)

Limits를 새로고침하면 허브가 Claude를 한 번 다시 읽습니다. Magpie는 같은 카드를 30초에 한 번만 다시 묻습니다. 기타 목록은 그 캐시를 그대로 보여 줍니다. 이 목록에는 초기화 버튼이 없습니다.

Codex 막대에는 적립된 초기화권이 개수와 만료 시각으로 나옵니다. Magpie의 `resets.each`를 허브가 `GET /wham/rate-limit-reset-credits`로 그대로 줍니다. 버튼을 눌러 그 권을 쓰지는 않습니다. 이 릴레이는 조회만 합니다.

![Codex 막대의 초기화권. 1개가 적립되어 있고 만료 시각이 보인다](docs/limits-reset.png)

Claude 초기화권은 여기 나오지 않습니다. 지금 Magpie 카드에는 그 칸이 없고, 이 Magpie는 Anthropic에 `cedar_ember`로 묻지 않습니다. T3 0.1.17의 허브 읽기도 `GET /api/oauth/usage`만 하고, 응답의 초기화권 필드를 보지 않습니다. T3가 Claude 권을 세는 곳은 허브가 아니라 이 컴퓨터의 Claude Code 로그인입니다.

`/v1/t3/quotas`도 `/quotas`와 같은 목록입니다. 일부만 보려면 `?provider=kiro,devin`. 기본은 Codex·Claude·Grok을 뺀 목록이고, `?exclude=`로 전부 넣을 수 있습니다.

확인:

```sh
curl -s http://127.0.0.1:4327/quotas
t3 usage limits
```

지금 설치된 T3 0.1.17은 `GET /v0/management/auth-files`와 `POST /v0/management/api-call`만 칩니다. 이후 T3는 계정 목록을 `GET /v8/management/credentials`로 먼저 묻고, 404가 아니면 사용량도 `/v8/management/requests/api-call`로 묻습니다. 둘 다 같은 계정을 줍니다. 모델 목록은 일부러 404입니다. T3는 그때 그 계정을 드라이버의 모든 모델에 씁니다.

## 매핑

- 퍼센트는 `used`, 없으면 `100 - remaining`, 없으면 `amount / limit`. 0–100으로 자릅니다.
- `kind`는 `span`이 있으면 그걸로, 없으면 이름입니다. 5시간·session → `session`, 7일·week → `weekly`, 30일·month → `monthly`, 나머지(Kiro credits, 1 day) → `other`.
- `display`가 있으면 라벨에 붙입니다. `Credits · 312 / 312`.
- 지난 `resetsAt`, `unlimited`, `text`만 있는 창, 숫자가 없는 계정은 빼서 소스 전체가 깨지지 않게 합니다.
- Codex 초기화권은 `resets.each`의 id와 아직 지나지 않은 만료 시각만 허브에 넘깁니다. 차감 요청은 받지 않습니다. Claude 카드에 그 목록이 없으면 허브도 비웁니다.
- 라벨은 `이름 · 플랜 · 이메일`입니다. Codex 슬러그는 T3와 같은 이름입니다. `self_serve_business_prolite`는 Business Premium, `plus`는 Plus. 플랜 이름이 계정 이름으로 시작하면 반복하지 않습니다. `Kiro` + `Kiro Pro`는 `Kiro Pro`. 그래도 겹치면 `#2`.

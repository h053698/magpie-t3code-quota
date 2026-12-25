# magpie-t3code-quota

Magpie의 한도를 T3 Code의 Usage → Limits에 보여 주는 로컬 중계기입니다.

- **허브**: Codex, Claude, Grok은 T3가 색 막대로 그립니다.
- **HTTP 목록**: Kiro, Devin 등 나머지는 이메일과 잔량까지 적은 텍스트 목록으로 나옵니다. 기본으로 Codex·Claude·Grok은 이 목록에서 뺍니다.

```text
Magpie  GET /v1/magpie/quotas?kept=1        읽어 둔 카드만 가져옵니다
   │
이 중계기 127.0.0.1:4327
   ├─ 허브  GET /v0/management/auth-files (+ /v8 …/credentials)
   └─ 목록  GET /quotas                     { "version": 1, "accounts": [...] }
   │
T3      Settings → Providers → Usage providers
```

## 설치

Magpie가 떠 있는 컴퓨터에서 한 줄입니다. Magpie가 켜질 때 같이 듣고, 꺼지면 같이 내려갑니다. 모델 목록에는 나오지 않고, 옵션도 없습니다.

```sh
magpie plugin add github:h053698/magpie-t3code-quota
```

이 폴더로 이미 넣어 두었다면 그 경로 설치가 이 저장소를 그대로 봅니다. 둘 다 켜면 포트가 겹치므로 하나만 켭니다.

```sh
magpie plugin add /home/dev/projects/magpie-t3code-quota
```

플러그인 없이 폴더만 쓰려면 `bun run start`입니다. 의존성은 없습니다. 게이트웨이는 `MAGPIE_URL`이 없으면 `127.0.0.1:3456`, 그다음 `3425`를 확인합니다.

## T3에 넣기

Settings → Providers → Usage providers에 소스를 둘 넣습니다. 관리 키는 플러그인이 처음 뜰 때 로그에 나옵니다. `hub http://127.0.0.1:4327  key` 뒤의 값을 허브에만 넣습니다. HTTP 목록의 Bearer는 비웁니다.

| | 허브 | HTTP 목록 |
|---|---|---|
| 종류 | CLIProxy 허브 추가 | HTTP 할당량 소스 추가 |
| URL | `http://127.0.0.1:4327` | `http://127.0.0.1:4327/quotas` |
| 키 | 로그의 관리 키 | 비움 |
| 레이블 | `magpie` | `기타` |

![사용량 제공자에 magpie 허브와 기타 HTTP 소스가 등록된 화면](docs/usage-providers.png)

## 보이는 화면

Usage → Limits를 열면 허브 계정은 색 막대입니다. 계정은 이메일 이니셜로 나란히 놓입니다.

![Codex, Claude, Grok Build 사용량 막대](docs/limits-bars.png)

Kiro와 Devin은 그 막대에 넣지 않습니다. T3가 Claude 로그인 옆에 붙이면 이니셜이 섞이기 때문입니다. 대신 막대 아래 목록에 메일과 창별 잔량이 나옵니다. 남은 창이 먼저이고, 다 쓴 창은 그 아래입니다.

![Grok 막대 아래 Kiro와 Devin 목록](docs/limits-other.png)

## 초기화권

Codex 막대에는 적립된 초기화권이 개수와 만료로 나옵니다. 허브가 Magpie의 `resets.each`를 `GET /wham/rate-limit-reset-credits`로 그대로 줍니다.

![Codex 막대의 초기화권. 1개가 적립되어 있고 만료 시각이 보인다](docs/limits-reset.png)

이 중계기는 조회만 합니다. 버튼을 눌러 권을 쓰지는 않으며, HTTP 목록에도 초기화 버튼이 없습니다.

Claude 초기화권은 조회하지 않습니다. Magpie가 그 호출을 계정 정지 위험 때문에 빼 두었고, 이 릴레이도 Anthropic에 다시 묻지 않습니다.

## 동작

- Limits를 새로고침하면 허브가 Claude를 한 번 다시 읽습니다. Magpie는 같은 카드를 30초에 한 번만 다시 묻습니다.
- HTTP 목록은 Magpie가 읽어 둔 캐시(`kept=1`)만 봅니다. 목록을 여는 것만으로 Magpie를 다시 묻지 않습니다.
- `/v1/t3/quotas`도 `/quotas`와 같은 목록입니다. 일부만 보려면 `?provider=kiro,devin`, 전부 넣으려면 `?exclude=`를 씁니다.

확인:

```sh
curl -s http://127.0.0.1:4327/quotas
t3 usage limits
```

지금 설치된 T3 0.1.17은 `GET /v0/management/auth-files`와 `POST /v0/management/api-call`만 칩니다. 이후 T3는 계정 목록을 `GET /v8/management/credentials`로 먼저 묻고, 404가 아니면 사용량도 `/v8/management/requests/api-call`로 묻습니다. 둘 다 같은 계정을 줍니다. 모델 목록은 일부러 404입니다. T3는 그때 그 계정을 드라이버의 모든 모델에 씁니다.

## 라벨과 매핑

라벨은 `이름 · 플랜 · 이메일`입니다. 플랜 이름이 계정 이름으로 시작하면 반복하지 않습니다.

| Magpie가 주는 값 | 라벨 예시 |
|---|---|
| Codex `plus`, `self_serve_business_prolite` | `ChatGPT · Plus`, `ChatGPT · Business Premium` |
| Claude `pro`, `max_5x`, `max_20x` | `Claude Code · Pro`, `Claude Code · Max`, `Claude Code · Ultra` |
| Kiro `Kiro Pro`, Devin `Devin Free` | `Kiro Pro`, `Devin Free` 그대로 |
| Antigravity `Antigravity Starter Quota` | `Antigravity (agy TUI) · Starter Quota` |

- Codex와 Claude 슬러그는 T3 자신의 플랜 이름(`codexPlanLabel`, `claudeSubscriptionLabel`)을 따릅니다. 나머지 제공자는 Magpie가 이미 표시 이름을 보내므로 그대로 씁니다.
- 라벨이 겹치면 뒤에 `#2`, `#3`을 붙입니다.
- 퍼센트는 `used`, 없으면 `100 - remaining`, 없으면 `amount / limit`입니다. 0–100으로 자릅니다.
- `kind`는 `span`이 있으면 그걸로, 없으면 이름입니다. 5시간·session → `session`, 7일·week → `weekly`, 30일·month → `monthly`, 나머지(Kiro credits, 1 day) → `other`.
- `display`가 있으면 라벨에 붙입니다. `Credits · 312 / 312`.
- 지난 `resetsAt`, `unlimited`, `text`만 있는 창, 숫자가 없는 계정은 빼서 소스 전체가 깨지지 않게 합니다.
- Codex 초기화권은 `resets.each`의 id와 아직 지나지 않은 만료 시각만 허브에 넘깁니다. 차감 요청은 받지 않습니다.

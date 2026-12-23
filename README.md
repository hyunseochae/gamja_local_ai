# PotatoDesk

화면 구석 땅속에 절반쯤 박혀 있는 감자를 쏙 뽑으면 채팅창이 열리고, **내 PC 안에서만 도는 AI**가 파일을 대신 살펴보고 정리해 주는 데스크톱 앱입니다. 감자는 계절마다 옷을 갈아입습니다.

![봄·여름·가을·겨울 감자](docs/potatoes.png)

Electron + React 로 만든 투명 오버레이 위에서, 로컬 LLM([Ollama](https://ollama.com))이 [MCP](https://modelcontextprotocol.io) 파일 도구를 써서 일합니다. 대화와 파일은 PC 밖으로 나가지 않습니다.

## 할 수 있는 일

<img src="docs/screenshot.png" width="300" align="right" alt="다운로드 폴더를 종류별로 정리한 채팅 화면">

- **말로 시키기** — "다운로드 폴더 종류별로 정리해줘", "오늘 받은 파일 뭐 있어?", "AI_Workspace 에 오늘 할 일 메모 만들어줘"
- **실행 전에 허락받기** — 파일을 쓰고·옮기고·지우거나 명령을 실행하기 전에는 채팅창의 승인 카드에서 내용을 보여 주고, [승인]을 눌러야 실행됩니다.
- **정해 둔 폴더 안에서만** — `config.yaml` 에 적은 폴더 밖의 경로는 보안 가드가 무조건 막습니다. 심볼릭 링크로 돌아가는 길도 막습니다.
- **되돌릴 수 있게** — 삭제는 휴지통으로 보내고, 정리할 때 이름이 겹치는 파일은 덮어쓰지 않습니다.
- **기록 남기기** — 모든 도구 실행은 `logs/audit.log` 에 한 줄씩 남습니다.
- **방해하지 않기** — 감자와 채팅창이 아닌 투명한 부분의 클릭은 뒤쪽 창으로 그대로 통과합니다.

<br clear="right">

## 실행하기

준비물: [Node.js](https://nodejs.org) 22 이상, [Ollama](https://ollama.com)

```bash
ollama pull qwen2.5:7b    # 도구 호출(Tool Calling)을 지원하는 모델
npm install
npm run dev               # 개발 모드
```

빌드본으로 실행하려면 `npm run build` 뒤에 `npm start`.

모델은 그래픽 메모리(VRAM)에 전부 올라가는 크기를 고르세요. 8GB 에서는 `qwen2.5:7b`(초당 약 45토큰)가 알맞고, `qwen2.5:14b` 는 12GB 이상을 권합니다. 8GB 에서 14b 를 돌리면 절반이 CPU 로 밀려 초당 6토큰 정도로 느려집니다.

> Windows 11 에서 만들고 확인했습니다. macOS·Linux 에서는 아직 돌려 보지 않았습니다.

## 쓰는 법

| 동작 | 결과 |
| --- | --- |
| 감자 클릭 | 감자가 뽑히며 채팅창이 열립니다. 다시 누르거나 `Esc` 로 닫습니다. |
| 감자를 누른 채 끌기 | 감자를 다른 자리로 옮깁니다. 화면 위쪽에 두면 채팅창이 감자 아래로 열립니다. |
| 감자 우클릭 | 계절 옷 고르기, 감자 크기 조절, 원래 자리로, 종료 |
| 트레이 아이콘 | 감자 부르기, 설정 파일·감사 로그 폴더 열기 |

## 설정

프로젝트 루트의 [`config.yaml`](config.yaml) 을 고친 뒤 앱을 다시 시작합니다.

| 항목 | 뜻 |
| --- | --- |
| `llm.model` | 사용할 Ollama 모델. `llm.baseUrl` 은 이 PC(localhost) 주소만 받습니다. |
| `security.allowedDirectories` | 감자가 다룰 수 있는 폴더. 기본은 `~/Downloads`, `~/Desktop/AI_Workspace` |
| `security.requireApprovalFor` | 실행 전에 승인을 받는 도구. 여기에 없어도 파괴적인 도구와 셸 명령은 늘 승인을 거칩니다. |
| `security.blockedCommands` | 셸에서 무조건 막는 명령 (`rm -rf`, `format` 등) |
| `ui.seasonOverride` | `auto` 면 달에 따라 계절이 바뀝니다. 봄 3–5월, 여름 6–8월, 가을 9–11월, 겨울 12–2월 |
| `ui.potatoScale` · `ui.potatoPosition` | 감자 크기와 자리. 메뉴와 끌기로 바꾸면 여기에 저장됩니다. |

## 구조

```
src/main        Electron Main — 에이전트 루프, 보안 가드, 도구, MCP 연결, 창 배치
src/preload     Renderer 에 여는 유일한 통로 (contextBridge)
src/renderer    React UI — 감자, 채팅창, 승인 카드
src/shared      Main·Renderer 가 함께 쓰는 타입과 배치 계산
tests           가드·에이전트·설정·배치 단위 테스트
```

도구는 `guard.authorize()` 가 발급한 1회용 티켓으로만 실행됩니다. 가드가 검증하고 사용자가 승인한 인자 그대로만 실행되므로, 승인한 내용과 실행되는 내용이 달라질 수 없습니다.

```bash
npm test             # 단위 테스트
npm run typecheck    # 타입 검사
```

기획은 [PRD.md](PRD.md), 아키텍처와 구현 메모는 [SPEC.md](SPEC.md), 개발 규칙은 [CLAUDE.md](CLAUDE.md) 에 있습니다.

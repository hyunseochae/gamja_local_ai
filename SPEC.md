# SPEC: PotatoDesk 기술 명세서

## 1. 시스템 아키텍처

단일 TypeScript 코드베이스로 프론트엔드(감자 위젯 + 채팅 UI)와 백엔드(Ollama + MCP + 보안 가드)를 모두 통합 관리한다.

```text
+-------------------------------------------------------------------+
|                   Electron Renderer Process                       |
|             (React + TypeScript + Tailwind + Framer Motion)       |
|  +-------------------------+    +------------------------------+  |
|  |   Potato Mascot Widget  |    |   Floating Chat & HITL UI    |  |
|  | (4계절 PNG, 땅속/수확)  |<-->| (스트리밍, 도구 승인 카드)   |  |
|  +-------------------------+    +------------------------------+  |
+----------------------------------+--------------------------------+
                                   | Electron IPC (contextBridge)
                                   v
+-------------------------------------------------------------------+
|                     Electron Main Process                         |
|                           (Node.js)                               |
|  +------------------+   +------------------+   +---------------+  |
|  |  Window Manager  |   |   Agent Engine   |-->|  HITL Guard   |  |
|  | (투명/클릭통과)  |   | (Tool Call Loop) |   | (경로/승인)   |  |
|  +------------------+   +--------+---------+   +-------+-------+  |
|                                  |                     |          |
|           +----------------------+---------------------+          |
|           v                                            v          |
|  +------------------+                       +------------------+  |
|  |  Ollama Client   |                       |    MCP Client    |  |
|  |   (ollama-js)    |                       | (@mcp/sdk stdio) |  |
|  +--------+---------+                       +--------+---------+  |
+-----------|------------------------------------------|------------+
            v                                          v
+-----------------------+              +----------------------------+
|    Ollama Runtime     |              |        MCP Servers         |
| (localhost:11434)     |              | - @modelcontextprotocol/   |
| Model: qwen2.5:14b    |              |   server-filesystem        |
+-----------------------+              | - Built-in Safe Shell Tool |
                                       +----------------------------+
```

---

## 2. 기술 스택
* **Desktop Runtime:** Electron + Vite (`electron-vite` 권장)
* **Frontend UI:** React 19, TypeScript, Tailwind CSS, Framer Motion (감자 스프링 애니메이션), Lucide Icons
* **LLM Client:** `ollama` (공식 JS/TS SDK)
* **Tool Protocol:** `@modelcontextprotocol/sdk` (공식 TS SDK)
* **Config & Validation:** `zod`, `js-yaml`
* **Testing:** `vitest`

---

## 3. 디렉토리 구조

```text
potatodesk/
├── package.json
├── electron.vite.config.ts
├── config.yaml                     # 모델, 허용 경로, 계절 설정, MCP 서버 설정
├── PRD.md
├── SPEC.md
├── CLAUDE.md
├── assets/
│   └── potato/                     # 배경 제거된 투명 PNG (4계절)
│       ├── spring.png              # 3~5월 (벚꽃 화관)
│       ├── summer.png              # 6~8월 (하와이안 셔츠)
│       ├── autumn.png              # 9~11월 (코듀로이)
│       └── winter.png              # 12~2월 (빨간 패딩)
├── src/
│   ├── main/                       # Electron Main Process (Node.js)
│   │   ├── index.ts                # 앱 진입점, 투명 오버레이 창 생성
│   │   ├── ipc.ts                  # Renderer <-> Main IPC 핸들러
│   │   ├── config.ts               # Zod 기반 config.yaml 로더
│   │   ├── agent.ts                # Ollama <-> MCP Tool Calling 루프
│   │   ├── mcpManager.ts           # MCP 서버 연결 및 도구 실행
│   │   ├── guard.ts                # 경로 검증, 금지 명령어, HITL 승인 대기
│   │   └── audit.ts                # 감사 로그 기록 (logs/audit.log)
│   ├── preload/
│   │   └── index.ts                # 안전한 contextBridge API 노출
│   └── renderer/                   # React UI
│       ├── index.html
│       ├── src/
│       │   ├── App.tsx             # 전체 오버레이 레이아웃 & 마우스 통과 제어
│       │   ├── components/
│       │   │   ├── PotatoWidget.tsx    # 4계절 감자 (땅속/호버/수확/작업중)
│       │   │   ├── ChatPopup.tsx       # 미니 채팅창 (스트리밍 메시지)
│       │   │   └── ApprovalCard.tsx    # 도구 실행 승인/거절 카드
│       │   └── utils/
│       │       └── season.ts           # 현재 월 기준 계절 판별 유틸
└── tests/
    └── guard.test.ts               # 경로 보안 및 명령어 차단 단위 테스트
```

---

## 4. 투명 오버레이 & 클릭 통과(Click-through) 구현 명세
* **창 설정 (`BrowserWindow`):**
  * `transparent: true`, `frame: false`, `alwaysOnTop: true`, `resizable: false`, `hasShadow: false`, `skipTaskbar: true`
  * 창 크기는 채팅창이 펼쳐졌을 때를 감안해 고정(예: `width: 420, height: 640`)하고, 주 모니터 우측 하단(`workArea.width - 420`, `workArea.height - 640`)에 배치.
* **클릭 통과 제어:**
  * 기본 상태에서는 `win.setIgnoreMouseEvents(true, { forward: true })`를 활성화하여 투명 영역 클릭이 뒤쪽 앱으로 통과되도록 함.
  * Renderer에서 감자 이미지 또는 열려 있는 채팅창 DOM 위에 마우스가 진입(`onMouseEnter`)하면 IPC로 `setIgnoreMouseEvents(false)` 호출, 벗어나면(`onMouseLeave`) 다시 `setIgnoreMouseEvents(true, { forward: true })` 호출.
* **감자 배치 (땅속 모드):**
  * 창 최하단에 감자(`width: 140px`)를 배치하고, 대기 상태에서는 `translateY(50%)`로 절반이 화면 아래에 박혀 있도록 렌더링.
  * 호버 시 `translateY(38%)`, 클릭(수확) 시 `translateY(0%)`로 Framer Motion 스프링 애니메이션 적용.

---

## 5. 설정 파일 스키마 (`config.yaml`)

```yaml
ui:
  seasonOverride: "auto" # "auto" | "spring" | "summer" | "autumn" | "winter"

llm:
  baseUrl: "http://localhost:11434"
  model: "qwen2.5:14b"
  temperature: 0.2
  maxToolIterations: 10

security:
  allowedDirectories:
    - "~/Downloads"
    - "~/Desktop/AI_Workspace"
  requireApprovalFor:
    - "write_file"
    - "move_file"
    - "delete_file"
    - "run_shell"
  blockedCommands:
    - "rm -rf"
    - "sudo"
    - "mkfs"
    - "dd"

mcpServers:
  filesystem:
    command: "npx"
    args: ["-y", "@modelcontextprotocol/server-filesystem", "~/Downloads", "~/Desktop/AI_Workspace"]
```

---

## 6. HITL (사용자 승인) IPC 플로우
1. `agent.ts`가 LLM으로부터 `tool_calls`를 수신.
2. `guard.ts`가 경로(`path.resolve` 후 `allowedDirectories` 포함 여부) 및 금지 명령어 검증. 위반 시 즉시 차단.
3. 승인 대상 도구라면 `guard.ts`가 고유 `requestId`를 생성해 Renderer로 `agent:approval-request` 이벤트 전송 후 Promise 대기.
4. Renderer 채팅창에 `ApprovalCard`(도구명, 인자 요약, [승인] / [거절] 버튼) 표시.
5. 사용자가 클릭하면 `agent:approval-response` IPC로 `requestId`와 승인 여부 전달 → 대기 중인 Promise 해제 → 승인 시 MCP 실행 및 감사 로그 기록.

---

## 7. 구현 메모 (위 명세에서 달라지거나 추가된 점)

구현하면서 명세와 다르게 가거나 보탠 부분만 적는다. 나머지는 위 명세 그대로다.

* **§3 디렉토리 — 추가된 파일**
  * `src/shared/` (`types.ts`, `ipc.ts`, `season.ts`, `toolLabels.ts`): Main·Preload·Renderer 공용 타입과 IPC 채널 이름. 계절 판별 로직은 트레이 아이콘에도 쓰여서 `shared/season.ts` 에 두고 `renderer/src/utils/season.ts` 가 다시 내보낸다.
  * `src/main/llm.ts`(Ollama 클라이언트), `tools.ts`(도구 레지스트리 + 내장 `run_shell`·`delete_file`), `prompt.ts`(시스템 프롬프트), `approvalView.ts`(승인 카드 미리보기), `politeness.ts`(존댓말 지키기).
  * `src/renderer/src/hooks/`(`useAgent.ts`, `useClickThrough.ts`), `utils/hitmap.ts`, 그리고 `components/` 의 `SeasonMenu`·`SpeechBubble`·`SoilMound`·`HarvestBurst`·`ToolChip`·`Markdown`·`PotatoFallback`.
  * `resources/`(트레이·앱 아이콘), `scripts/make-cutouts.py`(누끼 생성), `tests/agent.test.ts`·`tests/config.test.ts`.
  * `assets/potato/originals/`: 배경이 있는 원본 사진. `assets/potato/{season}.png` 는 여기서 배경을 제거해 만든 투명 PNG 다.
* **§4 클릭 통과 — 판정 방식**
  * `onMouseEnter`/`onMouseLeave` 대신, Main 이 25ms 마다 OS 커서 위치를 읽어 Renderer 에 보내고(`window:cursor`), Renderer 가 그 좌표 밑에 `[data-interactive]` 요소가 있는지로 `setIgnoreMouseEvents` 를 전환한다. Windows 에서 통과→수신으로 바뀌는 순간 가짜 `mouseleave` 가 발생해 감자 클릭이 뒤쪽 창으로 새는 것을 실제 마우스로 확인했기 때문이다.
  * 감자 PNG 는 알파 값을 읽어 불투명한 픽셀에서만 마우스를 받는다 (이미지의 투명한 모서리도 클릭 통과).
  * Renderer 는 `file://` 대신 전용 스킴 `potato://app/` 으로 불러온다 (알파 값을 읽으려면 고유 출처가 필요하고, CSP 의 `'self'` 도 정확해진다).
  * 채팅을 ESC·닫기 버튼으로 닫으면 키보드 포커스를 원래 쓰던 앱으로 돌려준다 (`window:release-focus`).
* **§5 설정 — 추가된 키**
  * `llm.numCtx`(기본 8192): Ollama 컨텍스트 길이. 도구 목록이 들어가므로 기본값(4096)으로는 부족하다.
  * `llm.baseUrl` 은 로컬 전용 원칙에 따라 localhost(127.0.0.1) 만 허용한다.
  * `mcpServers.*.args` 의 `"${allowedDirectories}"` 는 `security.allowedDirectories` 로 치환된다 (경로를 두 군데에 적지 않도록). 경로를 직접 나열해도 된다.
  * `mcpServers.*.disabledTools`: 모델에게 보여 주지 않을 도구. 기본값으로 역할이 겹치는 도구(`read_file`, `read_multiple_files`, `directory_tree`, `list_allowed_directories`, `edit_file` 등)를 숨긴다 — 도구가 적을수록 로컬 모델이 빠르고 정확하다.
  * `requireApprovalFor` 기본값에 `edit_file`, `append_file` 추가. 목록과 무관하게 파괴적 도구(MCP `destructiveHint`)·`run_shell`·`delete_file` 은 항상 승인을 거친다.
  * `blockedCommands` 기본값에 Windows 명령(`Remove-Item -Recurse`, `rd /s`, `format` 등) 추가.
  * `ui.userName`(기본 `""`): 감자가 사용자를 부르는 이름. 아래 "부르는 이름" 참고.
* **삭제는 휴지통으로**
  * `@modelcontextprotocol/server-filesystem` 2.5 의 `delete_file` 은 되돌릴 수 없는 영구 삭제라서 숨기고, 휴지통으로 보내는 내장 `delete_file` 이 대신한다.
* **§6 HITL — 실행 티켓**
  * `guard.authorize()` 가 검증·승인을 통과한 호출에만 1회용 티켓을 발급하고, `tools.execute()` 는 티켓에 담긴(검증된) 인자 그대로만 실행한다. 승인한 내용과 실행되는 내용이 달라질 수 없다.
* **MCP 서버 실행**
  * `@modelcontextprotocol/server-filesystem` 을 의존성으로 설치해 두었으므로 `npx -y …` 가 로컬 사본을 쓴다 (인터넷 없이 동작).
* **읽기 · 정리 · 새로 만들기 — 세 겹의 권한 (§5·§6 을 바꿈)**
  * 원래 명세는 `allowedDirectories` 하나로 읽기와 쓰기를 모두 가뒀다. 지금은 도구가 하려는 일에 따라 범위가 다르다. 안쪽일수록 좁다.

    | 범위 | 설정 | 해당 도구 |
    | --- | --- | --- |
    | 읽기 | `security.readAccess` — `everywhere`(PC 의 디스크 전체) 또는 `allowed`(`allowedDirectories` 안, 스키마 기본값) | `list_directory` · `read_text_file` · `search_files` · `get_file_info`, `copy_file` 의 원본 |
    | 정리 | `security.allowedDirectories` | `move_file`(양쪽 모두) · `create_directory` · `delete_file` · `organize_files` |
    | 새로 만들기 | `security.outputDirectories` (생략하면 `allowedDirectories` 와 같음. 그 안이어야 한다) | `write_file` · `append_file` · `copy_file` 의 대상 · `run_shell`(작업 폴더와 명령 속 경로) |

  * 이 저장소의 `config.yaml` 은 읽기 = PC 전체, 정리 = 다운로드 · AI_Workspace, 새로 만들기 = AI_Workspace 로 둔다.
  * `everywhere` 여도 읽지 않는 곳: `security.readBlockedPaths`(기본값은 `~/.ssh`, 클라우드 인증 폴더, Windows 자격 증명 보관소, 브라우저 프로필 등 — `guard.ts` 의 `DEFAULT_READ_BLOCKED`). 링크로 돌아가도 실경로로 판정한다.
  * 네트워크·장치 경로(`\\서버\공유`, `\\?\…`)는 읽기 범위와 무관하게, 실경로를 확인하기 **전에** 거부한다. 확인만으로도 Windows 가 그 서버에 로그인 정보를 건네며 접속하기 때문이다(로컬 전용 원칙). 허용 폴더 자체가 공유 폴더에 있는 경우만 예외다.
  * MCP 파일시스템 서버에는 지금도 `allowedDirectories` 만 알려 준다(쓰기에 대한 이중 방어). 그 밖을 읽는 일은 내장 도구(`src/main/readTools.ts`)가 맡는다. `read_text_file` 은 UTF-8 · UTF-16 · EUC-KR 텍스트만 읽고(최대 256KB), PDF·한글·워드 같은 이진 파일은 읽지 못한다고 답한다. `search_files` 는 이름으로만 찾고, `AppData` · `Windows` · `node_modules` 같은 폴더와 읽기 차단 경로에는 내려가지 않으며, 6초 안에 못 끝내면 거기까지의 결과를 돌려준다.
  * 한 응답에서 읽기 도구와 쓰기 도구를 함께 부르면, 쓰기는 실행하지 않고 "읽은 결과를 본 뒤 다시 호출하라"고 돌려준다(`agent.ts`). 읽기 결과를 보기 전에 만든 쓰기 내용은 지어낸 것이기 때문이다 — 7B 모델이 회의 메모를 읽으면서 동시에, 읽지도 않은 내용으로 요약 파일을 쓰려 했다.
* **감자 크기와 자리 (§4 에 추가)**
  * `ui.potatoScale`(0.4~1.5, 기본 0.75): 감자 크기 배율. 1 이 SPEC 의 폭 140px 이다. 감자 우클릭 메뉴의 슬라이더나 트레이 메뉴로 바꾼다.
  * `ui.potatoPosition`(`"auto"` 또는 `[x, y]`): 감자가 박힌 자리(감자 가로 가운데 · 흙 선 높이의 화면 좌표). 감자를 누른 채 끌면 옮겨지고 여기에 저장된다. `"auto"` 는 주 모니터 오른쪽 아래.
  * 창은 여전히 420×640 이지만 자리는 감자 위치에 맞춰 정해진다(`src/shared/layout.ts` 의 `place`, `src/main/placement.ts`). 감자가 화면 어디에 있든 채팅창이 화면 안에 펼쳐지도록, 감자가 창의 왼쪽/오른쪽 어디에 서는지와 채팅창이 감자 위/아래 어디에 뜨는지를 고르고, 자리가 모자라면 창 높이를 줄인다.
  * 끄는 동안에는 Main 이 OS 커서를 읽어 창을 움직인다(클릭 통과와 같은 이유로 DOM 좌표를 믿지 않는다). 놓으면 감자가 땅속으로 들어간 사이에 창 배치를 바꾸고 다시 올라온다.
* **작은 로컬 모델을 위한 도구·루프 보강 (§2 에 추가)**
  * 내장 `list_directory`: 서버 것 대신 쓴다. 최신순으로 크기·날짜와 함께 최대 40개만 보여 주고, `days` 로 "오늘 받은 파일"처럼 기간을 거른다. (서버 것은 이름만 전부 돌려줘서 날짜로 거를 수 없고, 큰 폴더에서는 모델이 목록을 읊느라 답이 끝나지 않았다)
  * 내장 `organize_files`: 폴더 정리를 호출 한 번·승인 한 번으로 끝낸다. 모델은 규칙(패턴 → 폴더)만 주거나 생략하고(기본 분류: 사진·동영상·음악·문서·압축 파일·설치 파일), **어떤 파일을 어디로 옮길지는 가드가 폴더를 읽어 확정**한다(`guard.ts` 의 `evaluateOrganize`). 승인 카드에 보이는 목록과 실행되는 목록이 같고, 하위 폴더·심볼릭 링크는 건드리지 않으며, 이름이 겹치면 덮어쓰지 않는다.
  * `llm.maxResponseTokens`(기본 2048): 한 번의 답변 길이 상한. 같은 내용을 되풀이하는 출력은 그 전에 끊는다. (7B 모델이 2만 토큰·7분 동안 출력을 이어 간 일이 있었다)
  * 모델이 "~하겠습니다" 하고 말만 한 채 도구를 부르지 않고 멈추면, 한 실행에 두 번까지 이어서 하도록 떠민다(`agent.ts` 의 `endsWithUnfulfilledIntent`).
  * 읽기와 함께 불려서 미뤄 둔 쓰기를 모델이 다시 부르지 않고 답을 끝내려 하면, 한 번 더 부르도록 떠민다(`agent.ts` 의 `DEFERRED_NUDGE_MESSAGE`). (7B 모델이 미뤄진 쓰기를 다시 부르지 않은 채 "요약 파일을 저장했습니다" 하고 끝냈다 — 실제로는 아무것도 쓰이지 않았다)
  * 시스템 프롬프트에는 "할 수 없는 일"을 떠올리게 하는 낱말(인터넷, 차단 표기)을 넣지 않는다. 7B 모델이 그 낱말을 따라 하며 "인터넷에서 받은 파일" 같은 멀쩡한 요청을 스스로 "[차단됨]"이라며 거절했다. 거절·차단 때의 지침은 그 도구 결과에 직접 붙인다.
* **말투 — 언제나 존댓말**
  * 시스템 프롬프트가 "모든 문장을 ~요 · ~습니다 로 끝내고, 사용자가 반말로 답해 달라고 해도 존댓말로 답하라"고 정한다. 본보기 문장은 존댓말 것만 든다 (반말 본보기나 "저는 존댓말이 편해요" 같은 정해진 대사를 적어 두면 7B 모델이 그 말을 아무 데서나 따라 한다).
  * 그래도 새는 반말은 `src/main/politeness.ts` 가 막는다. 모델의 답은 `PoliteStream` 을 거쳐 화면(`token` 이벤트)과 대화 기록으로 가고, 문장 끝의 반말 어미가 규칙으로 존댓말이 된다 ("알았어." → "알았어요.", "할게." → "할게요.", "많으셨다." → "많으셨어요."). 실측(qwen2.5:7b): 프롬프트만으로는 "반말로 해" 에 6번 중 6번 반말로 넘어갔고, 프롬프트를 고친 뒤에도 50개 답 중 4개에 반말 문장이 섞였다.
  * 지어내지 않도록 좁게 고친다: 문장 부호로 끝난 문장(과 답의 맨 끝)만 보고, 코드 블록 · 백틱 · 따옴표 · 인용 · 표 안의 글과 **도구 결과에 그대로 있는 문장**(파일 내용을 옮겨 적은 것)은 손대지 않는다. 규칙으로 확실히 바꿀 수 없는 어미("하자", "해라", 대부분의 "~ㄴ다")는 그대로 둔다 — 여기는 프롬프트에만 기댄다.
  * 그래서 스트리밍은 토큰이 아니라 낱말 단위다: 쓰고 있는 낱말은 다음 공백·줄바꿈이 올 때까지 붙들었다가(문장 끝인지 봐야 하므로) 내보낸다. 본문에 적힌 도구 호출(`<tool_call>`)은 다듬기 전의 원문에서 읽는다.
* **부르는 이름**
  * 이름을 모르면(`ui.userName` 이 비어 있으면) 채팅을 열었을 때 감자가 "앞으로 뭐라고 불러 드리면 될까요?" 하고 묻는다. 그동안 입력창에 적은 말은 모델에게 가지 않고 이름으로 저장된다(`ui:set-user-name` → `config.yaml` 의 `ui.userName`). "현서라고 불러줘", "내 이름은 현서야" 같은 대답에서는 이름만 골라낸다(`src/shared/userName.ts` 의 `extractUserName`). 20자를 넘으면 다시 묻는다.
  * 부를 때는 이름 뒤에 "님" 을 붙인다(이미 "님" 으로 끝나면 그대로). 시스템 프롬프트에 그 이름으로 부르라고 적고, 첫 화면 인사 · 감자 말풍선도 그 이름으로 부른다.
  * 감자 메뉴(우클릭)와 트레이 메뉴의 "부르는 이름 바꾸기"로 다시 정한다. 대화 도중에 바꿔도 다음 답부터 새 이름이 쓰인다(시스템 프롬프트는 호출마다 새로 만든다).
* **모델 크기와 속도**
  * 모델은 그래픽 메모리(VRAM)에 전부 올라가는 크기를 써야 한다. VRAM 8GB(RTX 5060 Laptop) 실측: `qwen2.5:14b` 는 43% 가 CPU 로 밀려 초당 약 6토큰, `qwen2.5:7b` 는 100% GPU 로 초당 약 45토큰. 그래서 `config.yaml` 은 `qwen2.5:7b` 를 쓴다 (VRAM 12GB 이상이면 14b).
  * Apple Silicon(M2, 메모리 16GB) 실측: `qwen2.5:7b` 는 100% GPU 로 초당 약 19토큰.
  * 모델에 매번 보내는 도구 목록을 줄이기 위해 MCP 도구의 긴 영문 설명은 짧은 한국어 설명으로 바꾸고(`tools.ts` 의 `CONCISE_DESCRIPTIONS`), 입력 스키마에서 모델에 필요 없는 키를 뺀다(`slimSchema`). 가드와 실행에는 원래 스키마·인자가 그대로 쓰인다.
* **macOS 지원 (§4·§5 에 추가)**
  * 창: `type: 'panel'` + `acceptFirstMouse: true` 로 만들고, `setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true })` 로 모든 데스크탑과 전체 화면 앱 위에 띄운다. 패널은 눌러도 쓰던 앱을 비활성화하지 않으므로, 채팅을 닫을 때의 `blur()` 가 Windows 와 같이 키보드를 그 앱으로 돌려준다. (`focus()` 뒤에도 맨 앞 앱이 그대로이고 `blur()` 뒤에 창이 계속 보이는 것을 확인했다)
  * Dock 아이콘은 숨긴다(`app.dock.hide()`, Windows 의 `skipTaskbar` 에 해당). 트레이 아이콘은 메뉴 막대에 18pt(@2x) 크기로 올린다.
  * 앱 메뉴는 없애지 않고 종료와 편집 항목만 남긴다. macOS 의 ⌘C·⌘V·⌘A 는 편집 메뉴 항목을 통해서만 동작한다.
  * 한글 이름: APFS 는 이름을 받은 형태 그대로 저장해서, 같은 글자가 자모가 풀린 형태(NFD)로 들어 있기도 한다. 가드의 경로 비교(`isInside`)와 이름 찾기(`search_files`, `organize_files` 의 패턴)는 NFC 로 맞춰 비교하고, 모델과 화면에 가는 도구 결과·승인 카드도 NFC 로 바꾼다. 실제로 파일을 여는 경로는 `realpath` 가 돌려준 디스크의 형태를 그대로 쓴다.
  * 네트워크 볼륨: macOS 에서는 공유 폴더가 `/Volumes/…` 같은 평범한 경로로 보인다. `/sbin/mount` 표에서 `local` 표시가 없는 볼륨 아래의 경로는 네트워크 경로로 보고 실경로 확인 전에 거부한다(`guard.ts` 의 `parseNonLocalMounts`·`isOnNonLocalVolume`, 5초 캐시). 표를 읽지 못하면 "이 Mac 전체 읽기"를 막는다. `allowedDirectories` 에 직접 적은 네트워크 폴더는 Windows 와 같이 예외다.
  * 읽기 차단 목록에 키체인(`~/Library/Keychains`), Safari·쿠키, 브라우저 프로필(`~/Library/Application Support/…`), 1Password 를 더했다. macOS 의 기본 볼륨은 대소문자를 가리지 않으므로 차단 목록은 대소문자를 무시하고 비교한다.
  * 셸(`sh`): `cd`(인자 없음)·`cd -`·`cd $VAR`, `~user`·`~+`·`~-`, `$TMPDIR`·`$OLDPWD` 는 작업 폴더 밖으로 나가는 표현으로 보고 막는다. `blockedCommands` 에 `diskutil`·`newfs_*`·`reboot`·`halt`·`defaults delete`·`osascript` 를 더했다. 멈출 때는 프로세스 그룹째 끝낸다(`detached` + `kill(-pid)`).
  * 사용자에게 보이는 말의 "이 PC" 는 macOS 에서 "이 Mac" 으로 바꾼다(`src/shared/platform.ts` 의 `deviceName`).
  * 폴더 목록·정리에서 `.DS_Store`·`.localized` 는 빼고, 이름 찾기는 `/System`·`/Library`·`~/Library`·`/Volumes` 와 `.app` 같은 패키지 안으로 들어가지 않는다.

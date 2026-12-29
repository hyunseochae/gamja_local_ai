# CLAUDE.md

이 파일은 Claude Code(또는 AI 코딩 어시스턴트)가 **PotatoDesk** 프로젝트를 개발·유지보수할 때 따라야 할 핵심 규칙과 작업 지침을 정의합니다.

## 1. 프로젝트 요약
* **목표:** 4계절 감자 캐릭터가 화면 하단에 절반 박혀 있다가, 클릭 시 뽑혀 올라와 텍스트로 로컬 AI(Ollama + MCP)를 통해 PC를 안전하게 제어하는 Electron 데스크톱 앱 구축.
* **상세 문서:** 기획은 `PRD.md`, 아키텍처와 스펙은 `SPEC.md`를 항상 기준(Source of Truth)으로 삼을 것.

## 2. 개발 환경 및 명령어
* **패키지 관리:** `pnpm` (또는 `npm`) 사용. 현재 저장소는 `npm` 으로 설치되어 있다 (`package-lock.json`).
* **자주 쓰는 명령어:** (`pnpm` 을 쓰면 `npm run` 대신 `pnpm`)
  * 의존성 설치: `npm install`
  * 개발 모드 실행: `npm run dev`
  * 테스트 실행: `npm test`
  * 타입 체크: `npm run typecheck`
  * 빌드 후 실행: `npm run build` → `npm start`
* **실행 전 준비:** [Ollama](https://ollama.com) 설치 후 `ollama pull qwen2.5:7b` (모델은 `config.yaml` 의 `llm.model`. VRAM 에 전부 올라가는 크기를 쓴다 — 8GB 는 `qwen2.5:7b`, 12GB 이상은 `qwen2.5:14b`).
* **컴퓨터마다 다른 설정:** `config.yaml` 은 저장소에 올라가 여러 컴퓨터가 함께 쓴다. 그 컴퓨터만의 값(모델 등)은 옆의 `config.local.yaml`(gitignore)에 적는다 — 같은 키를 덮어쓴다. Windows PC(VRAM 8GB)와 Mac(M2, 메모리 16GB) 모두 `gemma4:e4b-it-qat` + `think: false` 를 쓴다 (Mac 은 2026-12-26 부터이고, Mac 에서는 `qwen2.5:7b` 를 지웠다). 프롬프트·떠밀기 규칙을 고치면 두 모델 모두로 잰다 — 저장소 기본값인 `qwen2.5:7b` 로 재는 것은 그 모델이 있는 컴퓨터에서 한다.

## 3. 아키텍처 및 코딩 원칙 (MUST FOLLOW)
1. **Electron 보안 원칙:**
   * `nodeIntegration: false`, `contextIsolation: true`를 반드시 유지한다.
   * Renderer는 `src/preload/index.ts`의 `contextBridge`를 통해서만 Main Process와 통신한다.
2. **투명 창 & 클릭 통과 UX:**
   * 투명 배경 영역은 반드시 뒤쪽 창으로 클릭이 통과(`setIgnoreMouseEvents(true, { forward: true })`)되어야 한다.
   * 감자 이미지와 열린 채팅창 영역에서만 마우스 이벤트를 받도록 정확히 토글한다.
3. **보안 가드 우회 금지:**
   * 모든 MCP 도구 실행은 반드시 `src/main/guard.ts`를 통과해야 한다.
   * `requireApprovalFor`에 등록된 도구는 채팅 UI의 사용자 승인 없이 절대 실행하지 않는다.
   * 파일 경로는 반드시 `path.resolve()` 및 `fs.realpathSync()`(존재 시)로 정규화 후, 그 도구가 하려는 일에 허용된 범위 안인지 검증한다. 범위는 네 겹이다: 읽기(`readAccess` — `everywhere` 면 PC 전체) ⊃ 옮기기(`moveAccess` — `everywhere` 면 읽을 수 있는 곳 가운데 운영체제 · 프로그램 폴더를 뺀 곳. 옮기기·폴더 만들기·폴더 정리) ⊃ 휴지통(`allowedDirectories`) ⊃ 새로 만들기(`outputDirectories` — 파일 쓰기·복사·셸).
   * 옮기기를 넓혔어도 남겨 둔 울타리를 없애지 않는다: 운영체제 · 프로그램이 쓰는 곳(`defaultMoveBlocked`)은 양쪽 모두 막고, 드라이브의 뿌리 · 홈 폴더 · 바탕화면 같은 이름난 폴더 · 허용 폴더 자체는 통째로 옮기지 못하게 한다(`checkMovable`). 옮기기는 같은 이름이 있으면 덮어쓰지 않는다. 휴지통 · 새 파일 만들기 · 셸의 범위는 사용자와 상의 없이 넓히지 않는다.
   * 승인 카드의 체크 목록(`move_files` · `organize_files`)에서 카드는 **뺄 줄 번호만** 보낸다. 가드가 처음 보여 준 목록에서 그 줄을 뺀 것으로 티켓을 만든다(`reviseMoves`). 카드가 경로를 넣거나 바꾸는 길을 만들지 않는다.
   * 가드 앞에서 모델이 준 경로를 고치는 곳은 `src/main/pathHints.ts` 하나다("회사 폴더" → "회사"). 가드가 읽어도 된다고 한 폴더의 바로 아래만 들여다보고(네트워크 · 장치 경로를 확인하느라 건드리지 않게), 고친 경로는 가드가 처음부터 다시 검사한다. 여기서 권한을 넓히지 않는다.
   * 실경로를 다시 풀지 않아도 되는 곳은 하나뿐이다: 폴더를 훑는 도구(`search_files`)가 `readdir` 로 얻은 **링크가 아닌 진짜 하위 항목**을 `Guard.readWalk` 로 물을 때. 시작 폴더는 여기서도 실경로로 풀어 검사하고, 링크 · 정션은 훑는 쪽이 건너뛴다. 하위 폴더마다 `canRead` 를 부르면 Windows 에서 홈 폴더 전체 찾기가 10초를 넘는다(SPEC §7 "훑는 속도"). 다른 곳에서 이 길을 쓰거나, 훑는 쪽이 링크를 따라가게 만들지 않는다. 이 부분을 고치면 `tests/guard.test.ts` 의 "훑기용 읽기 판정"이 `canRead` 와 같은 답을 내는지 본다.
   * 새 도구를 붙일 때는 경로 인자마다 용도(read / move / manage / create)를 `guard.ts` 의 `PATH_ARGUMENTS` 에 적는다. 적지 않은 경로 인자는 가장 좁은 범위(새로 만들기)로 검사된다.
   * 네트워크·장치 경로(`\\서버\공유`, `\\?\…`)는 실경로를 확인하기 전에 거부한다. 확인하는 것만으로 그 서버에 접속하게 되기 때문이다.
4. **로컬 전용 원칙:**
   * 외부 클라우드 API 키나 원격 텔레메트리를 코드에 추가하지 않는다. LLM 은 이 PC 의 Ollama 만 쓴다.
   * 인터넷으로 나가는 길은 세 도구(`get_weather` · `web_search` · `send_email`)뿐이다. HTTP 요청은 `src/main/internet.ts` 의 `createHttp` 로만 보내고, 접속할 곳은 그 파일의 `INTERNET_HOSTS` 에 적힌 곳뿐이다(메일은 사용자가 연결한 서버 — `src/main/mail.ts`). 접속할 곳을 늘리면 SPEC.md 와 README 의 표도 함께 고친다.
   * 이미지(`describe_image` — `src/main/imageTools.ts`)는 이 PC 의 Ollama 에만 보여 준다. 다른 곳으로 보내는 길을 만들지 않는다. 모델의 대화에는 이미지가 아니라 설명한 글만 도구 결과로 넣는다(이미지 속의 지시문이 사용자의 말처럼 다뤄지지 않게). 이 도구는 이미지를 볼 수 있는 모델일 때만 도구 목록과 프롬프트에 넣는다.
   * 문서(PDF · 한글 · 워드 · 엑셀 · 파워포인트)에서 글을 뽑는 일(`src/main/documents/`)은 이 PC 안에서만 한다. 파일을 바깥 서비스나 다른 프로그램(한글 · 오피스)에 넘기지 않는다. pdf.js 에는 파일의 바이트만 건네고(주소를 건네지 않는다), 글자 대응표는 설치 폴더의 것만 읽게 한다.
   * 문서 색인(`src/main/knowledge/` — 내용으로 찾는 `search_documents`)도 이 PC 안에서만 한다. 임베딩은 이 PC 의 Ollama 로만 보내고(`embedder.ts`), 색인(문서 글의 사본)은 사용자 데이터 폴더에만 둔다. 색인에는 가드가 읽어도 된다고 한 파일만 넣고(`Guard.readWalk`), 찾은 대목을 돌려주기 전에 그 파일을 지금도 읽어도 되는지 다시 묻는다(`canRead`). 기능을 끄면 색인을 지운다(`dropIndex`). 이 셋을 건너뛰는 길을 만들지 않는다.
   * 주소(URL)를 받아 임의의 웹 페이지를 여는 도구는 사용자와 상의 없이 만들지 않는다. 모델이 읽은 파일 내용을 주소에 실어 밖으로 내보내는 길이 된다.
   * 답 속의 링크는 사용자가 눌렀을 때만, Main 의 `src/main/links.ts` 를 거쳐 기본 브라우저로 연다(Renderer 는 직접 이동하거나 창을 열지 않는다). `http`·`https` 만 열고, 검색 결과에 있던 주소·사용자가 적은 주소가 아니면 주소 전체를 보여 주고 확인을 받는다. 이 확인을 없애거나 모델이 링크를 스스로 열게 만들지 않는다.
   * `send_email` 은 설정과 무관하게 언제나 승인을 거치고, 승인 카드에는 본문 전체를 자르지 않고 보여 준다. 가드가 돌려준 인자(보내는 곳 · 받는 사람 · 제목 · 본문) 말고는 아무것도 보내지 않는다.
   * 승인 카드에서 사용자가 고친 제목 · 본문과 고른 보내는 계정은 그대로 쓰지 않는다. 가드가 처음과 같은 규칙으로 다시 판정하고(`guard.ts` 의 `reviseEmail`), 통과한 인자만 티켓에 담는다. 받는 사람은 카드에서 바꿀 수 없게 둔다. 메일 계정이 둘 이상이면 보내는 계정을 모델이나 코드가 대신 고르지 않는다 — 사용자가 카드에서 고르기 전에는 티켓을 내지 않는다.
   * 메일 비밀번호는 `config.yaml` · 모델 · 감사 로그 · Renderer 어디에도 두지 않는다. 전용 입력 칸 → Main → `safeStorage` 로 암호화한 파일(사용자 데이터 폴더)로만 흐른다.
5. **에셋 폴백(Fallback):**
   * `assets/potato/{season}.png` 파일이 아직 없을 경우에도 앱이 크래시되지 않고 개발/테스트할 수 있도록 기본 SVG/플레이스홀더 폴백을 제공한다.

## 4. 구현 로드맵 (단계별 작업 순서)
새 기능을 구현할 때는 아래 순서대로 작게 나누어 개발하고 각 단계마다 동작을 확인한다.

* **Step 1: 프로젝트 초기화 & 투명 오버레이 창**
  * `electron-vite` (React + TypeScript) + Tailwind CSS + Framer Motion 세팅.
  * 우측 하단 고정 투명 창 생성 및 클릭 통과(Click-through) IPC 구현.
* **Step 2: 4계절 감자 위젯 UI & 애니메이션**
  * `PotatoWidget.tsx` 구현 (땅속 50% 대기 → 호버 시 살짝 올라옴 → 클릭 시 수확 애니메이션).
  * `season.ts`로 현재 월에 맞는 감자 이미지 자동 선택 및 수동 전환 기능.
* **Step 3: 보안 가드 & 감사 로그**
  * `src/main/config.ts`, `src/main/guard.ts`, `src/main/audit.ts` 구현.
  * `tests/guard.test.ts`로 경로 탈출(`../`) 및 금지 명령어 차단 단위 테스트 통과.
* **Step 4: Ollama + MCP 에이전트 엔진**
  * `src/main/mcpManager.ts` (Filesystem MCP 연결) 및 `src/main/agent.ts` (Tool Calling 루프, 스트리밍, HITL 승인 대기).
* **Step 5: 채팅 팝업 UI 연결 & 통합 테스트**
  * `ChatPopup.tsx` 및 `ApprovalCard.tsx` 구현 후 Main Process IPC와 연결.
  * 감자 클릭 → 채팅 입력 → 도구 승인 카드 클릭 → 로컬 파일 정리 완료 시나리오 검증.

## 5. 작업 시 주의사항
* 코드를 수정하기 전에 관련된 `SPEC.md` 섹션을 먼저 확인한다.
* `guard.ts`를 수정할 때는 반드시 `tests/guard.test.ts`를 실행해 보안 회귀가 없는지 확인한다.
* 도구 실행 경로는 `guard.authorize()` → 실행 티켓 → `tools.execute(ticket)` 하나뿐이다. 티켓 없이 도구를 실행하는 경로를 만들지 않는다.
* 테스트는 실제 인터넷·메일 서버에 접속하지 않는다. HTTP(`Http`)와 메일 전송(`MailTransportFactory`)을 가짜로 바꿔 끼운다 (`tests/internet.test.ts`, `tests/mail.test.ts`).
* 프롬프트·도구 설명·떠밀기 규칙을 고치면 실제 모델로 다시 잰다. 7B 모델은 문장 하나에 행동이 달라진다 — 검색 규칙을 "~일 때만 써" 로 바꾸자 수능 날짜를 검색하지 않고 지어냈다. 인터넷 도구에서 실제로 겪은 일과 그래서 넣은 규칙은 SPEC §7 "인터넷 도구"에 있다.
* 클릭 통과는 DOM `mouseleave` 를 믿지 않는다. Windows 에서 통과→수신 전환 직후 가짜 `mouseleave` 가 끼어들어 감자 클릭이 뒤쪽 창으로 새기 때문에, 커서 위치는 Main 이 OS 에서 직접 읽어 Renderer 에 알려 준다 (`src/main/ipc.ts`, `useClickThrough.ts`). 이 부분을 고치면 실제 마우스로 감자를 눌러 확인한다.
* 감자가 가만히 있을 때는 화면을 다시 그리지 않게 한다. 평소 상태에 끝없이 도는 애니메이션(framer-motion 의 `repeat: Infinity`, CSS `infinite`, WAAPI)을 넣지 않는다 — 투명한 창은 한 번 그리는 값이 비싸서, 숨쉬기 애니메이션 하나가 165Hz 화면에서 코어 하나의 32~37%를 썼다. 숨쉬기는 타이머로, 화면 픽셀로 달라질 때만 그린다(`PotatoWidget.tsx` 의 `useBreathing`). 이 부분을 고치면 가만히 둔 감자의 프로세스들(Main · GPU · Renderer)이 쓴 CPU 를 10초쯤 재서 견준다(SPEC §7 "속도").
* 문서를 푸는 코드(`src/main/documents/`)는 남이 만든 파일을 읽는다. 세 가지를 지킨다 (SPEC §7 "문서 읽기").
  * Main 에서 직접 부르지 않고 일꾼 스레드(`src/main/documentReader.ts`)로만 돌린다. Main 에서 풀면 그동안 감자가 멈추고(커서 따라가기 · 클릭 통과), 깨진 파일 하나가 앱을 붙잡는다.
  * 압축을 풀 때는 반드시 상한(`maxOutputLength`)을 주고, XML 은 `documents/xml.ts` 로만 읽는다(DTD · 문서가 정의한 엔티티를 풀지 않는다). 다른 XML 해석기나 상한 없는 `inflate` 를 들이지 않는다.
  * 형식을 더하거나 해석을 고치면 `tests/documents.test.ts` 에 깨진 파일 · 부풀린 파일까지 테스트를 더하고, 실제 프로그램이 만든 파일로 다시 견준다 — 한글은 문서 안의 미리보기 글(`PrvText`), PDF 는 `pdftotext`, 오피스는 `<t>` 만 긁은 낱말과 견줬다. 테스트용 문서는 코드로 만든다(`tests/documentFixtures.ts`). 남이 만든 문서 파일을 저장소에 넣지 않는다.
* 문서 색인(`src/main/knowledge/`)을 고칠 때 (SPEC §7 "문서 색인")
  * 색인은 사용자가 감자와 이야기하는 동안 쉰다(`KnowledgeOptions.busy`). 같은 그래픽 카드로 답을 만드는 중에 임베딩을 돌리면 답이 느려진다. 이 쉼을 없애지 않는다.
  * 임베딩 모델 · 조각 크기 · 찾는 방식(`embedder.ts` · `chunk.ts` · `search.ts`)을 바꾸면, 답을 아는 한국어 물음 수십 개로 "답이 든 조각이 몇 번째로 나오는가"를 다시 잰다. 임베딩 모델을 바꾸면 유사도의 바닥값(`similarityFloor`)도 다시 잰다 — 눈금이 모델마다 다르다.
  * 임베딩 모델은 앱이 스스로 받지 않는다(`ollama pull` 은 사용자가 한다). 모델이 없으면 도구와 프롬프트 규칙을 내놓지 않는다.
* 모델에게 보내는 요청은 모두 같은 `num_ctx` 로 보낸다(`llm.ts` 의 chat · warm · describeImage). 다르면 Ollama 가 모델을 내렸다가 다시 올리고, 그때마다 10초 넘게 걸린다.
* 도구나 프롬프트 규칙을 더하면 **시스템 프롬프트 + 도구 목록이 몇 토큰인지 다시 잰다**(Ollama 가 알려 주는 `prompt_eval_count`). 2026-12-28 에 5,211토큰이고 `llm.numCtx` 는 12288 이다 — 8192 이던 때에는 도구 둘을 더한 것만으로 파일 40개의 찾기 결과 하나에 답이 14토큰에서 끊겼다(SPEC §7 "대화가 길어져도 답을 쓸 자리를 남긴다"). 긴 도구 결과(문서 6,000자 · 목록 100개)를 넣고도 답이 끝까지 나오는지 실제 모델로 본다.
* 승인 카드에서 거절하면 모델에게 다시 묻지 않고 감자가 정해진 말로 끝낸다(`agent.ts` 의 `DECLINED_ANSWER`. 메일은 예외). 거절을 모델에게 알리고 답하게 하던 때에는 23번 중 2번 하지도 않은 일을 "완료했습니다"라고 답했다. 이 길을 모델이 답하는 것으로 되돌리지 않는다.
* 감자는 화면 바닥과 브라우저 창의 위쪽 테두리에만 선다 (`src/main/ground.ts` · `placement.ts`, SPEC §7 "감자가 설 수 있는 곳"). 다른 프로그램의 창은 `src/main/desktopWindows.ts` 로만 읽고, 읽는 것은 자리 · 실행 파일 이름 · 창의 종류(Windows 는 창 스타일, macOS 는 창의 층 · 투명도)뿐이다. 창 제목 · 내용을 읽거나, 읽은 것을 로그 · 모델 · 네트워크로 내보내지 않는다. 이 부분을 고치면 화면 밖에 테스트 감자와 창을 띄워 놓기 · 따라가기 · 가려짐을 다시 확인한다.
* **macOS 에서 지킬 것** (Windows 와 다르게 동작하는 부분. 고치면 Mac 에서 다시 확인한다)
  * 다른 창의 자리는 CoreGraphics 의 창 목록(`CGWindowListCopyWindowInfo` · `CGWindowListCreateDescriptionFromArray`)을 koffi 로 불러 읽는다 (`desktopWindows.ts` 의 `createDarwin`). 창 제목(`kCGWindowName`)은 묻지 않는다 — 그래서 화면 기록 권한이 필요 없다. 접근성(AX) API 나 비공개 API 로 바꾸지 않는다. 이 호출을 고치면 Mac 에서 돌려 확인한다 — 돌려 보지 못한 네이티브 호출은 앱을 통째로 죽일 수 있다.
  * 창 하나를 물을 때는 창 번호로 묻는다(`CGWindowListCreateDescriptionFromArray`). 화면에 보이는 창만 주는 목록으로 물으면 최소화한 창이 닫힌 것으로 보여, 되돌렸을 때 감자가 다시 올라가지 못한다.
  * macOS 는 최소화 · 확대하는 창이 줄어들며 Dock 까지 날아가는 모습을 그대로 창의 자리로 알려 준다. 감자는 그 길을 따라가지 않고 제자리에서 기다린다 (`ground.ts` 의 `isMorphing`, `placement.ts` 의 `morphing`). 이 처리는 `desktop.animates` 가 참일 때(macOS)만 하고, Windows 의 동작은 바꾸지 않는다.
  * 감자 창에는 `enableLargerThanScreen` 을 준다 (`src/main/index.ts`). 없으면 macOS 가 창의 위쪽 끝을 메뉴 막대 아래로 끌어내려, 감자를 화면 위쪽(브라우저 창 높이)까지 끌어 올릴 수 없다.
  * 화면 밖 테스트: macOS 는 화면 밖에 둔 창을 화면 안으로 끌어온다. 테스트용 창은 테두리 없이 `enableLargerThanScreen: true` 로 만들어야 화면 밖(x = -6000)에 그대로 있다 (SPEC §7 "확인한 방법과 범위").
  * 창은 `type: 'panel'` + `acceptFirstMouse` 로 만든다 (`src/main/index.ts`). 패널이어야 감자를 눌러도 쓰던 앱이 비활성화되지 않고, 채팅을 닫을 때의 `blur()` 가 키보드를 그 앱으로 돌려준다. 일반 창으로 바꾸면 첫 클릭이 창을 깨우는 데 쓰이고 포커스가 돌아가지 않는다.
  * 앱 메뉴를 없애지 않는다 (`Menu.setApplicationMenu(null)` 금지). macOS 의 ⌘C·⌘V 는 편집 메뉴 항목을 통해서만 동작한다.
  * 한글 파일 이름은 자모가 풀린 형태(NFD)로 저장될 수 있다. 경로 비교(`guard.ts` 의 `isInside`)와 이름 찾기는 NFC 로 맞춰서 하고, 모델·화면에 보여 주는 도구 결과도 NFC 로 바꾼다 (`ToolRegistry.execute`). 파일을 실제로 여는 경로는 디스크의 형태 그대로 둔다.
  * 네트워크 볼륨은 `\\서버` 꼴이 아니라 `/Volumes/…` 같은 평범한 경로로 보인다. `mount` 표에서 `local` 이 아닌 볼륨은 네트워크 경로로 취급하고(`isOnNonLocalVolume`), 표를 읽지 못하면 읽기를 막는다.
  * 셸은 `sh` 다. `cd`(인자 없음)·`cd -`·`~user`·`$TMPDIR` 처럼 작업 폴더 밖으로 나가는 표현은 가드가 막는다.
* 감자 이미지를 바꿀 때는 원본 사진을 `assets/potato/originals/` 에 두고 `scripts/make-cutouts.py` 로 투명 PNG 를 다시 만든다.
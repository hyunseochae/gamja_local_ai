/**
 * 앱 진입점 — 화면 우측 하단에 투명 오버레이 창을 띄우고, 에이전트(Ollama + MCP + 가드)를 조립한다.
 */
import { app, BrowserWindow, Menu, Tray, nativeImage, net, protocol, safeStorage, screen, session, shell } from 'electron'
import { createTransport } from 'nodemailer'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { IPC } from '@shared/ipc'
import { WINDOW_MAX_HEIGHT, WINDOW_WIDTH } from '@shared/layout'
import { resolveSeason, SEASON_LABEL } from '@shared/season'
import {
  SEASONS,
  type AgentEvent,
  type ApprovalRequest,
  type Season,
  type OpenLinkResult,
  type SeasonOverride,
  type UiCommand,
  type UserNameResult
} from '@shared/types'
import { callName, extractUserName, USER_NAME_MAX, userNameLength } from '@shared/userName'
import autumnIcon from '../../resources/tray/autumn.png?asset'
import springIcon from '../../resources/tray/spring.png?asset'
import summerIcon from '../../resources/tray/summer.png?asset'
import winterIcon from '../../resources/tray/winter.png?asset'
import { Agent } from './agent'
import { AuditLog } from './audit'
import { loadConfig, writeSeasonOverride, writeUiSetting, writeUserName } from './config'
import { createDesktopWindows } from './desktopWindows'
import { createWorkerReader, DOCUMENT_WORKER_HEAP_MB } from './documentReader'
import createDocumentWorker from './documentWorker?nodeWorker'
import { defaultMoveBlocked, expandHome, Guard, isInside, normalizeReadBlocked } from './guard'
import { createHttp } from './internet'
import { registerIpc } from './ipc'
import { LinkBook } from './links'
import { createOllamaEmbedder } from './knowledge/embedder'
import { KnowledgeBase } from './knowledge/knowledge'
import { dropIndex } from './knowledge/store'
import { keepAliveMs, OllamaClient } from './llm'
import { MailAccountStore } from './mail'
import { McpManager } from './mcpManager'
import { WindowPlacement } from './placement'
import { buildSystemPrompt } from './prompt'
import { createBuiltinTools, ToolRegistry } from './tools'
import { getWeather } from './weather'
import { SEARCH_PROVIDERS, webSearch } from './webSearch'

/** 트레이 메뉴에서 고를 수 있는 감자 크기 */
const TRAY_SCALES: [number, string][] = [
  [0.5, '아주 작게 (50%)'],
  [0.75, '작게 (75%)'],
  [1, '보통 (100%)'],
  [1.25, '크게 (125%)'],
  [1.5, '아주 크게 (150%)']
]
const TRAY_ICONS: Record<Season, string> = { spring: springIcon, summer: summerIcon, autumn: autumnIcon, winter: winterIcon }

/**
 * 큰 사진을 모델에게 건네기 전에 줄인다 (imageTools.ts 의 shrink). 긴 변이 maxSide 를 넘지 않게 줄여 돌려주고,
 * 줄일 필요가 없거나 풀 수 없는 형식(nativeImage 는 PNG · JPEG 만 푼다)이면 null — 그때는 파일 그대로 건넨다.
 * PNG 는 PNG 로 돌려준다 (투명한 바탕이 JPEG 에서는 검게 칠해진다).
 */
function shrinkImage(image: Buffer, maxSide: number): Buffer | null {
  const picture = nativeImage.createFromBuffer(image)
  if (picture.isEmpty()) return null
  const { width, height } = picture.getSize()
  if (Math.max(width, height) <= maxSide) return null
  const resized = width >= height ? picture.resize({ width: maxSide, quality: 'good' }) : picture.resize({ height: maxSide, quality: 'good' })
  return image[0] === 0x89 ? resized.toPNG() : resized.toJPEG(88)
}

const isDev = !app.isPackaged
const isMac = process.platform === 'darwin'
const home = os.homedir()
/** 개발 중에는 프로젝트 루트, 패키징 후에는 실행 파일이 있는 폴더 */
const appRoot = isDev ? app.getAppPath() : path.dirname(app.getPath('exe'))

let tray: Tray | null = null

/**
 * Renderer 는 file:// 대신 전용 스킴(potato://app/…)으로 불러온다.
 * 고유한 출처(origin)가 생겨서 CSP 의 'self' 가 정확히 우리 번들만 가리키고,
 * 감자 PNG 의 알파 값을 캔버스로 읽을 수 있다(픽셀 단위 클릭 통과).
 */
const APP_SCHEME = 'potato'
const RENDERER_ROOT = path.join(__dirname, '../renderer')
protocol.registerSchemesAsPrivileged([{ scheme: APP_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true } }])

function serveRenderer(): void {
  protocol.handle(APP_SCHEME, (request) => {
    try {
      const url = new URL(request.url)
      const target = path.join(RENDERER_ROOT, decodeURIComponent(url.pathname))
      if (url.host !== 'app' || !isInside(target, RENDERER_ROOT)) return new Response('Not found', { status: 404 })
      return net.fetch(pathToFileURL(target).toString())
    } catch {
      return new Response('Not found', { status: 404 })
    }
  })
}

function resolveConfigPath(): string | null {
  const candidates = [
    process.env.POTATODESK_CONFIG,
    path.join(process.cwd(), 'config.yaml'),
    path.join(appRoot, 'config.yaml'),
    path.join(app.getPath('userData'), 'config.yaml')
  ].filter((candidate): candidate is string => typeof candidate === 'string' && candidate !== '')
  return candidates.find((candidate) => fs.existsSync(candidate)) ?? null
}

function createWindow(): BrowserWindow {
  const window = new BrowserWindow({
    // SPEC §4: 채팅창이 펼쳐졌을 때를 감안한 크기. 자리는 WindowPlacement 가 잡는다.
    width: WINDOW_WIDTH,
    height: WINDOW_MAX_HEIGHT,
    show: false,
    transparent: true,
    frame: false,
    alwaysOnTop: true,
    resizable: false,
    hasShadow: false,
    skipTaskbar: true,
    maximizable: false,
    minimizable: false,
    fullscreenable: false,
    backgroundColor: '#00000000',
    title: 'PotatoDesk',
    // macOS: 패널은 앱을 앞으로 끌어내지 않고 키 입력만 받는다. 그래서 채팅을 닫으면 쓰던 앱이 곧바로 입력을 이어받고
    // (Windows 의 blur 와 같은 결과), 전체 화면으로 쓰는 앱 위에도 뜬다.
    // acceptFirstMouse 가 없으면 다른 앱을 쓰다가 누른 첫 클릭은 창을 깨우는 데만 쓰여, 감자를 두 번 눌러야 뽑힌다.
    // enableLargerThanScreen 이 없으면 macOS 가 창의 위쪽 끝을 메뉴 막대 아래로 끌어내린다. 감자를 끄는 동안 창은
    // 높이를 그대로 둔 채 따라다녀서(placement.ts) 위쪽이 화면 밖으로 나가는데, 그게 막히면 감자를 화면 위쪽
    // (브라우저 창의 위쪽 테두리)까지 끌어 올릴 수 없다. 테두리 없는 창에 이 옵션을 주면 창이 말한 자리에 그대로 놓인다.
    ...(isMac ? { type: 'panel', acceptFirstMouse: true, enableLargerThanScreen: true } : {}),
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      // Electron 보안 원칙 (CLAUDE.md §3-1)
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
      spellcheck: false,
      backgroundThrottling: false,
      devTools: isDev
    }
  })

  window.setAlwaysOnTop(true, 'floating')
  // macOS: 데스크탑(Space)을 옮겨도, 전체 화면 앱에서도 감자가 따라온다.
  // Dock 아이콘은 이미 숨겨 두었으므로(아래 app.dock.hide) 프로세스 종류는 다시 바꾸지 않는다.
  if (isMac) window.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true })
  // 기본 상태: 투명 영역의 클릭은 뒤쪽 창으로 통과. Renderer 가 감자·채팅창 위에서만 해제한다.
  window.setIgnoreMouseEvents(true, { forward: true })
  window.once('ready-to-show', () => window.showInactive())

  // 창 안에서는 어떤 탐색도, 새 창도 허용하지 않는다.
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  window.webContents.on('will-navigate', (event) => event.preventDefault())

  if (isDev) {
    window.webContents.on('before-input-event', (_event, input) => {
      if (input.type === 'keyDown' && input.key === 'F12') window.webContents.toggleDevTools()
    })
  }

  if (isDev && process.env.ELECTRON_RENDERER_URL) void window.loadURL(process.env.ELECTRON_RENDERER_URL)
  else void window.loadURL(`${APP_SCHEME}://app/index.html`)
  return window
}

/**
 * 로컬 전용 원칙: Renderer 는 이 PC 밖으로 어떤 요청도 보내지 못한다.
 * (인터넷 도구의 요청은 Main 이 internet.ts · mail.ts 에 적힌 곳으로만 보낸다)
 */
function lockDownNetwork(): void {
  session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
  session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] }, (details, callback) => {
    let local = false
    try {
      local = ['localhost', '127.0.0.1', '[::1]'].includes(new URL(details.url).hostname)
    } catch {
      local = false
    }
    callback({ cancel: !local })
  })
}

function start(): void {
  const loaded = loadConfig(resolveConfigPath(), home)
  const { config } = loaded
  if (loaded.error) console.error(`[config] ${loaded.path} 을(를) 읽지 못해 기본값으로 시작합니다:\n${loaded.error}`)

  // 읽기 · 정리 · 새로 만들기의 범위 (SPEC §7)
  const allowedDirectories = config.security.allowedDirectories
  const outputDirectories = config.security.outputDirectories ?? allowedDirectories
  const readEverywhere = config.security.readAccess === 'everywhere'
  // 옮기기는 읽을 수 있는 곳 안에서만 넓힐 수 있다
  const moveEverywhere = readEverywhere && config.security.moveAccess === 'everywhere'
  // 사용자가 이름으로 부르는 폴더들의 실제 경로 (OneDrive 로 옮겨진 바탕화면·문서도 올바로 잡힌다)
  const knownFolders = (['desktop', 'documents', 'downloads', 'pictures', 'music', 'videos'] as const).flatMap((name) => {
    try {
      const dir = app.getPath(name)
      return fs.existsSync(dir) ? [dir] : []
    } catch {
      return []
    }
  })

  // 허용 폴더가 아직 없으면 만들어 둔다. (예: ~/Desktop/AI_Workspace)
  for (const dir of new Set([...allowedDirectories, ...outputDirectories])) {
    try {
      fs.mkdirSync(dir, { recursive: true })
    } catch (error) {
      console.error(`[config] 허용 폴더를 만들지 못했습니다: ${dir}`, error)
    }
  }

  // 인터넷을 쓰는 도구 (날씨 · 검색 · 메일). 밖으로 나가는 요청은 이 셋이 internet.ts · mail.ts 에 적힌 곳으로 보내는 것뿐이다.
  const internet = {
    weather: config.internet.weather.enabled,
    search: config.internet.search.enabled,
    email: config.internet.email.enabled
  }
  // 어떤 프로그램의 요청인지 숨기지 않고 밝힌다 (공개 서비스들의 사용 규칙)
  const http = createHttp({ userAgent: `PotatoDesk/${app.getVersion()} (local desktop assistant)` })
  const searchProvider = SEARCH_PROVIDERS[config.internet.search.provider](http, config.internet.search.region)
  // 검색 결과에 나온 주소들. 답 속의 링크를 눌렀을 때 바로 열어도 되는 주소인지 가리는 데 쓴다
  const links = new LinkBook()
  // 메일 계정은 사용자 데이터 폴더에, 비밀번호는 운영체제의 보관소로 암호화해서 둔다 (config.yaml 에는 적지 않는다)
  const mail = new MailAccountStore(
    path.join(app.getPath('userData'), 'mail-account.json'),
    {
      available: () => safeStorage.isEncryptionAvailable(),
      encrypt: (plain) => safeStorage.encryptString(plain),
      decrypt: (data) => safeStorage.decryptString(data)
    },
    (options) => {
      const transport = createTransport(options)
      return { verify: () => transport.verify(), sendMail: (message) => transport.sendMail(message), close: () => transport.close() }
    }
  )

  const logDir = process.env.POTATODESK_LOG_DIR || (isDev ? path.join(appRoot, 'logs') : path.join(app.getPath('userData'), 'logs'))
  const audit = new AuditLog(path.join(logDir, 'audit.log'))
  const guard = new Guard(
    {
      allowedDirectories,
      outputDirectories,
      readEverywhere,
      readBlocked: config.security.readBlockedPaths,
      moveEverywhere,
      // 운영체제 · 프로그램 · 앱 데이터 폴더의 파일은 옮기지 않는다. 홈 폴더 · 바탕화면 · 문서 같은 폴더는 통째로는 옮기지 않는다
      moveBlocked: normalizeReadBlocked(defaultMoveBlocked(process.platform, home), home),
      movePinned: normalizeReadBlocked([home, ...knownFolders], home),
      requireApprovalFor: config.security.requireApprovalFor,
      blockedCommands: config.security.blockedCommands,
      internet: {
        ...internet,
        defaultPlace: config.internet.weather.defaultPlace,
        mailSenders: () => mail.senders(),
        allowedRecipients: config.internet.email.allowedRecipients
      }
    },
    home
  )
  // MCP 서버에는 정리할 수 있는 폴더만 알려 준다. 그 밖을 읽는 일은 내장 도구가 맡는다. (쓰기에 대한 이중 방어)
  const mcp = new McpManager(config.mcpServers, {
    allowedDirectories,
    cwd: appRoot,
    home,
    clientVersion: app.getVersion(),
    // 함께 설치된 서버는 npx 를 거치지 않고 Electron 을 Node 로 돌려 바로 띄운다 (안 되면 설정의 명령으로 다시 띄운다)
    runtime: process.execPath
  })
  const llm = new OllamaClient({
    baseUrl: config.llm.baseUrl,
    model: config.llm.model,
    temperature: config.llm.temperature,
    numCtx: config.llm.numCtx,
    maxResponseTokens: config.llm.maxResponseTokens,
    think: config.llm.think,
    vision: config.llm.vision,
    keepAlive: config.llm.keepAlive
  })
  // 지금 모델이 이미지를 볼 수 있는가 (설정에 적지 않았으면 Ollama 에 물어본다). 볼 수 있을 때만 이미지 보기 도구를 내놓는다.
  // Ollama 가 아직 꺼져 있으면 알아낼 때까지 가끔 다시 묻는다.
  let canSeeImages = config.llm.vision ?? false
  const probeVision = async (): Promise<boolean> => {
    const answer = await llm.vision()
    if (answer !== null) canSeeImages = answer
    return answer !== null
  }
  void probeVision().then((known) => {
    if (known) return
    const retry = setInterval(() => void probeVision().then((done) => done && clearInterval(retry)), 15_000)
    app.once('before-quit', () => clearInterval(retry))
  })

  // 문서(PDF · 한글 · 오피스)에서 글 뽑기: 문서마다 따로 떨어진 스레드에서 한다 (오래 걸리거나 깨진 파일이 감자를 멈추지 않게)
  const documents = createWorkerReader((job) => createDocumentWorker({ workerData: job, resourceLimits: { maxOldGenerationSizeMb: DOCUMENT_WORKER_HEAP_MB } }))

  // 문서 색인(내용으로 찾기). 켜져 있으면 뒤에서 문서를 읽어 두고, 꺼져 있으면 남아 있는 색인(문서 글의 사본)을 지운다.
  const knowledgeDir = path.join(app.getPath('userData'), 'knowledge')
  let isChatting = (): boolean => false
  const knowledge =
    config.knowledge.enabled && !loaded.error
      ? new KnowledgeBase({
          dir: knowledgeDir,
          // 임베딩도 이 PC 의 Ollama 로만 한다 (로컬 전용 원칙)
          embedder: createOllamaEmbedder({ baseUrl: config.llm.baseUrl, model: config.knowledge.embeddingModel }),
          roots: () =>
            config.knowledge.directories.length > 0
              ? config.knowledge.directories.map((dir) => path.resolve(home, expandHome(dir.trim(), home)))
              : readEverywhere
                ? [home]
                : allowedDirectories,
          readWalk: (root) => guard.readWalk(root),
          canRead: (target) => guard.canRead(target),
          documents,
          busy: () => isChatting(),
          platform: process.platform,
          home,
          rescanMs: config.knowledge.rescanMinutes * 60_000,
          log: (line) => console.log(line)
        })
      : null
  if (knowledge === null) dropIndex(knowledgeDir)

  const tools = new ToolRegistry(
    guard,
    mcp,
    createBuiltinTools({
      platform: process.platform,
      home,
      allowedDirectories,
      outputDirectories,
      canRead: (target) => guard.canRead(target),
      readWalk: (root) => guard.readWalk(root),
      trash: (target) => shell.trashItem(target),
      internet: {
        weather: internet.weather ? (place, days, signal) => getWeather(place, days, http, signal) : undefined,
        search: internet.search ? (query, signal) => webSearch(query, searchProvider, config.internet.search.maxResults, signal, (hits) => links.remember(hits)) : undefined,
        email: internet.email ? (message, signal) => mail.send(message, signal) : undefined
      },
      // 이미지는 이 PC 의 Ollama 에만 보여 준다 (로컬 전용 원칙)
      image: {
        available: () => canSeeImages,
        describe: (image, question, signal) => llm.describeImage(image, question, signal),
        shrink: shrinkImage
      },
      documents,
      knowledge: knowledge
        ? { available: () => knowledge.available(), search: (query, name, signal) => knowledge.search(query, { name }, signal) }
        : undefined
    })
  )

  const window = createWindow()
  const send = (channel: string, payload: AgentEvent | ApprovalRequest | UiCommand): void => {
    if (!window.isDestroyed()) window.webContents.send(channel, payload)
  }

  // 감자가 사용자를 부르는 이름. 비어 있으면 채팅을 처음 열 때 감자가 물어보고, 대답은 config.yaml 에 저장된다.
  let userName = config.ui.userName
  const setUserName = (answer: unknown): UserNameResult => {
    const name = extractUserName(answer)
    if (name === '') return { ok: false, error: '이름을 알아듣지 못했어요. 불리고 싶은 이름만 적어 주세요.' }
    if (userNameLength(name) > USER_NAME_MAX) {
      return { ok: false, error: `이름이 너무 길어요. ${USER_NAME_MAX}자 안쪽으로 불리고 싶은 이름만 적어 주세요.` }
    }
    userName = name
    if (loaded.path && !loaded.error) writeUserName(loaded.path, name)
    return { ok: true, name }
  }

  const agent = new Agent({
    llm,
    tools,
    guard,
    audit,
    emit: (event) => send(IPC.agentEvent, event),
    requestApproval: (request) => send(IPC.approvalRequest, request),
    systemPrompt: () =>
      buildSystemPrompt({
        allowedDirectories,
        outputDirectories,
        readEverywhere,
        knownFolders,
        home,
        userName,
        internet,
        moveEverywhere,
        vision: canSeeImages,
        documents: true,
        knowledge: knowledge?.available() === true,
        platform: process.platform,
        now: new Date()
      }),
    maxToolIterations: config.llm.maxToolIterations,
    // 대화 기록의 글자 수 상한 (한국어·영어가 섞인 글은 토큰당 대략 2~3자). 이것만으로는 답을 쓸 자리가 남는다는 보장이 없어서,
    // 아래 contextTokens · maxResponseTokens 로 실제 토큰 수를 보고 한 번 더 덜어 낸다 (agent.ts 의 contextMessages).
    historyCharBudget: Math.round(config.llm.numCtx * 1.25),
    contextTokens: config.llm.numCtx,
    maxResponseTokens: config.llm.maxResponseTokens,
    home,
    // 어디든 읽을 수 있을 때만: 폴더를 말하지 않은 파일 찾기는 홈 폴더 아래 전체에서 한다
    searchRoot: readEverywhere ? home : undefined,
    // 보내 달라고 한 메일이 나가지 않았을 때, 계정이 없어서인지 가려 알려 주는 데 쓴다
    mailAccounts: () => mail.senders(),
    // 메일 글에 사용자를 부르는 호칭이 들어가는 것을 가려내는 데 쓴다
    callName: () => callName(userName),
    // 모델이 메모리에 남아 있는 동안(설정한 시간보다 1분 짧게 본다)에는 미리 깨우지 않는다
    modelStaysLoadedMs: Math.max(keepAliveMs(config.llm.keepAlive) - 60_000, 0)
  })

  // 감자의 크기와 자리 (감자를 끌어서 옮기거나 메뉴에서 크기를 바꾸면 config.yaml 에 저장된다)
  const placement = new WindowPlacement({
    window,
    scale: config.ui.potatoScale,
    position: config.ui.potatoPosition === 'auto' ? null : { x: config.ui.potatoPosition[0], y: config.ui.potatoPosition[1] },
    // 감자는 바닥이나 브라우저 창 위에만 선다. 다른 창은 자리만 읽고(제목 · 내용은 읽지 않는다) 어디에도 남기지 않는다.
    desktop: createDesktopWindows({
      platform: process.platform,
      pid: process.pid,
      // Windows 에서만 불린다 (screenToDipRect 는 Windows 에만 있다). macOS 의 창 좌표는 처음부터 Electron 과 같다.
      toDip: (rect) => screen.screenToDipRect(null, rect)
    }),
    perchApps: config.ui.perchApps,
    onPlant: () => send(IPC.command, { type: 'potato-plant' }),
    onChange: (overlay) => {
      send(IPC.command, { type: 'overlay-changed', overlay })
      if (tray) refreshTray()
    },
    onPersist: ({ scale, position }) => {
      if (!loaded.path || loaded.error) return
      writeUiSetting(loaded.path, 'potatoScale', String(scale))
      writeUiSetting(loaded.path, 'potatoPosition', position ? `[${position.x}, ${position.y}]` : '"auto"')
    }
  })

  let seasonOverride: SeasonOverride = config.ui.seasonOverride
  const setSeasonOverride = (value: SeasonOverride): SeasonOverride => {
    seasonOverride = value
    if (loaded.path && !loaded.error) writeSeasonOverride(loaded.path, value)
    refreshTray()
    send(IPC.command, { type: 'season-changed', seasonOverride })
    return seasonOverride
  }

  const openChat = (): void => {
    if (window.isDestroyed()) return
    window.show()
    window.focus()
    send(IPC.command, { type: 'open-chat' })
  }

  /** 부르는 이름을 다시 정한다: 채팅을 열고 감자가 이름을 물어본다 */
  const askName = (): void => {
    openChat()
    send(IPC.command, { type: 'ask-name' })
  }

  /** 메일 계정을 연결하거나 바꾼다: 채팅을 열고 입력 칸을 보여 준다 */
  const setupMail = (): void => {
    openChat()
    send(IPC.command, { type: 'mail-setup' })
  }

  const quit = (): void => {
    agent.abort()
    app.quit()
  }

  function refreshTray(): void {
    const season = resolveSeason(seasonOverride)
    const source = nativeImage.createFromPath(TRAY_ICONS[season])
    // macOS 의 메뉴 막대는 낮아서(약 22pt) 18pt 로 넣는다. 36px 그림을 2배율로 알려 주면 레티나 화면에서도 또렷하다.
    const icon = isMac
      ? nativeImage.createFromBuffer(source.resize({ width: 36, height: 36, quality: 'best' }).toPNG(), { scaleFactor: 2 })
      : source.resize({ width: 32, height: 32, quality: 'best' })
    if (!tray) {
      tray = new Tray(icon)
      tray.setToolTip('PotatoDesk')
      tray.on('click', openChat)
    } else {
      tray.setImage(icon)
    }
    const seasonItem = (value: SeasonOverride, label: string): Electron.MenuItemConstructorOptions => ({
      label,
      type: 'radio',
      checked: seasonOverride === value,
      click: () => void setSeasonOverride(value)
    })
    tray.setContextMenu(
      Menu.buildFromTemplate([
        { label: '감자 부르기', click: openChat },
        { type: 'separator' },
        {
          label: '계절 옷',
          submenu: [
            seasonItem('auto', `자동 (지금은 ${SEASON_LABEL[resolveSeason('auto')]})`),
            ...SEASONS.map((value) => seasonItem(value, SEASON_LABEL[value]))
          ]
        },
        {
          label: '감자 크기',
          submenu: TRAY_SCALES.map(([scale, label]) => ({
            label,
            type: 'radio' as const,
            checked: Math.abs(placement.state.potatoScale - scale) < 0.13,
            click: () => placement.setScale(scale)
          }))
        },
        { label: '감자를 원래 자리로', enabled: placement.state.moved, click: () => placement.resetPosition() },
        { label: '부르는 이름 바꾸기', click: askName },
        { label: mail.view().length > 0 ? '메일 계정 관리' : '메일 계정 연결', visible: internet.email, click: setupMail },
        { type: 'separator' },
        { label: '설정 파일 열기', enabled: loaded.path !== null, click: () => loaded.path && void shell.openPath(loaded.path) },
        { label: '감사 로그 폴더 열기', click: () => (fs.mkdirSync(logDir, { recursive: true }), void shell.openPath(logDir)) },
        { type: 'separator' },
        { label: 'PotatoDesk 종료', click: quit }
      ])
    )
  }

  /**
   * 사용자가 답 속의 링크를 눌렀다 → 기본 브라우저로 연다.
   * 검색 결과에 있던 주소와 사용자가 적은 주소는 바로, 그 밖의 주소는 화면에서 확인을 받은 뒤에(confirmed) 연다.
   */
  const openLink = async (href: unknown, confirmed: boolean): Promise<OpenLinkResult> => {
    const verdict = links.resolve(href, agent.userMessages())
    if (verdict.kind === 'refuse') return { ok: false, error: verdict.reason }
    if (verdict.kind === 'confirm' && !confirmed) return { ok: false, confirm: { url: verdict.url, host: verdict.host } }
    const entry = { tool: 'open_link', args: { url: verdict.url }, decision: verdict.kind === 'open' ? 'auto' : 'approved' } as const
    try {
      await shell.openExternal(verdict.url)
      audit.record({ ...entry, outcome: 'ok' })
      return { ok: true }
    } catch {
      audit.record({ ...entry, outcome: 'error' })
      return { ok: false, error: '브라우저를 열지 못했어요.' }
    }
  }

  registerIpc({
    window,
    agent,
    guard,
    llm,
    mcp,
    tools,
    bootstrap: () => ({
      version: app.getVersion(),
      platform: process.platform,
      seasonOverride,
      overlay: placement.state,
      userName,
      model: config.llm.model,
      allowedDirectories,
      outputDirectories,
      readEverywhere,
      internet,
      mail: mail.view(),
      configPath: loaded.path,
      configError: loaded.error
    }),
    setSeasonOverride,
    setUserName,
    connectMail: async (request) => {
      const result = await mail.connect(request)
      refreshTray()
      return result
    },
    disconnectMail: (address) => {
      const view = mail.disconnect(address)
      refreshTray()
      return view
    },
    openLink,
    warmModel: config.llm.warmUp,
    placement,
    quit
  })

  refreshTray()
  placement.apply()
  // 달이 바뀌어 계절이 넘어가면 트레이 아이콘도 따라간다.
  setInterval(refreshTray, 60 * 60 * 1000).unref()

  // 작업표시줄 위치·해상도가 바뀌면 감자 자리에 맞춰 창을 다시 놓는다
  const reposition = (): void => placement.apply()
  screen.on('display-metrics-changed', reposition)
  screen.on('display-added', reposition)
  screen.on('display-removed', reposition)

  app.on('second-instance', openChat)
  window.on('closed', () => agent.abort())
  // 문서 색인은 사용자가 감자와 이야기하지 않을 때 뒤에서 만든다
  isChatting = () => agent.busy
  knowledge?.start()
  app.on('before-quit', () => {
    placement.dispose()
    knowledge?.stop()
    agent.abort()
    void mcp.stop()
  })

  // MCP 서버는 미리 띄워 둔다. 실패해도 앱은 계속 뜬다 (채팅창에서 상태를 안내).
  void mcp.start()
}

if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  if (process.platform === 'win32') app.setAppUserModelId('com.potatodesk.app')
  if (isMac) {
    // 작업 표시줄에 뜨지 않는 Windows 판(skipTaskbar)처럼, Dock 과 ⌘Tab 에 나타나지 않는다. 감자와 메뉴 막대 아이콘으로 쓴다.
    app.dock?.hide()
    // macOS 의 편집 단축키(⌘C · ⌘V · ⌘A …)는 앱 메뉴의 항목을 거쳐 동작한다. 메뉴를 아예 없애면 채팅 입력창에
    // 붙여넣기가 되지 않으므로, 화면에는 보이지 않는(Dock 을 숨긴 앱은 메뉴 막대를 차지하지 않는다) 최소한의 메뉴를 둔다.
    Menu.setApplicationMenu(Menu.buildFromTemplate([{ label: 'PotatoDesk', submenu: [{ role: 'quit', label: 'PotatoDesk 종료' }] }, { role: 'editMenu' }]))
  } else {
    Menu.setApplicationMenu(null)
  }

  void app.whenReady().then(() => {
    lockDownNetwork()
    serveRenderer()
    start()
  })

  app.on('window-all-closed', () => app.quit())
  process.on('uncaughtException', (error) => console.error('[main] 처리되지 않은 오류:', error))
  process.on('unhandledRejection', (reason) => console.error('[main] 처리되지 않은 거부:', reason))
}


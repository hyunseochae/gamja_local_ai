/**
 * Windows: 감자를 "설치한 앱"처럼 쓰게 해 주는 바로가기 두 개를 만든다 (설치 파일 없이, 이 저장소의 빌드본을 그대로 띄운다).
 *
 *   npm run shortcuts          시작 메뉴 바로가기(앱 검색에 나온다) + 시작 프로그램 바로가기(로그인할 때 함께 켜진다)
 *   npm run shortcuts:remove   둘 다 지운다
 *
 * 바로가기는 이 저장소의 Electron 으로 이 폴더를 띄운다 — `npm run build` 로 만든 out/ 이 있어야 한다.
 * 저장소 폴더를 옮기면 다시 한 번 실행해 주면 된다. 만드는 것은 바로가기 두 개와 아이콘 파일 하나뿐이고, 레지스트리는 건드리지 않는다.
 *
 * Electron 으로 실행한다: 바로가기를 만드는 shell.writeShortcutLink 와 아이콘을 줄이는 nativeImage 가 Electron 에 있다.
 */
const { app, nativeImage, shell } = require('electron')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

/** 시작 메뉴에 보이는 이름. "potato" 로도 "감자" 로도 검색된다 */
const NAME = 'PotatoDesk 감자'
/** src/main/index.ts 의 app.setAppUserModelId 와 같은 값 (Windows 가 바로가기와 실행 중인 앱을 같은 것으로 본다) */
const APP_ID = 'com.potatodesk.app'
const ICON_SIZES = [16, 24, 32, 48, 64, 128, 256]

const repo = path.resolve(__dirname, '..')
const remove = process.argv.includes('--remove')

// 실행 중인 감자와 같은 사용자 데이터 폴더를 건드리지 않도록 임시 폴더를 쓴다
app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'potatodesk-shortcuts-')))

function fail(message) {
  console.error(message)
  app.exit(1)
}

/** PNG 여러 장을 .ico 하나로 묶는다 (Windows Vista 부터 .ico 안에 PNG 를 그대로 넣을 수 있다) */
function buildIco(images) {
  const header = Buffer.alloc(6)
  header.writeUInt16LE(1, 2)
  header.writeUInt16LE(images.length, 4)
  const entries = []
  let offset = 6 + 16 * images.length
  for (const { size, png } of images) {
    const entry = Buffer.alloc(16)
    // 256 은 0 으로 적는다
    entry.writeUInt8(size >= 256 ? 0 : size, 0)
    entry.writeUInt8(size >= 256 ? 0 : size, 1)
    entry.writeUInt16LE(1, 4)
    entry.writeUInt16LE(32, 6)
    entry.writeUInt32LE(png.length, 8)
    entry.writeUInt32LE(offset, 12)
    entries.push(entry)
    offset += png.length
  }
  return Buffer.concat([header, ...entries, ...images.map((image) => image.png)])
}

app.whenReady().then(() => {
  if (process.platform !== 'win32') return fail('이 스크립트는 Windows 에서만 씁니다.')

  const programs = path.join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs')
  const links = [path.join(programs, `${NAME}.lnk`), path.join(programs, 'Startup', `${NAME}.lnk`)]
  const iconDir = path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'PotatoDesk')
  const iconFile = path.join(iconDir, 'PotatoDesk.ico')

  if (remove) {
    for (const file of [...links, iconFile]) {
      if (fs.existsSync(file)) {
        fs.rmSync(file)
        console.log(`지웠습니다: ${file}`)
      }
    }
    if (fs.existsSync(iconDir) && fs.readdirSync(iconDir).length === 0) fs.rmdirSync(iconDir)
    console.log('시작 메뉴와 시작 프로그램에서 감자를 뺐습니다. (켜져 있는 감자는 그대로입니다)')
    return app.exit(0)
  }

  if (!fs.existsSync(path.join(repo, 'out', 'main', 'index.js'))) {
    return fail('빌드본(out/)이 없습니다. 먼저 `npm run build` 를 실행해 주세요.')
  }

  // 아이콘: resources/icon.png 를 크기별로 줄여 .ico 로 묶는다
  const source = nativeImage.createFromPath(path.join(repo, 'resources', 'icon.png'))
  if (source.isEmpty()) return fail('resources/icon.png 를 읽지 못했습니다.')
  fs.mkdirSync(iconDir, { recursive: true })
  fs.writeFileSync(iconFile, buildIco(ICON_SIZES.map((size) => ({ size, png: source.resize({ width: size, height: size, quality: 'best' }).toPNG() }))))

  for (const file of links) {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const ok = shell.writeShortcutLink(file, fs.existsSync(file) ? 'replace' : 'create', {
      // 이 스크립트를 돌리고 있는 바로 그 Electron (node_modules/electron/dist/electron.exe)
      target: process.execPath,
      args: `"${repo}"`,
      cwd: repo,
      description: 'PotatoDesk — 내 PC 안에서 도는 감자 비서',
      icon: iconFile,
      iconIndex: 0,
      appUserModelId: APP_ID
    })
    if (!ok) return fail(`바로가기를 만들지 못했습니다: ${file}`)
    console.log(`만들었습니다: ${file}`)
  }
  console.log(`\n시작 메뉴에서 "${NAME}" 로 찾을 수 있고, 다음에 로그인할 때부터 함께 켜집니다.`)
  console.log('끄려면: npm run shortcuts:remove  (또는 Windows 설정 → 앱 → 시작 프로그램에서 끄기)')
  app.exit(0)
})

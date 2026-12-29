/**
 * 파일의 종류와 그 확장자.
 * 폴더 정리의 기본 분류(organize_files)이고, "사진 파일 모두" 처럼 종류로 파일을 고르거나 찾을 때(move_files · search_files)도 쓴다.
 */
export interface FileKind {
  /** 정리할 때 만드는 폴더 이름 */
  folder: string
  /** 이 종류를 가리키는 말 (띄어쓰기 없이, 소문자) */
  words: readonly string[]
  extensions: readonly string[]
}

export const FILE_KINDS: readonly FileKind[] = [
  {
    folder: '사진',
    words: ['사진', '이미지', '그림', 'photo', 'photos', 'image', 'images', 'picture', 'pictures'],
    extensions: ['jpg', 'jpeg', 'png', 'gif', 'bmp', 'webp', 'heic', 'heif', 'svg', 'tif', 'tiff', 'ico', 'psd', 'raw']
  },
  { folder: '동영상', words: ['동영상', '영상', '비디오', 'video', 'videos', 'movie', 'movies'], extensions: ['mp4', 'mkv', 'avi', 'mov', 'wmv', 'webm', 'flv', 'm4v'] },
  { folder: '음악', words: ['음악', '노래', '음원', '오디오', 'music', 'audio', 'song', 'songs'], extensions: ['mp3', 'wav', 'flac', 'm4a', 'aac', 'ogg', 'wma'] },
  {
    folder: '문서',
    words: ['문서', 'document', 'documents'],
    extensions: ['pdf', 'doc', 'docx', 'hwp', 'hwpx', 'xls', 'xlsx', 'ppt', 'pptx', 'pages', 'numbers', 'key', 'txt', 'md', 'csv', 'rtf', 'odt', 'ods', 'odp', 'epub', 'json', 'xml']
  },
  { folder: '압축 파일', words: ['압축', 'archive', 'archives'], extensions: ['zip', '7z', 'rar', 'tar', 'gz', 'tgz', 'bz2', 'xz', 'alz', 'egg'] },
  { folder: '설치 파일', words: ['설치', 'installer', 'installers'], extensions: ['exe', 'msi', 'msix', 'apk', 'dmg', 'pkg', 'iso', 'deb', 'rpm'] }
]

/**
 * 종류를 가리키는 말이면 그 종류의 확장자들을 돌려준다 ("사진" · "사진 파일" · "이미지들" · "images" → jpg · png …).
 * 종류를 가리키는 말이 아니면 null.
 */
export function extensionsOfKind(text: string): readonly string[] | null {
  const key = text
    .normalize('NFC')
    .toLowerCase()
    .replace(/[\s_\-.]+/g, '')
    .replace(/(파일들|파일|들|files?)$/, '')
  if (key === '') return null
  return FILE_KINDS.find((kind) => kind.words.includes(key))?.extensions ?? null
}

/**
 * 글 속에서 파일의 종류를 가리키는 말을 찾아 그 확장자들을 돌려준다 ("다운로드에 있는 사진 전부 보여줘" → jpg · png …). 없으면 null.
 * "사진 폴더" · "문서 폴더" 처럼 폴더를 부르는 이름은 종류로 치지 않는다.
 */
export function kindMentioned(text: string): readonly string[] | null {
  const plain = text.normalize('NFC').toLowerCase()
  for (const kind of FILE_KINDS) {
    for (const word of kind.words) {
      const pattern = /^[a-z]+$/.test(word) ? new RegExp(`(?<![a-z])${word}(?![a-z])(?!\\s*(?:폴더|folder))`) : new RegExp(`${word}(?!\\s*폴더)`)
      if (pattern.test(plain)) return kind.extensions
    }
  }
  return null
}

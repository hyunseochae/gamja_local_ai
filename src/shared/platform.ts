/** 운영체제에 따라 달라지는 말. Main · Renderer 가 함께 쓴다. */

/** 사용자에게 이 컴퓨터를 부르는 이름: Mac 에서는 "이 Mac", 그 밖에서는 "이 PC" */
export function deviceName(platform: string): string {
  return platform === 'darwin' ? 'Mac' : 'PC'
}

/** IPC 채널 이름. Renderer 는 preload(contextBridge)를 통해서만 이 채널들을 쓴다. */
export const IPC = {
  setIgnoreMouseEvents: 'window:set-ignore-mouse-events',
  cursor: 'window:cursor',
  releaseFocus: 'window:release-focus',
  dragStart: 'window:drag-start',
  dragEnd: 'window:drag-end',
  resetPosition: 'window:reset-position',
  bootstrap: 'app:bootstrap',
  health: 'app:health',
  quit: 'app:quit',
  setSeasonOverride: 'ui:set-season-override',
  setPotatoScale: 'ui:set-potato-scale',
  setUserName: 'ui:set-user-name',
  mailConnect: 'mail:connect',
  mailDisconnect: 'mail:disconnect',
  openLink: 'ui:open-link',
  command: 'ui:command',
  send: 'agent:send',
  warm: 'agent:warm',
  abort: 'agent:abort',
  reset: 'agent:reset',
  agentEvent: 'agent:event',
  // SPEC §6 HITL 플로우
  approvalRequest: 'agent:approval-request',
  approvalResponse: 'agent:approval-response'
} as const

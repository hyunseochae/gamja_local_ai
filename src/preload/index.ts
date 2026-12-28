/**
 * Preload — Renderer 에 노출하는 유일한 통로.
 * ipcRenderer 자체는 넘기지 않고, 정해진 채널만 감싼 함수들을 window.potato 로 내보낸다.
 */
import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'
import { IPC } from '@shared/ipc'
import type { AgentEvent, ApprovalRequest, CursorPoint, PotatoApi, SeasonOverride, UiCommand } from '@shared/types'

function subscribe<T>(channel: string, listener: (payload: T) => void): () => void {
  const handler = (_event: IpcRendererEvent, payload: T): void => listener(payload)
  ipcRenderer.on(channel, handler)
  return () => {
    ipcRenderer.removeListener(channel, handler)
  }
}

const api: PotatoApi = {
  setIgnoreMouseEvents: (ignore) => ipcRenderer.send(IPC.setIgnoreMouseEvents, ignore),
  releaseFocus: () => ipcRenderer.send(IPC.releaseFocus),
  getBootstrap: () => ipcRenderer.invoke(IPC.bootstrap),
  getHealth: () => ipcRenderer.invoke(IPC.health),
  setSeasonOverride: (value: SeasonOverride) => ipcRenderer.invoke(IPC.setSeasonOverride, value),
  setPotatoScale: (scale) => ipcRenderer.send(IPC.setPotatoScale, scale),
  setUserName: (answer) => ipcRenderer.invoke(IPC.setUserName, answer),
  connectMail: (request) => ipcRenderer.invoke(IPC.mailConnect, request),
  disconnectMail: (address) => ipcRenderer.invoke(IPC.mailDisconnect, address),
  openLink: (href, confirmed) => ipcRenderer.invoke(IPC.openLink, href, confirmed === true),
  startDrag: () => ipcRenderer.send(IPC.dragStart),
  endDrag: () => ipcRenderer.send(IPC.dragEnd),
  resetPosition: () => ipcRenderer.send(IPC.resetPosition),
  sendMessage: (text) => ipcRenderer.invoke(IPC.send, text),
  warmModel: () => ipcRenderer.send(IPC.warm),
  abort: () => ipcRenderer.send(IPC.abort),
  resetConversation: () => ipcRenderer.send(IPC.reset),
  respondApproval: (requestId, approved, edits) => ipcRenderer.send(IPC.approvalResponse, requestId, approved, approved ? edits : undefined),
  quit: () => ipcRenderer.send(IPC.quit),
  onAgentEvent: (listener) => subscribe<AgentEvent>(IPC.agentEvent, listener),
  onApprovalRequest: (listener) => subscribe<ApprovalRequest>(IPC.approvalRequest, listener),
  onCommand: (listener) => subscribe<UiCommand>(IPC.command, listener),
  onCursor: (listener) => subscribe<CursorPoint>(IPC.cursor, listener)
}

contextBridge.exposeInMainWorld('potato', api)

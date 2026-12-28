/**
 * 문서 읽기 일꾼의 시작점 — 스레드 하나가 문서 하나를 읽고 답을 보낸 뒤 끝난다 (documentReader.ts 가 띄운다).
 */
import { parentPort, workerData } from 'node:worker_threads'
import { runDocumentJob, type DocumentJob } from './documentReader'

void runDocumentJob(workerData as DocumentJob).then((reply) => parentPort?.postMessage(reply))

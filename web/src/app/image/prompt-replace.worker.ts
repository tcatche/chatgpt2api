// 仅接收提示词文本。复杂正则可由主线程超时终止，不影响生图轮询。
import { applyReplacementRules, type ReplacementResult, type ReplacementRule } from "./prompt-replace";

export type { ReplacementResult, ReplacementRule };
export type WorkerMessage = { ready: true } | ReplacementResult;

self.onmessage = ({ data }: MessageEvent<{ prompts: string[]; rules: ReplacementRule[] }>) => {
  self.postMessage(applyReplacementRules(data.prompts, data.rules));
};

// Turbopack 会在异步 chunk 注册后才执行本模块，必须先发就绪握手，避免主线程首条 postMessage 丢失。
self.postMessage({ ready: true });

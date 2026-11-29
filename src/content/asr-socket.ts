/**
 * The extension's end of `/v1/asr/stream` (doc/29 §4.8).
 *
 * The token travels as the WebSocket subprotocol, which is the only header a browser lets a
 * WebSocket carry, and is what the server reads it from.
 */

import { API_BASE, loadAuthToken } from '../shared/api';
import type { AsrResult, AsrSession } from './live-subtitles';

interface ServerMessage {
  type?: string;
  text?: string;
  code?: string;
  /** Milliseconds of audio sent, on one timeline across the server's own task rotation. */
  endTime?: number;
}

export interface AsrSocketHandlers {
  onResult: (result: AsrResult) => void;
  onError: (code: string) => void;
}

/**
 * Opens a recognition session. Resolves once the socket is open, so the caller does not start
 * reading the stream before there is anywhere to send it.
 */
export async function openAsrSocket(handlers: AsrSocketHandlers): Promise<AsrSession> {
  if (!API_BASE) throw new Error('No backend configured');
  const token = await loadAuthToken();
  if (!token) throw new Error('Not signed in');
  const socket = new WebSocket(`${API_BASE.replace(/^http/, 'ws')}/v1/asr/stream`, token);
  socket.binaryType = 'arraybuffer';

  await new Promise<void>((resolve, reject) => {
    socket.addEventListener('open', () => resolve(), { once: true });
    socket.addEventListener('error', () => reject(new Error('ASR connection failed')), { once: true });
  });
  socket.send(JSON.stringify({ type: 'start', sampleRate: 16_000 }));

  socket.addEventListener('message', (event: MessageEvent) => {
    if (typeof event.data !== 'string') return;
    let message: ServerMessage;
    try {
      message = JSON.parse(event.data) as ServerMessage;
    } catch {
      return;
    }
    // A refusal carries its reason (PRO_REQUIRED, QUOTA_EXCEEDED) so the page can say what is on
    // offer rather than looking broken.
    if (message.type === 'error') return handlers.onError(message.code ?? 'PROVIDER_UNAVAILABLE');
    if (message.type !== 'partial' && message.type !== 'final') return;
    if (!message.text) return;
    handlers.onResult({ text: message.text, final: message.type === 'final', endTimeMs: message.endTime });
  });
  let closed = false;
  // A deliberate stop is not a disconnect worth reporting, so the flag is checked here rather
  // than trying to unregister this listener on the way out.
  socket.addEventListener('close', () => { if (!closed) handlers.onError('DISCONNECTED'); }, { once: true });

  return {
    send(pcm) {
      if (closed || socket.readyState !== WebSocket.OPEN) return;
      // The view, not its buffer: a view that does not span its whole buffer would otherwise send
      // whatever else is in there as audio.
      socket.send(pcm);
    },
    close() {
      if (closed) return;
      closed = true;
      try { socket.send(JSON.stringify({ type: 'stop' })); } catch { /* already gone */ }
      socket.close();
    },
  };
}

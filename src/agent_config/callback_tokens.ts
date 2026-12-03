import { log } from '../session_logging/log';

let tokenSeq = 0;
/** Short, unique-per-run handle for a pending interaction. */
export function nextToken(): string {
  return (++tokenSeq).toString(36);
}

/** Telegram's hard cap on inline-button callback_data. Exceeding it rejects the whole message. */
export const CALLBACK_DATA_LIMIT = 64;

/**
 * Guard callback_data against the 64-byte cap.
 *
 * Over the limit Telegram rejects the entire sendMessage with
 * BUTTON_DATA_INVALID — so one oversized button silently costs the user the
 * message it was attached to. That is how an unanswerable permission prompt
 * wedged a whole session. Fail loudly here instead.
 */
export function cb(data: string): string {
  const bytes = Buffer.byteLength(data, 'utf8');
  if (bytes > CALLBACK_DATA_LIMIT) {
    log.error('relay', `callback_data is ${bytes} bytes (limit ${CALLBACK_DATA_LIMIT}): ${data}`);
  }
  return data;
}

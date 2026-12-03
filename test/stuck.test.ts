import { beforeEach, describe, expect, test } from 'bun:test';

process.env.TELEGRAM_BOT_TOKEN = 'test-token';
process.env.TELEGRAM_ALLOWED_CHAT_IDS = '111';

const { Relay } = await import('../src/relay.ts');
const {
  busySessions,
  sessionBusy,
  sessionHasOpenTool,
  sessionWorkAt,
} = await import('../src/session_management/session_watchdog.ts');
const { OpencodeHttpError } = await import('../src/opencode_config/opencode.ts');

/**
 * Stand-in for the parts of grammy's Bot the relay paths touch. The stuck-turn
 * watchdog reads only the relay's module state; the bot plumbing is asserted
 * indirectly, by what the relay records.
 */
function fakeBot() {
  return {
    api: {
      sendMessage: async (_chatId: number | string, _text: string) => ({ message_id: 1 }),
      sendDocument: async () => ({}),
      editMessageText: async () => ({}),
      editMessageReplyMarkup: async () => ({}),
    },
  } as any;
}

const relay = () => new Relay(fakeBot());
const SID = (name: string) => `ses_stuck_${name}`;

const statusEvent = (sessionID: string, type: string) =>
  relay().handle({
    type: 'session.status',
    properties: { sessionID, status: { type } },
  } as any);

const partWith = (r: any, sessionID: string, p: any) =>
  r.handle({
    type: 'message.part.updated',
    properties: { sessionID, part: p },
  } as any);

/** A message.part.updated applied to a fresh relay (single-part assertions). */
const part = (sessionID: string, p: any) => partWith(relay(), sessionID, p);

beforeEach(() => {
  busySessions.clear();
});

describe('OpencodeHttpError.isBusy', () => {
  test('true only for a 409 whose body says the session is busy', () => {
    expect(
      new OpencodeHttpError(409, 'POST', '/session/x/shell', 'Session is busy: ses_x').isBusy,
    ).toBe(true);
    // A 409 for some other reason, or the right words on the wrong status, is
    // not the busy condition and must not be treated as it.
    expect(new OpencodeHttpError(409, 'POST', '/session/x/shell', 'model not found').isBusy).toBe(false);
    expect(new OpencodeHttpError(404, 'POST', '/session/x/shell', 'Session is busy').isBusy).toBe(false);
    expect(new OpencodeHttpError(500, 'POST', '/session/x/shell', 'boom').isBusy).toBe(false);
  });
});

describe('busy set tracking', () => {
  test('session.status busy adds, idle removes', async () => {
    const sid = SID('add-remove');
    await statusEvent(sid, 'busy');
    expect(sessionBusy(sid)).toBe(true);
    await statusEvent(sid, 'idle');
    expect(sessionBusy(sid)).toBe(false);
  });

  test('retry leaves the flag alone — the runner is still busy between attempts', async () => {
    // The failure mode recorded for the Moonshot wedge: the provider keeps
    // refusing the stream, and the server publishes `retry` status flips that
    // would satisfy a count-based watchdog. The busy flag must survive them.
    const sid = SID('retry');
    await statusEvent(sid, 'busy');
    await statusEvent(sid, 'retry');
    expect(sessionBusy(sid)).toBe(true);
    await statusEvent(sid, 'idle');
    expect(sessionBusy(sid)).toBe(false);
  });

  test('session.idle clears the flag', async () => {
    const sid = SID('idle-event');
    await statusEvent(sid, 'busy');
    await relay().handle({ type: 'session.idle', properties: { sessionID: sid } } as any);
    expect(sessionBusy(sid)).toBe(false);
  });

  test('session.error clears the flag', async () => {
    const sid = SID('error');
    await statusEvent(sid, 'busy');
    await relay().handle({
      type: 'session.error',
      properties: { sessionID: sid, error: { name: 'ProviderError' } },
    } as any);
    expect(sessionBusy(sid)).toBe(false);
  });
});

describe('work tracking (the stuck-turn watchdog baseline)', () => {
  test('a wedged run is busy with no work — the baseline stays stale', async () => {
    // The exact incident shape: prompt submitted, nothing ever streamed back.
    // No parts, no error, no idle — the session just sits busy.
    const sid = SID('wedged');
    await statusEvent(sid, 'busy');
    expect(sessionBusy(sid)).toBe(true);
    expect(sessionWorkAt(sid)).toBeUndefined();
  });

  test('the skipped user echo does NOT count as work', async () => {
    // The echo is the one part guaranteed to stream even for a run that will
    // never do real work — counting it would blind the watchdog permanently.
    const sid = SID('echo');
    await part(sid, { type: 'text', id: 'u1', text: 'Hi' });
    expect(sessionWorkAt(sid)).toBeUndefined();
  });

  test('assistant text after the echo counts as work', async () => {
    const sid = SID('assistant');
    const r = relay();
    await partWith(r, sid, { type: 'text', id: 'u1', text: 'Hi' });
    await partWith(r, sid, { type: 'text', id: 'a1', text: 'Replying...' });
    expect(sessionWorkAt(sid)).toBeGreaterThan(0);
  });

  test('a live tool lets the watchdog know something is actually running', async () => {
    // A long `!cmd` (sleep 600) streams a `running` tool part and then silence.
    // That is legitimately quiet for minutes and must never be auto-aborted.
    const sid = SID('tool');
    await part(sid, {
      type: 'tool', tool: 'bash', id: 't1', callID: 'call_1',
      state: { status: 'running', input: { command: 'sleep 600' } },
    });
    expect(sessionHasOpenTool(sid)).toBe(true);

    await part(sid, {
      type: 'tool', tool: 'bash', id: 't1', callID: 'call_1',
      state: { status: 'completed', input: { command: 'sleep 600' }, output: 'done' },
    });
    expect(sessionHasOpenTool(sid)).toBe(false);
  });

  test('concurrent tools do not clear each other', async () => {
    const sid = SID('concurrent');
    await part(sid, { type: 'tool', tool: 'bash', id: 't1', state: { status: 'running' } });
    await part(sid, { type: 'tool', tool: 'bash', id: 't2', state: { status: 'running' } });
    await part(sid, { type: 'tool', tool: 'bash', id: 't1', state: { status: 'completed' } });
    expect(sessionHasOpenTool(sid)).toBe(true);
    await part(sid, { type: 'tool', tool: 'bash', id: 't2', state: { status: 'completed' } });
    expect(sessionHasOpenTool(sid)).toBe(false);
  });
});
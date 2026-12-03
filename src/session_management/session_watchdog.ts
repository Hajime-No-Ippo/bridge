/**
 * Live per-session run state, mirrored from the event stream.
 *
 * The server's runner state (Idle | Running | Shell) is in-memory only, and the
 * announcement is asymmetric: `session.status` busy publishes when a run starts,
 * and `session.status` idle + `session.idle` when it ends or is aborted.
 * `busySessions` mirrors that so the bridge can distinguish "the prompt queued
 * behind a wedged run that still holds this session" from "the session is idle
 * and the hang is somewhere else entirely." Consumed by the stuck-turn watchdog
 * in src/bot.ts.
 */
export const busySessions = new Set<string>();

/**
 * Last time a session produced actionable evidence that its run is advancing.
 *
 * `lastWorkAt` is bumped ONLY by proof of forward motion: an assistant text
 * part (after the user-echo skip), a relayed tool part, a permission/question
 * prompt, or the run ending. It is deliberately NOT bumped by `session.status`
 * busy (a state flip is not work) or by the skipped user echo — so a run wedged
 * before emitting anything leaves this stale, and the watchdog's baseline
 * comparison in bot.ts detects it.
 */
export const lastWorkAt = new Map<string, number>();

/**
 * Tools currently executing per session, keyed by part id.
 *
 * A long-running `!cmd` or agent tool can legitimately emit nothing for many
 * minutes; auto-aborting that would kill user-initiated work. The watchdog
 * skips any session with a live tool, and only a run that is busy but has
 * produced neither a tool nor a text part is treated as wedged.
 */
export const openTools = new Map<string, Map<string, { toolId: string }>>();

/** Last time a session showed work, or undefined if it never has (this run). */
export function sessionWorkAt(sessionID: string): number | undefined {
  return lastWorkAt.get(sessionID);
}

/** True while the server reports the session's runner as busy. */
export function sessionBusy(sessionID: string): boolean {
  return busySessions.has(sessionID);
}

/** True while a tool (e.g. a long `!cmd`) is actually executing in the session. */
export function sessionHasOpenTool(sessionID: string): boolean {
  return openTools.get(sessionID)?.size ? true : false;
}

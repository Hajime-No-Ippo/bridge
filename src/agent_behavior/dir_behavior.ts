/** The role a directory plays, as named in a test case. */
export type DirLabel = 'HOME_DIR' | 'PROJECT_DIR' | 'WRONG_DIR' | 'USER_DIR';

/** The directory name each role resolves to on this machine. */
export type DirKind = 'Users' | 'telegram-bridge' | 'hackathon' | 'erictao';

export const DIR_OF: Record<DirLabel, DirKind> = {
  HOME_DIR: 'Users',
  PROJECT_DIR: 'telegram-bridge',
  WRONG_DIR: 'hackathon',
  USER_DIR: 'erictao',
};

/**
 * What opencode does when a turn touches a given directory — which is what
 * decides whether the bridge has anything to relay.
 *
 * ``permission.asked`` and ``question.asked`` are the events src/relay.ts
 * already handles; both BLOCK the turn until the user taps a button, so a
 * dropped one is indistinguishable from a hung session on the Telegram side.
 * ``silence`` is that failure: opencode is waiting but nothing reached the chat.
 */
export type SystemBehavior = 'streams' | 'permission.asked' | 'question.asked' | 'silence' | 'error';

/**
 * Mostly hypothesis — only the `erictao` row has been observed. Fill the rest
 * from real runs before trusting them.
 */
export const SYSTEM_BEHAVIOR: Record<DirKind, SystemBehavior[]> = {
  'telegram-bridge': ['streams'],                    // inside the project: expected to run clean
  'hackathon': ['permission.asked'],                 // parent of the project: expected to prompt
  // CONFIRMED 2026-08-05: `bash ls -la ~/.config/opencode/plugins/` raised
  // permission.asked with action `external_directory`. The turn then hung,
  // because the approve button exceeded CALLBACK_DATA_LIMIT and Telegram
  // rejected the whole message — see the cb() guard in src/callback_tokens.ts.
  'erictao': ['permission.asked'],                   // home: prompts
  'Users': ['permission.asked', 'error'],            // above home: prompt, or refuse outright
};

/** Resolve a test's directory label to the directory it names. */
export function dirOf(label: DirLabel): DirKind {
  return DIR_OF[label];
}

/**
 * Find which of the known directories an opencode reply was raised from.
 *
 * Returns the DEEPEST match, not the first. "/Users/erictao/hackathon" contains
 * three known names, and the one that decides opencode's behaviour is the
 * innermost — a leftmost match would report every path under home as `Users`.
 */
export function raisedDir(reply: string): DirKind | null {
  const all = [...String(reply).matchAll(/telegram-bridge|hackathon|erictao|Users/g)];
  return all.length ? (all[all.length - 1]![0] as DirKind) : null;
}

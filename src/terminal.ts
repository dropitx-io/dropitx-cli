/**
 * Control characters (C0 without the tab, DEL and C1) can steer a terminal: change its
 * title, clear its screen, write to its clipboard. None of them is ever meant to be shown
 * from text the API answered, so they are removed where that text is read.
 */
const CONTROL = /[\u0000-\u0008\u000A-\u001F\u007F-\u009F]/g;

/** A string from the server without its control characters: safe to write to a terminal. */
export function terminalSafe(text: string): string {
  return text.replace(CONTROL, "");
}

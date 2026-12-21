/** The live poller stops on a step editor so a refresh cannot replace the draft revision the page is editing. */
export function pollPausesForEditor(pathname: string): boolean {
  return /\/steps\/[^/]+\/?$/.test(pathname);
}

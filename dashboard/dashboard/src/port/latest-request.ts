export function beginRequest(counter: { current: number }): number {
  counter.current += 1;
  return counter.current;
}

export function isCurrentRequest(counter: { current: number }, token: number): boolean {
  return counter.current === token;
}

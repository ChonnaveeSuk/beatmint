/**
 * Asks again and again, quietly, until the answer is there or the time is up. An error
 * counts as "not yet" (a node that has not seen the transaction, a rate limit): nothing is
 * shown or thrown. Returns null when the time ran out. The first ask is immediate.
 */
export async function askUntil<T>(
  ask: () => Promise<T | null | undefined | false>,
  forMs: number,
  everyMs: number,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now: () => number = Date.now,
): Promise<T | null> {
  const until = now() + forMs
  for (;;) {
    const answer = await ask().catch(() => null)
    if (answer) return answer
    if (now() + everyMs > until) return null
    await sleep(everyMs)
  }
}

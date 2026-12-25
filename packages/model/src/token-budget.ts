// Advisory, per credential. A provider may expose a different bucket for
// each model. Keep only the most recent one and never gate foreground work.
interface Observation {
  model: string;
  at: number;
  limit: number;
  remaining: number;
  resetMs: number;
}

export class TokenBudget {
  private latest?: Observation;
  private readonly pending = new Set<{ model: string; tokens: number }>();

  reserve(model: string, tokens: number, speculative = false) {
    const entry = { model, tokens };
    this.pending.add(entry);
    return (headers?: Headers) => {
      if (!this.pending.delete(entry) || !headers) return;
      const now = Date.now();
      const limit = Number(headers.get('x-ratelimit-limit-tokens'));
      const left = headers.get('x-ratelimit-remaining-tokens');
      const remaining = Number(left);
      // A short summary can report a nearly full bucket while long requests
      // are still throttled. Do not let it relax a live foreground estimate.
      const prior = this.latest;
      if (speculative && prior && this.hasHint(prior.model, now)) {
        if (model !== prior.model) return;
        const rate = (prior.limit - prior.remaining) / prior.resetMs;
        const leftAfter = Math.max(0, Math.floor(prior.remaining + rate * (now - prior.at)) - tokens);
        if (limit !== prior.limit || !left?.trim() || remaining > leftAfter) {
          this.latest = {
            model,
            at: now,
            limit: prior.limit,
            remaining: leftAfter,
            resetMs: Math.min(60_000, Math.ceil((prior.limit - leftAfter) / rate)),
          };
          return;
        }
      }
      if (Number.isSafeInteger(limit) && limit > 0 && remaining === limit) {
        if (this.latest?.model === model) delete this.latest;
        return;
      }
      const reset = /^(?:(\d+)m)?(?:(\d+(?:\.\d+)?)s)?(?:(\d+)ms)?$/.exec(
        headers.get('x-ratelimit-reset-tokens') ?? '',
      );
      const resetMs =
        reset &&
        Math.ceil(Number(reset[1] ?? 0) * 60000 + Number(reset[2] ?? 0) * 1000 + Number(reset[3] ?? 0));
      if (
        !Number.isSafeInteger(limit) ||
        limit <= 0 ||
        !left?.trim() ||
        !Number.isSafeInteger(remaining) ||
        remaining < 0 ||
        remaining >= limit ||
        !resetMs ||
        resetMs > 60000
      )
        return;
      this.latest = { model, at: now, limit, remaining, resetMs };
    };
  }

  hasHint(model: string, now: number) {
    const hint = this.latest;
    return hint?.model === model && now >= hint.at && now < hint.at + hint.resetMs;
  }

  retryAt(model: string, tokens: number, now: number) {
    const hint = this.latest;
    if (!hint || !this.hasHint(model, now)) return;
    const { limit, remaining, resetMs, at } = hint;
    let demand = tokens;
    for (const entry of this.pending) if (entry.model === model) demand += entry.tokens;
    // Allow a small handoff to use spare capacity, but keep a margin for
    // foreground traffic proportional to the speculative input.
    demand += Math.min(tokens, Math.floor(limit / 4));
    if (demand <= remaining) return;
    const availableAt =
      at + Math.ceil((resetMs * (Math.min(limit, demand) - remaining)) / (limit - remaining));
    if (availableAt > now) return availableAt;
  }
}

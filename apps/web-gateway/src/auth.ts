import { timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { newToken, validToken } from './state.js';

const bootstrapLifetimeMs = 5 * 60_000;
const sessionLifetimeMs = 12 * 60 * 60_000;

class Tokens {
  private readonly entries = new Map<string, number>();

  constructor(
    private readonly lifetimeMs: number,
    private readonly capacity: number,
    private readonly now: () => number,
  ) {}

  issue(): string {
    const now = this.now();
    for (const [token, expires] of this.entries) {
      if (expires > now && this.entries.size < this.capacity) break;
      this.entries.delete(token);
    }
    const token = newToken();
    this.entries.set(token, now + this.lifetimeMs);
    return token;
  }

  check(token: unknown, consume = false): token is string {
    if (!validToken(token)) return false;
    const expiry = this.entries.get(token);
    if (expiry === undefined) return false;
    if (consume || expiry <= this.now()) this.entries.delete(token);
    return expiry > this.now();
  }
}

export function gatewayAuth(epoch: string, controlToken: string, now = Date.now) {
  const bootstrap = new Tokens(bootstrapLifetimeMs, 256, now);
  const sessions = new Tokens(sessionLifetimeMs, 256, now);
  const cookieName = 'saturn_web_' + epoch;
  return {
    issueBootstrap: () => bootstrap.issue(),
    redeem(token: string): string | undefined {
      if (!bootstrap.check(token, true)) return;
      return cookieName + '=' + sessions.issue() + '; HttpOnly; SameSite=Strict; Path=/';
    },
    session(request: IncomingMessage): string | undefined {
      const cookies = request.headers.cookie?.split(';').map((value) => value.trim()) ?? [];
      const matches = cookies.filter((value) => value.startsWith(cookieName + '='));
      const token = matches.length === 1 ? matches[0]!.slice(cookieName.length + 1) : undefined;
      return sessions.check(token) ? token : undefined;
    },
    validSession: (token: string) => sessions.check(token),
    control(request: IncomingMessage): boolean {
      const headers = request.headersDistinct['x-saturn-control-token'];
      const token = headers?.length === 1 ? headers[0] : undefined;
      return (
        validToken(token) && timingSafeEqual(Buffer.from(token, 'hex'), Buffer.from(controlToken, 'hex'))
      );
    },
  };
}

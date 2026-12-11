import { timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Member, OrgStore } from './org-store.js';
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

export function gatewayAuth(epoch: string, controlToken: string, now = Date.now, secure = false) {
  const bootstrap = new Tokens(bootstrapLifetimeMs, 256, now);
  const sessions = new Tokens(sessionLifetimeMs, 256, now);
  const cookieName = 'saturn_web_' + epoch;
  return {
    issueBootstrap: () => bootstrap.issue(),
    redeem(token: string): string | undefined {
      if (!bootstrap.check(token, true)) return;
      return sessionCookie(cookieName, sessions.issue(), secure);
    },
    session(request: IncomingMessage): string | undefined {
      const token = getCookie(request, cookieName);
      return sessions.check(token) ? token : undefined;
    },
    forget(token: string): void {
      sessions.check(token, true);
    },
    clearCookie: () => sessionCookie(cookieName, '', secure) + '; Max-Age=0',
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

function getCookie(request: IncomingMessage, name: string) {
  const cookies = request.headers.cookie?.split(';').map((value) => value.trim()) ?? [];
  const matches = cookies.filter((value) => value.startsWith(name + '='));
  const token = matches.length === 1 ? matches[0]!.slice(name.length + 1) : undefined;
  return validToken(token) ? token : undefined;
}
function sessionCookie(name: string, value: string, secure: boolean) {
  return name + '=' + value + '; HttpOnly; SameSite=Strict; Path=/' + (secure ? '; Secure' : '');
}

export type AuthContext =
  | { mode: 'local'; role: 'owner'; token: string }
  | { mode: 'org'; member: Member; token: string };

export class Authorizer {
  readonly local: ReturnType<typeof gatewayAuth>;
  private readonly cookieName: string;
  constructor(
    epoch: string,
    controlToken: string,
    private readonly secure: boolean,
    readonly org?: OrgStore,
  ) {
    this.local = gatewayAuth(epoch, controlToken, Date.now, secure);
    this.cookieName = secure ? '__Host-saturn_org' : 'saturn_org';
  }
  context(request: IncomingMessage): AuthContext | undefined {
    if (this.org) {
      const token = getCookie(request, this.cookieName);
      const member = token ? this.org.session(token) : undefined;
      return token && member ? { mode: 'org', member, token } : undefined;
    }
    const token = this.local.session(request);
    return token ? { mode: 'local', role: 'owner', token } : undefined;
  }
  valid(context: AuthContext): boolean {
    if (context.mode === 'local') return this.local.validSession(context.token);
    const current = this.org?.session(context.token);
    return current?.id === context.member.id && !current.mustChangePassword;
  }
  cookie(token: string) {
    return sessionCookie(this.cookieName, token, this.secure);
  }
  logout(context: AuthContext) {
    if (context.mode === 'org') this.org?.logout(context.member.id);
    else this.local.forget(context.token);
    return this.org ? this.cookie('') + '; Max-Age=0' : this.local.clearCookie();
  }
}

import { readFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { turnIssuer } from './turn.ts';

export type Path = 'direct' | 'turn' | 'websocket';
export type Fallback = { relay?: boolean; turnUrls?: string; turnSecret?: string };

export function fromEnvironment(): Fallback {
  const { TURN_URLS, TURN_SECRET_FILE, CONNECT_RELAY } = process.env;
  if (CONNECT_RELAY && !['0', '1'].includes(CONNECT_RELAY)) throw Error('Invalid CONNECT_RELAY');
  return {
    relay: CONNECT_RELAY === '1',
    turnUrls: TURN_URLS || undefined,
    turnSecret: TURN_SECRET_FILE ? readFileSync(TURN_SECRET_FILE, 'utf8').trim() : undefined,
  };
}

function bucket(burst: number, perSecond: number) {
  let credits = burst,
    last = performance.now();
  return {
    wait(amount: number, now: number) {
      credits = Math.min(burst, credits + ((now - last) * perSecond) / 1000);
      last = now;
      return Math.ceil((Math.max(0, amount - credits) * 1000) / perSecond);
    },
    spend(amount: number) {
      credits -= amount;
    },
  };
}

function consume(local: ReturnType<typeof bucket>, global: ReturnType<typeof bucket>, amount: number) {
  const now = performance.now();
  const wait = Math.max(local.wait(amount, now), global.wait(amount, now));
  if (!wait) {
    local.spend(amount);
    global.spend(amount);
  }
  return wait;
}

function limits() {
  return {
    traffic: bucket(512 * 1024, 16 * 1024),
    attempts: bucket(8, 1 / 10),
    used: performance.now(),
  };
}

// Both directions, tabs and new uplinks share the machine's budget. Forget an
// idle machine only after both buckets have completely refilled. Lookup on
// demand also covers live sockets that outlast an idle eviction.
export function fallbacks(config: Fallback) {
  const issue = turnIssuer(config.turnUrls, config.turnSecret);
  const paths: Path[] = [];
  if (issue) paths.push('turn');
  if (config.relay) paths.push('websocket');
  const global = bucket(2 * 1024 * 1024, 512 * 1024);
  const starts = bucket(64, 2);
  const machines = new Map<string, ReturnType<typeof limits>>();
  let sweep = 0;
  function budget(id: string) {
    const now = performance.now();
    if (now >= sweep) {
      sweep = now + 60000;
      for (const [name, limit] of machines) if (now - limit.used > 80000) machines.delete(name);
    }
    const current = machines.get(id) ?? limits();
    current.used = now;
    machines.set(id, current);
    return current;
  }
  return {
    paths,
    machine(id: string) {
      return {
        issue,
        wait: (size: number) => consume(budget(id).traffic, global, size),
        start: () => consume(budget(id).attempts, starts, 1) === 0,
      };
    },
  };
}

export type Allowance = ReturnType<ReturnType<typeof fallbacks>['machine']>;

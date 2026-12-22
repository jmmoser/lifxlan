import { describe, test, expect, jest } from 'bun:test';
import { Router } from '../src/router.js';
import type { RouterOptions } from '../src/router.js';
import { Devices } from '../src/devices.js';
import { discover } from '../src/discovery.js';
import { Type } from '../src/constants/index.js';
import { decodeHeader } from '../src/wire.js';
import { received } from './helpers.js';
import { DisposedDevicesError, ValidationError } from '../src/errors.js';
import { MAX_TIMER_DELAY_MS } from '../src/utils/index.js';

const SERIAL_A = 'd073d5000001';
const SERIAL_B = 'd073d5000002';
const SERIAL_C = 'd073d5000003';

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Wraps a real Router so tests can observe, through the public Router
// interface alone, how many source ids the code under test currently holds.
function sourceCountingRouter(onSend: RouterOptions['onSend'] = () => {}) {
  const inner = Router({ onSend });
  let active = 0;
  const router: Router = {
    register(handler, source) {
      const resolved = inner.register(handler, source);
      active += 1;
      return resolved;
    },
    deregister(source, handler) {
      inner.deregister(source, handler);
      active -= 1;
    },
    send: inner.send,
    receive: inner.receive,
  };
  return { router, activeSources: () => active };
}

function recordingRouter() {
  const sent: Uint8Array[] = [];
  const waiters: Array<{ n: number; resolve: () => void }> = [];
  const router = Router({
    onSend(message) {
      sent.push(message);
      for (let i = waiters.length - 1; i >= 0; i--) {
        const waiter = waiters[i];
        if (waiter !== undefined && sent.length >= waiter.n) {
          waiters.splice(i, 1);
          waiter.resolve();
        }
      }
    },
  });
  // Resolves the moment the cumulative send count first reaches n, so timing
  // assertions wait exactly as long as needed instead of a fixed sleep.
  function untilSent(n: number): Promise<void> {
    if (sent.length >= n) return Promise.resolve();
    return new Promise((resolve) => { waiters.push({ n, resolve }); });
  }
  return { router, sent, untilSent };
}

describe('discovery', () => {
  test('broadcasts GetService immediately and on the interval, and stops on dispose', async () => {
    const { router, sent, untilSent } = recordingRouter();
    const devices = Devices();

    const discovery = discover(router, devices, { intervalMs: 1 });
    expect(sent.length).toBe(1);
    const initial = sent[0];
    if (initial === undefined) throw new Error('no initial broadcast');
    expect(decodeHeader(initial).type).toBe(Type.GetService);

    // Wait for exactly the second broadcast rather than guessing a duration.
    await untilSent(2);
    expect(sent.length).toBeGreaterThanOrEqual(2);

    discovery.dispose();
    const sendsAtDispose = sent.length;
    // With intervalMs:1 a leaked timer (delay still single-digit ms this
    // early in the backoff) would fire several more times in this window,
    // so a cleared timer is asserted by margin, not by luck.
    await sleep(20);
    expect(sent.length).toBe(sendsAtDispose);
  });

  test('the broadcast delay widens instead of staying fixed', async () => {
    const { router, untilSent } = recordingRouter();
    const devices = Devices();
    const started = performance.now();
    const discovery = discover(router, devices, { intervalMs: 1 });

    // Delays after the initial broadcast are 1, 4, 16ms. Timers never fire
    // early, so the fourth broadcast cannot land before ~21ms have elapsed —
    // a fixed 1ms interval would reach it in ~3ms. A lower bound stays
    // robust under CI jitter, which only ever delays timers further.
    await untilSent(4);
    expect(performance.now() - started).toBeGreaterThanOrEqual(20);

    discovery.dispose();
  });

  test('maxIntervalMs caps the backoff', async () => {
    const { router, sent, untilSent } = recordingRouter();
    const devices = Devices();
    const discovery = discover(router, devices, { intervalMs: 1, maxIntervalMs: 1 });

    // Capped at 1ms the delay stays fixed, so eight broadcasts need only
    // ~7ms; uncapped quadrupling from 1ms would need over five seconds.
    // Racing a generous 100ms window distinguishes the two without
    // depending on exact timer resolution.
    await Promise.race([untilSent(8), sleep(100)]);
    expect(sent.length).toBeGreaterThanOrEqual(8);

    discovery.dispose();
  });

  test('an interval past the setTimeout range does not flood the network', async () => {
    // setTimeout runs a delay above 2^31 - 1 ms after ~1ms; unclamped, this
    // rebroadcast GetService at ~1kHz.
    const { router, sent } = recordingRouter();
    const discovery = discover(router, Devices(), { intervalMs: 3e9, maxIntervalMs: Infinity });
    await sleep(50);
    expect(sent.length).toBe(1);
    discovery.dispose();
  });

  test('the backoff never grows past the setTimeout range', () => {
    // With an unbounded maxIntervalMs the quadrupling delay eventually
    // passes 2^31 - 1 ms, which setTimeout runs after ~1ms: a broadcast
    // flood. Clamped, the next broadcast lands exactly at the limit.
    jest.useFakeTimers();
    try {
      const { router, sent } = recordingRouter();
      const discovery = discover(router, Devices(), { intervalMs: 2e9, maxIntervalMs: Infinity });
      expect(sent.length).toBe(1);
      jest.advanceTimersByTime(2e9);
      expect(sent.length).toBe(2);
      // Step a little first: an overflowed delay fires after ~1ms, and this
      // fails fast instead of looping through ~2^31 fake 1ms broadcasts.
      jest.advanceTimersByTime(10);
      expect(sent.length).toBe(2);
      jest.advanceTimersByTime(MAX_TIMER_DELAY_MS - 11);
      expect(sent.length).toBe(2);
      jest.advanceTimersByTime(1);
      expect(sent.length).toBe(3);
      discovery.dispose();
    } finally {
      jest.useRealTimers();
    }
  });

  test('a low maxIntervalMs is clamped up to intervalMs, not down to a flood', () => {
    // Accepting maxIntervalMs <= intervalMs is safe only because of this
    // clamp; without it the backoff would fall to ~0ms.
    jest.useFakeTimers();
    try {
      const { router, sent } = recordingRouter();
      const discovery = discover(router, Devices(), { intervalMs: 100, maxIntervalMs: 0 });
      expect(sent.length).toBe(1);
      for (let n = 2; n <= 4; n++) {
        jest.advanceTimersByTime(99);
        expect(sent.length).toBe(n - 1);
        jest.advanceTimersByTime(1);
        expect(sent.length).toBe(n);
      }
      discovery.dispose();
    } finally {
      jest.useRealTimers();
    }
  });

  test('a timeoutMs past the setTimeout range does not end discovery at once', async () => {
    const { router } = recordingRouter();
    const discovery = discover(router, Devices(), { timeoutMs: 3e9 });
    const next = discovery.next();
    const outcome = await Promise.race([next.then(() => 'ended'), sleep(30).then(() => 'running')]);
    expect(outcome).toBe('running');
    discovery.dispose();
    expect((await next).done).toBe(true);
  });

  test('a NaN interval or a NaN/negative timeout throws before any network work', () => {
    const { router, sent } = recordingRouter();
    expect(() => discover(router, Devices(), { intervalMs: Number.NaN })).toThrow(ValidationError);
    expect(() => discover(router, Devices(), { maxIntervalMs: Number.NaN })).toThrow(ValidationError);
    expect(() => discover(router, Devices(), { timeoutMs: Number.NaN })).toThrow(ValidationError);
    expect(() => discover(router, Devices(), { timeoutMs: -1 })).toThrow(ValidationError);
    // Untyped non-numbers: a string becomes NaN in the delay math, and a
    // bigint makes Math.min/Math.max throw after setup began.
    // @ts-expect-error -- an untyped caller passing a string
    expect(() => discover(router, Devices(), { intervalMs: '1s' })).toThrow(ValidationError);
    // @ts-expect-error -- an untyped caller passing a string
    expect(() => discover(router, Devices(), { maxIntervalMs: 'forever' })).toThrow(ValidationError);
    // @ts-expect-error -- an untyped caller passing a bigint
    expect(() => discover(router, Devices(), { intervalMs: 1000n })).toThrow(ValidationError);
    // @ts-expect-error -- an untyped caller passing a bigint
    expect(() => discover(router, Devices(), { maxIntervalMs: 60000n })).toThrow(ValidationError);
    // Zero or negative (e.g. a config 0 meant as "no repeat") would clamp to
    // a 1ms rebroadcast loop.
    expect(() => discover(router, Devices(), { intervalMs: 0, maxIntervalMs: 0 })).toThrow(ValidationError);
    expect(() => discover(router, Devices(), { intervalMs: -1000 })).toThrow(ValidationError);
    // A low maxIntervalMs is harmless — clamped up to intervalMs — and was
    // accepted before, so it still is (on its own router: it broadcasts).
    discover(recordingRouter().router, Devices(), { maxIntervalMs: 0 }).dispose();
    // @ts-expect-error -- an untyped caller passing a bigint
    expect(() => discover(router, Devices(), { timeoutMs: 5000n })).toThrow(ValidationError);
    expect(sent.length).toBe(0);
  });

  test('a non-signal passed as signal throws before acquiring anything', () => {
    // An AbortController in place of its .signal threw from addEventListener
    // after the client and the registry subscription existed.
    const { router, activeSources } = sourceCountingRouter();
    const controller = new AbortController();
    // @ts-expect-error -- an untyped caller passing the controller itself
    expect(() => discover(router, Devices(), { signal: controller })).toThrow(ValidationError);
    expect(activeSources()).toBe(0);
    // null still means "no signal" (fetch()'s convention), not an error.
    // @ts-expect-error -- an untyped caller passing null
    const discovery = discover(router, Devices(), { signal: null });
    expect(activeSources()).toBe(1);
    discovery.dispose();
  });

  test('a router whose register() throws leaves no registry subscription behind', () => {
    // Otherwise every later registration would grow a queue that nothing
    // can drain or dispose, since discover() never returned the iterator.
    const inner = Devices();
    let subscriptions = 0;
    const devices: Devices = {
      get size() { return inner.size; },
      get: inner.get,
      has: inner.has,
      register: inner.register,
      remove: inner.remove,
      waitFor: inner.waitFor,
      subscribe(handlers) {
        subscriptions++;
        const unsubscribe = inner.subscribe(handlers);
        return () => {
          subscriptions--;
          unsubscribe();
        };
      },
      dispose: inner.dispose,
      [Symbol.dispose]: inner.dispose,
      [Symbol.iterator]: () => inner[Symbol.iterator](),
    };
    const failure = new Error('no sources');
    const router: Router = {
      ...Router({ onSend() {} }),
      register() { throw failure; },
    };
    expect(() => discover(router, devices)).toThrow(failure);
    expect(subscriptions).toBe(0);
  });

  test('broadcasts to the limited broadcast address by default and to broadcastAddress when given', () => {
    const destinations: string[] = [];
    const router = Router({
      onSend(_message, _port, address) {
        destinations.push(address);
      },
    });

    discover(router, Devices()).dispose();
    discover(router, Devices(), { broadcastAddress: '192.168.1.255' }).dispose();

    expect(destinations).toEqual(['255.255.255.255', '192.168.1.255']);
  });

  test('repeat broadcasts keep using broadcastAddress', async () => {
    const destinations: string[] = [];
    let resolveSecond: () => void = () => {};
    const second = new Promise<void>((resolve) => { resolveSecond = resolve; });
    const router = Router({
      onSend(_message, _port, address) {
        destinations.push(address);
        if (destinations.length === 2) resolveSecond();
      },
    });

    const discovery = discover(router, Devices(), { broadcastAddress: '10.1.2.255', intervalMs: 5 });
    await second;
    discovery.dispose();

    expect(destinations).toEqual(['10.1.2.255', '10.1.2.255']);
  });

  test('rejects a broadcastAddress that is not a non-empty string', () => {
    const { router, activeSources } = sourceCountingRouter();
    expect(() => discover(router, Devices(), { broadcastAddress: '' })).toThrow(ValidationError);
    // @ts-expect-error -- an untyped caller passing a number
    expect(() => discover(router, Devices(), { broadcastAddress: 255 })).toThrow(ValidationError);
    // Rejected before a client was created.
    expect(activeSources()).toBe(0);
  });

  test('yields devices registered before the call first, then new registrations', async () => {
    const { router } = recordingRouter();
    const devices = Devices();
    devices.register(56700, '10.0.0.1', received(SERIAL_A));

    const discovery = discover(router, devices);
    devices.register(56700, '10.0.0.2', received(SERIAL_B));

    const first = await discovery.next();
    const second = await discovery.next();
    expect(first.done).toBe(false);
    expect(first.value?.serialNumber).toBe(SERIAL_A);
    expect(second.done).toBe(false);
    expect(second.value?.serialNumber).toBe(SERIAL_B);

    discovery.dispose();
  });

  test('a pending next() resolves when a device is registered', async () => {
    const { router } = recordingRouter();
    const devices = Devices();
    const discovery = discover(router, devices);

    const pending = discovery.next();
    devices.register(56700, '10.0.0.1', received(SERIAL_A));

    const result = await pending;
    expect(result.done).toBe(false);
    expect(result.value?.serialNumber).toBe(SERIAL_A);

    discovery.dispose();
  });

  test('concurrent next() calls all settle', async () => {
    const { router } = recordingRouter();
    const devices = Devices();
    const discovery = discover(router, devices);

    const pending = Promise.all([discovery.next(), discovery.next()]);
    devices.register(56700, '10.0.0.1', received(SERIAL_A));
    devices.register(56700, '10.0.0.2', received(SERIAL_B));

    const [first, second] = await pending;
    expect(first.done).toBe(false);
    expect(second.done).toBe(false);
    const serials = [first.value?.serialNumber, second.value?.serialNumber].sort();
    expect(serials).toEqual([SERIAL_A, SERIAL_B]);

    discovery.dispose();
  });

  test('abort ends iteration normally and drains already-queued devices', async () => {
    const { router } = recordingRouter();
    const devices = Devices();
    const controller = new AbortController();
    const discovery = discover(router, devices, { signal: controller.signal });

    devices.register(56700, '10.0.0.1', received(SERIAL_A));
    controller.abort();

    const first = await discovery.next();
    expect(first.done).toBe(false);
    expect(first.value?.serialNumber).toBe(SERIAL_A);
    const second = await discovery.next();
    expect(second.done).toBe(true);
  });

  test('an already-aborted signal drains the registry snapshot then ends, doing no network work', async () => {
    const { router, sent } = recordingRouter();
    const devices = Devices();
    devices.register(56700, '10.0.0.1', received(SERIAL_A));
    const controller = new AbortController();
    controller.abort();

    const discovery = discover(router, devices, { signal: controller.signal });
    // No client, no broadcast, no timer — but the snapshot is still yielded.
    expect(sent.length).toBe(0);

    const first = await discovery.next();
    expect(first.done).toBe(false);
    expect(first.value?.serialNumber).toBe(SERIAL_A);

    const second = await discovery.next();
    expect(second.done).toBe(true);
  });

  test('an already-aborted signal owns no source id', () => {
    const { router, activeSources } = sourceCountingRouter();
    const devices = Devices();
    const controller = new AbortController();
    controller.abort();

    discover(router, devices, { signal: controller.signal });
    expect(activeSources()).toBe(0);
  });

  test('disposing the registry ends iteration, drains the queue, and stops broadcasting', async () => {
    jest.useFakeTimers();
    try {
      const { router, activeSources } = sourceCountingRouter();
      const devices = Devices();
      const discovery = discover(router, devices);
      devices.register(56700, '10.0.0.1', received(SERIAL_A));
      devices.dispose();

      // Not at the next broadcast, which is up to a minute away.
      expect(jest.getTimerCount()).toBe(0);
      expect(activeSources()).toBe(0);
      expect((await discovery.next()).value?.serialNumber).toBe(SERIAL_A);
      expect((await discovery.next()).done).toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });

  test('disposing the registry settles a pending next()', async () => {
    const { router } = recordingRouter();
    const devices = Devices();
    const pending = discover(router, devices).next();
    devices.dispose();
    expect((await pending).done).toBe(true);
  });

  test('a disposed registry throws before anything is sent, and leaks no source id', () => {
    const { router, activeSources } = sourceCountingRouter(() => { throw new Error('sent a packet'); });
    const devices = Devices();
    devices.dispose();
    expect(() => discover(router, devices)).toThrow(DisposedDevicesError);
    expect(activeSources()).toBe(0);
  });

  test('timeoutMs ends iteration normally and drains the queue', async () => {
    const { router } = recordingRouter();
    const devices = Devices();
    const discovery = discover(router, devices, { timeoutMs: 5 });

    devices.register(56700, '10.0.0.1', received(SERIAL_A));
    devices.register(56700, '10.0.0.2', received(SERIAL_B));

    // The two devices are queued synchronously; the loop yields them, then
    // blocks on next() until the deadline fires finish() — no sleep needed.
    const collected: string[] = [];
    for await (const device of discovery) {
      collected.push(device.serialNumber);
    }
    expect(collected).toEqual([SERIAL_A, SERIAL_B]);
  });

  test('a pending next() resolves done when the timeout elapses', async () => {
    const { router } = recordingRouter();
    const devices = Devices();
    const discovery = discover(router, devices, { timeoutMs: 5 });

    const result = await discovery.next();
    expect(result.done).toBe(true);
  });

  test('breaking out of for-await stops broadcasting and discards the queue', async () => {
    const { router, sent } = recordingRouter();
    const devices = Devices();
    devices.register(56700, '10.0.0.1', received(SERIAL_A));
    devices.register(56700, '10.0.0.2', received(SERIAL_B));

    const discovery = discover(router, devices, { intervalMs: 1 });
    for await (const device of discovery) {
      expect(device.serialNumber).toBe(SERIAL_A);
      break;
    }

    // return() ran: post-close next() must report done despite SERIAL_B
    // having been queued, and the broadcast timer must be gone.
    const after = await discovery.next();
    expect(after.done).toBe(true);
    const sendsAtBreak = sent.length;
    // With intervalMs:1 a surviving timer would fire many times in this window.
    await sleep(20);
    expect(sent.length).toBe(sendsAtBreak);
  });

  test('owns and releases its source id', () => {
    const { router, activeSources } = sourceCountingRouter();
    const devices = Devices();

    const discovery = discover(router, devices);
    expect(activeSources()).toBe(1);
    discovery.dispose();
    expect(activeSources()).toBe(0);
  });

  test('a finish() triggered by the initial broadcast arms no timer', () => {
    // onSend aborting the signal ends discovery inside the first
    // broadcast; a timer armed after that would never be cleared.
    jest.useFakeTimers();
    try {
      const controller = new AbortController();
      const router = Router({ onSend() { controller.abort(); } });
      const discovery = discover(router, Devices(), { signal: controller.signal, intervalMs: 3000 });
      expect(jest.getTimerCount()).toBe(0);
      discovery.dispose();
    } finally {
      jest.useRealTimers();
    }
  });

  test('Symbol.dispose stops discovery like dispose()', async () => {
    const { router, activeSources } = sourceCountingRouter();
    const devices = Devices();
    const discovery = discover(router, devices);

    expect(typeof discovery[Symbol.dispose]).toBe('function');
    expect(activeSources()).toBe(1);

    discovery[Symbol.dispose]();
    expect(activeSources()).toBe(0);
    const result = await discovery.next();
    expect(result.done).toBe(true);
  });

  test('dispose is idempotent and resolves pending next() calls', async () => {
    const { router } = recordingRouter();
    const devices = Devices();
    const discovery = discover(router, devices);

    const pending = discovery.next();
    discovery.dispose();
    discovery.dispose();

    const result = await pending;
    expect(result.done).toBe(true);
  });

  test('a synchronous transport failure on the initial broadcast throws and cleans up', () => {
    const { router, activeSources } = sourceCountingRouter(() => {
      throw new Error('socket closed');
    });
    const devices = Devices();

    expect(() => discover(router, devices)).toThrow('socket closed');
    // The owned client and the registry subscription must not leak.
    expect(activeSources()).toBe(0);
    devices.register(56700, '10.0.0.3', received(SERIAL_C));
  });

  test('a transport failure on a later tick ends iteration instead of crashing', async () => {
    let calls = 0;
    const router = Router({
      onSend() {
        calls += 1;
        if (calls > 1) {
          throw new Error('socket closed');
        }
      },
    });
    const devices = Devices();
    const discovery = discover(router, devices, { intervalMs: 1 });

    const result = await discovery.next();
    expect(result.done).toBe(true);
  });

  test('a device removed and re-registered is yielded again', async () => {
    const { router } = recordingRouter();
    const devices = Devices();
    const discovery = discover(router, devices);

    devices.register(56700, '10.0.0.1', received(SERIAL_A));
    expect((await discovery.next()).value?.serialNumber).toBe(SERIAL_A);

    devices.remove(SERIAL_A);
    devices.register(56700, '10.0.0.9', received(SERIAL_A));
    const again = await discovery.next();
    expect(again.done).toBe(false);
    expect(again.value?.address).toBe('10.0.0.9');

    discovery.dispose();
  });
});

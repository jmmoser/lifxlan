/**
 * Optional discovery helper, exposed as the 'lifxlan/discovery' subpath so
 * the package root keeps only passive building blocks — this is the one
 * piece of the library that acts on a timer. It automates the
 * broadcast-GetService-on-a-backoff recipe from the README; receiving is
 * still the caller's socket handler feeding `router.receive()` into
 * `devices.register()`, exactly as without the helper.
 */

import { Client } from './client.js';
import { GetService } from './commands/device.js';
import { ValidationError } from './errors.js';
import { MAX_TIMER_DELAY_MS } from './utils/index.js';

import type { ClientRouter } from './router.js';
import type { Device, Devices } from './devices.js';

export interface DiscoveryOptions {
  /**
   * Where the GetService broadcast goes. Defaults to the limited broadcast
   * address `255.255.255.255`. On a host with several network interfaces,
   * pass the subnet-directed broadcast address of the network the devices
   * are on (e.g. `'192.168.1.255'`) — see `BroadcastOptions.address`.
   */
  broadcastAddress?: string;
  /**
   * The delay before the first repeat broadcast. Each subsequent broadcast
   * quadruples the delay until it reaches
   * {@link DiscoveryOptions.maxIntervalMs}, so discovery bursts while UDP
   * loss matters most and then settles into a slow heartbeat — with the
   * defaults, broadcasts go out immediately, then after 1s, 4s, 16s, and
   * every minute from there. Defaults to 1000ms. Must be positive:
   * there is no way to disable repeats other than ending the stream.
   */
  intervalMs?: number;
  /**
   * The ceiling of the broadcast backoff. Defaults to 60000ms. Set it equal
   * to `intervalMs` to disable backoff and broadcast at a fixed interval;
   * values below `intervalMs` are clamped up to it.
   */
  maxIntervalMs?: number;
  /**
   * Ends iteration when aborted. Unlike devices.waitFor() — where abort
   * rejects because the awaited device never appeared — stopping a discovery stream
   * is its expected ending, so the iterator completes normally instead of
   * throwing. Devices already queued are still yielded before it completes —
   * including when the signal is already aborted at the call, which drains the
   * current registry snapshot and then ends without broadcasting.
   */
  signal?: AbortSignal;
  /**
   * Total discovery budget: iteration ends normally (like the signal, and
   * draining the queue the same way) once this elapses. Defaults to 0
   * (disabled) — unlike the 3000ms default of devices.waitFor(), because an
   * open-ended stream silently ending mid-loop would surprise more than a
   * single lookup timing out.
   */
  timeoutMs?: number;
}

export interface Discovery extends AsyncIterableIterator<Device, undefined>, Disposable {
  /**
   * Stops discovery immediately: clears the broadcast timer, releases the
   * helper's source id, unsubscribes from the registry, discards any
   * not-yet-consumed devices, and ends iteration. Idempotent. Breaking out
   * of a `for await` loop does the same through the iterator's return(), and
   * a `using` declaration does the same through `Symbol.dispose` at end of
   * scope.
   */
  dispose(): void;
}

/**
 * Discovers LIFX devices by broadcasting GetService immediately and then on
 * a widening backoff — starting at `intervalMs`, quadrupling per broadcast,
 * settling at `maxIntervalMs` — yielding each device exactly once as it
 * lands in `devices`:
 * devices already registered before the call are yielded first, then new
 * registrations as they arrive. (A device removed from the registry and
 * later re-registered counts as a new registration and is yielded again.)
 *
 * The helper creates and owns a Client on `router` — one source id for the
 * lifetime of the loop, released on completion — so no outside code can
 * dispose its transport mid-broadcast. Should the router's onSend itself
 * start throwing (e.g. the socket was closed), iteration ends instead of
 * the timer crashing the process; the initial synchronous broadcast inside
 * the discover() call itself still throws, matching client.broadcast().
 *
 * Iteration ends normally, never with an error. A signal abort, the
 * timeoutMs budget elapsing, and disposal of the registry (which
 * `lan.close()` does) deliver already-queued devices first; dispose() and
 * breaking out of the loop discard them.
 *
 * @example
 * ```javascript
 * for await (const device of discover(router, devices, { timeoutMs: 3000 })) {
 *   console.log('found', device.serialNumber, device.address);
 * }
 * ```
 *
 * @example
 * ```javascript
 * // Or let it run while you look devices up by serial number; it stops
 * // with lan.close(), or when you call discovery.dispose().
 * const discovery = discover(router, devices);
 * const device = await devices.waitFor('d07123456789');
 * ```
 */
export function discover(
  router: ClientRouter,
  devices: Devices,
  options: DiscoveryOptions = {},
): Discovery {
  const signal = options.signal;

  // Validated before anything is subscribed or sent, and required to be
  // numbers: an untyped '1s' becomes NaN in the delay math below, and a
  // bigint makes Math.min/Math.max throw after setup began. A NaN interval
  // survives Math.max/Math.min and setTimeout runs it as ~1ms, so it would
  // rebroadcast GetService to the whole LAN at about 1kHz until disposed; a
  // NaN or negative timeoutMs fails the `> 0` check like 0 and silently
  // disables it.
  const intervalMs = options.intervalMs ?? 1000;
  const maxIntervalMs = options.maxIntervalMs ?? 60_000;
  const timeoutMs = options.timeoutMs ?? 0;
  if (!(typeof timeoutMs === 'number' && timeoutMs >= 0)) {
    throw new ValidationError('timeoutMs', timeoutMs, 'must be a non-negative number (0 disables the timeout)');
  }
  // A zero or negative intervalMs is rejected too: it clamps to 1ms below,
  // and unlike timeoutMs (where 0 disables) a 0 meant as "no repeat" would
  // rebroadcast to the LAN at ~1kHz. A low maxIntervalMs is harmless — it is
  // clamped up to intervalMs — so only a non-number or NaN is rejected.
  if (!(typeof intervalMs === 'number' && intervalMs > 0)) {
    throw new ValidationError('intervalMs', intervalMs, 'must be a positive number');
  }
  if (typeof maxIntervalMs !== 'number' || Number.isNaN(maxIntervalMs)) {
    throw new ValidationError('maxIntervalMs', maxIntervalMs, 'must be a number');
  }
  // A non-signal (e.g. an AbortController passed in place of its .signal)
  // would otherwise throw from addEventListener after the client and the
  // registry subscription exist, leaking both.
  // null means no signal, as in fetch()'s RequestInit.
  if (signal !== undefined && signal !== null && typeof signal.addEventListener !== 'function') {
    throw new ValidationError('signal', signal, 'must be an AbortSignal');
  }
  const broadcastAddress = options.broadcastAddress;
  if (broadcastAddress !== undefined && (typeof broadcastAddress !== 'string' || broadcastAddress === '')) {
    throw new ValidationError('broadcastAddress', broadcastAddress, 'must be a non-empty string');
  }
  // Built once: every broadcast of the stream sends the same command to the
  // same place.
  const getService = GetService();
  const broadcastOptions = broadcastAddress === undefined ? undefined : { address: broadcastAddress };

  const queue: Device[] = [];
  // Every waiter is woken on every event (new device, completion); next()
  // re-checks the queue in a loop, so a wakeup without an item for a given
  // waiter just puts it back to sleep. A single resolver slot instead of a
  // set would drop all but the latest concurrent next() call.
  const waiters = new Set<() => void>();
  let done = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  let teardown: (() => void) | undefined;

  function wake() {
    if (waiters.size === 0) return;
    const pending = Array.from(waiters);
    waiters.clear();
    for (const resolve of pending) {
      resolve();
    }
  }

  function finish() {
    if (done) return;
    done = true;
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    if (deadline !== undefined) {
      clearTimeout(deadline);
      deadline = undefined;
    }
    if (teardown) {
      teardown();
    }
    wake();
  }

  if (signal?.aborted) {
    // The caller already cancelled. An already-aborted signal never fires
    // another 'abort' event, so there is nothing to listen for and no point
    // creating a client, broadcasting, or arming a timer. Still seed the
    // already-registered snapshot so a pre-aborted signal drains it and then
    // ends — identical to aborting a moment later, with no timing surprise.
    queue.push(...devices);
    done = true;
  } else {
    // Created first: register() can throw (source exhaustion, a custom
    // router), and a throw after subscribing would leave an onAdded
    // subscription growing a queue nothing can ever drain or dispose.
    const client = Client({ router });

    // Snapshot-then-subscribe runs synchronously, so a device registered
    // between the two cannot be missed (and none can be yielded twice).
    queue.push(...devices);
    let unsubscribe: () => void;
    try {
      unsubscribe = devices.subscribe({
        onAdded(device) {
          queue.push(device);
          wake();
        },
        // Nothing will be added again, so the timer has no more to do.
        onDisposed: finish,
      });
    } catch (err) {
      // The registry is already disposed.
      client.dispose();
      throw err;
    }

    teardown = () => {
      // finish() can be invoked by the abort listener itself; removal is a
      // no-op then, but every other path must detach it or a long-lived
      // signal accumulates a closure per discovery.
      signal?.removeEventListener('abort', finish);
      unsubscribe();
      client.dispose();
    };

    signal?.addEventListener('abort', finish, { once: true });

    if (timeoutMs > 0) {
      deadline = setTimeout(finish, Math.min(timeoutMs, MAX_TIMER_DELAY_MS));
    }

    try {
      client.broadcast(getService, broadcastOptions);
    } catch (err) {
      finish();
      throw err;
    }

    // Chained timeouts rather than setInterval: the delay quadruples after
    // each broadcast (1s, 4s, 16s, then the 60s cap, by default), bursting
    // early — when a lost UDP packet still delays first contact — and
    // settling at the cap so an open-ended stream left running (to track
    // DHCP changes) is a slow heartbeat, not once-a-second network chatter
    // for every device on the LAN.
    // Both are clamped to the largest delay setTimeout honors: past it the
    // timer fires after ~1ms, so a large maxIntervalMs (Infinity reads
    // naturally as "keep backing off") would turn the heartbeat into a
    // broadcast flood once the backoff grew past it.
    let delayMs = Math.min(Math.max(1, intervalMs), MAX_TIMER_DELAY_MS);
    const maxDelayMs = Math.min(Math.max(delayMs, maxIntervalMs), MAX_TIMER_DELAY_MS);
    const scheduleBroadcast = () => {
      timer = setTimeout(() => {
        try {
          client.broadcast(getService, broadcastOptions);
        } catch {
          // The transport refused the packet (socket closed, router onSend
          // threw). Inside a timer callback the throw would otherwise be an
          // uncaught exception every tick; the stream is over, end it.
          finish();
          return;
        }
        // A reentrant finish() — onSend itself invoking dispose() — lands
        // between the broadcast above and this reschedule; with setInterval
        // the clear stopped future ticks, with a chain it must be checked.
        if (done) return;
        delayMs = Math.min(delayMs * 4, maxDelayMs);
        scheduleBroadcast();
      }, delayMs);
    };
    // The same reentrancy applies to the initial broadcast: a timer armed
    // after finish() would never be cleared and would hold the process open
    // for up to a full interval.
    if (!done) scheduleBroadcast();
  }

  function disposeNow() {
    queue.length = 0;
    finish();
  }

  const iterator: Discovery = {
    dispose: disposeNow,
    // Enables `using discovery = discover(...)`: end of scope disposes the
    // stream. Requiring Node >= 22 (where Symbol.dispose exists, though the
    // `using` syntax only arrived in Node 24) is what makes defining this
    // safe — on older runtimes the symbol was undefined and the computed key
    // silently became the string "undefined".
    [Symbol.dispose]: disposeNow,
    [Symbol.asyncIterator]() {
      return iterator;
    },
    async next(): Promise<IteratorResult<Device, undefined>> {
      while (queue.length === 0 && !done) {
        await new Promise<void>((resolve) => {
          waiters.add(resolve);
        });
      }
      const device = queue.shift();
      if (device !== undefined) {
        return { value: device, done: false };
      }
      return { value: undefined, done: true };
    },
    return(): Promise<IteratorResult<Device, undefined>> {
      // Per iterator protocol a closed iterator must not produce values, so
      // unlike abort/timeout (which drain), return() discards the queue.
      queue.length = 0;
      finish();
      return Promise.resolve({ value: undefined, done: true });
    },
  };

  return iterator;
}

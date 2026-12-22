/**
 * What the two `openLan()` helpers ('lifxlan/node' and 'lifxlan/deno')
 * share: their options, the shape they return, the Router/Devices/Client
 * construction, and how it all shuts down. Internal module — each helper
 * re-exports the public types and adds only its runtime's socket.
 */

import { Client } from './client.js';
import { Devices } from './devices.js';
import { Router } from './router.js';

import type { DeviceEventHandlers } from './devices.js';
import type { MessageHandler } from './router.js';

export interface OpenLanOptions extends DeviceEventHandlers {
  /**
   * Local UDP port to bind. Defaults to 0 (an ephemeral port picked by the
   * OS), which is what you want unless a firewall rule requires a fixed
   * port — LIFX devices reply to whatever port the request came from.
   */
  port?: number;
  /**
   * Local address to bind. Defaults to all interfaces. Binding a specific
   * interface address can prevent the limited broadcast (255.255.255.255)
   * used by discovery from leaving the machine on some platforms; prefer
   * the default unless you know you need this (and then broadcast to the
   * subnet's directed address — see `BroadcastOptions.address`).
   */
  address?: string;
  /**
   * How long `client.send()` waits before rejecting with TimeoutError,
   * forwarded to the {@link Client}. Defaults to 3000ms.
   */
  defaultTimeoutMs?: number;
  /**
   * Router-wide tap invoked for every successfully decoded inbound message,
   * forwarded to {@link Router}.
   */
  onMessage?: MessageHandler;
  /**
   * Observes inbound datagrams that could not be decoded and errors thrown
   * by your callbacks: the `onMessage` tap (or a client's handler),
   * `onAdded`, `onChanged`, `onRemoved`, `devices.subscribe()` handlers, and
   * `onSocketError`. Forwarded to {@link Router} and {@link Devices}.
   * `message` is the datagram being processed; it is absent when a registry
   * callback or `onSocketError` threw. When omitted they are discarded, so
   * neither a malformed packet nor a buggy callback can crash the process or
   * stop reception.
   */
  onError?: (error: unknown, message?: Uint8Array) => void;
  /**
   * Observes socket-level errors after setup: asynchronous send failures
   * (e.g. a transiently unreachable host), any 'error' a `node:dgram`
   * socket emits after binding, and an unexpected end of the Deno read
   * loop. When omitted they are discarded, matching the library's
   * UDP-is-best-effort semantics — a lost packet already surfaces as
   * TimeoutError on acknowledged sends, and swallowing the event keeps a
   * routine EHOSTUNREACH from crashing the process. Setup failures (a bind
   * error, missing Deno permissions) are not routed here; they reject the
   * promise `openLan()` returns, and the interruption `close()` inflicts is
   * normal shutdown, never reported.
   */
  onSocketError?: (error: Error) => void;
}

/**
 * What `openLan()` resolves to: the three ordinary building blocks, wired
 * to one socket of type `Socket`.
 */
export interface Lan<Socket> extends AsyncDisposable {
  readonly router: Router;
  readonly devices: Devices;
  readonly client: Client;
  /**
   * The underlying socket — the escape hatch for anything the options don't
   * cover (the bound port, multicast membership, TTL). Its receive path
   * already feeds the router: adding your own listeners to a `node:dgram`
   * socket is fine, replacing them is not, and a Deno socket's async
   * iterator is already being consumed.
   */
  readonly socket: Socket;
  /**
   * Shuts everything down. The client is disposed (pending sends reject with
   * DisposedClientError instead of dangling until their timeouts), and so is
   * the registry (pending `devices.waitFor()` calls reject with
   * DisposedDevicesError, and `discover()` ends; devices already found stay
   * readable). Packets already sent, such as a last `sendUnacknowledged()`,
   * still go out; then the socket is closed. A client you created yourself
   * on `router` is yours to dispose, but can no longer send.
   *
   * Resolves once teardown has finished: the OS has released the socket
   * (Node) or the background read loop has ended (Deno), so no further
   * datagram handling will run. Awaiting is optional — teardown starts
   * synchronously — but is what makes an immediate rebind of the same port
   * race-free. Idempotent — every call returns the same promise. An
   * `await using` declaration does the same through `Symbol.asyncDispose`
   * at end of scope. A freestanding closure (nothing on this instance
   * relies on `this`), so destructuring it off the instance is safe.
   */
  close(): Promise<void>;
}

/** One runtime's socket, reduced to what the shared wiring needs of it. */
export interface Transport {
  /**
   * Hands one packet to the socket and calls `done` when it has been sent,
   * or with the error that prevented it. Throws, without ever calling
   * `done`, if the socket cannot send any more.
   */
  send(message: Uint8Array, port: number, address: string, done: (err?: Error | null) => void): void;
  /** Closes the socket. May throw if the caller already closed it. */
  close(): void;
  /** Resolves once the socket is gone, whoever closed it. */
  closed(): Promise<void>;
}

export interface Wiring {
  router: Router;
  devices: Devices;
  client: Client;
  /** Feeds an inbound datagram to the router and the registry. */
  receive(message: Uint8Array, port: number, address: string): void;
  /** Hands a socket error to `onSocketError`; what that throws goes to `onError`. */
  reportSocketError(error: Error): void;
  /** See {@link Lan.close}. */
  close(): Promise<void>;
}

/**
 * Builds the Router/Devices/Client trio over a transport, and the `close()`
 * that takes it down. Throws whatever `Client()` throws for a rejected option
 * (a NaN `defaultTimeoutMs`), so callers release their socket on that path.
 */
export function wire(options: OpenLanOptions, transport: Transport): Wiring {
  const { onSocketError } = options;

  let closing: Promise<void> | undefined;

  // Packets the socket has accepted but not sent. node:dgram looks up the
  // address first, even when it is an IP, so a packet is still queued when
  // send() returns, and closing the socket then drops it without a word.
  let unsent = 0;
  let onAllSent: (() => void) | undefined;

  function sent(err?: Error | null) {
    unsent -= 1;
    if (unsent === 0 && onAllSent) onAllSent();
    if (err) reportSocketError(err);
  }

  // Runs inside the socket's own callbacks, where a throw would be an uncaught
  // exception (Node) or an unhandled rejection (Deno).
  function reportSocketError(error: Error) {
    if (!onSocketError) return;
    try {
      onSocketError(error);
    } catch (err) {
      try { options.onError?.(err); } catch { /* nor may a throwing onError */ }
    }
  }

  const router = Router({
    onSend(message, port, address) {
      // No reply could arrive any more. Throwing makes a send() reject at
      // once instead of waiting out its timeout.
      if (closing) {
        throw new Error('socket closed');
      }
      transport.send(message, port, address, sent);
      unsent += 1;
    },
    ...(options.onMessage ? { onMessage: options.onMessage } : {}),
    ...(options.onError ? { onError: options.onError } : {}),
  });

  const devices = Devices({
    ...(options.onAdded ? { onAdded: options.onAdded } : {}),
    ...(options.onChanged ? { onChanged: options.onChanged } : {}),
    ...(options.onRemoved ? { onRemoved: options.onRemoved } : {}),
    ...(options.onError ? { onError: options.onError } : {}),
  });

  const client = options.defaultTimeoutMs === undefined
    ? Client({ router })
    : Client({ router, defaultTimeoutMs: options.defaultTimeoutMs });

  function release(): Promise<void> {
    try {
      transport.close();
    } catch {
      // The caller closed the raw socket themselves; there is nothing left
      // to release.
    }
    return transport.closed();
  }

  return {
    router,
    devices,
    client,
    receive(message, port, address) {
      if (closing) return;
      devices.register(port, address, router.receive(message));
    },
    reportSocketError,
    close() {
      if (!closing) {
        // Set before anything is disposed: onDisposed runs caller code, which
        // may well call close() again. A socket the caller closed never
        // reports on the packets it dropped, hence the race.
        closing = unsent === 0
          ? release()
          : Promise.race([
              new Promise<void>((resolve) => { onAllSent = resolve; }),
              transport.closed(),
            ]).then(release);
        client.dispose();
        devices.dispose();
      }
      return closing;
    },
  };
}

import {
  Type,
  PORT,
  BROADCAST_ADDRESS,
  NO_TARGET,
} from './constants/index.js';

import {
  encode,
  decodeStateUnhandled,
} from './wire.js';

import {
  PromiseWithResolvers,
  MAX_TIMER_DELAY_MS,
  abortReason,
} from './utils/index.js';

import {
  TimeoutError,
  UnhandledCommandError,
  SequenceExhaustionError,
  DisposedClientError,
  ValidationError,
} from './errors.js';

import type { ClientRouter, ReceivedMessage } from './router.js';

import type { Device } from './devices.js';
import type { AckOnlyCommand, Collector, CommandFields, Decoder, Command, ResponseMode } from './commands/index.js';

export type { ResponseMode } from './commands/index.js';

/** Sequence numbers are limited to 0-254. We use 255 for broadcast messages. */
const SEQUENCE_SPACE = 0xFF;

/** The serial an all-zero target derives to; no device reply ever carries it. */
const ZERO_SERIAL = '000000000000';

interface PendingHandler {
  handle(type: number, payload: Uint8Array): void;
  cancel(reason: Error): void;
}

/** Rejections are always Errors, whatever a decoder or transport threw. */
function toError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}

function registerHandler(
  ackMode: ResponseMode,
  serialNumber: string,
  sequence: number,
  requestType: number,
  decode: Decoder<unknown> | undefined,
  collector: Collector<unknown> | undefined,
  responseType: number | undefined,
  timeoutMs: number,
  responseHandlerMap: Map<string, Map<number, PendingHandler>>,
  pendingBySequence: Map<number, PendingHandler>,
  signal: AbortSignal | undefined,
): Promise<unknown> {
  const { resolve, reject, promise } = PromiseWithResolvers<unknown>();

  let receivedAck = false;
  let receivedResponse = false;
  let responseResult: unknown;
  let settled = false;
  let timeout: ReturnType<typeof setTimeout> | undefined;

  function cleanup() {
    if (signal) {
      signal.removeEventListener('abort', onAbort);
    }
    if (timeout !== undefined) {
      clearTimeout(timeout);
    }
    pendingBySequence.delete(sequence);
    // Drop the per-device map once it has no pending exchanges so devices
    // that disappear from the network do not leak empty maps.
    // Defensive: only if the registry still holds this exchange's map. send()
    // reads caller fields before taking the map, so no caller code can swap
    // it out meanwhile, but never delete another exchange's map.
    if (pendingBySequence.size === 0 && responseHandlerMap.get(serialNumber) === pendingBySequence) {
      responseHandlerMap.delete(serialNumber);
    }
  }

  function settleReject(reason: unknown) {
    if (settled) return;
    settled = true;
    cleanup();
    reject(reason);
  }

  function onAbort() {
    // Only ever attached to a defined signal.
    if (signal) settleReject(abortReason(signal));
  }

  // send() rejects already-aborted signals before calling this function —
  // including ones aborted by caller code it ran first — so no packet is
  // transmitted and no sequence number is consumed, and no caller code runs
  // between that check and here: the signal can only abort *after* the
  // listener below is attached.
  if (signal) {
    signal.addEventListener('abort', onAbort, { once: true });
  }
  // The timeout and the signal are independent: a lost UDP packet must not
  // hang the caller just because they passed a cancellation signal, so the
  // timeout arms whether or not a signal is present. A timeoutMs of 0
  // disables it, leaving the signal (or a response) as the only way to settle.
  if (timeoutMs > 0) {
    const timeoutError = new TimeoutError(timeoutMs, 'device response');
    timeout = setTimeout(settleReject.bind(undefined, timeoutError), Math.min(timeoutMs, MAX_TIMER_DELAY_MS));
  }

  function checkForCompletion() {
    if (
      (ackMode === 'ack-only' && receivedAck) ||
      (ackMode === 'response' && receivedResponse) ||
      (ackMode === 'both' && receivedAck && receivedResponse)
    ) {
      settled = true;
      cleanup();
      resolve(ackMode === 'ack-only' ? undefined : responseResult);
    }
  }

  pendingBySequence.set(sequence, {
    handle(type, payload) {
      if (settled) return;

      if (type === Type.Acknowledgement) {
        receivedAck = true;
        checkForCompletion();
        return;
      }

      // In 'both' mode a complete response can precede the ack. The device
      // has handled the request then, and only the ack is still wanted: a
      // duplicate State packet must not reach a completed collector, nor a
      // stray StateUnhandled reject a request that was answered.
      if (receivedResponse) {
        return;
      }

      if (type === Type.StateUnhandled) {
        // Decoding runs inside the socket's receive path, so a truncated
        // StateUnhandled (which anyone on the LAN can send) must reject this
        // exchange rather than throw out of router.receive().
        let unhandledType: number;
        try {
          unhandledType = decodeStateUnhandled(payload);
        } catch (err) {
          settleReject(toError(err));
          return;
        }
        // StateUnhandled names the request the device could not handle. One
        // naming a different type is a stray — a late reply to an earlier
        // exchange whose sequence number has since been reused — and must
        // not reject this exchange, just as a stray State packet below
        // does not resolve it.
        if (unhandledType !== requestType) {
          return;
        }
        settleReject(new UnhandledCommandError(unhandledType, serialNumber));
        return;
      }

      // A packet of a type the command does not expect is a stray — most
      // likely a late reply to an earlier exchange whose sequence number has
      // since been reused. Ignore it and keep waiting for the real one.
      if (responseType !== undefined && type !== responseType) {
        return;
      }

      // An 'ack-only' exchange resolves with no data, so a State packet the
      // device sends anyway (Get messages are always answered) is not
      // decoded: a failing decoder or a throwing onResponse callback must
      // not reject a call that only asked for the acknowledgement.
      if (ackMode === 'ack-only') {
        return;
      }

      try {
        if (collector !== undefined) {
          // A multi-packet result: the exchange stays open until the
          // collector reports it complete.
          if (!collector.add(payload, type)) {
            return;
          }
          responseResult = collector.result();
        } else if (decode !== undefined) {
          // send() guarantees one of the two for every mode that waits on
          // response data.
          responseResult = decode(payload, type);
        }
      } catch (err) {
        settleReject(toError(err));
        return;
      }

      // decode and onResponse are caller code and may have aborted the signal
      // or disposed the client. This exchange is then over and its sequence
      // number free: completing it again would drop the handler of whichever
      // send() has taken that number since.
      if (settled) return;

      receivedResponse = true;
      checkForCompletion();
    },
    cancel: settleReject,
  });

  return promise;
}

/**
 * Maps a resolved response mode to the awaited result of send(): an 'ack-only'
 * exchange resolves with no response data, every other mode resolves the
 * decoded payload. Keeping this aligned with the runtime prevents the static
 * type from promising a payload that ack-only calls never deliver.
 */
type ModeReturn<T, Mode extends ResponseMode> = Mode extends 'ack-only' ? Promise<void> : Promise<T>;

/**
 * Use a specific mode such as `SendOptions<'response'>` to require that
 * override. Include `undefined` in the mode when the command default is
 * also possible.
 */
export type SendOptions<A extends ResponseMode | undefined = ResponseMode | undefined> = {
  /**
   * Overrides the exchange for this call. Omit it to use the command's own
   * default — Get commands wait for the response data packet, Set commands
   * wait for an acknowledgement — which is right for almost every call.
   *
   * - 'ack-only': Wait for the acknowledgement packet (confirms receipt)
   * - 'response': Wait for the response data packet
   * - 'both': Wait for both packets
   *
   * Protocol caveat: forcing 'response' (or 'both') on a Set command makes
   * the device reply with a State message that may reflect the state from
   * *before* the change was applied, and waiting on two UDP packets gives a
   * call more ways to time out without confirming anything extra. To verify
   * a change took effect, wait for the ack and follow up with the matching
   * Get command.
   *
   * Commands with no decoder (`AckOnlyCommand` — SetReboot, Set64,
   * SetUserPosition, which have no response packet at all) only accept
   * 'ack-only' here; requesting a response from them is a compile error.
   */
  responseMode?: A;
  /**
   * Cancels the exchange when aborted; the promise rejects with the signal's
   * reason. The signal is additive to the timeout — passing a signal does not
   * disable the timeout.
   */
  signal?: AbortSignal;
  /**
   * Per-call override of the client's `defaultTimeoutMs`. Pass 0 to disable
   * the timeout for this call, in which case only a response (or the signal,
   * if provided) settles the promise.
   */
  timeoutMs?: number;
} & (undefined extends A ? unknown : { responseMode: A });

/** Where a {@link Client.broadcast} goes. */
export interface BroadcastOptions {
  /**
   * The destination address. Defaults to the limited broadcast address
   * `255.255.255.255`, which the OS sends out one interface of its
   * choosing. On a host with several interfaces (or a socket bound to one
   * of them), pass the subnet-directed broadcast address of the network
   * the devices are on — e.g. `'192.168.1.255'` for 192.168.1.0/24.
   */
  address?: string;
  /** The destination UDP port. Defaults to 56700, the LIFX port. */
  port?: number;
}

export interface ClientOptions<R extends ClientRouter = ClientRouter> {
  /**
   * Only the sending half of the router is required — see
   * {@link ClientRouter}; the client never calls `receive()`. The concrete
   * type is preserved on {@link Client.router}.
   */
  router: R;
  /**
   * How long send() waits for the device before rejecting with TimeoutError.
   * Applies whether or not a per-call signal is provided; set 0 to disable
   * timeouts by default. Defaults to 3000ms.
   */
  defaultTimeoutMs?: number;
  source?: number;
}

export interface Client<R extends ClientRouter = ClientRouter> extends Disposable {
  readonly router: R;
  readonly source: number;
  /**
   * Disposes of the client and releases its source identifier back to the
   * router. Call this when creating many short-lived clients to prevent
   * source exhaustion. Idempotent. Once disposed, the client cannot be used
   * for further operations. A `using` declaration does the same through
   * `Symbol.dispose` at end of scope.
   */
  dispose(): void;
  /**
   * Fire-and-forget to the whole network (or, with
   * {@link BroadcastOptions.address}, to one subnet). No response is
   * correlated — responses only reach a router-level `onMessage` tap.
   * Throws synchronously if the transport does. Accepts any command
   * regardless of its default response mode, since no exchange is
   * performed.
   */
  broadcast(command: CommandFields<unknown, ResponseMode>, options?: BroadcastOptions): void;
  /**
   * Fire-and-forget to one device: no acknowledgement or response is
   * requested and delivery is not confirmed. Use it for high-rate updates
   * where the next packet supersedes the last; use `send()` when the
   * outcome matters. (Named for what it skips — `send()` also unicasts,
   * but correlates a reply.) Accepts any command regardless of its default
   * response mode, since no exchange is performed. Shares the device's
   * sequence space with `send()` and skips sequence numbers still held by
   * in-flight exchanges, throwing SequenceExhaustionError if none is free.
   */
  sendUnacknowledged(command: CommandFields<unknown, ResponseMode>, device: Device): void;
  /**
   * Sends a command to a device and resolves with its reply, per the
   * response mode (see {@link SendOptions}).
   *
   * Never throws synchronously: every failure surfaces as a rejected promise,
   * so fan-outs like `Promise.all(devices.map(...))` observe all failures
   * uniformly — a disposed client, an aborted signal, exhausted sequence
   * numbers, a throwing transport, a timeout or StateUnhandled reply, a reply
   * the command's decoder cannot decode (e.g. a truncated packet, as a
   * DecodeError), an error thrown by the command's own code
   * (`collect`, a `payload` getter), and ValidationError for invalid
   * input: an unknown `responseMode`, a response mode the command has no
   * decoder for, a `timeoutMs` that is not a non-negative number, or a device
   * whose target is all zeros (its reply carries the device's real serial, so
   * it could never correlate — use `sendUnacknowledged()` for it).
   *
   * The overloads, in order: a {@link Command} with a definite
   * `responseMode`; a {@link Command} with the mode optional or omitted; any
   * command at all with a definite `'ack-only'`, which needs no decoder and
   * always resolves `void`; and an {@link AckOnlyCommand}, or it and
   * {@link Command} at once (a mixed list, a wrapper for every command),
   * with the mode `'ack-only'` or omitted.
   */
  send<T, Default extends ResponseMode = 'response', Override extends ResponseMode = ResponseMode>(
    command: Command<T, Default>,
    device: Device,
    options: SendOptions<Override>,
  ): ModeReturn<T, Override>;
  send<T, Default extends ResponseMode = 'response', Override extends ResponseMode | undefined = undefined>(
    command: Command<T, Default>,
    device: Device,
    options?: SendOptions<Override | undefined>,
  ): ModeReturn<T, Default | Exclude<Override, undefined>>;
  send(command: CommandFields<unknown, ResponseMode>, device: Device, options: SendOptions<'ack-only'>): Promise<void>;
  send<T, Default extends ResponseMode = 'response'>(
    command: Command<T, Default> | AckOnlyCommand,
    device: Device,
    options?: SendOptions<'ack-only' | undefined>,
  ): ModeReturn<T, Default> | Promise<void>;
}

/**
 * Creates a high-level client for communicating with LIFX devices.
 *
 * The Client provides methods for sending commands to devices with automatic
 * timeout handling and response correlation. It uses the Router for message
 * routing and supports both acknowledged and unacknowledged messaging patterns.
 *
 * @param options Configuration options
 * @returns A new client instance
 * @example
 * ```javascript
 * const client = Client({ router });
 * const response = await client.send(GetColor(), device);
 * ```
 */
export function Client<R extends ClientRouter>(options: ClientOptions<R>): Client<R> {
  const defaultTimeoutMs = options.defaultTimeoutMs ?? 3000;
  // NaN and negative values fail the `> 0` arming check exactly like the
  // documented 0, so a NaN (e.g. Number() of an unset environment variable)
  // or a spent budget (`deadline - Date.now()`) would silently disable the
  // timeout and leave every lost packet pending forever.
  if (!(typeof defaultTimeoutMs === 'number' && defaultTimeoutMs >= 0)) {
    throw new ValidationError('defaultTimeoutMs', defaultTimeoutMs, 'must be a non-negative number (0 disables the timeout)');
  }
  const { router } = options;

  // Pending request handlers, keyed by device serial number, then by
  // sequence number. The two-level structure avoids allocating a composite
  // string key per packet and makes free-sequence scanning cheap.
  const responseHandlerMap = new Map<string, Map<number, PendingHandler>>();

  // Per-(client, device) sequence counters, keyed by device serial number.
  // Sequence is a property of the conversation between this client and a
  // device, not of the device itself, so it lives here rather than on the
  // shared Device object. Two clients talking to the same device therefore
  // keep independent sequence spaces.
  const sequences = new Map<string, number>();

  /**
   * Allocates the next sequence number that has no pending exchange. A
   * sequence is only unavailable while a send() to the same device is still
   * in flight, so a slow response (or a timeoutMs: 0 call) never collides
   * with new sends — the counter simply skips over it. Used by
   * sendUnacknowledged() as well: Get messages are answered whether or not
   * res_required is set, so an unacknowledged Get that reused a pending
   * sequence would have its reply delivered to that exchange's decoder.
   * Returns undefined when all 255 sequence numbers are in flight.
   */
  function nextFreeSequence(serialNumber: string): number | undefined {
    const pendingBySequence = responseHandlerMap.get(serialNumber);
    let candidate = sequences.get(serialNumber) ?? 0;
    if (pendingBySequence === undefined || pendingBySequence.size === 0) {
      sequences.set(serialNumber, (candidate + 1) % SEQUENCE_SPACE);
      return candidate;
    }
    for (let i = 0; i < SEQUENCE_SPACE; i++) {
      if (!pendingBySequence.has(candidate)) {
        sequences.set(serialNumber, (candidate + 1) % SEQUENCE_SPACE);
        return candidate;
      }
      candidate = (candidate + 1) % SEQUENCE_SPACE;
    }
    return undefined;
  }

  let disposed = false;

  // Routes inbound messages addressed to this client's source. Kept as a
  // private closure (not exposed on Client) so callers can't bypass routing
  // by invoking it directly.
  function onMessage(message: ReceivedMessage) {
    const header = message.header;
    const responseHandlerEntry = responseHandlerMap.get(message.serialNumber)?.get(header.sequence);

    if (responseHandlerEntry) {
      responseHandlerEntry.handle(header.type, message.payload);
    }
  }

  const source = router.register(onMessage, options.source);

  function dispose() {
    if (disposed) return;
    disposed = true;

    // Deregister first so any in-flight messages routed to this client
    // are dropped before we tear down its pending handlers.
    router.deregister(source, onMessage);

    const error = new DisposedClientError(source);
    const deviceMaps = Array.from(responseHandlerMap.values());
    responseHandlerMap.clear();
    for (const pendingBySequence of deviceMaps) {
      for (const entry of Array.from(pendingBySequence.values())) {
        try {
          entry.cancel(error);
        } catch {
          // Ignore errors during disposal cleanup
        }
      }
    }
  }

  // Only a required override can exclude the command default from the
  // result type. The second overload covers optional modes and options; the
  // last two cover commands that may have no decoder (see Client.send).
  function exchange<T, Default extends ResponseMode = 'response', Override extends ResponseMode = ResponseMode>(
    command: Command<T, Default>,
    device: Device,
    options: SendOptions<Override>,
  ): ModeReturn<T, Override>;
  function exchange<T, Default extends ResponseMode = 'response', Override extends ResponseMode | undefined = undefined>(
    command: Command<T, Default>,
    device: Device,
    options?: SendOptions<Override | undefined>,
  ): ModeReturn<T, Default | Exclude<Override, undefined>>;
  function exchange(command: CommandFields<unknown, ResponseMode>, device: Device, options: SendOptions<'ack-only'>): Promise<void>;
  function exchange<T, Default extends ResponseMode = 'response'>(
    command: Command<T, Default> | AckOnlyCommand,
    device: Device,
    options?: SendOptions<'ack-only' | undefined>,
  ): ModeReturn<T, Default> | Promise<void>;
  function exchange(
    command: CommandFields<unknown, ResponseMode>,
    device: Device,
    options?: SendOptions,
  ): Promise<unknown> {
    if (disposed) return Promise.reject(new DisposedClientError(source));

    const signal = options?.signal;
    // A non-signal (e.g. an AbortController passed in place of its
    // .signal) is rejected before any per-device state is touched.
    // null means no signal, as in fetch()'s RequestInit.
    if (signal !== undefined && signal !== null && typeof signal.addEventListener !== 'function') {
      return Promise.reject(new ValidationError('signal', signal, 'must be an AbortSignal'));
    }
    if (signal?.aborted) {
      // The caller already cancelled: reject before a sequence number is
      // consumed or a packet is transmitted on their behalf. This check
      // must live here (not in registerHandler) precisely so nothing below
      // runs.
      return Promise.reject(abortReason(signal));
    }

    // Everything below runs inside one guard so that no synchronous throw
    // — a user-supplied collect/payload getter, encode() on a malformed
    // device, or anything unforeseen — can escape send() as an exception
    // instead of a rejection.
    let pendingBySequence: Map<number, PendingHandler> | undefined;
    // The serial the per-device map was taken under, for the catch path
    // (re-reading device.serialNumber there would run caller code again).
    let pendingSerial: string | undefined;
    try {
      // Determine response mode: an explicit override wins; otherwise fall
      // back to the command's default mode.
      const ackMode: ResponseMode = options?.responseMode ?? command.defaultResponseMode ?? 'response';

      // Determine protocol flags based on response mode. The default arm is
      // unreachable for typed callers but guards untyped ones: an unknown
      // string would otherwise send a packet that requests nothing and ride
      // to a confusing timeout.
      let resRequired = false;
      let ackRequired = false;

      switch (ackMode) {
        case 'ack-only':
          ackRequired = true;
          break;
        case 'response':
          resRequired = true;
          break;
        case 'both':
          resRequired = true;
          ackRequired = true;
          break;
        default:
          throw new ValidationError('responseMode', ackMode, "expected 'ack-only', 'response', or 'both'");
      }

      const timeoutMs = options?.timeoutMs ?? defaultTimeoutMs;
      if (!(typeof timeoutMs === 'number' && timeoutMs >= 0)) {
        throw new ValidationError('timeoutMs', timeoutMs, 'must be a non-negative number (0 disables the timeout)');
      }

      // A collecting command gets a fresh collector per exchange so
      // multi-packet accumulation state stays safe to reuse across
      // concurrent sends and devices. An ack-only exchange never looks at
      // response data, so it needs neither.
      let collector: Collector<unknown> | undefined;
      let decode: Decoder<unknown> | undefined;
      if (ackMode !== 'ack-only') {
        if (command.collect) {
          collector = command.collect();
        } else {
          decode = command.decode;
          // A mode that waits on response data can never settle without a
          // decoder; fail loudly now instead of letting the call ride to a
          // confusing timeout.
          if (decode === undefined) {
            throw new ValidationError('command', command.type, `response mode '${ackMode}' requires the command to provide decode or collect`);
          }
        }
      }

      // Every remaining read of caller-supplied objects happens here, once:
      // command and device fields may be getters (user code), and one that
      // re-enters send() on this device could settle a nested exchange
      // whose cleanup drops the per-device map this call registers into
      // below, stranding it where no reply can reach it. Nothing after this
      // point runs caller code until the handler is registered.
      const { type, responseType, payload } = command;
      const { serialNumber, target, port, address } = device;

      // An all-zero target reaches whatever device is at the address, but
      // its reply carries that device's real serial, so it is filed under
      // a serial nothing here waits on and the exchange could only time
      // out. Fire-and-forget (sendUnacknowledged) still works for it.
      if (serialNumber === ZERO_SERIAL) {
        throw new ValidationError('device', serialNumber, 'send() needs the device\'s real serial number to correlate its reply; use sendUnacknowledged() for an all-zero target');
      }

      // The checks at the top ran before caller code (collect, the getters
      // above) could abort the signal; an abort from there fired before any
      // listener existed, so re-check before transmitting.
      if (signal?.aborted) {
        throw abortReason(signal);
      }

      // A getter or collect() may also have disposed the client, removing
      // the handler that would route this exchange's reply.
      if (disposed) throw new DisposedClientError(source);

      pendingSerial = serialNumber;
      pendingBySequence = responseHandlerMap.get(serialNumber);
      if (!pendingBySequence) {
        pendingBySequence = new Map();
        responseHandlerMap.set(serialNumber, pendingBySequence);
      }

      const sequence = nextFreeSequence(serialNumber);
      if (sequence === undefined) {
        throw new SequenceExhaustionError(serialNumber);
      }

      const bytes = encode(
        false,
        source,
        target,
        resRequired,
        ackRequired,
        sequence,
        type,
        payload,
      );

      const promise = registerHandler(ackMode, serialNumber, sequence, type, decode, collector, responseType, timeoutMs, responseHandlerMap, pendingBySequence, signal);

      try {
        router.send(bytes, port, address, serialNumber);
      } catch (err) {
        // The transport refused the packet synchronously. Cancel the pending
        // handler (which also clears its timeout and abort listener) so the
        // failure is delivered through the returned promise.
        const entry = pendingBySequence.get(sequence);
        if (entry) {
          entry.cancel(toError(err));
        }
      }

      return promise;
    } catch (err) {
      // A per-device map created for an exchange that never registered a
      // handler must not linger.
      // Defensive: with the reads above taken up front no caller code can
      // swap the registered map in between, but never delete another's.
      if (pendingSerial !== undefined && pendingBySequence && pendingBySequence.size === 0 && responseHandlerMap.get(pendingSerial) === pendingBySequence) {
        responseHandlerMap.delete(pendingSerial);
      }
      return Promise.reject(err);
    }
  }

  const client: Client<R> = {
    get router() {
      return router;
    },
    get source() {
      return source;
    },
    dispose,
    // Enables `using client = Client(...)`: end of scope disposes the client.
    // Requiring Node >= 22 (where Symbol.dispose exists natively) is what
    // makes defining this safe — on older runtimes the symbol was undefined
    // and the computed key silently became the string "undefined".
    [Symbol.dispose]: dispose,
    broadcast(command: CommandFields<unknown, ResponseMode>, options?: BroadcastOptions) {
      if (disposed) throw new DisposedClientError(source);

      const bytes = encode(
        true,
        source,
        NO_TARGET,
        false,
        false,
        0xFF,
        command.type,
        command.payload,
      );

      const port = options?.port ?? PORT;
      const address = options?.address ?? BROADCAST_ADDRESS;
      if (disposed) throw new DisposedClientError(source);
      router.send(bytes, port, address);
    },
    sendUnacknowledged(command: CommandFields<unknown, ResponseMode>, device: Device) {
      if (disposed) throw new DisposedClientError(source);

      const { serialNumber, target, port, address } = device;
      const { type, payload } = command;
      if (disposed) throw new DisposedClientError(source);

      const sequence = nextFreeSequence(serialNumber);
      if (sequence === undefined) {
        throw new SequenceExhaustionError(serialNumber);
      }

      const bytes = encode(
        false,
        source,
        target,
        false,
        false,
        sequence,
        type,
        payload,
      );

      router.send(bytes, port, address, serialNumber);
    },
    send: exchange,
  };

  return client;
}

import { PORT, Type } from './constants/index.js';
import { convertSerialNumberToTarget, convertTargetToSerialNumber, PromiseWithResolvers, MAX_TIMER_DELAY_MS, abortReason } from './utils/index.js';
import { DeviceRemovedError, DisposedDevicesError, TimeoutError, ValidationError } from './errors.js';

/**
 * The minimal decoded-message shape `register()` reads. `ReceivedMessage`
 * (what `router.receive()` returns) satisfies it, so the stock wiring passes
 * straight through; a custom decode pipeline only has to produce these two
 * fields (plus, optionally, the message `type`).
 */
export interface RegistrationMessage {
  serialNumber: string;
  /**
   * When `type` is present, only a message type devices send (a State
   * reply, an Acknowledgement, an EchoResponse) registers; anything else —
   * another controller's request addressing the device — is ignored.
   */
  header: { target: Uint8Array; type?: number };
}

/**
 * The message types devices send. A socket bound to 56700 also sees other
 * controllers' requests — including targeted ones broadcast to reach a
 * device by serial — whose target names the device but whose sender is the
 * controller, so registering from them would re-address the device to it.
 * An allowlist rather than a list of requests: a request type missing from
 * `Type` (CopyFrameBuffer, vendor messages) must not slip through.
 */
const DEVICE_MESSAGE_TYPES: ReadonlySet<number> = new Set(
  Object.entries(Type)
    .filter(([name]) => /^(Sensor)?State|^LightState$|^Acknowledgement$|^EchoResponse$/.test(name))
    .map(([, type]) => type),
);

/**
 * A device's network identity. The fields are read-only for callers: the
 * registry updates a device's `address`/`port` in place when the device
 * reappears at a new location, so every reference stays routable — writing
 * to the fields yourself would desync those references from the registry.
 */
export interface Device {
  readonly address: string;
  readonly port: number;
  readonly target: Uint8Array;
  readonly serialNumber: string;
}

/**
 * The registry's internal, writable view of {@link Device}. Structurally
 * identical, so it satisfies the public read-only type without casts; only
 * code in this module may mutate.
 */
interface MutableDevice {
  address: string;
  port: number;
  target: Uint8Array;
  serialNumber: string;
}

interface DeviceConfigBase {
  address: string;
  port?: number;
}

/**
 * A device needs an identity as well as an address: responses carry the
 * device's serial number in their target field, and that is how `send()`
 * correlates a reply with its request. Provide the serial number (the
 * 12-hex-digit MAC printed on the device, in either case), the 6-byte wire
 * target, or both (which must then name the same device); an address alone
 * would send fine but could never match a reply. For the same reason an
 * all-zero target (whatever device is at the address) works only with
 * `sendUnacknowledged()`; `send()` rejects it.
 */
export type DeviceConfig =
  | (DeviceConfigBase & { serialNumber: string; target?: Uint8Array })
  | (DeviceConfigBase & { target: Uint8Array; serialNumber?: string });

function isValidPort(port: number): boolean {
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

function isZeroTarget(target: Uint8Array): boolean {
  for (let i = 0; i < target.length; i++) {
    if (target[i] !== 0) return false;
  }
  return true;
}

export function Device(config: DeviceConfig): Device {
  return createDevice(config);
}

function createDevice(config: DeviceConfig): MutableDevice {
  if (!config.address) {
    throw new ValidationError('address', config.address, 'is required');
  }

  // Number(): an untyped numeric string (e.g. process.env.LIFX_PORT) is
  // accepted as before and stored as the number the type promises.
  const port = config.port === undefined ? PORT : Number(config.port);
  if (!isValidPort(port)) {
    throw new ValidationError('port', config.port, 'must be between 1 and 65535');
  }

  // The wire target field is 8 bytes: a 6-byte serial plus 2 reserved padding
  // bytes, so both shapes are accepted. Anything else would silently encode a
  // corrupt frame address and derive a serial number that can never match an
  // inbound response, so fail fast here instead.
  if (config.target !== undefined && config.target.length !== 6 && config.target.length !== 8) {
    throw new ValidationError('target', config.target, 'must be 6 bytes (or 8 with two trailing reserved bytes)');
  }

  let target: Uint8Array;
  if (config.target !== undefined) {
    target = config.target;
    if (config.serialNumber !== undefined) {
      // The serial is the correlation key and the target is where packets
      // go; if they name different devices (or the serial is not plain hex),
      // replies are derived under a serial nothing is waiting on and every
      // send() times out. Fail fast instead.
      const serialTarget = convertSerialNumberToTarget(config.serialNumber);
      for (let i = 0; i < 6; i++) {
        if (serialTarget[i] !== target[i]) {
          throw new ValidationError('serialNumber', config.serialNumber, 'does not match target');
        }
      }
    }
  } else if (config.serialNumber) {
    target = convertSerialNumberToTarget(config.serialNumber);
  } else {
    // Responses carry the device's real serial in their target field, so a
    // device without one could be sent to but never matched to a reply:
    // every send() would time out.
    throw new ValidationError('serialNumber', config.serialNumber, 'serialNumber or target is required');
  }
  // Inbound serials are derived from the wire target as lowercase hex, and
  // replies are correlated by string equality, so a serial copied in
  // uppercase from a label or the LIFX app must be normalized or every
  // send() to it times out.
  const serialNumber = config.serialNumber?.toLowerCase()
    ?? convertTargetToSerialNumber(target.length > 6 ? target.subarray(0, 6) : target);

  return {
    address: config.address,
    port,
    target,
    serialNumber,
  };
}

export interface DeviceEventHandlers {
  onAdded?: (device: Device) => void;
  onChanged?: (device: Device) => void;
  onRemoved?: (device: Device) => void;
}

/** What {@link Devices.subscribe} accepts: the registry's events, and their end. */
export interface DeviceSubscriber extends DeviceEventHandlers {
  /**
   * Called once, when the registry is disposed (`lan.close()` does that). No
   * event follows it, so anything built on them can end — which is how
   * `discover()` stops.
   */
  onDisposed?: () => void;
}

export interface DevicesOptions extends DeviceEventHandlers {
  /**
   * How long waitFor() waits for a device to be registered before rejecting
   * with TimeoutError. Applies whether or not a per-call signal is provided; set 0
   * to disable timeouts by default. Defaults to 3000ms.
   */
  defaultTimeoutMs?: number;
  /**
   * Called with whatever a registry callback throws: `onAdded`, `onChanged`,
   * `onRemoved`, or a handler passed to {@link Devices.subscribe}. If not
   * provided these errors are silently discarded, so a buggy callback can
   * neither crash the host process nor keep the other callbacks from running.
   */
  onError?: (error: unknown) => void;
}

export interface WaitForDeviceOptions {
  /**
   * Cancels the lookup when aborted; the promise rejects with the signal's
   * reason. The signal is additive to the timeout — passing a signal does not
   * disable the timeout.
   */
  signal?: AbortSignal;
  /**
   * Per-call override of `defaultTimeoutMs`. Pass 0 to disable the timeout
   * for this call, in which case only registration (or the signal, if
   * provided) settles the promise.
   */
  timeoutMs?: number;
}

export interface Devices extends Disposable {
  /** The number of registered devices. */
  readonly size: number;
  /**
   * Looks up a registered device — synchronously, returning `undefined`
   * when the serial number is not (yet) known. The serial number is matched
   * case-insensitively. To wait for a device that has not been discovered
   * yet, use {@link Devices.waitFor}.
   */
  get(serialNumber: string): Device | undefined;
  /** Whether a device is registered. The serial number is matched case-insensitively. */
  has(serialNumber: string): boolean;
  /**
   * Registers (or updates the address of) the device that sent a message just
   * decoded by `router.receive()`. Pass that result straight through:
   * `received` may be `undefined` (a malformed packet), in which case nothing
   * is registered and `undefined` is returned. A message whose target is all
   * zeros is also ignored (returning `undefined`): that is the broadcast
   * address, used by other controllers' GetService broadcasts, not a device
   * identity. So is one whose `port` is not a valid UDP port (a datagram from
   * source port 0), since nothing could be sent back to it, and so is any
   * message type devices do not send (a Get/Set request is another
   * controller addressing the device, not the device itself). Re-registering a known serial at a new port/address updates it
   * in place and emits `onChanged`. A disposed registry ignores everything.
   */
  register(port: number, address: string, received: RegistrationMessage | undefined): Device | undefined;
  /**
   * Forgets a device. Any `waitFor()` still pending on this serial number
   * rejects with {@link DeviceRemovedError} — a removed device is one the
   * caller no longer wants, so waiting for it cannot be satisfied by a later
   * re-registration. Returns whether the device was known. The serial number
   * is matched case-insensitively.
   */
  remove(serialNumber: string): boolean;
  /**
   * Waits for the device with this serial number to be registered — the
   * discovery rendezvous. A known device resolves immediately; otherwise
   * the promise settles on a future `register()`, the timeout, the signal,
   * a `remove()` of the same serial (rejecting with
   * {@link DeviceRemovedError}), or `dispose()` (rejecting with
   * {@link DisposedDevicesError}). The serial number is matched
   * case-insensitively; one that is not 12 hex digits, or is all zeros (the
   * broadcast address), rejects with ValidationError, since it could never
   * match. For a synchronous check, use {@link Devices.get}.
   */
  waitFor(serialNumber: string, options?: WaitForDeviceOptions): Promise<Device>;
  /**
   * Adds observers of registry events alongside the callbacks fixed at
   * construction; returns a function that removes exactly the handlers this
   * call added. For each event the constructor callback runs first, then
   * subscribers in subscription order. An event raised from within a handler,
   * say by calling `remove()` in `onAdded`, is delivered once all of them have
   * had the current one, so everyone hears events in the order they happened.
   * A handler that throws does not stop the others; the error goes to
   * {@link DevicesOptions.onError}. Each call is independent: subscribing the
   * same function twice invokes it twice per event. Subscribing from within a
   * handler takes effect on the next event; unsubscribing takes effect at
   * once — a handler removed mid-dispatch is skipped if it has not run yet.
   * Throws {@link DisposedDevicesError} on a disposed registry, which has no
   * more events to observe.
   */
  subscribe(handlers: DeviceSubscriber): () => void;
  /**
   * Shuts the registry down; `lan.close()` calls this for you. Pending
   * `waitFor()` calls reject with {@link DisposedDevicesError}, as later ones
   * do, and subscribers get `onDisposed`, after which no callback runs again.
   * `register()` ignores whatever it is given from then on, so a datagram
   * that arrives late is harmless. The devices found so far stay readable
   * through `get()`, `has()`, `size` and iteration. Idempotent. A `using`
   * declaration does the same through `Symbol.dispose` at end of scope.
   */
  dispose(): void;
  /**
   * Iterates the registered devices, live: entries appear and disappear as
   * devices are registered and removed, so copy (`[...devices]`) before
   * mutating the registry while walking it.
   */
  [Symbol.iterator](): IterableIterator<Device>;
}

interface ListenerRecord<Args extends unknown[]> {
  fn: (...args: Args) => void;
}

export function Devices(options: DevicesOptions = {}): Devices {
  const defaultTimeoutMs = options.defaultTimeoutMs ?? 3000;
  // NaN and negative values fail the `> 0` arming check exactly like the
  // documented 0, so they would silently disable the timeout and leave
  // lookups pending forever.
  if (!(typeof defaultTimeoutMs === 'number' && defaultTimeoutMs >= 0)) {
    throw new ValidationError('defaultTimeoutMs', defaultTimeoutMs, 'must be a non-negative number (0 disables the timeout)');
  }

  const knownDevices = new Map<string, MutableDevice>();

  interface Waiter {
    resolve(device: Device): void;
    reject(reason: Error): void;
  }

  const deviceResolvers = new Map<string, Set<Waiter>>();

  let disposed = false;

  // One listener set per event, so dispatching an event never walks handlers
  // that don't observe it. Each handler is wrapped in a per-subscription
  // record: the constructor callbacks are simply the first records (Sets
  // iterate in insertion order, so they run ahead of later subscribers, with
  // no separate dispatch path), and every subscribe() stays independent —
  // subscribing the same function twice registers two records, and each
  // unsubscribe removes only its own.
  const addedListeners = new Set<ListenerRecord<[Device]>>();
  const changedListeners = new Set<ListenerRecord<[Device]>>();
  const removedListeners = new Set<ListenerRecord<[Device]>>();
  const disposedListeners = new Set<ListenerRecord<[]>>();

  if (options.onAdded) addedListeners.add({ fn: options.onAdded });
  if (options.onChanged) changedListeners.add({ fn: options.onChanged });
  if (options.onRemoved) removedListeners.add({ fn: options.onRemoved });

  // A handler may change the registry itself, say remove() a device from
  // onAdded. The event for that waits here until every subscriber has heard
  // the current one: delivered at once, the two would reach later subscribers
  // in reverse, leaving them with a device that is gone or without one that
  // is not.
  const undelivered: (() => void)[] = [];
  let delivering = false;

  function emit<Args extends unknown[]>(listeners: Set<ListenerRecord<Args>>, ...args: Args) {
    if (listeners.size === 0) return;
    // Snapshot membership so a newly subscribed handler cannot replace a
    // removed one mid-event. Unsubscribing still takes effect immediately.
    const recipients = Array.from(listeners);
    undelivered.push(() => deliver(recipients, listeners, args));
    if (delivering) return;
    delivering = true;
    for (let next = undelivered.shift(); next; next = undelivered.shift()) next();
    delivering = false;
  }

  function deliver<Args extends unknown[]>(recipients: ListenerRecord<Args>[], listeners: Set<ListenerRecord<Args>>, args: Args) {
    for (const listener of recipients) {
      if (!listeners.has(listener)) continue;
      // A throwing callback must neither corrupt the registry nor escape
      // into the socket's receive path, where register() runs.
      try { listener.fn(...args); } catch (err) { reportError(err); }
    }
  }

  function reportError(error: unknown) {
    if (options.onError) {
      try { options.onError(error); } catch { /* nor may a throwing onError */ }
    }
  }

  function registerDevice(serialNumber: string, port: number, address: string, target?: Uint8Array): Device {
    const existingDevice = knownDevices.get(serialNumber);
    if (existingDevice) {
      if (port !== existingDevice.port || address !== existingDevice.address) {
        existingDevice.port = port;
        existingDevice.address = address;
        emit(changedListeners, existingDevice);
      }
      return existingDevice;
    }
    // An inbound target is a zero-copy view into the datagram, and the
    // registry keeps the device for its lifetime: copy the 6 bytes rather
    // than pin the whole buffer — or follow a socket layer that reuses it,
    // silently re-addressing every later send to this device. The
    // constructor copies; target.slice() would not, because node:dgram
    // delivers a Buffer, whose slice() is a view.
    const device = createDevice(target ? {
      serialNumber, port, address, target: new Uint8Array(target),
    } : {
      serialNumber, port, address,
    });
    knownDevices.set(serialNumber, device);
    emit(addedListeners, device);
    return device;
  }

  function register(port: number, address: string, received: RegistrationMessage | undefined): Device | undefined {
    // received comes straight from router.receive(), so an undefined result
    // (a malformed packet) registers nothing. Neither does anything on a
    // disposed registry: this runs in the socket's receive path, which may
    // outlive it, so a late datagram is ignored rather than an error.
    if (received === undefined || disposed) {
      return undefined;
    }
    // An all-zero target is the broadcast address, not a device: a socket
    // bound to 56700 sees every other controller's tagged GetService, and
    // registering those would plant a phantom serial 000000000000.
    if (isZeroTarget(received.header.target)) {
      return undefined;
    }
    // register() runs inside the socket's receive path, and anyone on the
    // LAN can send from UDP source port 0: throwing there (createDevice
    // rejects the port) is an uncaught exception on Node and ends the Deno
    // read loop, and updating a known device to it would re-address every
    // later send to an unusable port. Ignore the datagram instead.
    if (!isValidPort(port)) {
      return undefined;
    }
    if (received.header.type !== undefined && !DEVICE_MESSAGE_TYPES.has(received.header.type)) {
      return undefined;
    }
    // Custom decoders may supply mixed-case hex. Use the same key as
    // lookup, removal and waitFor() for both maps.
    const serialNumber = received.serialNumber.toLowerCase();
    const device = registerDevice(serialNumber, port, address, received.header.target);

    // A handler may have removed the device again; a waitFor() made since then
    // waits for the next registration, not for this one.
    const waiters = deviceResolvers.get(serialNumber);
    if (waiters && knownDevices.get(serialNumber) === device) {
      deviceResolvers.delete(serialNumber);
      waiters.forEach((waiter) => {
        try { waiter.resolve(device); } catch { /* one resolver throwing must not block others */ }
      });
    }

    return device;
  }

  function rejectAll(waiters: Set<Waiter>, reason: Error) {
    waiters.forEach((waiter) => {
      try { waiter.reject(reason); } catch { /* one waiter throwing must not block others */ }
    });
  }

  function dispose() {
    if (disposed) return;
    disposed = true;

    const pending = Array.from(deviceResolvers.values());
    deviceResolvers.clear();
    for (const waiters of pending) {
      rejectAll(waiters, new DisposedDevicesError());
    }

    // Dropped before onDisposed runs, so that nothing follows it even if a
    // handler calls remove(). That leaves no one to hear the events still
    // waiting, so onDisposed does not queue behind them.
    addedListeners.clear();
    changedListeners.clear();
    removedListeners.clear();
    deliver(Array.from(disposedListeners), disposedListeners, []);
    disposedListeners.clear();
  }

  return {
    get size() {
      return knownDevices.size;
    },
    get(serialNumber: string): Device | undefined {
      // Registry keys are the lowercase serials derived from the wire. A
      // non-string (an unset environment variable from an untyped caller)
      // is simply not registered.
      return typeof serialNumber === 'string' ? knownDevices.get(serialNumber.toLowerCase()) : undefined;
    },
    has(serialNumber: string): boolean {
      return typeof serialNumber === 'string' && knownDevices.has(serialNumber.toLowerCase());
    },
    register,
    remove(serialNumberInput: string): boolean {
      const serialNumber = serialNumberInput.toLowerCase();
      const device = knownDevices.get(serialNumber);
      const removed = knownDevices.delete(serialNumber);
      // Pending waitFor() promises for this serial must not be satisfied by a
      // future re-registration of a device the caller just discarded — and
      // a call with no timeout would otherwise hang forever — so settle them
      // now. Each waiter's reject() also detaches its own timeout and abort
      // listener.
      const waiters = deviceResolvers.get(serialNumber);
      if (waiters) {
        deviceResolvers.delete(serialNumber);
        rejectAll(waiters, new DeviceRemovedError(serialNumber));
      }
      if (device) {
        emit(removedListeners, device);
      }
      return removed;
    },
    subscribe(handlers: DeviceSubscriber): () => void {
      if (disposed) {
        throw new DisposedDevicesError();
      }
      // Wrap each handler in its own record so the unsubscribe removes exactly
      // what this call added — independent of later mutation of the caller's
      // object and of any other subscriber that passes the same function.
      const added = handlers.onAdded ? { fn: handlers.onAdded } : undefined;
      const changed = handlers.onChanged ? { fn: handlers.onChanged } : undefined;
      const removed = handlers.onRemoved ? { fn: handlers.onRemoved } : undefined;
      const ended = handlers.onDisposed ? { fn: handlers.onDisposed } : undefined;
      if (added) addedListeners.add(added);
      if (changed) changedListeners.add(changed);
      if (removed) removedListeners.add(removed);
      if (ended) disposedListeners.add(ended);
      return () => {
        if (added) addedListeners.delete(added);
        if (changed) changedListeners.delete(changed);
        if (removed) removedListeners.delete(removed);
        if (ended) disposedListeners.delete(ended);
      };
    },
    dispose,
    [Symbol.dispose]: dispose,
    waitFor(serialNumberInput: string, options?: WaitForDeviceOptions): Promise<Device> {
      // Known devices included, as with an aborted signal below: the caller
      // has shut the registry down. get() still reads what it found.
      if (disposed) {
        return Promise.reject(new DisposedDevicesError());
      }
      // waitFor() rejects rather than throws on bad input; a non-string (e.g. an
      // unset environment variable) would otherwise throw out of toLowerCase().
      if (typeof serialNumberInput !== 'string') {
        return Promise.reject(new ValidationError('serialNumber', serialNumberInput, 'must be a string'));
      }
      const serialNumber = serialNumberInput.toLowerCase();
      const signal = options?.signal;
      // A non-signal (e.g. an AbortController passed in place of its
      // .signal) would throw out of addEventListener below instead of
      // rejecting.
      // null means no signal, as in fetch()'s RequestInit.
      if (signal !== undefined && signal !== null && typeof signal.addEventListener !== 'function') {
        return Promise.reject(new ValidationError('signal', signal, 'must be an AbortSignal'));
      }

      if (signal?.aborted) {
        // The caller already cancelled. Reject even when the device is
        // already known — resolving a cancelled lookup is more surprising
        // than rejecting it, and it matches platform abort semantics. (An
        // already-aborted signal also never fires another 'abort' event, so
        // the listener below would never run.)
        return Promise.reject(abortReason(signal));
      }

      // The registry is keyed by the 12-hex-digit serial derived from the
      // wire, so any other form (e.g. a MAC-style 'd0:73:d5:12:34:56') can
      // never match: the lookup would wait out its timeout, or forever with
      // timeoutMs: 0. convertSerialNumberToTarget throws ValidationError.
      try {
        convertSerialNumberToTarget(serialNumber);
      } catch (err) {
        return Promise.reject(err);
      }
      // register() never registers an all-zero target (the broadcast
      // address), so that serial can never match either.
      if (serialNumber === '000000000000') {
        return Promise.reject(new ValidationError('serialNumber', serialNumber, 'the all-zero serial is the broadcast address, never a registered device'));
      }

      // Validated even when the device is already known, so a bad timeout
      // surfaces at once rather than only once a device goes missing.
      const timeoutMs = options?.timeoutMs ?? defaultTimeoutMs;
      if (!(typeof timeoutMs === 'number' && timeoutMs >= 0)) {
        return Promise.reject(new ValidationError('timeoutMs', timeoutMs, 'must be a non-negative number (0 disables the timeout)'));
      }

      const knownDevice = knownDevices.get(serialNumber);
      if (knownDevice) {
        return Promise.resolve(knownDevice);
      }


      const { resolve, reject, promise } = PromiseWithResolvers<Device>();

      let timeout: ReturnType<typeof setTimeout> | undefined;

      function cleanup() {
        if (signal) {
          signal.removeEventListener('abort', onAbort);
        }
        if (timeout !== undefined) {
          clearTimeout(timeout);
        }
      }

      function settleReject(reason: unknown) {
        cleanup();
        // Remove only this call's waiter, and only if the set still holds
        // it: after a remove() settles and drops the set, a fresh waitFor() for
        // the same serial owns a new set, and blindly deleting the map entry
        // here would silently drop that newer waiter.
        const waiters = deviceResolvers.get(serialNumber);
        if (waiters && waiters.delete(waiter) && waiters.size === 0) {
          deviceResolvers.delete(serialNumber);
        }
        reject(reason);
      }

      function onAbort() {
        // Only ever attached to a defined signal.
        if (signal) settleReject(abortReason(signal));
      }

      const waiter: Waiter = {
        resolve(device) {
          cleanup();
          resolve(device);
        },
        reject(reason) {
          // register()/remove() already dropped the set; only the timers
          // and the abort listener are left to release.
          cleanup();
          reject(reason);
        },
      };

      // The timeout and the signal are independent: a device that never
      // appears must not hang the caller just because they passed a
      // cancellation signal, so the timeout arms whether or not a signal is
      // present. A timeoutMs of 0 disables it.
      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
      }
      if (timeoutMs > 0) {
        const timeoutError = new TimeoutError(timeoutMs, 'device discovery');
        timeout = setTimeout(settleReject.bind(undefined, timeoutError), Math.min(timeoutMs, MAX_TIMER_DELAY_MS));
      }

      const waiters = deviceResolvers.get(serialNumber);
      if (!waiters) {
        deviceResolvers.set(serialNumber, new Set([waiter]));
      } else {
        waiters.add(waiter);
      }

      return promise;
    },
    [Symbol.iterator](): IterableIterator<Device> {
      return knownDevices.values();
    },
  };
}
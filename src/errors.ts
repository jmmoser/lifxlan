/**
 * Comprehensive error types for LIFX LAN protocol operations.
 */

/**
 * `String(value)`, for any value at all. Errors describe whatever an untyped
 * caller passed, so describing it must not throw a different error.
 */
function toText(value: unknown): string {
  try {
    return String(value);
  } catch {
    // e.g. a null-prototype object, which has no toString() to call.
    return Object.prototype.toString.call(value);
  }
}

/**
 * `value` itself when `JSON.stringify` accepts it, its text otherwise. A
 * bigint (`durationNs`, say) or a cyclic object makes `JSON.stringify` throw,
 * which would turn logging one error into a second one.
 */
function toJSONValue(value: unknown): unknown {
  try {
    JSON.stringify(value);
    return value;
  } catch {
    return toText(value);
  }
}

/**
 * Base class for all LIFX protocol errors.
 *
 * Every subclass passes its structured data as `context`, so `context` (and
 * therefore `toJSON()`) always carries the same information as the subclass's
 * typed fields — useful for structured logging without instanceof checks.
 */
export class LifxError extends Error {
  // Every class spells out its name instead of reading
  // `this.constructor.name`: a minifier renames the class, and in a bundled
  // application `err.name` would follow it to something like 'i'.
  public override name = 'LifxError';
  public readonly context: Record<string, unknown>;

  constructor(message: string, context: Record<string, unknown> = {}) {
    super(message);
    this.context = context;
  }

  /**
   * A plain object for structured logging, which is also what
   * `JSON.stringify(error)` serializes. A context value JSON cannot represent
   * (a bigint, a cyclic object) appears as its text.
   */
  toJSON() {
    const context: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(this.context)) {
      context[key] = toJSONValue(value);
    }
    return {
      name: this.name,
      message: this.message,
      context,
      stack: this.stack,
    };
  }
}

/**
 * Thrown when a network operation times out.
 */
export class TimeoutError extends LifxError {
  public override name = 'TimeoutError';
  public readonly timeoutMs: number;
  public readonly operation: string;

  constructor(timeoutMs: number, operation = 'operation') {
    super(`${operation} timed out after ${timeoutMs}ms`, { timeoutMs, operation });
    this.timeoutMs = timeoutMs;
    this.operation = operation;
  }
}

/**
 * Thrown when a device returns an unhandled command response.
 */
export class UnhandledCommandError extends LifxError {
  public override name = 'UnhandledCommandError';
  public readonly commandType: number;
  public readonly serialNumber: string | undefined;

  constructor(commandType: number, serialNumber?: string) {
    super(`Device ${serialNumber || 'unknown'} returned unhandled command type: ${commandType}`, { commandType, serialNumber });
    this.commandType = commandType;
    this.serialNumber = serialNumber;
  }
}

/**
 * Thrown when router runs out of available source IDs.
 */
export class SourceExhaustionError extends LifxError {
  public override name = 'SourceExhaustionError';

  constructor() {
    super('No more source IDs available. Consider disposing unused clients.');
  }
}

/**
 * Rejected when all 255 sequence numbers for a device are tied up by
 * in-flight requests, so a new send() cannot be correlated with a response.
 */
export class SequenceExhaustionError extends LifxError {
  public override name = 'SequenceExhaustionError';
  public readonly serialNumber: string;

  constructor(serialNumber: string) {
    super(`All sequence numbers for device ${serialNumber} are in flight. Wait for pending requests to settle or reduce concurrency.`, { serialNumber });
    this.serialNumber = serialNumber;
  }
}

/**
 * Thrown when attempting to use a disposed client.
 */
export class DisposedClientError extends LifxError {
  public override name = 'DisposedClientError';
  public readonly source: number;

  constructor(source: number) {
    super(`Cannot use disposed client with source ${source}`, { source });
    this.source = source;
  }
}

/**
 * Rejected by a pending `devices.waitFor()` when the registry's `remove()` is
 * called for the serial number it is waiting on: the caller explicitly
 * dropped the device, so the lookup can no longer be satisfied.
 */
export class DeviceRemovedError extends LifxError {
  public override name = 'DeviceRemovedError';
  public readonly serialNumber: string;

  constructor(serialNumber: string) {
    super(`Device ${serialNumber} was removed from the registry while a lookup was pending`, { serialNumber });
    this.serialNumber = serialNumber;
  }
}

/**
 * Rejected by `devices.waitFor()`, pending or new, and thrown by
 * `devices.subscribe()` once the registry has been disposed — which
 * `lan.close()` does. No device will be registered again, so there is
 * nothing left to wait for.
 */
export class DisposedDevicesError extends LifxError {
  public override name = 'DisposedDevicesError';

  constructor() {
    super('The device registry has been disposed');
  }
}

/**
 * Thrown when an inbound message cannot be decoded: a datagram too short
 * for its header, a header whose size field is out of range, or a payload
 * shorter than its message type requires. This is about what arrived from
 * the network — anyone on the LAN can send a packet — never about the
 * caller's input, which is what {@link ValidationError} reports.
 */
export class DecodeError extends LifxError {
  public override name = 'DecodeError';
  public readonly reason: string;

  constructor(reason: string, context: Record<string, unknown> = {}) {
    super(`Malformed message: ${reason}`, { reason, ...context });
    this.reason = reason;
  }
}

/**
 * Thrown when the caller's input is invalid: an out-of-range field, a
 * malformed serial number, a bad option. Malformed packets from the network
 * are reported as {@link DecodeError} instead.
 */
export class ValidationError extends LifxError {
  public override name = 'ValidationError';
  public readonly parameter: string;
  public readonly value: unknown;
  public readonly reason: string | undefined;

  constructor(parameter: string, value: unknown, reason?: string) {
    super(`Invalid ${parameter}: ${toText(value)}${reason ? ` (${reason})` : ''}`, { parameter, value, reason });
    this.parameter = parameter;
    this.value = value;
    this.reason = reason;
  }
}

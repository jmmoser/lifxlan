import { ValidationError } from '../errors.js';

const HEX_CHARS = /^[0-9a-fA-F]+$/;


/**
 * The largest delay setTimeout honors (2^31 - 1 ms, about 24.8 days). Node,
 * Bun, and browsers fire a larger delay — Infinity included — after ~1ms
 * instead, so every timer the library arms is clamped to this.
 */
export const MAX_TIMER_DELAY_MS = 0x7FFFFFFF;

/**
 * The rejection reason for an aborted signal. A real AbortSignal always
 * carries one (abort() without an argument supplies an AbortError
 * DOMException), so the fallback only serves a duck-typed signal — and
 * mirrors the platform's default rather than inventing a library error.
 */
export function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('This operation was aborted', 'AbortError');
}

export function PromiseWithResolvers<T>(): {
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
  promise: Promise<T>;
} {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { resolve, reject, promise };
}

export function getRssiStatus(rssi: number) {
  if (rssi === 200) return 'none';

  if (rssi <= -80 || rssi === 4 || rssi === 5 || rssi === 6) {
    return 'very bad';
  }

  if (rssi <= -70 || (rssi >= 7 && rssi <= 11)) {
    return 'somewhat bad';
  }

  if (rssi <= -60 || (rssi >= 12 && rssi <= 16)) {
    return 'alright';
  }

  if (rssi < 0 || rssi > 16) {
    return 'good';
  }

  return 'none';
}

export type RssiStatus = ReturnType<typeof getRssiStatus>;

export function convertSignalToRssi(signal: number): number {
  return Math.floor(10 * Math.log10(signal) + 0.5);
}

/** Byte-to-lowercase-hex lookup table, shared by every hex hot path. */
export const HEX_BYTES: string[] = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'));

export function convertTargetToSerialNumber(slice: Uint8Array): string {
  if (slice.toHex) {
    return slice.toHex();
  }
  // Table-driven fallback: this runs once per inbound packet on runtimes
  // without Uint8Array.prototype.toHex.
  let str = '';
  const { length } = slice;
  for (let i = 0; i < length; i++) {
    str += HEX_BYTES[slice[i]!];
  }
  return str;
}

export function convertSerialNumberToTarget(serialNumber: string): Uint8Array {
  if (serialNumber.length !== 12 || !HEX_CHARS.test(serialNumber)) {
    throw new ValidationError('serialNumber', serialNumber, 'Invalid serial number: must be a 12-character hex string');
  }
  const target = new Uint8Array(6);
  for (let i = 0; i < 6; i++) {
    const offset = 2 * i;
    target[i] = parseInt(serialNumber.slice(offset, offset + 2), 16);
  }
  return target;
}
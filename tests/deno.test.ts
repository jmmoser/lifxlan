/**
 * Exercises the `lifxlan/deno` helper's wiring — send path, read loop,
 * registration, close semantics, error routing — against an in-memory fake
 * of the structural `Deno.DatagramConn` slice the module declares. The
 * module resolves `Deno` from the global scope at call time, so installing
 * a fake namespace on globalThis lets the whole helper run under bun:test.
 * The real-runtime counterpart is scripts/smoke-deno.mjs, which CI runs on
 * actual Deno over loopback UDP.
 */
import { describe, test } from 'bun:test';
import assert from 'node:assert';
import { openLan, type DenoDatagramConn, type DenoNetAddr } from '../src/deno.js';
import { discover } from '../src/discovery.js';
import { Device } from '../src/devices.js';
import { Type } from '../src/constants/index.js';
import { encode, decodeHeader } from '../src/wire.js';
import { GetPower } from '../src/commands/index.js';
import { DisposedClientError, DisposedDevicesError, ValidationError } from '../src/errors.js';
import { convertSerialNumberToTarget } from '../src/utils/index.js';
import { received } from './helpers.js';

const SERIAL = 'd073d5123456';
const DEVICE_ADDR: DenoNetAddr = { transport: 'udp', hostname: '10.0.0.9', port: 56700 };

interface FakeConn extends DenoDatagramConn {
  sent: Array<{ data: Uint8Array; addr: DenoNetAddr }>;
  /** Delivers a datagram to the helper's read loop, as if it arrived. */
  push(data: Uint8Array, from: DenoNetAddr): void;
  failNextSend(err: Error): void;
  /** Fails the pending receive, as a receive error ends Deno's read loop. */
  failReceive(err: Error): void;
  /** Called synchronously for each send; lets a test act as the device. */
  onSend?: (data: Uint8Array, addr: DenoNetAddr) => void;
}

function fakeConn(): FakeConn {
  const queue: Array<[Uint8Array, DenoNetAddr]> = [];
  let waiter: {
    resolve: (r: IteratorResult<[Uint8Array, DenoNetAddr]>) => void;
    reject: (err: Error) => void;
  } | undefined;
  let closed = false;
  let nextSendError: Error | undefined;

  const conn: FakeConn = {
    addr: { transport: 'udp', hostname: '127.0.0.1', port: 41000 },
    sent: [],
    push(data, from) {
      if (waiter) {
        const w = waiter;
        waiter = undefined;
        w.resolve({ value: [data, from], done: false });
      } else {
        queue.push([data, from]);
      }
    },
    failNextSend(err) {
      nextSendError = err;
    },
    failReceive(err) {
      if (waiter) {
        const w = waiter;
        waiter = undefined;
        w.reject(err);
      }
    },
    send(data, addr) {
      conn.sent.push({ data, addr });
      if (conn.onSend) conn.onSend(data, addr);
      if (nextSendError) {
        const err = nextSendError;
        nextSendError = undefined;
        return Promise.reject(err);
      }
      return Promise.resolve(data.length);
    },
    close() {
      closed = true;
      if (waiter) {
        const w = waiter;
        waiter = undefined;
        // Matches Deno: DatagramConn's async iterator catches the
        // BadResource/Interrupted error close() causes and ends cleanly.
        w.resolve({ value: undefined, done: true });
      }
    },
    [Symbol.asyncIterator]() {
      return {
        next(): Promise<IteratorResult<[Uint8Array, DenoNetAddr]>> {
          const item = queue.shift();
          if (item) return Promise.resolve({ value: item, done: false });
          if (closed) return Promise.resolve({ value: undefined, done: true });
          return new Promise((resolve, reject) => {
            waiter = { resolve, reject };
          });
        },
        [Symbol.asyncIterator]() {
          return this;
        },
      };
    },
  };
  return conn;
}

interface ListenOptions { hostname?: string; port: number; transport: 'udp' }

declare global {
  // The helper's `Deno.listenDatagram` lookup resolves against globalThis at
  // call time; this makes the fake installable without `any`.
  var Deno: { listenDatagram(options: ListenOptions): DenoDatagramConn } | undefined;
}

let conn: FakeConn;
let listenOptions: ListenOptions | undefined;

globalThis.Deno = {
  listenDatagram(options) {
    listenOptions = options;
    return conn;
  },
};

function stateServiceFrom(serialNumber: string): Uint8Array {
  return encode(
    false,
    99,
    convertSerialNumberToTarget(serialNumber),
    false,
    false,
    0,
    Type.StateService,
    new Uint8Array([1, 0x7c, 0xdd, 0x00, 0x00]),
  );
}

describe('openLan (deno)', () => {
  test('a NaN defaultTimeoutMs rejects and closes the socket', async () => {
    conn = fakeConn();
    let closeCalls = 0;
    const close = conn.close;
    conn.close = () => {
      closeCalls++;
      close();
    };
    await assert.rejects(openLan({ defaultTimeoutMs: Number.NaN }), ValidationError);
    assert.equal(closeCalls, 1);
  });

  test('binds with mapped options and completes a request/response round trip', async () => {
    conn = fakeConn();
    conn.onSend = (data, addr) => {
      const header = decodeHeader(data);
      if (header.type !== Type.GetPower) return;
      const reply = encode(
        false,
        header.source,
        header.target,
        false,
        false,
        header.sequence,
        Type.StatePower,
        new Uint8Array([0xff, 0xff]),
      );
      conn.push(reply, { transport: 'udp', hostname: addr.hostname, port: addr.port });
    };

    // Destructured on purpose: the documented contract is that nothing on
    // the instance relies on `this`, so unbound use must keep working.
    const { client, devices, close } = await openLan({ address: '127.0.0.1', port: 41000 });
    assert.deepEqual(listenOptions, { hostname: '127.0.0.1', port: 41000, transport: 'udp' });

    const device = Device({ serialNumber: SERIAL, address: DEVICE_ADDR.hostname, port: DEVICE_ADDR.port });
    const power = await client.send(GetPower(), device);
    assert.equal(power, 0xffff);
    assert.deepEqual(conn.sent[0]?.addr, DEVICE_ADDR);
    // The reply flowed through the read loop, so the device registered too.
    assert.equal(devices.get(SERIAL)?.address, DEVICE_ADDR.hostname);

    await close();
  });

  test('read loop registers unsolicited udp datagrams and skips other transports', async () => {
    conn = fakeConn();
    const added: string[] = [];
    const lan = await openLan({
      onAdded(device) {
        added.push(device.serialNumber);
      },
    });

    conn.push(stateServiceFrom(SERIAL), { transport: 'unix', hostname: 'n/a', port: 0 });
    conn.push(stateServiceFrom(SERIAL), DEVICE_ADDR);

    const device = await lan.devices.waitFor(SERIAL, { timeoutMs: 1000 });
    assert.equal(device.port, DEVICE_ADDR.port);
    assert.deepEqual(added, [SERIAL]); // the non-udp datagram registered nothing

    await lan.close();
  });

  test('a throwing onMessage routes to onError and does not end the read loop', async () => {
    conn = fakeConn();
    const errors: unknown[] = [];
    const boom = new Error('tap failed');
    const lan = await openLan({
      onMessage() { throw boom; },
      onError(err) { errors.push(err); },
    });

    const other = 'd073d5abcdef';
    conn.push(stateServiceFrom(SERIAL), DEVICE_ADDR);
    await lan.devices.waitFor(SERIAL, { timeoutMs: 1000 });
    // A second datagram still arrives: the throw did not kill the loop.
    conn.push(stateServiceFrom(other), DEVICE_ADDR);
    await lan.devices.waitFor(other, { timeoutMs: 1000 });
    assert.deepEqual(errors, [boom, boom]);

    await lan.close();
  });

  test('close() rejects pending sends, ends the read loop, and is idempotent', async () => {
    conn = fakeConn();
    const errors: Error[] = [];
    const lan = await openLan({
      onSocketError(err) {
        errors.push(err);
      },
    });

    const device = Device({ serialNumber: SERIAL, address: DEVICE_ADDR.hostname, port: DEVICE_ADDR.port });
    const pending = lan.client.send(GetPower(), device, { timeoutMs: 10_000 });

    const first = lan.close();
    assert.equal(lan.close(), first);
    await first; // resolves only once the read loop has ended

    await assert.rejects(pending, DisposedClientError);
    assert.equal(errors.length, 0); // close() interrupting the loop is not an error
    assert.equal(typeof lan[Symbol.asyncDispose], 'function');
    await lan[Symbol.asyncDispose]();
  });

  test('close() keeps the socket open until packets still being sent are out', async () => {
    conn = fakeConn();
    let finishSend = () => {};
    conn.send = () => new Promise((resolve) => { finishSend = () => { resolve(36); }; });
    let socketClosed = false;
    const close = conn.close;
    conn.close = () => {
      socketClosed = true;
      close();
    };
    const lan = await openLan();
    lan.client.sendUnacknowledged(GetPower(), Device({ serialNumber: SERIAL, address: DEVICE_ADDR.hostname }));
    const closed = lan.close();
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(socketClosed, false);
    finishSend();
    await closed;
    assert.equal(socketClosed, true);
  });

  test('close() waits for packets still being sent after a receive error too', async () => {
    conn = fakeConn();
    let finishSend = () => {};
    conn.send = () => new Promise((resolve) => { finishSend = () => { resolve(36); }; });
    let socketClosed = false;
    const close = conn.close;
    conn.close = () => {
      socketClosed = true;
      close();
    };
    const lan = await openLan();
    lan.client.sendUnacknowledged(GetPower(), Device({ serialNumber: SERIAL, address: DEVICE_ADDR.hostname }));
    await new Promise((resolve) => setTimeout(resolve, 0)); // read loop is waiting
    conn.failReceive(new Error('ECONNRESET')); // ends reception, not the socket
    await new Promise((resolve) => setTimeout(resolve, 0));

    const closed = lan.close();
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(socketClosed, false);
    finishSend();
    await closed;
    assert.equal(socketClosed, true);
  });

  test('a read loop that fails because of close() is a normal shutdown', async () => {
    // Today's Deno ends the iterator cleanly when the socket is closed. One
    // that threw instead would not have anything worth reporting either.
    conn = fakeConn();
    const errors: Error[] = [];
    conn.close = () => { conn.failReceive(new Error('BadResource')); };
    const lan = await openLan({ onSocketError(err) { errors.push(err); } });
    await lan.close();
    assert.deepEqual(errors, []);
  });

  test('close() rejects pending lookups', async () => {
    conn = fakeConn();
    const lan = await openLan();
    const lookup = lan.devices.waitFor(SERIAL, { timeoutMs: 0 });
    await Promise.all([assert.rejects(lookup, DisposedDevicesError), lan.close()]);
  });

  test('an error thrown by a registry callback reaches onError, without a message', async () => {
    conn = fakeConn();
    const calls: unknown[][] = [];
    const boom = new Error('callback failed');
    const lan = await openLan({
      onAdded() { throw boom; },
      onError(...args) { calls.push(args); },
    });
    lan.devices.register(56700, DEVICE_ADDR.hostname, received(SERIAL));
    assert.deepEqual(calls, [[boom]]);
    await lan.close();
  });

  test('a throwing onSocketError reaches onError instead of rejecting anything', async () => {
    conn = fakeConn();
    const calls: unknown[][] = [];
    const boom = new Error('callback failed');
    const lan = await openLan({
      onSocketError() { throw boom; },
      onError(...args) {
        calls.push(args);
        throw new Error('onError failed'); // must not escape either
      },
    });
    conn.failNextSend(new Error('NetworkUnreachable'));
    lan.client.sendUnacknowledged(GetPower(), Device({ serialNumber: SERIAL, address: DEVICE_ADDR.hostname }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.deepEqual(calls, [[boom]]);

    conn.failReceive(new Error('ECONNRESET'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.deepEqual(calls, [[boom], [boom]]);
    await lan.close(); // waits for the read loop, so it would reject as well
  });

  test('discovery ends once close() begins instead of rebroadcasting forever', async () => {
    conn = fakeConn();
    const lan = await openLan({ onSocketError() {} });
    const discovery = discover(lan.router, lan.devices, { intervalMs: 5, maxIntervalMs: 5 });
    const next = discovery.next();
    await lan.close();
    const sentAtClose = conn.sent.length;
    const outcome = await Promise.race([next, new Promise((resolve) => setTimeout(() => resolve('still running'), 100))]);
    assert.deepEqual(outcome, { value: undefined, done: true });
    assert.ok(conn.sent.length <= sentAtClose + 1);
    discovery.dispose();
  });

  test('sending through the router throws as soon as close() begins', async () => {
    // Synchronously, before the read loop has noticed the close.
    conn = fakeConn();
    const lan = await openLan({ onSocketError() {} });
    const closed = lan.close();
    assert.throws(() => lan.router.send(new Uint8Array(36), 56700, '10.0.0.9'), /socket closed/);
    await closed;
  });

  test('a receive error ends reception and makes later sends fail fast', async () => {
    // Deno's read loop cannot resume after a receive error, so no reply can
    // arrive: sends must throw (send() rejects at once) rather than wait.
    conn = fakeConn();
    const errors: Error[] = [];
    const lan = await openLan({ onSocketError(err) { errors.push(err); } });
    await new Promise((resolve) => setTimeout(resolve, 0)); // read loop is waiting
    conn.failReceive(new Error('ECONNRESET'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(errors.length, 1);
    const device = Device({ serialNumber: SERIAL, address: DEVICE_ADDR.hostname, port: DEVICE_ADDR.port });
    await assert.rejects(lan.client.send(GetPower(), device, { timeoutMs: 0 }), /socket closed/);
    await lan.close();
  });

  test('a send() made from onSocketError after a receive error fails fast as well', async () => {
    conn = fakeConn();
    const device = Device({ serialNumber: SERIAL, address: DEVICE_ADDR.hostname });
    let attempt: Promise<void> | undefined;
    const lan = await openLan({
      onSocketError() {
        attempt = assert.rejects(lan.client.send(GetPower(), device), /socket closed/);
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 0)); // read loop is waiting
    conn.failReceive(new Error('ECONNRESET'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.ok(attempt !== undefined);
    await attempt;
    await lan.close();
  });

  test('discovery also ends when the caller closes the raw socket', async () => {
    // lan.socket is the documented escape hatch; closing it ends the read
    // loop, after which no reply could arrive, so sends fail fast as on Node.
    conn = fakeConn();
    const lan = await openLan({ onSocketError() {} });
    const discovery = discover(lan.router, lan.devices, { intervalMs: 5, maxIntervalMs: 5 });
    const next = discovery.next();
    lan.socket.close();
    const outcome = await Promise.race([next, new Promise((resolve) => setTimeout(() => resolve('still running'), 100))]);
    assert.deepEqual(outcome, { value: undefined, done: true });
    discovery.dispose();
    await lan.close();
  });

  test('async send failures route to onSocketError instead of rejecting anything', async () => {
    conn = fakeConn();
    const errors: Error[] = [];
    const lan = await openLan({
      onSocketError(err) {
        errors.push(err);
      },
    });

    const device = Device({ serialNumber: SERIAL, address: DEVICE_ADDR.hostname, port: DEVICE_ADDR.port });
    conn.failNextSend(new Error('NetworkUnreachable'));
    lan.client.sendUnacknowledged(GetPower(), device); // fire-and-forget: nothing to await

    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(errors.length, 1);
    assert.equal(errors[0]?.message, 'NetworkUnreachable');

    await lan.close();
  });
});

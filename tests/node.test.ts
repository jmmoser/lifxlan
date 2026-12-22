/**
 * Exercises the `lifxlan/node` helper over real `node:dgram` loopback
 * sockets (bun implements node:dgram, so this runs in the normal suite): a
 * fake device on 127.0.0.1 answers the packets openLan()'s wiring sends. No
 * broadcasts are ever sent — every packet is unicast to a loopback port —
 * so nothing leaves the machine.
 */
import { describe, test, spyOn } from 'bun:test';
import assert from 'node:assert';
import dgram from 'node:dgram';
import { openLan } from '../src/node.js';
import { discover } from '../src/discovery.js';
import { Device, type Device as DeviceType } from '../src/devices.js';
import { Type } from '../src/constants/index.js';
import { encode, decodeHeader, type Header } from '../src/wire.js';
import { GetPower, SetPower } from '../src/commands/index.js';
import { DisposedClientError, DisposedDevicesError, ValidationError } from '../src/errors.js';
import { convertSerialNumberToTarget } from '../src/utils/index.js';
import { received } from './helpers.js';

const SERIAL = 'd073d5123456';

function bind(socket: dgram.Socket): Promise<number> {
  return new Promise((resolve, reject) => {
    socket.once('error', reject);
    socket.once('listening', () => resolve(socket.address().port));
    socket.bind(0, '127.0.0.1');
  });
}

function closeSocket(socket: dgram.Socket): Promise<void> {
  return new Promise((resolve) => {
    try {
      socket.close(resolve);
    } catch {
      resolve();
    }
  });
}

/**
 * A loopback stand-in for a LIFX device: answers GetPower with
 * StatePower(0xFFFF), echoing source/sequence/target the way real firmware
 * does so the client's correlation finds the exchange.
 */
async function openFakeDevice(): Promise<{ socket: dgram.Socket; port: number }> {
  const socket = dgram.createSocket('udp4');
  socket.on('message', (message, remote) => {
    const header = decodeHeader(message);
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
    socket.send(reply, remote.port, remote.address);
  });
  const port = await bind(socket);
  return { socket, port };
}

describe('openLan', () => {
  test('request/response round trip over loopback UDP', async () => {
    const fake = await openFakeDevice();
    // Destructured on purpose: the documented contract is that nothing on
    // the instance relies on `this`, so unbound use must keep working.
    const { client, devices, close } = await openLan({ address: '127.0.0.1' });
    try {
      const device = Device({ serialNumber: SERIAL, address: '127.0.0.1', port: fake.port });
      const power = await client.send(GetPower(), device);
      assert.equal(power, 0xffff);
      // The reply flowed through the built-in wiring, so the fake device is
      // now also in the registry.
      assert.equal(devices.get(SERIAL)?.port, fake.port);
    } finally {
      await close();
      await closeSocket(fake.socket);
    }
  });

  test('unsolicited packets register devices; onAdded and onMessage fire', async () => {
    const added: DeviceType[] = [];
    const tapped: Header[] = [];
    const fake = dgram.createSocket('udp4');
    const fakePort = await bind(fake);
    const lan = await openLan({
      address: '127.0.0.1',
      onAdded(device) {
        added.push(device);
      },
      onMessage({ header }) {
        tapped.push(header);
      },
    });
    try {
      const lanAddress = lan.socket.address();
      // Source 99 is nobody's client, mimicking a StateService that answers
      // some other requester's broadcast.
      const announce = encode(
        false,
        99,
        convertSerialNumberToTarget(SERIAL),
        false,
        false,
        0,
        Type.StateService,
        new Uint8Array([1, 0x7c, 0xdd, 0x00, 0x00]),
      );
      fake.send(announce, lanAddress.port, '127.0.0.1');

      const device = await lan.devices.waitFor(SERIAL, { timeoutMs: 2000 });
      assert.equal(device.address, '127.0.0.1');
      assert.equal(device.port, fakePort);
      assert.equal(added.length, 1);
      assert.equal(added[0], device);
      assert.equal(tapped.length, 1);
      assert.equal(tapped[0]?.type, Type.StateService);
    } finally {
      await lan.close();
      await closeSocket(fake);
    }
  });

  test('a throwing onMessage routes to onError instead of crashing', async () => {
    const errors: unknown[] = [];
    const boom = new Error('tap failed');
    const fake = dgram.createSocket('udp4');
    await bind(fake);
    const lan = await openLan({
      address: '127.0.0.1',
      onMessage() { throw boom; },
      onError(err) { errors.push(err); },
    });
    try {
      const lanPort = lan.socket.address().port;
      const announce = (serialNumber: string) => encode(
        false, 99, convertSerialNumberToTarget(serialNumber), false, false, 0,
        Type.StateService, new Uint8Array([1, 0x7c, 0xdd, 0x00, 0x00]),
      );
      fake.send(announce(SERIAL), lanPort, '127.0.0.1');
      await lan.devices.waitFor(SERIAL, { timeoutMs: 2000 });
      fake.send(announce('d073d5abcdef'), lanPort, '127.0.0.1');
      await lan.devices.waitFor('d073d5abcdef', { timeoutMs: 2000 });
      assert.deepEqual(errors, [boom, boom]);
    } finally {
      await lan.close();
      await closeSocket(fake);
    }
  });

  test('close() rejects pending sends and is idempotent', async () => {
    const fake = dgram.createSocket('udp4');
    const silentPort = await bind(fake); // bound but never answers
    const lan = await openLan({ address: '127.0.0.1' });
    try {
      const device = Device({ serialNumber: SERIAL, address: '127.0.0.1', port: silentPort });
      const pending = lan.client.send(GetPower(), device, { timeoutMs: 10_000 });

      const first = lan.close();
      assert.equal(lan.close(), first); // every call returns the same promise
      await first;

      await assert.rejects(pending, DisposedClientError);
      assert.equal(typeof lan[Symbol.asyncDispose], 'function');
      await lan[Symbol.asyncDispose](); // still resolves after close()
    } finally {
      await closeSocket(fake);
    }
  });

  test('packets sent right before close() still go out', async () => {
    const arrived: number[] = [];
    const fake = dgram.createSocket('udp4');
    const port = await bind(fake);
    const both = new Promise<void>((resolve) => {
      fake.on('message', (message) => {
        arrived.push(decodeHeader(message).type);
        if (arrived.length === 2) resolve();
      });
    });
    const lan = await openLan({ address: '127.0.0.1' });
    try {
      // node:dgram has only queued these when the calls return, and closing
      // the socket at that point discards them without reporting an error.
      lan.client.sendUnacknowledged(SetPower(false), Device({ serialNumber: SERIAL, address: '127.0.0.1', port }));
      lan.client.broadcast(SetPower(false), { address: '127.0.0.1', port });
      await lan.close();
      await Promise.race([both, new Promise((resolve) => setTimeout(resolve, 1000))]);
      assert.deepEqual(arrived, [Type.SetPower, Type.SetPower]);
    } finally {
      await closeSocket(fake);
    }
  });

  test('close() keeps the socket open until every packet is accounted for', async () => {
    const errors: Error[] = [];
    const seen: number[] = [];
    const lan = await openLan({
      address: '127.0.0.1',
      onSocketError(err) { errors.push(err); },
      onMessage({ header }) { seen.push(header.type); },
    });
    const callbacks: Array<(err?: Error) => void> = [];
    lan.socket.send = (...args: unknown[]) => {
      const callback = args.at(-1);
      assert.ok(typeof callback === 'function');
      callbacks.push((err) => { callback(err); });
    };
    const device = Device({ serialNumber: SERIAL, address: '127.0.0.1', port: 56700 });
    lan.client.sendUnacknowledged(SetPower(false), device);
    lan.client.sendUnacknowledged(SetPower(false), device);

    const closed = lan.close();
    callbacks[0]?.();
    await new Promise((resolve) => setTimeout(resolve, 10));
    lan.socket.address(); // throws once the socket is closed
    // Open only to send: what still arrives is no longer handled.
    const target = convertSerialNumberToTarget(SERIAL);
    lan.socket.emit('message', encode(false, 2, target, false, false, 0, Type.Acknowledgement), { address: '127.0.0.1', port: 56700, family: 'IPv4', size: 36 });
    assert.deepEqual(seen, []);
    callbacks[1]?.(new Error('EHOSTUNREACH'));
    await closed;
    assert.throws(() => lan.socket.address());
    // A packet that fails this late is reported like any other.
    assert.deepEqual(errors.map((err) => err.message), ['EHOSTUNREACH']);
  });

  test('close() settles when the caller closed the raw socket with a packet still queued', async () => {
    const device = Device({ serialNumber: SERIAL, address: '127.0.0.1', port: 56700 });
    for (const pauseMs of [undefined, 10]) {
      const lan = await openLan({ address: '127.0.0.1' });
      lan.client.sendUnacknowledged(SetPower(false), device);
      lan.socket.close(); // drops the packet, and never calls back about it
      if (pauseMs !== undefined) await new Promise((resolve) => setTimeout(resolve, pauseMs));
      await lan.close();
    }
  });

  test('close() ends discovery and pending lookups at once', async () => {
    const lan = await openLan({ address: '127.0.0.1' });
    const known = lan.devices.register(56700, '127.0.0.1', received('d073d5abcdef'));
    const lookup = lan.devices.waitFor(SERIAL, { timeoutMs: 0 });
    const discovery = discover(lan.router, lan.devices, { broadcastAddress: '127.0.0.1' });
    await Promise.all([assert.rejects(lookup, DisposedDevicesError), lan.close()]);

    // What was found is still delivered, and still there to read.
    assert.deepEqual(await discovery.next(), { value: known, done: false });
    assert.deepEqual(await discovery.next(), { value: undefined, done: true });
    assert.deepEqual([...lan.devices], [known]);
  });

  test('sending through the router throws as soon as close() begins', async () => {
    const lan = await openLan({ address: '127.0.0.1' });
    lan.router.send(new Uint8Array(36), 56700, '127.0.0.1'); // keeps the socket open a little longer
    const closed = lan.close();
    assert.throws(() => lan.router.send(new Uint8Array(36), 56700, '127.0.0.1'), /socket closed/);
    await closed;
  });

  test('close() called again from onDisposed returns the same promise', async () => {
    const lan = await openLan({ address: '127.0.0.1' });
    let inner: Promise<void> | undefined;
    lan.devices.subscribe({ onDisposed() { inner = lan.close(); } });
    const outer = lan.close();
    assert.equal(inner, outer);
    await outer;
  });

  test('an error thrown by a registry callback reaches onError, without a message', async () => {
    const calls: unknown[][] = [];
    const boom = new Error('callback failed');
    const lan = await openLan({
      address: '127.0.0.1',
      onAdded() { throw boom; },
      onError(...args) { calls.push(args); },
    });
    lan.devices.register(56700, '127.0.0.1', received(SERIAL));
    assert.deepEqual(calls, [[boom]]);
    await lan.close();
  });

  test('a throwing onSocketError reaches onError instead of crashing the process', async () => {
    const calls: unknown[][] = [];
    const boom = new Error('callback failed');
    const lan = await openLan({
      address: '127.0.0.1',
      onSocketError() { throw boom; },
      onError(...args) {
        calls.push(args);
        throw new Error('onError failed'); // must not escape either
      },
    });
    let sendCallback: ((err: Error) => void) | undefined;
    lan.socket.send = (...args: unknown[]) => {
      const callback = args.at(-1);
      assert.ok(typeof callback === 'function');
      sendCallback = (err) => { callback(err); };
    };
    lan.client.sendUnacknowledged(SetPower(false), Device({ serialNumber: SERIAL, address: '127.0.0.1' }));

    // The socket calls both of these, so what they throw is an uncaught
    // exception.
    sendCallback?.(new Error('EHOSTUNREACH'));
    lan.socket.emit('error', new Error('socket failed'));
    assert.deepEqual(calls, [[boom], [boom]]);
    await lan.close();
  });

  test('rejects when the port is already taken', async () => {
    const squatter = dgram.createSocket('udp4');
    const port = await bind(squatter);
    try {
      await assert.rejects(openLan({ port, address: '127.0.0.1' }));
    } finally {
      await closeSocket(squatter);
    }
  });

  test('a NaN defaultTimeoutMs rejects and closes the socket', async () => {
    const create = spyOn(dgram, 'createSocket');
    try {
      await assert.rejects(openLan({ defaultTimeoutMs: Number.NaN }), ValidationError);
      const created = create.mock.results[0];
      assert.ok(created !== undefined && created.type === 'return');
      const socket: dgram.Socket = created.value;
      // Closing an already-closed dgram socket throws.
      assert.throws(() => socket.close());
    } finally {
      create.mockRestore();
    }
  });

  test('a bind() that throws synchronously still closes the socket', async () => {
    // bind() throws, rather than emitting 'error', on invalid arguments
    // (a non-string address from an untyped caller); the socket must be
    // released on that path too.
    const realCreateSocket = dgram.createSocket;
    const failure = new Error('bad bind arguments');
    let socket: dgram.Socket | undefined;
    const create = spyOn(dgram, 'createSocket').mockImplementation(() => {
      const created = realCreateSocket('udp4');
      created.bind = () => { throw failure; };
      socket = created;
      return created;
    });
    try {
      await assert.rejects(openLan(), (error) => error === failure);
    } finally {
      create.mockRestore();
    }
    assert.ok(socket !== undefined);
    // Closing an already-closed dgram socket throws.
    assert.throws(() => socket?.close());
  });

  test('defaultTimeoutMs is forwarded to the client', async () => {
    const fake = dgram.createSocket('udp4');
    const silentPort = await bind(fake);
    const lan = await openLan({ address: '127.0.0.1', defaultTimeoutMs: 50 });
    try {
      const device = Device({ serialNumber: SERIAL, address: '127.0.0.1', port: silentPort });
      const started = Date.now();
      await assert.rejects(lan.client.send(GetPower(), device));
      assert.ok(Date.now() - started < 3000, 'timed out via the 50ms override, not the 3s default');
    } finally {
      await lan.close();
      await closeSocket(fake);
    }
  });
});

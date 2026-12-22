import { describe, test } from 'bun:test';
import assert from 'node:assert';
import { Client } from '../src/client.js';
import { Router, type ClientRouter, type MessageHandler } from '../src/router.js';
import { Device, type Device as DeviceType } from '../src/devices.js';
import { Type } from '../src/constants/index.js';
import { encode, decodeHeader, type Header } from '../src/wire.js';
import type { Command } from '../src/commands/index.js';
import { GetPower, GetService, GetColor, GetColorZones, Get64, SetPower } from '../src/commands/index.js';
import { DisposedClientError, UnhandledCommandError, TimeoutError, ValidationError, SequenceExhaustionError, DecodeError } from '../src/errors.js';

describe('client', () => {
  const sharedDevice = Device({
    serialNumber: 'abcdef123456',
    port: 1234,
    address: '1.2.3.4',
  });

  test('send', async () => {
    const client = Client({
      defaultTimeoutMs: 0,
      router: Router({
        onSend(messsage) {
          const header = decodeHeader(messsage);
          const payload = new Uint8Array(2);
          new DataView(payload.buffer).setUint16(0, 65535, true);
          assert.equal(header.source, client.source);
          assert.equal(header.sequence, 0);
          client.router.receive(
            encode(
              header.tagged,
              header.source,
              header.target,
              false,
              false,
              header.sequence,
              Type.StatePower,
              payload,
            ),
          );
        },
      }),
    });

    const device = Device({
      serialNumber: 'abcdef123456',
      port: 1234,
      address: '1.2.3.4',
    });

    const res = await client.send(GetPower(), device);

    assert.equal(res, 0xFFFF);
  });

  test('send correlates replies to a device whose serial was given in uppercase', async () => {
    // Inbound serials are derived from the wire target as lowercase hex; a
    // serial copied in uppercase from a label must still match its replies.
    const client = Client({
      defaultTimeoutMs: 200,
      router: Router({
        onSend(message) {
          const header = decodeHeader(message);
          const payload = new Uint8Array([0xFF, 0xFF]);
          client.router.receive(
            encode(false, header.source, header.target, false, false, header.sequence, Type.StatePower, payload),
          );
        },
      }),
    });

    const device = Device({ serialNumber: 'D073D5ABCDEF', address: '1.2.3.4' });
    assert.equal(device.serialNumber, 'd073d5abcdef');
    assert.equal(await client.send(GetPower(), device), 0xFFFF);
  });

  test('works with a custom router that implements only ClientRouter', async () => {
    // This router has no receive() pipeline — it synthesizes responses in
    // send() — proving Client needs only ClientRouter, not Router.
    const handlers = new Map<number, MessageHandler>();
    const router: ClientRouter = {
      register(handler, source) {
        const resolved = source ?? 2;
        handlers.set(resolved, handler);
        return resolved;
      },
      deregister(source, handler) {
        if (handlers.get(source) === handler) {
          handlers.delete(source);
        }
      },
      send(message, _port, _address, serialNumber) {
        const request = decodeHeader(message);
        const payload = new Uint8Array(2);
        new DataView(payload.buffer).setUint16(0, 0xABCD, true);
        const response = decodeHeader(encode(
          false,
          request.source,
          request.target,
          false,
          false,
          request.sequence,
          Type.StatePower,
          payload,
        ));
        handlers.get(request.source)?.({ header: response, payload, serialNumber: serialNumber ?? '' });
      },
    };

    const client = Client({ router });
    try {
      const res = await client.send(GetPower(), sharedDevice);
      assert.equal(res, 0xABCD);
    } finally {
      client.dispose();
    }
    assert.equal(handlers.size, 0);
  });

  test('send with ack-only option', async () => {
    const client = Client({
      defaultTimeoutMs: 0,
      router: Router({
        onSend(messsage) {
          const header = decodeHeader(messsage);
          assert.equal(header.source, client.source);
          client.router.receive(
            encode(
              header.tagged,
              header.source,
              header.target,
              false,
              false,
              header.sequence,
              Type.Acknowledgement,
            ),
          );
        },
      }),
    });

    await client.send(GetPower(), sharedDevice, { responseMode: 'ack-only' });

    await client.send(GetPower(), sharedDevice, { responseMode: 'ack-only', signal: new AbortController().signal });
  });

  test('ack-only does not decode a State reply, so a throwing onResponse cannot reject it', async () => {
    // Get messages are answered whether or not res_required is set, so an
    // ack-only Get still sees its State packet; that packet must not reach
    // the decoder (or the user's onResponse) of a call that asked only for
    // the ack.
    let onResponseCalls = 0;
    const client = Client({
      defaultTimeoutMs: 200,
      router: Router({
        onSend(message) {
          const header = decodeHeader(message);
          const zone = new Uint8Array(10);
          zone[0] = 1; // zonesCount
          client.router.receive(encode(false, header.source, header.target, false, false, header.sequence, Type.StateZone, zone));
          client.router.receive(encode(false, header.source, header.target, false, false, header.sequence, Type.Acknowledgement));
        },
      }),
    });

    const command = GetColorZones({
      startIndex: 0,
      endIndex: 0,
      onResponse() {
        onResponseCalls++;
        throw new Error('callback must not run');
      },
    });
    assert.equal(await client.send(command, sharedDevice, { responseMode: 'ack-only' }), undefined);
    assert.equal(onResponseCalls, 0);
  });

  test('Set command default (ack-only) resolves undefined', async () => {
    const client = Client({
      defaultTimeoutMs: 0,
      router: Router({
        onSend(message) {
          const header = decodeHeader(message);
          // A Set command defaults to ack-only: request an ack, not a response.
          assert.equal(header.ackRequired, true);
          assert.equal(header.resRequired, false);
          client.router.receive(
            encode(
              header.tagged,
              header.source,
              header.target,
              false,
              false,
              header.sequence,
              Type.Acknowledgement,
            ),
          );
        },
      }),
    });

    // The static type is Promise<void>; assert the runtime agrees (no payload).
    const result = await client.send(SetPower(true), sharedDevice);
    assert.equal(result, undefined);

    client.dispose();
  });

  test('send with ack-only and StateUnhandled response', async () => {
    const client = Client({
      defaultTimeoutMs: 0,
      router: Router({
        onSend(messsage) {
          const header = decodeHeader(messsage);
          assert.equal(header.source, client.source);
          const payload = new Uint8Array(2);
          // StateUnhandled carries the type of the request the device could
          // not handle.
          new DataView(payload.buffer).setUint16(0, Type.GetPower, true);
          client.router.receive(
            encode(
              header.tagged,
              header.source,
              header.target,
              false,
              false,
              header.sequence,
              Type.StateUnhandled,
              payload,
            ),
          );
        },
      }),
    });

    await assert.rejects(() => client.send(GetPower(), sharedDevice, { responseMode: 'ack-only' }), (error) => {
      return error instanceof UnhandledCommandError && error.commandType === Type.GetPower;
    });
  });

  test('a StateUnhandled naming a different request type is ignored and the exchange keeps waiting', async () => {
    // The same stray-packet case as an unexpected State type: a late
    // StateUnhandled for an earlier GetColor exchange arrives on a reused
    // sequence. It must not reject the GetPower call; the real StatePower
    // that follows resolves it.
    const client = Client({
      defaultTimeoutMs: 0,
      router: Router({
        onSend(message) {
          const header = decodeHeader(message);
          const stray = new Uint8Array(2);
          new DataView(stray.buffer).setUint16(0, Type.GetColor, true);
          client.router.receive(
            encode(header.tagged, header.source, header.target, false, false, header.sequence, Type.StateUnhandled, stray),
          );
          const payload = new Uint8Array(2);
          new DataView(payload.buffer).setUint16(0, 65535, true);
          client.router.receive(
            encode(header.tagged, header.source, header.target, false, false, header.sequence, Type.StatePower, payload),
          );
        },
      }),
    });

    assert.equal(await client.send(GetPower(), sharedDevice), 65535);

    client.dispose();
  });

  test('broadcast', () => {
    const client = Client({
      defaultTimeoutMs: 0,
      router: Router({
        onSend() {},
      }),
    });

    client.broadcast(GetService());
  });

  test('sendUnacknowledged', () => {
    const client = Client({
      defaultTimeoutMs: 0,
      router: Router({
        onSend() {},
      }),
    });

    client.sendUnacknowledged(GetService(), sharedDevice);
  });

  test('abort send', async () => {
    const client = Client({
      defaultTimeoutMs: 0,
      router: Router({
        onSend() {},
      }),
    });

    const signal = AbortSignal.timeout(0);

    // Rejects with the signal's reason (a DOMException named TimeoutError here).
    await assert.rejects(() => client.send(GetPower(), sharedDevice, { signal }), (error) => {
      return error instanceof DOMException && error.name === 'TimeoutError';
    });
  });

  test('send rejects with the abort reason', async () => {
    const client = Client({
      defaultTimeoutMs: 0,
      router: Router({
        onSend() {},
      }),
    });

    const controller = new AbortController();
    const promise = client.send(GetPower(), sharedDevice, { signal: controller.signal });

    const reason = new Error('user cancelled');
    controller.abort(reason);

    await assert.rejects(promise, (error) => error === reason);
  });

  test('pre-aborted signal rejects immediately', async () => {
    const client = Client({
      // No timeout fallback: a hang here would never resolve.
      defaultTimeoutMs: 0,
      router: Router({
        onSend() {},
      }),
    });

    const reason = new Error('already cancelled');
    const signal = AbortSignal.abort(reason);

    await assert.rejects(() => client.send(GetPower(), sharedDevice, { signal }), (error) => {
      return error === reason;
    });
  });

  test('pre-aborted signal does not transmit or consume a sequence number', async () => {
    let sendCount = 0;
    const client = Client({
      defaultTimeoutMs: 0,
      router: Router({
        onSend(message) {
          sendCount++;
          const header = decodeHeader(message);
          // The aborted send below must not have consumed sequence 0.
          assert.equal(header.sequence, 0);
          const payload = new Uint8Array(2);
          new DataView(payload.buffer).setUint16(0, 65535, true);
          client.router.receive(
            encode(
              header.tagged,
              header.source,
              header.target,
              false,
              false,
              header.sequence,
              Type.StatePower,
              payload,
            ),
          );
        },
      }),
    });

    await assert.rejects(
      () => client.send(GetPower(), sharedDevice, { signal: AbortSignal.abort() }),
    );
    assert.equal(sendCount, 0); // nothing was transmitted for the aborted call

    await client.send(GetPower(), sharedDevice);
    assert.equal(sendCount, 1);

    client.dispose();
  });

  test('abort after the response has settled is a no-op', async () => {
    const client = Client({
      defaultTimeoutMs: 0,
      router: Router({
        onSend(message) {
          const header = decodeHeader(message);
          const payload = new Uint8Array(2);
          new DataView(payload.buffer).setUint16(0, 65535, true);
          client.router.receive(
            encode(
              header.tagged,
              header.source,
              header.target,
              false,
              false,
              header.sequence,
              Type.StatePower,
              payload,
            ),
          );
        },
      }),
    });

    const controller = new AbortController();
    const result = await client.send(GetPower(), sharedDevice, { signal: controller.signal });
    assert.equal(result, 65535);

    // The settled exchange already removed its abort listener; this must not
    // re-settle the promise or surface an unhandled rejection.
    controller.abort(new Error('too late'));
    await new Promise((resolve) => setTimeout(resolve, 1));

    client.dispose();
  });

  test('multi-response command times out when only partially complete', async () => {
    const client = Client({
      defaultTimeoutMs: 0,
      router: Router({
        onSend(message) {
          const header = decodeHeader(message);
          // Deliver only zone 0 of the two requested zones; the exchange
          // stays open (expectMore) and must be settled by the timeout.
          const payload = new Uint8Array(10);
          const view = new DataView(payload.buffer);
          view.setUint8(0, 2); // zonesCount
          view.setUint8(1, 0); // zoneIndex
          client.router.receive(
            encode(
              header.tagged,
              header.source,
              header.target,
              false,
              false,
              header.sequence,
              Type.StateZone,
              payload,
            ),
          );
        },
      }),
    });

    await assert.rejects(
      () => client.send(GetColorZones({ startIndex: 0, endIndex: 1 }), sharedDevice, { timeoutMs: 10 }),
      (error) => error instanceof TimeoutError,
    );

    client.dispose();
  });

  test('send times out even when a signal is provided', async () => {
    const client = Client({
      defaultTimeoutMs: 1,
      router: Router({
        onSend() {},
      }),
    });

    // The signal never aborts; the timeout must still settle the promise
    // instead of hanging forever on the lost response.
    await assert.rejects(
      () => client.send(GetPower(), sharedDevice, { signal: new AbortController().signal }),
      (error) => error instanceof TimeoutError,
    );
  });

  test('per-send timeoutMs overrides the default', async () => {
    const client = Client({
      defaultTimeoutMs: 0,
      router: Router({
        onSend() {},
      }),
    });

    await assert.rejects(
      () => client.send(GetPower(), sharedDevice, { timeoutMs: 1 }),
      (error) => error instanceof TimeoutError && error.timeoutMs === 1,
    );
  });

  test('a timeoutMs past the setTimeout range (Infinity) does not fire at once', async () => {
    // setTimeout runs a delay above 2^31 - 1 ms after ~1ms; the client must
    // clamp it rather than reject with a spurious TimeoutError.
    const client = Client({ defaultTimeoutMs: Infinity, router: Router({ onSend() {} }) });
    const controller = new AbortController();
    const reason = new Error('done waiting');
    // Observe both rejections up front, so a premature TimeoutError fails
    // this test instead of surfacing as an unhandled rejection elsewhere.
    const settled = Promise.all([
      assert.rejects(client.send(GetPower(), sharedDevice, { signal: controller.signal }), (error) => error === reason),
      assert.rejects(client.send(GetPower(), sharedDevice, { timeoutMs: 3e9, signal: controller.signal }), (error) => error === reason),
    ]);

    settled.catch(() => {});

    await new Promise((resolve) => setTimeout(resolve, 20));
    controller.abort(reason);
    await settled;
  });

  test('a NaN or negative timeout is rejected instead of silently disabling the timeout', async () => {
    // NaN fails the `> 0` arming check like 0, so a lost packet would leave
    // the call pending forever.
    assert.throws(() => Client({ defaultTimeoutMs: Number.NaN, router: Router({ onSend() {} }) }), ValidationError);

    let sends = 0;
    const client = Client({ router: Router({ onSend() { sends++; } }) });
    await assert.rejects(client.send(GetPower(), sharedDevice, { timeoutMs: Number.NaN }), ValidationError);
    // A negative value (a spent `deadline - Date.now()` budget) fails the
    // same check.
    assert.throws(() => Client({ defaultTimeoutMs: -1, router: Router({ onSend() {} }) }), ValidationError);
    await assert.rejects(client.send(GetPower(), sharedDevice, { timeoutMs: -5 }), ValidationError);
    // An untyped bigint passes `>= 0` but throws in the timer math after the
    // abort listener is attached; it must be rejected up front.
    // @ts-expect-error -- an untyped caller passing a bigint
    assert.throws(() => Client({ defaultTimeoutMs: 5000n, router: Router({ onSend() {} }) }), ValidationError);
    // @ts-expect-error -- an untyped caller passing a bigint
    await assert.rejects(client.send(GetPower(), sharedDevice, { timeoutMs: 5000n }), ValidationError);
    // @ts-expect-error -- an untyped caller passing an AbortController for its .signal
    await assert.rejects(client.send(GetPower(), sharedDevice, { signal: new AbortController() }), ValidationError);
    assert.equal(sends, 0);
    // null still means "no signal" (fetch()'s convention), not an error: the
    // exchange goes out and times out normally.
    // @ts-expect-error -- an untyped caller passing null
    await assert.rejects(client.send(GetPower(), sharedDevice, { signal: null, timeoutMs: 1 }), TimeoutError);
    assert.equal(sends, 1);
    client.dispose();
  });

  test('send() rejects an all-zero-target device whose reply could never correlate', async () => {
    // The device answers with its real serial, filed under nothing pending.
    let sends = 0;
    const client = Client({ defaultTimeoutMs: 0, router: Router({ onSend() { sends++; } }) });
    const anyDevice = Device({ address: '10.0.0.5', target: new Uint8Array(6) });
    await assert.rejects(client.send(GetPower(), anyDevice), ValidationError);
    assert.equal(sends, 0);
    // Fire-and-forget to whatever is at the address still works.
    client.sendUnacknowledged(GetPower(), anyDevice);
    assert.equal(sends, 1);
    client.dispose();
  });

  test('a payload getter that re-enters send() does not strand the outer exchange', async () => {
    // The nested send's transport throws synchronously, settling it inside
    // the outer send(); its cleanup must not drop the per-device map the
    // outer exchange registers into, or the outer reply could never land.
    let failNext = false;
    let outer: Header | undefined;
    const client = Client({
      defaultTimeoutMs: 200,
      router: Router({
        onSend(message) {
          if (failNext) {
            failNext = false;
            throw new Error('transport down');
          }
          outer = decodeHeader(message);
        },
      }),
    });
    const nested: Promise<unknown>[] = [];
    const command: Command<number, 'response'> = {
      type: Type.GetPower,
      responseType: Type.StatePower,
      decode: GetPower().decode,
      defaultResponseMode: 'response',
      get payload() {
        failNext = true;
        nested.push(client.send(GetPower(), sharedDevice).catch(() => {}));
        return new Uint8Array(0);
      },
    };
    const promise = client.send(command, sharedDevice);
    await Promise.all(nested);
    assert.ok(outer !== undefined);
    client.router.receive(encode(false, outer.source, outer.target, false, false, outer.sequence, Type.StatePower, new Uint8Array([0xFF, 0xFF])));
    assert.equal(await promise, 0xFFFF);
    client.dispose();
  });

  test('type/responseType getters that re-enter send() on every read do not strand the outer exchange', async () => {
    // Every caller-supplied field is read once, before the per-device map
    // is taken — not only payload. The getters act on every read, so any
    // later re-read would strand the outer exchange.
    let inNested = false;
    let outer: Header | undefined;
    const client = Client({
      defaultTimeoutMs: 200,
      router: Router({
        onSend(message) {
          if (inNested) throw new Error('transport down');
          outer = decodeHeader(message);
        },
      }),
    });
    const nested: Promise<unknown>[] = [];
    const reenter = () => {
      if (inNested) return;
      inNested = true;
      nested.push(client.send(GetPower(), sharedDevice).catch(() => {}));
      inNested = false;
    };
    const command: Command<number, 'response'> = {
      get type() { reenter(); return Type.GetPower; },
      get responseType() { reenter(); return Type.StatePower; },
      decode: GetPower().decode,
      defaultResponseMode: 'response',
    };
    const promise = client.send(command, sharedDevice);
    await Promise.all(nested);
    assert.ok(outer !== undefined);
    client.router.receive(encode(false, outer.source, outer.target, false, false, outer.sequence, Type.StatePower, new Uint8Array([0xFF, 0xFF])));
    assert.equal(await promise, 0xFFFF);
    client.dispose();
  });

  test('device getters that re-enter send() on every read do not strand the outer exchange', async () => {
    // A getter that acts on each read (not just the first) pins that every
    // device field is read once, before the per-device map is taken.
    let inNested = false;
    let outer: Header | undefined;
    const client = Client({
      defaultTimeoutMs: 200,
      router: Router({
        onSend(message) {
          if (inNested) throw new Error('transport down');
          outer = decodeHeader(message);
        },
      }),
    });
    const nested: Promise<unknown>[] = [];
    const reenter = () => {
      if (inNested) return;
      inNested = true;
      nested.push(client.send(GetPower(), sharedDevice).catch(() => {}));
      inNested = false;
    };
    const device: DeviceType = {
      get target() { reenter(); return sharedDevice.target; },
      get serialNumber() { reenter(); return sharedDevice.serialNumber; },
      address: sharedDevice.address,
      port: sharedDevice.port,
    };
    const promise = client.send(GetPower(), device);
    await Promise.all(nested);
    assert.ok(outer !== undefined);
    client.router.receive(encode(false, outer.source, outer.target, false, false, outer.sequence, Type.StatePower, new Uint8Array([0xFF, 0xFF])));
    assert.equal(await promise, 0xFFFF);
    client.dispose();
  });

  test('disposing from a payload getter prevents transmission', async () => {
    let sends = 0;
    const client = Client({ router: Router({ onSend() { sends++; } }) });
    const command = {
      ...GetPower(),
      get payload() {
        client.dispose();
        return new Uint8Array(0);
      },
    };
    await assert.rejects(client.send(command, sharedDevice, { timeoutMs: 0 }), DisposedClientError);
    assert.equal(sends, 0);
  });

  test('fire-and-forget sends also honor disposal during command preparation', () => {
    let sends = 0;
    const router = Router({ onSend() { sends++; } });
    for (const method of ['broadcast', 'sendUnacknowledged'] as const) {
      const client = Client({ router });
      const command = {
        ...GetPower(),
        get payload() {
          client.dispose();
          return new Uint8Array(0);
        },
      };
      assert.throws(() => client[method](command, sharedDevice), DisposedClientError);
    }
    assert.equal(sends, 0);
  });

  test('an abort raised by caller code inside send() is honored', async () => {
    // A payload getter (or createDecoder) runs after the up-front aborted
    // check and before any abort listener exists.
    let sends = 0;
    const client = Client({ defaultTimeoutMs: 0, router: Router({ onSend() { sends++; } }) });
    const controller = new AbortController();
    const reason = new Error('aborted from payload');
    const command: Command<number, 'response'> = {
      type: Type.GetPower,
      responseType: Type.StatePower,
      decode: GetPower().decode,
      defaultResponseMode: 'response',
      get payload() {
        controller.abort(reason);
        return new Uint8Array(0);
      },
    };
    await assert.rejects(client.send(command, sharedDevice, { signal: controller.signal }), (error) => error === reason);
    assert.equal(sends, 0);
    // The client is still usable for the same device afterwards.
    await assert.rejects(client.send(GetPower(), sharedDevice, { timeoutMs: 1 }), TimeoutError);
    client.dispose();
  });

  test('timeoutMs: 0 disables the timeout for a call', async () => {
    const client = Client({
      defaultTimeoutMs: 1,
      router: Router({
        onSend() {},
      }),
    });

    const controller = new AbortController();
    const promise = client.send(GetPower(), sharedDevice, { timeoutMs: 0, signal: controller.signal });

    // Give the (overridden) 1ms default timeout a chance to fire first; the
    // abort reason below proves it did not.
    await new Promise((resolve) => setTimeout(resolve, 10));
    const reason = new Error('done waiting');
    controller.abort(reason);

    await assert.rejects(promise, (error) => error === reason);
  });

  test('timeout send', async () => {
    const client = Client({
      defaultTimeoutMs: 1,
      router: Router({
        onSend() { },
      }),
    });

    await assert.rejects(() => client.send(GetPower(), sharedDevice), (error) => {
      return Error.isError(error) && error.name === 'TimeoutError';
    });
  });

  test('dispose', () => {
    const client = Client({
      defaultTimeoutMs: 0,
      router: Router({
        onSend() {},
      }),
    });

    client.dispose();
  });

  test('send rejects when decoder throws', async () => {
    const client = Client({
      defaultTimeoutMs: 60000,
      router: Router({
        onSend(message) {
          const header = decodeHeader(message);
          // Echo back StatePower with a 1-byte payload so the StatePower
          // decoder reads past the buffer and throws.
          client.router.receive(
            encode(
              header.tagged,
              header.source,
              header.target,
              false,
              false,
              header.sequence,
              Type.StatePower,
              new Uint8Array(1),
            ),
          );
        },
      }),
    });

    await assert.rejects(() => client.send(GetPower(), sharedDevice));
  });

  test('send on a disposed client rejects instead of throwing', async () => {
    const client = Client({
      router: Router({ onSend() {} }),
    });
    client.dispose();

    // Must not throw synchronously: the failure has to surface through the
    // returned promise so Promise.all fan-outs observe it uniformly.
    const promise = client.send(GetPower(), sharedDevice);
    await assert.rejects(promise, (error: unknown) => Error.isError(error) && error.name === 'DisposedClientError');
  });

  test('send rejects when the transport throws synchronously', async () => {
    const client = Client({
      defaultTimeoutMs: 60000,
      router: Router({
        onSend() {
          throw new Error('socket closed');
        },
      }),
    });

    const promise = client.send(GetPower(), sharedDevice);
    await assert.rejects(promise, /socket closed/);

    // The failed exchange must release its sequence/handler immediately
    // (not wait for the timeout), so a retry can reuse the slot.
    const retry = client.send(GetPower(), sharedDevice, { timeoutMs: 1 });
    await assert.rejects(retry, /socket closed/);
  });

  test('send rejects when collect throws synchronously', async () => {
    const client = Client({
      router: Router({ onSend() {} }),
    });

    const promise = client.send(
      { type: 1234, collect: () => { throw new Error('decoder construction failed'); } },
      sharedDevice,
    );
    await assert.rejects(promise, /decoder construction failed/);

    // The failed exchange must not leave per-device state behind; a normal
    // send afterwards still works.
    await assert.rejects(client.send(GetPower(), sharedDevice, { timeoutMs: 1 }), TimeoutError);
  });

  test('send rejects response modes on commands without a decoder', async () => {
    const client = Client({
      router: Router({ onSend() {} }),
    });

    // Both are compile errors for typed callers; the runtime check is for
    // untyped ones.
    await assert.rejects(
      // @ts-expect-error no decoder, and the default mode is 'response'
      client.send({ type: 1234 }, sharedDevice),
      (error: unknown) => Error.isError(error) && error.name === 'ValidationError',
    );
    await assert.rejects(
      // @ts-expect-error no decoder to satisfy 'both'
      client.send({ type: 1234 }, sharedDevice, { responseMode: 'both' }),
      (error: unknown) => Error.isError(error) && error.name === 'ValidationError',
    );

    // ack-only needs no decoder and must still work.
    let sent = 0;
    const ackClient = Client({
      defaultTimeoutMs: 0,
      router: Router({
        onSend(message) {
          sent++;
          const header = decodeHeader(message);
          ackClient.router.receive(
            encode(header.tagged, header.source, header.target, false, false, header.sequence, Type.Acknowledgement),
          );
        },
      }),
    });
    await ackClient.send({ type: 1234 }, sharedDevice, { responseMode: 'ack-only' });
    assert.equal(sent, 1);
  });

  test('send skips sequence numbers held by in-flight requests', async () => {
    const observed: number[] = [];
    const client = Client({
      defaultTimeoutMs: 0,
      router: Router({
        onSend(message) {
          const header = decodeHeader(message);
          observed.push(header.sequence);
          if (observed.length > 1) {
            // Answer everything except the first (stuck) request.
            const payload = new Uint8Array(2);
            client.router.receive(
              encode(header.tagged, header.source, header.target, false, false, header.sequence, Type.StatePower, payload),
            );
          }
        },
      }),
    });

    // Request with sequence 0 never gets a response and never times out.
    const stuck = client.send(GetPower(), sharedDevice, { signal: new AbortController().signal });

    // Drive the counter through the entire sequence space. Each send must
    // skip the still-pending sequence 0 instead of conflicting with it.
    for (let i = 0; i < 300; i++) {
      await client.send(GetPower(), sharedDevice);
    }

    assert.equal(observed[0], 0);
    assert.ok(observed.slice(1).every((sequence) => sequence !== 0), 'in-flight sequence 0 must never be reused');

    client.dispose();
    await assert.rejects(stuck, (error: unknown) => Error.isError(error) && error.name === 'DisposedClientError');
  });

  test('a request sent from onResponse after aborting the exchange still gets its reply', async () => {
    const sequences: number[] = [];
    const router = Router({
      onSend(message) { sequences.push(decodeHeader(message).sequence); },
    });
    const client = Client({ router, defaultTimeoutMs: 200 });
    const reply = (sequence: number, type: number, payload: Uint8Array) => {
      router.receive(encode(false, client.source, sharedDevice.target, false, false, sequence, type, payload));
    };

    const controller = new AbortController();
    const reason = new Error('user cancelled');
    let next: Promise<number> | undefined;
    const aborted = client.send(GetColorZones({
      startIndex: 0,
      endIndex: 7,
      onResponse() {
        controller.abort(reason);
        next = client.send(GetPower(), sharedDevice);
      },
    }), sharedDevice, { signal: controller.signal });
    // These hold every other sequence number, so the request sent from
    // onResponse gets the one the abort has just freed.
    const others = Array.from({ length: 254 }, () => client.send(GetPower(), sharedDevice));

    const zones = new Uint8Array(2 + 8 * 8);
    zones[0] = 8; // zones_count
    reply(0, Type.StateMultiZone, zones);
    assert.equal(sequences.length, 256);
    assert.equal(sequences.at(-1), 0);
    for (let sequence = 0; sequence < 255; sequence++) {
      reply(sequence, Type.StatePower, new Uint8Array([0xff, 0xff]));
    }

    await assert.rejects(aborted, (error) => error === reason);
    assert.equal(await next, 0xffff);
    assert.ok((await Promise.all(others)).every((power) => power === 0xffff));
  });

  test('dispose rejects pending send promises with DisposedClientError', async () => {
    const client = Client({
      defaultTimeoutMs: 60000,
      router: Router({
        onSend() {},
      }),
    });

    const pending = client.send(GetPower(), sharedDevice);
    client.dispose();

    await assert.rejects(pending, (error: unknown) => Error.isError(error) && error.name === 'DisposedClientError');
  });

  test('max number of inflight ack-only requests', async () => {
    const client = Client({
      // No timeout: the dangling sends must stay pending instead of piling
      // up unhandled TimeoutError rejections after the test ends.
      defaultTimeoutMs: 0,
      router: Router({
        onSend() { },
      }),
    });

    const device = Device({
      serialNumber: 'abcdef123456',
      port: 1234,
      address: '1.2.3.4',
    });

    for (let i = 0; i < 255; i++) {
      client.send(GetPower(), device, { responseMode: 'ack-only', signal: new AbortController().signal });
    }

    await assert.rejects(
      client.send(GetPower(), device, { responseMode: 'ack-only', signal: new AbortController().signal }),
      (error: unknown) => Error.isError(error) && error.name === 'SequenceExhaustionError',
    );
  });

  test('max number of inflight send requests', async () => {
    const client = Client({
      // No timeout: the dangling sends must stay pending instead of piling
      // up unhandled TimeoutError rejections after the test ends.
      defaultTimeoutMs: 0,
      router: Router({
        onSend() { },
      }),
    });

    const device = Device({
      serialNumber: 'abcdef123456',
      port: 1234,
      address: '1.2.3.4',
    });

    for (let i = 0; i < 255; i++) {
      client.send(GetPower(), device, { signal: new AbortController().signal });
    }

    await assert.rejects(
      client.send(GetPower(), device, { signal: new AbortController().signal }),
      (error: unknown) => Error.isError(error) && error.name === 'SequenceExhaustionError',
    );
  });

  test('send multi-response command with expectMore true', async () => {
    let responseCount = 0;
    const client = Client({
      defaultTimeoutMs: 0,
      router: Router({
        onSend(message) {
          const header = decodeHeader(message);
          assert.equal(header.source, client.source);
          
          // Simulate multiple responses arriving
          setTimeout(() => {
            // First response: StateZone for zone 0 (expectMore = true)
            const stateZoneBytes = new Uint8Array(36 + 13);
            const view = new DataView(stateZoneBytes.buffer);
            view.setUint16(32, Type.StateZone, true); // message type
            view.setUint8(36, 2); // zonesCount
            view.setUint8(37, 0); // zoneIndex
            view.setUint16(38, 120, true); // hue
            view.setUint16(40, 65535, true); // saturation
            view.setUint16(42, 32768, true); // brightness
            view.setUint16(44, 3500, true); // kelvin
            
            client.router.receive(
              encode(
                header.tagged,
                header.source,
                header.target,
                false,
                false,
                header.sequence,
                Type.StateZone,
                stateZoneBytes.subarray(36), // payload only
              ),
            );
            responseCount++;
          }, 0);
          
          setTimeout(() => {
            // Second response: StateZone for zone 1 (expectMore = false)
            const stateZoneBytes = new Uint8Array(36 + 13);
            const view = new DataView(stateZoneBytes.buffer);
            view.setUint16(32, Type.StateZone, true); // message type
            view.setUint8(36, 2); // zonesCount
            view.setUint8(37, 1); // zoneIndex
            view.setUint16(38, 240, true); // hue
            view.setUint16(40, 65535, true); // saturation
            view.setUint16(42, 32768, true); // brightness
            view.setUint16(44, 3500, true); // kelvin
            
            client.router.receive(
              encode(
                header.tagged,
                header.source,
                header.target,
                false,
                false,
                header.sequence,
                Type.StateZone,
                stateZoneBytes.subarray(36), // payload only
              ),
            );
            responseCount++;
          }, 1);
        },
      }),
    });

    const device = Device({
      serialNumber: 'abcdef123456',
      port: 1234,
      address: '1.2.3.4',
    });

    // Request zones 0-1, should receive 2 StateZone responses
    const result = await client.send(GetColorZones({ startIndex: 0, endIndex: 1 }), device);
    
    // The two packets are assembled into one result, in zone order.
    assert.equal(result.zonesCount, 2);
    assert.equal(result.zoneIndex, 0);
    assert.equal(result.colors.length, 2);
    assert.equal(result.colors[0]?.hue, 120);
    assert.equal(result.colors[1]?.hue, 240);
    assert.equal(responseCount, 2); // Verify both responses were received
  });

  test('multi-response command instance is reusable across concurrent sends', async () => {
    const client = Client({
      defaultTimeoutMs: 0,
      router: Router({
        onSend(message) {
          const header = decodeHeader(message);
          // Respond synchronously with both zones for whichever device was
          // addressed; handlers are registered before router.send() runs.
          for (const zoneIndex of [0, 1]) {
            const payload = new Uint8Array(10);
            const view = new DataView(payload.buffer);
            view.setUint8(0, 2); // zonesCount
            view.setUint8(1, zoneIndex); // zoneIndex
            view.setUint16(2, 120 + zoneIndex, true); // hue
            client.router.receive(
              encode(
                header.tagged,
                header.source,
                header.target,
                false,
                false,
                header.sequence,
                Type.StateZone,
                payload,
              ),
            );
          }
        },
      }),
    });

    const deviceA = Device({ serialNumber: 'abcdef123401', port: 1234, address: '1.2.3.4' });
    const deviceB = Device({ serialNumber: 'abcdef123402', port: 1234, address: '1.2.3.5' });

    // The same command object drives both exchanges.
    const command = GetColorZones({ startIndex: 0, endIndex: 1 });
    const [resultA, resultB] = await Promise.all([
      client.send(command, deviceA),
      client.send(command, deviceB),
    ]);

    // Each exchange must get fresh accumulation state: two zones each, not a
    // shared array interleaving both devices' responses.
    assert.notEqual(resultA.colors, resultB.colors);
    assert.deepEqual(resultA.colors.map((color) => color.hue), [120, 121]);
    assert.deepEqual(resultB.colors.map((color) => color.hue), [120, 121]);

    client.dispose();
  });

  test('client dispose is idempotent', () => {
    const router = Router({
      onSend() {},
    });

    const client = Client({ router });

    // Multiple dispose calls should not throw
    client.dispose();
    client.dispose();
    client.dispose();
  });

  test('Symbol.dispose disposes the client like dispose()', async () => {
    const router = Router({ onSend() {} });

    const client = Client({ router });

    assert.strictEqual(typeof client[Symbol.dispose], 'function');
    // While the client is live its source id is held by the router.
    assert.throws(
      () => router.register(() => {}, client.source),
      (error: unknown) => Error.isError(error) && error.name === 'ValidationError',
    );

    client[Symbol.dispose]();
    // The source id is released back to the router: reserving it now succeeds...
    assert.strictEqual(router.register(() => {}, client.source), client.source);
    // ...and the client is disposed: further sends reject.
    const device = Device({
      serialNumber: 'abcdef123456',
      port: 1234,
      address: '1.2.3.4',
    });
    await assert.rejects(
      client.send(GetService(), device),
      (error: unknown) => Error.isError(error) && error.name === 'DisposedClientError',
    );
  });

  test('disposed client throws DisposedClientError on operations', async () => {
    const router = Router({
      onSend() {},
    });
    
    const client = Client({ router });
    const device = Device({
      serialNumber: 'abcdef123456',
      port: 1234,
      address: '1.2.3.4',
    });
    
    client.dispose();

    // The fire-and-forget (non-promise) operations throw synchronously...
    assert.throws(
      () => client.broadcast(GetService()),
      (error) => Error.isError(error) && error.name === 'DisposedClientError',
    );

    assert.throws(
      () => client.sendUnacknowledged(GetService(), device),
      (error) => Error.isError(error) && error.name === 'DisposedClientError',
    );

    // ...while send() always reports failure through its promise.
    await assert.rejects(
      client.send(GetService(), device, { responseMode: 'ack-only' }),
      (error: unknown) => Error.isError(error) && error.name === 'DisposedClientError',
    );

    await assert.rejects(
      client.send(GetService(), device),
      (error: unknown) => Error.isError(error) && error.name === 'DisposedClientError',
    );
  });

  test('client disposal clears pending response handlers', async () => {
    let sendCalled = false;
    const client = Client({
      defaultTimeoutMs: 100, // Short timeout so test doesn't hang
      router: Router({
        onSend() {
          sendCalled = true;
        },
      }),
    });

    const device = Device({
      serialNumber: 'abcdef123456',
      port: 1234,
      address: '1.2.3.4',
    });

    // Start a request but don't respond
    const promise = client.send(GetService(), device);
    
    // Verify the request was sent
    assert.ok(sendCalled);
    
    // Dispose the client, which should clear pending handlers
    client.dispose();

    // The promise should be rejected due to timeout (since we're not responding)
    try {
      await promise;
      assert.fail('Promise should have been rejected');
    } catch (error) {
      // Should be rejected due to timeout or disposal cleanup
      assert.ok(error instanceof Error);
    }
  });

  test('AbortSignal without reason rejects with the default abort reason', async () => {
    const client = Client({
      defaultTimeoutMs: 0,
      router: Router({
        onSend() {
          // Don't respond to simulate timeout/abort
        },
      }),
    });

    const device = Device({
      serialNumber: 'abcdef123456',
      port: 1234,
      address: '1.2.3.4',
    });

    const controller = new AbortController();
    const promise = client.send(GetService(), device, { signal: controller.signal });
    
    // Immediately abort
    controller.abort();

    try {
      await promise;
      assert.fail('Promise should have been rejected');
    } catch (error) {
      // abort() without a reason → the signal's default DOMException reason.
      assert.ok(error instanceof DOMException);
      assert.equal(error.name, 'AbortError');
    }

    client.dispose();
  });

  test('AbortSignal with custom Error', async () => {
    const client = Client({
      defaultTimeoutMs: 0,
      router: Router({
        onSend() {
          // Don't respond to simulate timeout/abort
        },
      }),
    });

    const device = Device({
      serialNumber: 'abcdef123456',
      port: 1234,
      address: '1.2.3.4',
    });

    const controller = new AbortController();
    const customError = new Error('Custom abort reason');
    const promise = client.send(GetService(), device, { signal: controller.signal });
    
    // Abort with custom reason
    controller.abort(customError);

    try {
      await promise;
      assert.fail('Promise should have been rejected');
    } catch (error) {
      // abort(reason) → the promise rejects with exactly that reason.
      assert.equal(error, customError);
    }

    client.dispose();
  });

  test('both mode stops collecting after onResponse returns false even when the ack arrives last', async () => {
    const seen: number[] = [];
    const router = Router({
      onSend(message) {
        const { source, target, sequence } = decodeHeader(message);
        for (const index of [0, 1]) {
          const payload = new Uint8Array(517);
          payload[0] = index;
          router.receive(encode(false, source, target, false, false, sequence, Type.State64, payload));
        }
        router.receive(encode(false, source, target, false, false, sequence, Type.Acknowledgement));
      },
    });
    const client = Client({ router });
    const command = Get64({
      tileIndex: 0,
      tileCount: 2,
      width: 8,
      onResponse(tile) {
        seen.push(tile.tileIndex);
        return false;
      },
    });
    const result = await client.send(command, sharedDevice, { responseMode: 'both' });
    assert.deepStrictEqual(seen, [0]);
    assert.deepStrictEqual(result.map(tile => tile.tileIndex), [0]);
    client.dispose();
  });

  test('both mode keeps the first decoded response until the ack arrives', async () => {
    const router = Router({
      onSend(message) {
        const { source, target, sequence } = decodeHeader(message);
        for (const power of [0, 255]) {
          router.receive(encode(false, source, target, false, false, sequence, Type.StatePower, new Uint8Array([power, power])));
        }
        router.receive(encode(false, source, target, false, false, sequence, Type.Acknowledgement));
      },
    });
    const client = Client({ router });
    assert.equal(await client.send(GetPower(), sharedDevice, { responseMode: 'both' }), 0);
    client.dispose();
  });

  test('both mode ignores a StateUnhandled that follows the response', async () => {
    const router = Router({
      onSend(message) {
        const { source, target, sequence } = decodeHeader(message);
        const reply = (type: number, payload?: Uint8Array) => {
          router.receive(encode(false, source, target, false, false, sequence, type, payload));
        };
        reply(Type.StatePower, new Uint8Array([0xFF, 0xFF]));
        // The request was answered, so the device did handle it: this is a
        // stray, and must not turn a success into a rejection.
        reply(Type.StateUnhandled, new Uint8Array([Type.GetPower, 0]));
        reply(Type.Acknowledgement);
      },
    });
    const client = Client({ router });
    assert.equal(await client.send(GetPower(), sharedDevice, { responseMode: 'both' }), 0xFFFF);
    client.dispose();
  });

  test('both mode still rejects a StateUnhandled that follows only the ack', async () => {
    const router = Router({
      onSend(message) {
        const { source, target, sequence } = decodeHeader(message);
        router.receive(encode(false, source, target, false, false, sequence, Type.Acknowledgement));
        router.receive(encode(false, source, target, false, false, sequence, Type.StateUnhandled, new Uint8Array([Type.GetPower, 0])));
      },
    });
    const client = Client({ router });
    await assert.rejects(client.send(GetPower(), sharedDevice, { responseMode: 'both' }), UnhandledCommandError);
    client.dispose();
  });

  test('send with both response mode', async () => {
    const client = Client({
      defaultTimeoutMs: 0,
      router: Router({
        onSend(message) {
          const header = decodeHeader(message);
          assert.equal(header.source, client.source);
          assert.equal(header.ackRequired, true);
          assert.equal(header.resRequired, true);
          
          // Send both acknowledgment and response
          client.router.receive(
            encode(
              header.tagged,
              header.source,
              header.target,
              false,
              false,
              header.sequence,
              Type.Acknowledgement,
              new Uint8Array(),
            ),
          );
          
          const payload = new Uint8Array(2);
          new DataView(payload.buffer).setUint16(0, 65535, true);
          client.router.receive(
            encode(
              header.tagged,
              header.source,
              header.target,
              false,
              false,
              header.sequence,
              Type.StatePower,
              payload,
            ),
          );
        },
      }),
    });

    const result = await client.send(GetPower(), sharedDevice, { responseMode: 'both' });
    assert.equal(result, 0xFFFF);
    
    client.dispose();
  });

  test('send with no responseMode and no defaultResponseMode falls back to response', async () => {
    const client = Client({
      defaultTimeoutMs: 0,
      router: Router({
        onSend(message) {
          const header = decodeHeader(message);
          assert.equal(header.resRequired, true); // Should default to 'response'

          const payload = new Uint8Array(2);
          new DataView(payload.buffer).setUint16(0, 65535, true);
          client.router.receive(
            encode(
              header.tagged,
              header.source,
              header.target,
              false,
              false,
              header.sequence,
              Type.StatePower,
              payload,
            ),
          );
        },
      }),
    });

    // Create a command without defaultResponseMode
    const commandWithoutDefault = {
      type: Type.GetPower,
      payload: new Uint8Array(),
      decode: GetPower().decode,
    };

    const result = await client.send(commandWithoutDefault, sharedDevice, { signal: new AbortController().signal });
    assert.equal(result, 0xFFFF);

    client.dispose();
  });

  test('send rejects an unknown responseMode instead of timing out', async () => {
    // Typed callers can no longer pass 'auto' (undefined means "use the
    // command default" now), but untyped JavaScript callers still can; the
    // failure must be loud, not a packet with no flags riding to a timeout.
    const client = Client({
      router: Router({
        onSend() {
          assert.fail('no packet should be sent for an invalid responseMode');
        },
      }),
    });

    const legacyOptions = { responseMode: 'auto' };
    await assert.rejects(
      // @ts-expect-error -- 'auto' was removed from ResponseMode
      client.send(GetPower(), sharedDevice, legacyOptions),
      (error: unknown) => Error.isError(error) && error.name === 'ValidationError',
    );

    client.dispose();
  });

  test('custom source assignment', () => {
    const customSource = 12345;
    const client = Client({
      source: customSource,
      router: Router({
        onSend() {},
      }),
    });

    assert.equal(client.source, customSource);
    client.dispose();
  });

  test('sequence number increments and wraps per serial number', () => {
    const sequences: number[] = [];
    const client = Client({
      router: Router({
        onSend(message) {
          sequences.push(decodeHeader(message).sequence);
        },
      }),
    });

    const device = Device({
      serialNumber: 'abcdef123456',
      port: 1234,
      address: '1.2.3.4',
    });

    // Send 256 messages to observe increment and wrap (255 is reserved, so
    // sequences run 0..254 then wrap back to 0).
    for (let i = 0; i < 256; i++) {
      client.sendUnacknowledged(GetService(), device);
    }

    assert.equal(sequences[0], 0);
    assert.equal(sequences[1], 1);
    assert.equal(sequences[254], 254);
    assert.equal(sequences[255], 0); // wraps after 254

    client.dispose();
  });

  test('two clients keep independent sequences for the same device', () => {
    const seen = new Map<number, number[]>();
    const router = Router({
      onSend(message) {
        const header = decodeHeader(message);
        const list = seen.get(header.source) ?? [];
        list.push(header.sequence);
        seen.set(header.source, list);
      },
    });

    const a = Client({ router });
    const b = Client({ router });

    const device = Device({
      serialNumber: 'abcdef123456',
      port: 1234,
      address: '1.2.3.4',
    });

    a.sendUnacknowledged(GetService(), device);
    a.sendUnacknowledged(GetService(), device);
    b.sendUnacknowledged(GetService(), device);

    // Each client owns its own sequence space; b's counter is not advanced
    // by a's sends even though they target the same device.
    assert.deepEqual(seen.get(a.source), [0, 1]);
    assert.deepEqual(seen.get(b.source), [0]);

    a.dispose();
    b.dispose();
  });

  test('multi-response command with 4+ decode parameters', async () => {
    const client = Client({
      defaultTimeoutMs: 0,
      router: Router({
        onSend(message) {
          const header = decodeHeader(message);
          
          // Simulate response with responseType parameter
          const payload = new Uint8Array(2);
          new DataView(payload.buffer).setUint16(0, 65535, true);
          
          client.router.receive(
            encode(
              header.tagged,
              header.source,
              header.target,
              false,
              false,
              header.sequence,
              Type.StatePower,
              payload,
            ),
          );
        },
      }),
    });

    // Create command with a decode function that reads the packet type (2nd parameter)
    let seenType: number | undefined;
    const commandWithResponseType = {
      type: Type.GetPower,
      payload: new Uint8Array(),
      decode: (payload: Uint8Array, type: number) => {
        seenType = type;
        const view = new DataView(payload.buffer, payload.byteOffset);
        return view.getUint16(0, true);
      },
    };

    const result = await client.send(commandWithResponseType, sharedDevice);
    assert.equal(result, 0xFFFF);
    assert.equal(seenType, Type.StatePower);
    
    client.dispose();
  });

  test('disposal cleanup error handling', () => {
    const client = Client({
      router: Router({
        onSend() {},
      }),
    });

    const device = Device({
      serialNumber: 'abcdef123456',
      port: 1234,
      address: '1.2.3.4',
    });

    // Start a request to create a response handler
    client.send(GetService(), device).catch(() => {
      // Ignore the rejection - we're testing disposal cleanup
    });

    // Disposal should not throw even if there are pending handlers
    // The actual error handling is internal to the client disposal
    assert.doesNotThrow(() => {
      client.dispose();
    });
  });

  test('a truncated StateUnhandled rejects the exchange instead of throwing out of receive()', async () => {
    // receive() runs inside the socket's message handler, where an exception
    // is an uncaught error that takes the process down; a hostile LAN sender
    // can craft this packet, so it must surface as a rejection instead.
    const client = Client({
      defaultTimeoutMs: 0,
      router: Router({
        onSend(message) {
          const header = decodeHeader(message);
          assert.doesNotThrow(() => {
            client.router.receive(
              encode(header.tagged, header.source, header.target, false, false, header.sequence, Type.StateUnhandled),
            );
          });
        },
      }),
    });

    await assert.rejects(
      () => client.send(GetPower(), sharedDevice),
      (error) => error instanceof DecodeError,
    );

    client.dispose();
  });

  test('a truncated reply rejects with DecodeError, not ValidationError', async () => {
    // A malformed packet is something the network did, not a caller mistake:
    // code that retries on DecodeError must not also swallow bad input.
    const client = Client({
      defaultTimeoutMs: 0,
      router: Router({
        onSend(message) {
          const header = decodeHeader(message);
          client.router.receive(
            encode(header.tagged, header.source, header.target, false, false, header.sequence, Type.StatePower, new Uint8Array(1)),
          );
        },
      }),
    });

    await assert.rejects(
      () => client.send(GetPower(), sharedDevice),
      (error) => error instanceof DecodeError && !(error instanceof ValidationError),
    );

    client.dispose();
  });

  test('broadcast goes to the limited broadcast address and LIFX port by default', () => {
    const sent: Array<{ port: number; address: string; serialNumber: string | undefined }> = [];
    const client = Client({
      router: Router({
        onSend(_message, port, address, serialNumber) {
          sent.push({ port, address, serialNumber });
        },
      }),
    });

    client.broadcast(GetService());
    assert.deepEqual(sent, [{ port: 56700, address: '255.255.255.255', serialNumber: undefined }]);

    client.dispose();
  });

  test('broadcast accepts a directed broadcast address and a port', () => {
    const sent: Array<{ tagged: boolean; port: number; address: string }> = [];
    const client = Client({
      router: Router({
        onSend(message, port, address) {
          sent.push({ tagged: decodeHeader(message).tagged, port, address });
        },
      }),
    });

    client.broadcast(GetService(), { address: '192.168.1.255' });
    client.broadcast(GetService(), { address: '10.0.0.255', port: 56701 });
    client.broadcast(GetService(), { port: 56702 });

    // Still a tagged, all-device message — only the destination changes.
    assert.deepEqual(sent, [
      { tagged: true, port: 56700, address: '192.168.1.255' },
      { tagged: true, port: 56701, address: '10.0.0.255' },
      { tagged: true, port: 56702, address: '255.255.255.255' },
    ]);

    client.dispose();
  });

  test('a collecting command resolves with the collector result once add() reports completion', async () => {
    const calls: Array<{ byte: number | undefined; type: number }> = [];
    let collectors = 0;
    const command = {
      type: 1234,
      collect() {
        collectors++;
        const bytes: number[] = [];
        return {
          add(payload: Uint8Array, type: number) {
            calls.push({ byte: payload[0], type });
            if (type !== 1235) return false; // not part of the result
            bytes.push(payload[0] ?? 0);
            return bytes.length === 2;
          },
          result: () => bytes,
        };
      },
    };

    const client = Client({
      defaultTimeoutMs: 0,
      router: Router({
        onSend(message) {
          const header = decodeHeader(message);
          const reply = (type: number, byte: number) => client.router.receive(
            encode(header.tagged, header.source, header.target, false, false, header.sequence, type, new Uint8Array([byte])),
          );
          reply(1235, 7);
          reply(999, 8); // ignored by the collector; the exchange stays open
          reply(1235, 9);
          reply(1235, 10); // arrives after completion; nobody is listening
        },
      }),
    });

    assert.deepEqual(await client.send(command, sharedDevice), [7, 9]);
    assert.deepEqual(calls, [{ byte: 7, type: 1235 }, { byte: 8, type: 999 }, { byte: 9, type: 1235 }]);

    // Every send() gets its own collector.
    assert.deepEqual(await client.send(command, sharedDevice), [7, 9]);
    assert.equal(collectors, 2);

    client.dispose();
  });

  test('a collector that throws rejects the exchange', async () => {
    const command = {
      type: 1234,
      collect: () => ({
        add(): boolean { throw new Error('collector failed'); },
        result: () => 0,
      }),
    };
    const client = Client({
      defaultTimeoutMs: 0,
      router: Router({
        onSend(message) {
          const header = decodeHeader(message);
          assert.doesNotThrow(() => {
            client.router.receive(
              encode(header.tagged, header.source, header.target, false, false, header.sequence, 1235, new Uint8Array(1)),
            );
          });
        },
      }),
    });

    await assert.rejects(client.send(command, sharedDevice), /collector failed/);
    client.dispose();
  });

  test('an ack-only exchange never creates a collector', async () => {
    let collectors = 0;
    const command = {
      type: 1234,
      collect() {
        collectors++;
        return { add: () => true, result: () => 0 };
      },
    };
    const client = Client({
      defaultTimeoutMs: 0,
      router: Router({
        onSend(message) {
          const header = decodeHeader(message);
          client.router.receive(
            encode(header.tagged, header.source, header.target, false, false, header.sequence, Type.Acknowledgement),
          );
        },
      }),
    });

    await client.send(command, sharedDevice, { responseMode: 'ack-only' });
    assert.equal(collectors, 0);
    client.dispose();
  });

  test('a response of an unexpected type is ignored and the exchange keeps waiting', async () => {
    // The LightState packet carries the sequence of the GetPower exchange
    // (a late reply from a reused sequence, say). It must neither resolve
    // the GetPower call with garbage nor reject it; the real StatePower
    // that follows does.
    const client = Client({
      defaultTimeoutMs: 0,
      router: Router({
        onSend(message) {
          const header = decodeHeader(message);
          const stray = new Uint8Array(52);
          new DataView(stray.buffer).setUint16(10, 1, true); // power = 1
          client.router.receive(
            encode(header.tagged, header.source, header.target, false, false, header.sequence, Type.LightState, stray),
          );
          const payload = new Uint8Array(2);
          new DataView(payload.buffer).setUint16(0, 65535, true);
          client.router.receive(
            encode(header.tagged, header.source, header.target, false, false, header.sequence, Type.StatePower, payload),
          );
        },
      }),
    });

    assert.equal(GetPower().responseType, Type.StatePower);
    assert.equal(GetColor().responseType, Type.LightState);
    assert.equal(await client.send(GetPower(), sharedDevice), 65535);

    client.dispose();
  });

  test('GetColorZones completes when the requested range exceeds the device zone count', async () => {
    // The LIFX-documented way to read every zone is 0..255; a 16-zone
    // device answers with two StateMultiZone packets and nothing more.
    const client = Client({
      defaultTimeoutMs: 0,
      router: Router({
        onSend(message) {
          const header = decodeHeader(message);
          for (const zoneIndex of [0, 8]) {
            const payload = new Uint8Array(66);
            payload[0] = 16; // zonesCount
            payload[1] = zoneIndex;
            client.router.receive(
              encode(header.tagged, header.source, header.target, false, false, header.sequence, Type.StateMultiZone, payload),
            );
          }
        },
      }),
    });

    const zones = await client.send(GetColorZones({ startIndex: 0, endIndex: 255 }), sharedDevice, { timeoutMs: 50 });
    assert.equal(zones.zonesCount, 16);
    assert.equal(zones.colors.length, 16);

    client.dispose();
  });

  test('sendUnacknowledged skips sequence numbers held by in-flight exchanges', () => {
    // Get messages are answered even without res_required, so an
    // unacknowledged Get that reused a pending sequence would have its reply
    // delivered to that exchange's decoder.
    const sequences: number[] = [];
    const client = Client({
      defaultTimeoutMs: 0,
      router: Router({
        onSend(message) {
          sequences.push(decodeHeader(message).sequence);
        },
      }),
    });

    // Occupy 0 with a pending send(), then wrap the counter around to it.
    const pending = client.send(GetPower(), sharedDevice);
    for (let i = 0; i < 254; i++) {
      client.sendUnacknowledged(GetService(), sharedDevice);
    }
    client.sendUnacknowledged(GetService(), sharedDevice);

    assert.equal(sequences[0], 0);
    assert.equal(sequences[254], 254);
    assert.equal(sequences[255], 1); // 0 is still in flight, so it is skipped

    client.dispose();
    return assert.rejects(pending);
  });

  test('sendUnacknowledged throws SequenceExhaustionError when every sequence is in flight', () => {
    const client = Client({
      defaultTimeoutMs: 0,
      router: Router({ onSend() {} }),
    });

    const pending: Promise<unknown>[] = [];
    for (let i = 0; i < 255; i++) {
      pending.push(client.send(GetPower(), sharedDevice));
    }
    assert.throws(
      () => client.sendUnacknowledged(GetService(), sharedDevice),
      (error) => error instanceof SequenceExhaustionError,
    );

    client.dispose();
    return Promise.all(pending.map((p) => assert.rejects(p)));
  });
});

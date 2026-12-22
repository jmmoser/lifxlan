import { describe, test, spyOn, expect } from 'bun:test';
import assert from 'node:assert';
import { Devices, Device, type RegistrationMessage } from '../src/devices.js';
import { Router } from '../src/router.js';
import { encode } from '../src/wire.js';
import { Type } from '../src/constants/index.js';
import { DeviceRemovedError, DisposedDevicesError, TimeoutError, ValidationError } from '../src/errors.js';
import { received } from './helpers.js';

describe('devices', () => {
  const sharedDevice = Device({
    serialNumber: 'abcdef123456',
    port: 1234,
    address: '1.2.3.4',
  });

  test('serial numbers are matched case-insensitively', async () => {
    const devices = Devices();
    devices.register(56700, '10.0.0.1', received('d073d5aa0001'));

    const found = await devices.waitFor('D073D5AA0001', { timeoutMs: 50 });
    assert.equal(found.serialNumber, 'd073d5aa0001');

    const pending = devices.waitFor('D073D5AA0002', { timeoutMs: 100 });
    devices.register(56700, '10.0.0.2', received('d073d5aa0002'));
    assert.equal((await pending).serialNumber, 'd073d5aa0002');

    assert.equal(devices.remove('D073D5AA0001'), true);
    assert.equal(devices.has('d073d5aa0001'), false);
  });

  test('a custom decoder can register an uppercase serial and update it in lowercase', async () => {
    const devices = Devices();
    const message = received('d073d5aa0001');
    const upper = message.serialNumber.toUpperCase();
    const pending = devices.waitFor(message.serialNumber, { timeoutMs: 100 });
    const device = devices.register(56700, '10.0.0.1', { ...message, serialNumber: upper });
    assert.strictEqual(await pending, device);
    assert.strictEqual(devices.get(upper), device);
    assert.strictEqual(devices.register(56700, '10.0.0.2', message), device);
    assert.equal(devices.size, 1);
    assert.equal(device?.address, '10.0.0.2');
    assert.equal(devices.remove(upper), true);
    assert.equal(devices.size, 0);
  });

  test('Device rejects a serial number that disagrees with target', () => {
    const target = new Uint8Array([0xd0, 0x73, 0xd5, 0x00, 0x00, 0x02]);
    assert.throws(
      () => Device({ serialNumber: 'd073d5000001', target, address: '1.2.3.4' }),
      (error) => error instanceof ValidationError && error.parameter === 'serialNumber',
    );
    assert.throws(
      () => Device({ serialNumber: 'd0:73:d5:00:00:02', target, address: '1.2.3.4' }),
      (error) => error instanceof ValidationError && error.parameter === 'serialNumber',
    );
    // Agreeing values are accepted in either case, with a 6- or 8-byte target.
    assert.equal(Device({ serialNumber: 'D073D5000002', target, address: '1.2.3.4' }).serialNumber, 'd073d5000002');
    const padded = new Uint8Array(8);
    padded.set(target);
    assert.equal(Device({ serialNumber: 'd073d5000002', target: padded, address: '1.2.3.4' }).serialNumber, 'd073d5000002');
  });

  test('Device normalizes an uppercase serial number to lowercase', () => {
    const device = Device({ serialNumber: 'D073D5ABCDEF', address: '1.2.3.4' });
    assert.equal(device.serialNumber, 'd073d5abcdef');
    assert.deepEqual(device.target, new Uint8Array([0xd0, 0x73, 0xd5, 0xab, 0xcd, 0xef]));
  });

  test('Device rejects targets that are not 6 or 8 bytes', () => {
    // A wrong-length target would silently derive a serial number that can
    // never match an inbound response, so it must fail fast instead.
    assert.throws(
      () => Device({ address: '1.2.3.4', target: new Uint8Array(20) }),
      (error: unknown) => Error.isError(error) && error.name === 'ValidationError',
    );
    assert.throws(
      () => Device({ address: '1.2.3.4', target: new Uint8Array(0) }),
      (error: unknown) => Error.isError(error) && error.name === 'ValidationError',
    );
  });

  test('Device derives the serial number from the first 6 bytes of an 8-byte target', () => {
    // The wire target field is 8 bytes: 6-byte serial + 2 reserved bytes.
    const device = Device({
      address: '1.2.3.4',
      target: new Uint8Array([0xd0, 0x73, 0xd5, 0x12, 0x34, 0x56, 0x00, 0x00]),
    });
    assert.equal(device.serialNumber, 'd073d5123456');
    assert.equal(device.target.length, 8);
  });

  test('onAdded is called when a device is registered', () => {
    const devicesOptions = {
      onAdded(device: Device) {
        expect(device).toEqual(sharedDevice);
      },
    };
    const onAdded = spyOn(devicesOptions, 'onAdded');
    const devices = Devices(devicesOptions);

    devices.register(sharedDevice.port, sharedDevice.address, received(sharedDevice.serialNumber));

    expect(onAdded).toHaveBeenCalledTimes(1);
  });

  test('register same device multiple times only one device is registered', () => {
    const devices = Devices();

    devices.register(sharedDevice.port, sharedDevice.address, received(sharedDevice.serialNumber));
    devices.register(sharedDevice.port, sharedDevice.address, received(sharedDevice.serialNumber));

    expect(devices.size).toBe(1);
  });

  test('registered device changes address calls onChanged', () => {
    const devicesOptions = {
      onChanged(device: Device) {
        expect(device.address).toEqual(sharedDevice.address + '1');
      },
    };
    const onChanged = spyOn(devicesOptions, 'onChanged');
    const devices = Devices(devicesOptions);

    devices.register(sharedDevice.port, sharedDevice.address, received(sharedDevice.serialNumber));
    devices.register(sharedDevice.port, sharedDevice.address + '1', received(sharedDevice.serialNumber));

    expect(onChanged).toHaveBeenCalledTimes(1);
  });

  test('get device resolves to the same device', async () => {
    const devices = Devices();

    const devicePromise = devices.waitFor(sharedDevice.serialNumber);
    expect(Bun.peek(devicePromise)).toEqual(devicePromise);

    devices.register(sharedDevice.port, sharedDevice.address, received(sharedDevice.serialNumber));

    const device = await devicePromise;
    expect(device).toEqual(sharedDevice);

    const existingDevicePromise = devices.waitFor(sharedDevice.serialNumber);
    expect(Bun.peek(existingDevicePromise)).toEqual(device);
  });

  test('get device with abort signal', async () => {
    const devices = Devices();

    const devicePromise = devices.waitFor(sharedDevice.serialNumber, { signal: new AbortController().signal });
    expect(Bun.peek(devicePromise)).toEqual(devicePromise);

    devices.register(sharedDevice.port, sharedDevice.address, received(sharedDevice.serialNumber));

    const device = await devicePromise;
    expect(device).toEqual(sharedDevice);
  });

  test('get device aborts', async () => {
    const devices = Devices();

    // Rejects with the signal's reason (a DOMException named TimeoutError here).
    await assert.rejects(
      devices.waitFor(sharedDevice.serialNumber, { signal: AbortSignal.timeout(0) }),
      (error) => error instanceof DOMException && error.name === 'TimeoutError',
    );
  });

  test('remove device calls onRemoved', () => {
    const devicesOptions = {
      onRemoved(device: Device) {
        expect(device.address).toEqual(sharedDevice.address);
      },
    };

    const onRemoved = spyOn(devicesOptions, 'onRemoved');

    const devices = Devices(devicesOptions);

    devices.register(sharedDevice.port, sharedDevice.address, received(sharedDevice.serialNumber));
    expect(devices.size).toBe(1);

    devices.remove(sharedDevice.serialNumber);
    expect(devices.size).toBe(0);

    expect(onRemoved).toHaveBeenCalledTimes(1);
  });

  test('multiple pending gets are handled when one is aborted', async () => {
    const devices = Devices();

    // Start multiple gets for the same device
    const controller1 = new AbortController();
    const controller2 = new AbortController();
    
    const promise1 = devices.waitFor(sharedDevice.serialNumber, { signal: controller1.signal });
    const promise2 = devices.waitFor(sharedDevice.serialNumber, { signal: controller2.signal });

    // Abort the first one
    controller1.abort();

    // Register the device
    devices.register(sharedDevice.port, sharedDevice.address, received(sharedDevice.serialNumber));

    // First should reject, second should resolve
    await expect(promise1).rejects.toThrow('aborted');
    const device = await promise2;
    expect(device).toEqual(sharedDevice);
  });

  test('get device timeout without signal', async () => {
    const devices = Devices({ defaultTimeoutMs: 10 });

    // Get device without registering it, should timeout
    const promise = devices.waitFor('d073d5ffffff');
    await expect(promise).rejects.toThrow('device discovery timed out');
  });

  test('get device times out even when a signal is provided', async () => {
    const devices = Devices({ defaultTimeoutMs: 10 });

    // The signal never aborts; the timeout must still settle the promise
    // instead of hanging forever.
    const promise = devices.waitFor('d073d5ffffff', { signal: new AbortController().signal });
    await expect(promise).rejects.toThrow('device discovery timed out');
  });

  test('get device per-call timeoutMs overrides the default', async () => {
    const devices = Devices({ defaultTimeoutMs: 60000 });

    const promise = devices.waitFor('d073d5ffffff', { timeoutMs: 10 });
    await expect(promise).rejects.toThrow('device discovery timed out after 10ms');
  });

  test('get device with pre-aborted signal rejects immediately', async () => {
    const devices = Devices({ defaultTimeoutMs: 0 });

    const reason = new Error('already cancelled');
    await assert.rejects(
      devices.waitFor('d073d5ffffff', { signal: AbortSignal.abort(reason) }),
      (error) => error === reason,
    );

    // The rejected lookup must not have left a resolver behind.
    devices.register(56700, '1.2.3.4', received('abcdef123456'));
  });

  test('get device with pre-aborted signal rejects even when the device is known', async () => {
    const devices = Devices({ defaultTimeoutMs: 0 });
    devices.register(sharedDevice.port, sharedDevice.address, received(sharedDevice.serialNumber));

    // Abort wins over the cache: the caller explicitly cancelled.
    const reason = new Error('already cancelled');
    await assert.rejects(
      devices.waitFor(sharedDevice.serialNumber, { signal: AbortSignal.abort(reason) }),
      (error) => error === reason,
    );
  });

  test('get device rejects with the abort reason', async () => {
    const devices = Devices({ defaultTimeoutMs: 0 });

    const controller = new AbortController();
    const promise = devices.waitFor('d073d5ffffff', { signal: controller.signal });

    const reason = new Error('user cancelled');
    controller.abort(reason);

    await assert.rejects(promise, (error) => error === reason);
  });

  test('Devices.register tolerates a throwing onAdded callback', () => {
    const devices = Devices({
      onAdded() { throw new Error('user bug'); },
    });

    // Must not throw
    devices.register(56700, '1.2.3.4', received('abcdef123456'));
    expect(devices.size).toBe(1);
  });

  test('Devices.register tolerates a throwing onChanged callback', () => {
    let added: Device | undefined;
    const devices = Devices({
      onAdded(d) { added = d; },
      onChanged() { throw new Error('user bug'); },
    });

    devices.register(56700, '1.2.3.4', received('abcdef123456'));
    expect(() => devices.register(56700, '5.6.7.8', received('abcdef123456'))).not.toThrow();
    expect(added).toBeDefined();
    expect(added!.address).toBe('5.6.7.8');
  });

  test('Device factory with default port and target', () => {
    const device = Device({
      address: '192.168.1.100',
      serialNumber: 'abcdef123456'
    });

    expect(device.port).toBe(56700); // Default PORT from constants
    expect(device.target).toBeDefined();
    expect(device.address).toBe('192.168.1.100');
    expect(device.serialNumber).toBe('abcdef123456');
  });

  test('Device factory with custom port and target', () => {
    const customTarget = new Uint8Array([1, 2, 3, 4, 5, 6]);
    const device = Device({
      address: '192.168.1.100',
      port: 12345,
      target: customTarget
    });

    expect(device.port).toBe(12345);
    expect(device.target).toBe(customTarget);
  });

  test('remove non-existent device returns false', () => {
    const devices = Devices();
    
    const removed = devices.remove('nonexistent');
    expect(removed).toBe(false);
  });

  test('remove() rejects pending get() waiters with DeviceRemovedError', async () => {
    // No timeout and no signal: before, such a waiter hung forever after
    // remove() dropped its resolver. It must settle now, and a later
    // registration must not resurrect it.
    const devices = Devices({ defaultTimeoutMs: 0 });

    const p = devices.waitFor('abcdef123456');
    const rejection = assert.rejects(p, (error: unknown) => (
      error instanceof DeviceRemovedError && error.serialNumber === 'abcdef123456'
    ));

    expect(devices.remove('abcdef123456')).toBe(false);
    await rejection;

    devices.register(56700, '1.2.3.4', received('abcdef123456'));
  });

  test('remove() of a known device rejects waiters that raced in after it registered and was removed', async () => {
    const devices = Devices({ defaultTimeoutMs: 60000 });
    devices.register(56700, '1.2.3.4', received('abcdef123456'));
    devices.remove('abcdef123456');

    const c = new AbortController();
    const p = devices.waitFor('abcdef123456', { signal: c.signal });
    devices.remove('abcdef123456');
    await assert.rejects(p, (error: unknown) => error instanceof DeviceRemovedError);

    // The rejected waiter released its abort listener: aborting now is a no-op.
    c.abort();
  });

  test('waitFor() after remove() from within onAdded waits for the next registration', async () => {
    // Both run while register() is still announcing the device, and it must
    // not hand that one, which is gone again, to the new waiter.
    const devices = Devices();
    let next: Promise<Device> | undefined;
    const unsubscribe = devices.subscribe({
      onAdded(device) {
        unsubscribe();
        devices.remove(device.serialNumber);
        next = devices.waitFor(device.serialNumber);
      },
    });
    devices.register(56700, '10.0.0.1', received('d073d5aa0001'));

    const again = devices.register(56700, '10.0.0.2', received('d073d5aa0001'));
    assert.equal(again?.address, '10.0.0.2');
    assert.strictEqual(await next, again);
  });

  test('a waiter rejected by remove() does not drop a newer waiter for the same serial', async () => {
    const devices = Devices({ defaultTimeoutMs: 60000 });

    const p1 = devices.waitFor('abcdef123456');
    devices.remove('abcdef123456');
    await assert.rejects(p1, (error: unknown) => error instanceof DeviceRemovedError);

    // Waiter B registers a fresh set for the same serial after the removal.
    const p2 = devices.waitFor('abcdef123456');

    devices.register(56700, '192.168.1.1', received('abcdef123456'));
    const device = await p2;
    expect(device.serialNumber).toBe('abcdef123456');
  });

  test('a stale waiter settling late does not drop a newer waiter for the same serial', async () => {
    const devices = Devices({ defaultTimeoutMs: 60000 });

    const c1 = new AbortController();
    const p1 = devices.waitFor('abcdef123456', { signal: c1.signal });
    const p2 = devices.waitFor('abcdef123456');

    // A settles first — it must only remove its own waiter, not B's.
    c1.abort();
    await assert.rejects(p1, /aborted/);

    devices.register(56700, '192.168.1.1', received('abcdef123456'));
    const device = await p2;
    expect(device.serialNumber).toBe('abcdef123456');
  });

  test('Device requires a serialNumber or target', () => {
    // An address-only device would send fine but responses carry the real
    // serial, so nothing could ever correlate — every send() would time out.
    assert.throws(
      // @ts-expect-error -- DeviceConfig requires a serialNumber or target
      () => Device({ address: '1.2.3.4' }),
      (error: unknown) => error instanceof ValidationError && /serialNumber or target is required/.test(error.message),
    );
  });

  test('register() ignores messages whose target is all zeros', () => {
    // A socket bound to 56700 sees other controllers' tagged GetService
    // broadcasts, whose target is the all-zero broadcast address.
    const added: string[] = [];
    const devices = Devices({ onAdded(device) { added.push(device.serialNumber); } });
    const message = Router({ onSend() {} }).receive(
      encode(true, 2, new Uint8Array(6), true, false, 255, Type.GetService),
    );
    expect(devices.register(56700, '1.2.3.4', message)).toBeUndefined();
    expect(devices.size).toBe(0);
    expect(added).toEqual([]);
  });

  test('aborted get does not block subsequent get for same serial number', async () => {
    const devices = Devices({ defaultTimeoutMs: 60000 });

    const c1 = new AbortController();
    const c2 = new AbortController();
    const p1 = devices.waitFor('abcdef123456', { signal: c1.signal });
    const p2 = devices.waitFor('abcdef123456', { signal: c2.signal });

    c1.abort();
    await assert.rejects(p1, /aborted/);

    // p2 must still resolve when the device registers — the c1 abort must
    // only have removed its own resolver, not p2's.
    devices.register(56700, '192.168.1.1', received('abcdef123456'));
    const device = await p2;
    expect(device.serialNumber).toBe('abcdef123456');
  });

  test('get device with AbortError', async () => {
    const devices = Devices();
    const controller = new AbortController();
    
    const promise = devices.waitFor('d073d5fffffe', { signal: controller.signal });
    controller.abort();
    
    expect(promise).rejects.toThrow('aborted');
  });

  test('Device factory validates address is required', () => {
    // @ts-expect-error -- DeviceConfig requires an address
    expect(() => Device({ })).toThrow('Invalid address: undefined (is required)');
    // @ts-expect-error -- DeviceConfig requires a serialNumber or target
    expect(() => Device({ address: '' })).toThrow('Invalid address:  (is required)');
  });

  test('Device factory accepts a numeric-string port as a number', () => {
    // An untyped numeric string (e.g. process.env.LIFX_PORT) worked before;
    // it is now stored as the number the type promises.
    // @ts-expect-error -- an untyped caller passing a string port
    const device = Device({ address: '192.168.1.1', serialNumber: 'abcdef123456', port: '56700' });
    expect(device.port).toBe(56700);
    // @ts-expect-error -- an untyped caller passing a non-numeric string
    expect(() => Device({ address: '192.168.1.1', serialNumber: 'abcdef123456', port: 'http' })).toThrow(ValidationError);
  });

  test('get() validates its timeout even for an already-registered device', async () => {
    const devices = Devices();
    devices.register(56700, '10.0.0.7', received('d073d5aa0001'));
    await assert.rejects(devices.waitFor('d073d5aa0001', { timeoutMs: Number.NaN }), ValidationError);
  });

  test('Device factory validates port range', () => {
    expect(() => Device({ 
      address: '192.168.1.1', 
      serialNumber: 'abcdef123456',
      port: 0 
    })).toThrow('Invalid port: 0 (must be between 1 and 65535)');
    
    expect(() => Device({ 
      address: '192.168.1.1', 
      serialNumber: 'abcdef123456',
      port: 65536 
    })).toThrow('Invalid port: 65536 (must be between 1 and 65535)');
    
    expect(() => Device({ 
      address: '192.168.1.1', 
      serialNumber: 'abcdef123456',
      port: -1 
    })).toThrow('Invalid port: -1 (must be between 1 and 65535)');

    // NaN and fractional ports compare false against both bounds.
    expect(() => Device({ address: '192.168.1.1', serialNumber: 'abcdef123456', port: Number.NaN }))
      .toThrow('Invalid port: NaN (must be between 1 and 65535)');
    expect(() => Device({ address: '192.168.1.1', serialNumber: 'abcdef123456', port: 56700.5 }))
      .toThrow('Invalid port: 56700.5 (must be between 1 and 65535)');
  });

  test('Device factory allows valid values', () => {
    const device = Device({
      address: '192.168.1.1',
      port: 56700,
      serialNumber: 'abcdef123456'
    });

    expect(device.address).toBe('192.168.1.1');
    expect(device.port).toBe(56700);
    expect(device.serialNumber).toBe('abcdef123456');
  });

  test('Devices can be iterated with for...of loop', () => {
    const devices = Devices();
    
    const device1 = Device({
      address: '192.168.1.1',
      serialNumber: 'deadbeef1234'
    });
    
    const device2 = Device({
      address: '192.168.1.2', 
      serialNumber: 'cafebabe5678'
    });

    devices.register(device1.port, device1.address, received(device1.serialNumber));
    devices.register(device2.port, device2.address, received(device2.serialNumber));

    const iteratedDevices: Device[] = [];
    for (const device of devices) {
      iteratedDevices.push(device);
    }

    expect(iteratedDevices).toHaveLength(2);
    expect(iteratedDevices.some(d => d.serialNumber === 'deadbeef1234')).toBe(true);
    expect(iteratedDevices.some(d => d.serialNumber === 'cafebabe5678')).toBe(true);
  });

  test('Devices iterator works with empty collection', () => {
    const devices = Devices();
    
    const iteratedDevices: Device[] = [];
    for (const device of devices) {
      iteratedDevices.push(device);
    }

    expect(iteratedDevices).toHaveLength(0);
  });

  test('Devices iterator reflects changes when devices are added', () => {
    const devices = Devices();
    
    let iteratedDevices: Device[] = [];
    for (const device of devices) {
      iteratedDevices.push(device);
    }
    expect(iteratedDevices).toHaveLength(0);

    const device1 = Device({
      address: '192.168.1.1',
      serialNumber: 'deadbeef1234'
    });

    devices.register(device1.port, device1.address, received(device1.serialNumber));

    iteratedDevices = [];
    for (const device of devices) {
      iteratedDevices.push(device);
    }
    expect(iteratedDevices).toHaveLength(1);
    expect(iteratedDevices[0]!.serialNumber).toBe('deadbeef1234');
  });

  test('Devices iterator reflects changes when devices are removed', () => {
    const devices = Devices();
    
    const device1 = Device({
      address: '192.168.1.1',
      serialNumber: 'deadbeef1234'
    });
    
    const device2 = Device({
      address: '192.168.1.2',
      serialNumber: 'cafebabe5678'  
    });

    devices.register(device1.port, device1.address, received(device1.serialNumber));
    devices.register(device2.port, device2.address, received(device2.serialNumber));

    let iteratedDevices: Device[] = [];
    for (const device of devices) {
      iteratedDevices.push(device);
    }
    expect(iteratedDevices).toHaveLength(2);

    devices.remove('deadbeef1234');

    iteratedDevices = [];
    for (const device of devices) {
      iteratedDevices.push(device);
    }
    expect(iteratedDevices).toHaveLength(1);
    expect(iteratedDevices[0]!.serialNumber).toBe('cafebabe5678');
  });

  test('Devices iterator can be used with Array.from', () => {
    const devices = Devices();
    
    const device1 = Device({
      address: '192.168.1.1',
      serialNumber: 'deadbeef1234'
    });
    
    const device2 = Device({
      address: '192.168.1.2',
      serialNumber: 'cafebabe5678'
    });

    devices.register(device1.port, device1.address, received(device1.serialNumber));
    devices.register(device2.port, device2.address, received(device2.serialNumber));

    const deviceArray = Array.from(devices);
    expect(deviceArray).toHaveLength(2);
    expect(deviceArray.some(d => d.serialNumber === 'deadbeef1234')).toBe(true);
    expect(deviceArray.some(d => d.serialNumber === 'cafebabe5678')).toBe(true);
  });

  test('Devices iterator can be used with destructuring', () => {
    const devices = Devices();
    
    const device1 = Device({
      address: '192.168.1.1',
      serialNumber: 'deadbeef1234'
    });
    
    const device2 = Device({
      address: '192.168.1.2',
      serialNumber: 'cafebabe5678'
    });

    devices.register(device1.port, device1.address, received(device1.serialNumber));
    devices.register(device2.port, device2.address, received(device2.serialNumber));

    const [...deviceArray] = devices;
    expect(deviceArray).toHaveLength(2);
    expect(deviceArray.some(d => d.serialNumber === 'deadbeef1234')).toBe(true);
    expect(deviceArray.some(d => d.serialNumber === 'cafebabe5678')).toBe(true);
  });

  test('get() rejects a serial that could never match instead of waiting on it', async () => {
    // Registry keys are 12 lowercase hex digits from the wire; a MAC-style
    // serial would otherwise wait out its timeout (or forever with 0).
    const devices = Devices({ defaultTimeoutMs: 0 });
    await assert.rejects(devices.waitFor('d0:73:d5:12:34:56'), ValidationError);
    await assert.rejects(devices.waitFor('nonexistent'), ValidationError);
    // A non-string (e.g. an unset environment variable) rejects too, rather
    // than throwing synchronously out of get().
    // @ts-expect-error -- an untyped caller passing undefined
    const fromUnsetEnv = devices.waitFor(undefined);
    await assert.rejects(fromUnsetEnv, ValidationError);
    // @ts-expect-error -- an untyped caller passing a number
    const numeric = devices.waitFor(0xd073d5123456);
    await assert.rejects(numeric, ValidationError);
    // So does an AbortController passed in place of its .signal, which threw
    // synchronously out of addEventListener.
    // @ts-expect-error -- an untyped caller passing the controller itself
    const withController = devices.waitFor('d073d5ffffff', { signal: new AbortController() });
    await assert.rejects(withController, ValidationError);
    // null still means "no signal" (fetch()'s convention), not an error.
    // @ts-expect-error -- an untyped caller passing null
    await assert.rejects(devices.waitFor('d073d5ffffff', { signal: null, timeoutMs: 1 }), TimeoutError);
    // Nor the all-zero broadcast serial, which register() never registers.
    await assert.rejects(devices.waitFor('000000000000'), ValidationError);
    // Uppercase hex is still accepted.
    const device = devices.register(56700, '10.0.0.7', received('d073d5123456'));
    assert.equal(await devices.waitFor('D073D5123456'), device);
  });

  test('a NaN or negative timeout is rejected instead of silently disabling the timeout', async () => {
    expect(() => Devices({ defaultTimeoutMs: Number.NaN })).toThrow(ValidationError);
    // assert.rejects, not expect().rejects: on a regression the lookup never
    // settles, and Bun's expect().rejects then hangs the run instead of
    // failing at the test timeout.
    await assert.rejects(Devices().waitFor('d073d5aa0001', { timeoutMs: Number.NaN }), ValidationError);
    expect(() => Devices({ defaultTimeoutMs: -1 })).toThrow(ValidationError);
    await assert.rejects(Devices().waitFor('d073d5aa0001', { timeoutMs: -5 }), ValidationError);
    // @ts-expect-error -- an untyped caller passing a bigint
    expect(() => Devices({ defaultTimeoutMs: 5000n })).toThrow(ValidationError);
    // @ts-expect-error -- an untyped caller passing a bigint
    await assert.rejects(Devices().waitFor('d073d5aa0001', { timeoutMs: 5000n }), ValidationError);
  });

  test('get() with a timeoutMs past the setTimeout range (Infinity) does not reject at once', async () => {
    const devices = Devices({ defaultTimeoutMs: Infinity });
    const controller = new AbortController();
    const lookup = devices.waitFor('d073d5aa0001', { signal: controller.signal });
    await new Promise((resolve) => setTimeout(resolve, 20));
    const reason = new Error('done waiting');
    controller.abort(reason);
    await expect(lookup).rejects.toBe(reason);
  });
});
describe('devices lookup', () => {
  test('get() returns a registered device synchronously and undefined otherwise', () => {
    const devices = Devices();
    expect(devices.get('d073d5aa0001')).toBeUndefined();

    const device = devices.register(56700, '10.0.0.1', received('d073d5aa0001'));
    expect(device).toBeDefined();
    expect(devices.get('d073d5aa0001')).toBe(device);
  });

  test('get() and has() match the serial number case-insensitively', () => {
    const devices = Devices();
    const device = devices.register(56700, '10.0.0.1', received('d073d5aa0001'));

    // A serial copied in uppercase from a label still finds the device.
    expect(devices.get('D073D5AA0001')).toBe(device);
    expect(devices.has('D073D5AA0001')).toBe(true);
    expect(devices.has('d073d5aa0001')).toBe(true);
    expect(devices.has('d073d5aa0002')).toBe(false);
  });

  test('get() and has() treat a non-string as not registered instead of throwing', () => {
    const devices = Devices();
    devices.register(56700, '10.0.0.1', received('d073d5aa0001'));

    // @ts-expect-error -- an untyped caller passing an unset environment variable
    expect(devices.get(undefined)).toBeUndefined();
    // @ts-expect-error -- an untyped caller passing a number
    expect(devices.has(123)).toBe(false);
  });

  test('size and iteration track registration and removal', () => {
    const devices = Devices();
    expect(devices.size).toBe(0);
    expect([...devices]).toEqual([]);

    const first = devices.register(56700, '10.0.0.1', received('d073d5aa0001'));
    const second = devices.register(56700, '10.0.0.2', received('d073d5aa0002'));
    expect(devices.size).toBe(2);
    const listed = [...devices];
    expect(listed.length).toBe(2);
    expect(listed[0]).toBe(first);
    expect(listed[1]).toBe(second);

    devices.remove('D073D5AA0001');
    expect(devices.size).toBe(1);
    expect(devices.get('d073d5aa0001')).toBeUndefined();
    expect([...devices][0]).toBe(second);
  });

  test('waitFor() resolves with the same object get() returns', async () => {
    const devices = Devices();
    const pending = devices.waitFor('D073D5AA0001');
    devices.register(56700, '10.0.0.1', received('d073d5aa0001'));
    const device = await pending;
    expect(device.address).toBe('10.0.0.1');
    expect(devices.get('d073d5aa0001')).toBe(device);
  });
});

describe('devices onError', () => {
  test('receives whatever a constructor callback or a subscriber throws', () => {
    const errors: unknown[] = [];
    const devices = Devices({
      onAdded() { throw 'constructor onAdded'; },
      onChanged() { throw 'constructor onChanged'; },
      onRemoved() { throw 'constructor onRemoved'; },
      onError(error) { errors.push(error); },
    });
    devices.subscribe({
      onAdded() { throw 'subscriber onAdded'; },
      onDisposed() { throw 'subscriber onDisposed'; },
    });

    devices.register(56700, '10.0.0.1', received('d073d5aa0001'));
    devices.register(56700, '10.0.0.2', received('d073d5aa0001'));
    devices.remove('d073d5aa0001');
    devices.dispose();

    expect(errors).toEqual([
      'constructor onAdded',
      'subscriber onAdded',
      'constructor onChanged',
      'constructor onRemoved',
      'subscriber onDisposed',
    ]);
  });

  test('a throwing onError does not escape or stop the other handlers', () => {
    const events: string[] = [];
    const devices = Devices({
      onAdded() { throw new Error('user bug'); },
      onError() { throw new Error('another user bug'); },
    });
    devices.subscribe({ onAdded(device) { events.push(device.serialNumber); } });

    devices.register(56700, '10.0.0.1', received('d073d5aa0001'));
    expect(events).toEqual(['d073d5aa0001']);
    expect(devices.size).toBe(1);
  });
});

describe('devices dispose', () => {
  test('rejects every pending waitFor(), with or without a timeout', async () => {
    const devices = Devices();
    const signal = new AbortController().signal;
    const detached = spyOn(signal, 'removeEventListener');
    const pending = [
      devices.waitFor('d073d5aa0001'),
      devices.waitFor('d073d5aa0001', { timeoutMs: 0 }),
      devices.waitFor('d073d5aa0002', { timeoutMs: 0, signal }),
    ];
    devices.dispose();
    for (const result of await Promise.allSettled(pending)) {
      assert.ok(result.status === 'rejected');
      assert.ok(result.reason instanceof DisposedDevicesError);
    }
    // A long-lived signal must not keep a settled lookup's listener.
    expect(detached).toHaveBeenCalledTimes(1);
  });

  test('later lookups and subscriptions fail, but found devices stay readable', async () => {
    const devices = Devices();
    const device = devices.register(56700, '10.0.0.1', received('d073d5aa0001'));
    devices.dispose();

    await assert.rejects(devices.waitFor('d073d5aa0001'), DisposedDevicesError);
    await assert.rejects(devices.waitFor('d073d5aa0002'), DisposedDevicesError);
    assert.throws(() => devices.subscribe({}), DisposedDevicesError);

    assert.equal(devices.get('d073d5aa0001'), device);
    assert.equal(devices.has('d073d5aa0001'), true);
    assert.equal(devices.size, 1);
    assert.deepEqual([...devices], [device]);
    assert.equal(devices.remove('d073d5aa0001'), true);
    assert.equal(devices.size, 0);
  });

  test('register() ignores what arrives afterwards instead of throwing', () => {
    // It runs in the socket's receive path, where a throw is an uncaught
    // exception, and a socket can deliver a datagram late.
    const events: string[] = [];
    const devices = Devices({
      onAdded() { events.push('added'); },
      onChanged() { events.push('changed'); },
    });
    devices.register(56700, '10.0.0.1', received('d073d5aa0001'));
    devices.dispose();

    assert.equal(devices.register(56700, '10.0.0.9', received('d073d5aa0001')), undefined);
    assert.equal(devices.register(56700, '10.0.0.2', received('d073d5aa0002')), undefined);
    assert.equal(devices.get('d073d5aa0001')?.address, '10.0.0.1');
    assert.equal(devices.size, 1);
    assert.deepEqual(events, ['added']);
  });

  test('onDisposed runs once per subscription, and no callback follows it', () => {
    const events: string[] = [];
    const devices = Devices({ onRemoved() { events.push('removed'); } });
    devices.register(56700, '10.0.0.1', received('d073d5aa0001'));
    devices.subscribe({
      onDisposed() {
        events.push('first');
        devices.dispose();
        devices.remove('d073d5aa0001');
      },
      onRemoved() { events.push('removed'); },
    });
    const unsubscribe = devices.subscribe({ onDisposed() { events.push('unsubscribed'); } });
    unsubscribe();
    devices.subscribe({ onDisposed() { events.push('second'); } });

    devices.dispose();
    devices.dispose();
    expect(events).toEqual(['first', 'second']);
  });

  test('disposing from within a handler skips the handlers that have not run yet', () => {
    const events: string[] = [];
    const devices = Devices({
      onAdded() {
        events.push('first');
        devices.dispose();
      },
    });
    devices.subscribe({
      onAdded() { events.push('second'); },
      onDisposed() { events.push('disposed'); },
    });
    devices.register(56700, '10.0.0.1', received('d073d5aa0001'));
    expect(events).toEqual(['first', 'disposed']);
  });

  test('Symbol.dispose does the same, for a using declaration', async () => {
    const devices = Devices();
    const pending = devices.waitFor('d073d5aa0001', { timeoutMs: 0 });
    devices[Symbol.dispose]();
    await assert.rejects(pending, DisposedDevicesError);
  });
});

describe('devices subscribe', () => {
  test('subscriber callbacks fire alongside constructor callbacks', () => {
    const constructorEvents: string[] = [];
    const subscriberEvents: string[] = [];
    const devices = Devices({
      onAdded(device) { constructorEvents.push(`added:${device.serialNumber}`); },
      onChanged(device) { constructorEvents.push(`changed:${device.serialNumber}`); },
      onRemoved(device) { constructorEvents.push(`removed:${device.serialNumber}`); },
    });
    devices.subscribe({
      onAdded(device) { subscriberEvents.push(`added:${device.serialNumber}`); },
      onChanged(device) { subscriberEvents.push(`changed:${device.serialNumber}`); },
      onRemoved(device) { subscriberEvents.push(`removed:${device.serialNumber}`); },
    });

    devices.register(56700, '10.0.0.1', received('d073d5aa0001'));
    devices.register(56700, '10.0.0.2', received('d073d5aa0001'));
    devices.remove('d073d5aa0001');

    const expected = ['added:d073d5aa0001', 'changed:d073d5aa0001', 'removed:d073d5aa0001'];
    expect(constructorEvents).toEqual(expected);
    expect(subscriberEvents).toEqual(expected);
  });

  test('unsubscribe stops notifications and is idempotent', () => {
    const events: string[] = [];
    const devices = Devices();
    const unsubscribe = devices.subscribe({
      onAdded(device) { events.push(device.serialNumber); },
    });

    devices.register(56700, '10.0.0.1', received('d073d5aa0001'));
    unsubscribe();
    unsubscribe();
    devices.register(56700, '10.0.0.2', received('d073d5aa0002'));

    expect(events).toEqual(['d073d5aa0001']);
  });

  test('a throwing subscriber does not block other subscribers', () => {
    const events: string[] = [];
    const devices = Devices();
    devices.subscribe({
      onAdded() { throw new Error('subscriber bug'); },
    });
    devices.subscribe({
      onAdded(device) { events.push(device.serialNumber); },
    });

    devices.register(56700, '10.0.0.1', received('d073d5aa0001'));

    expect(events).toEqual(['d073d5aa0001']);
    expect(devices.size).toBe(1);
  });

  test('subscribing the same function twice invokes it twice and removes independently', () => {
    const events: string[] = [];
    const devices = Devices();
    const handler = (device: Device) => { events.push(device.serialNumber); };
    const unsubscribeFirst = devices.subscribe({ onAdded: handler });
    devices.subscribe({ onAdded: handler });

    devices.register(56700, '10.0.0.1', received('d073d5aa0001'));
    expect(events).toEqual(['d073d5aa0001', 'd073d5aa0001']);

    unsubscribeFirst();
    devices.register(56700, '10.0.0.2', received('d073d5aa0002'));
    expect(events).toEqual(['d073d5aa0001', 'd073d5aa0001', 'd073d5aa0002']);
  });

  test('subscribing from within a handler does not fire for the in-progress event', () => {
    const events: string[] = [];
    const devices = Devices();
    devices.subscribe({
      onAdded() {
        devices.subscribe({ onAdded: (device) => events.push(`late:${device.serialNumber}`) });
      },
    });

    devices.register(56700, '10.0.0.1', received('d073d5aa0001'));
    expect(events).toEqual([]);

    devices.register(56700, '10.0.0.2', received('d073d5aa0002'));
    expect(events).toEqual(['late:d073d5aa0002']);
  });

  test('unsubscribing a not-yet-run handler from within a handler skips it for the in-progress event', () => {
    const events: string[] = [];
    const devices = Devices();
    let unsubscribeSecond = () => {};
    devices.subscribe({
      onAdded(device) {
        events.push(`first:${device.serialNumber}`);
        unsubscribeSecond(); // remove the second handler before it runs
      },
    });
    unsubscribeSecond = devices.subscribe({
      onAdded(device) { events.push(`second:${device.serialNumber}`); },
    });

    devices.register(56700, '10.0.0.1', received('d073d5aa0001'));
    // 'second' was unsubscribed during dispatch before running, so it is skipped.
    expect(events).toEqual(['first:d073d5aa0001']);
  });

  test('replacing a pending listener during dispatch takes effect on the next event', () => {
    const devices = Devices();
    const events: string[] = [];
    const unsubscribeFirst = devices.subscribe({
      onAdded() {
        events.push('first');
        unsubscribeFirst();
        unsubscribeSecond();
        devices.subscribe({ onAdded() { events.push('replacement'); } });
      },
    });
    const unsubscribeSecond = devices.subscribe({ onAdded() { events.push('second'); } });
    devices.register(56700, '10.0.0.1', received('d073d5aa0001'));
    expect(events).toEqual(['first']);
    devices.register(56700, '10.0.0.2', received('d073d5aa0002'));
    expect(events).toEqual(['first', 'replacement']);
  });

  test('a handler that unsubscribes itself still completes the in-progress event but not the next', () => {
    const events: string[] = [];
    const devices = Devices();
    let unsubscribeSelf = () => {};
    unsubscribeSelf = devices.subscribe({
      onAdded(device) {
        events.push(device.serialNumber);
        unsubscribeSelf();
      },
    });

    devices.register(56700, '10.0.0.1', received('d073d5aa0001'));
    devices.register(56700, '10.0.0.2', received('d073d5aa0002'));
    expect(events).toEqual(['d073d5aa0001']);
  });

  test('a device removed from within onAdded is heard as added, then removed', () => {
    // Delivered at once, the removal would overtake the event being handled
    // and leave the later subscriber with a device that is gone.
    const devices = Devices({
      onAdded(device) { devices.remove(device.serialNumber); },
    });
    const events: string[] = [];
    devices.subscribe({
      onAdded(device) { events.push(`added:${device.serialNumber}`); },
      onRemoved(device) { events.push(`removed:${device.serialNumber}`); },
    });

    devices.register(56700, '10.0.0.1', received('d073d5aa0001'));

    expect(events).toEqual(['added:d073d5aa0001', 'removed:d073d5aa0001']);
    expect(devices.size).toBe(0);
  });

  test('a device registered again and moved from within onRemoved is heard in that order', () => {
    const devices = Devices({
      onRemoved(device) {
        devices.register(56700, '10.0.0.2', received(device.serialNumber));
        devices.register(56700, '10.0.0.3', received(device.serialNumber));
      },
    });
    devices.register(56700, '10.0.0.1', received('d073d5aa0001'));
    const events: string[] = [];
    devices.subscribe({
      onAdded() { events.push('added'); },
      onChanged() { events.push('changed'); },
      onRemoved() { events.push('removed'); },
    });

    devices.remove('d073d5aa0001');

    expect(events).toEqual(['removed', 'added', 'changed']);
    expect(devices.get('d073d5aa0001')?.address).toBe('10.0.0.3');
  });

  test('a throwing handler does not hold up the events it raised, or later ones', () => {
    const boom = new Error('handler bug');
    const errors: unknown[] = [];
    const devices = Devices({
      onError(err) { errors.push(err); },
      onAdded(device) {
        devices.remove(device.serialNumber);
        throw boom;
      },
    });
    const events: string[] = [];
    devices.subscribe({
      onAdded(device) { events.push(`added:${device.address}`); },
      onRemoved(device) { events.push(`removed:${device.address}`); },
    });

    devices.register(56700, '10.0.0.1', received('d073d5aa0001'));
    devices.register(56700, '10.0.0.2', received('d073d5aa0002'));

    expect(events).toEqual(['added:10.0.0.1', 'removed:10.0.0.1', 'added:10.0.0.2', 'removed:10.0.0.2']);
    expect(errors).toEqual([boom, boom]);
  });

  test('subscribing from within a handler does not fire for an event raised before that', () => {
    // discover() counts on it: it yields the devices already known, then the
    // ones it hears about.
    const events: string[] = [];
    const devices = Devices();
    devices.subscribe({
      onAdded({ serialNumber }) {
        if (serialNumber !== 'd073d5aa0001') return;
        devices.register(56700, '10.0.0.2', received('d073d5aa0002'));
        devices.subscribe({ onAdded: (device) => events.push(device.serialNumber) });
      },
    });

    devices.register(56700, '10.0.0.1', received('d073d5aa0001'));
    expect(events).toEqual([]);
    devices.register(56700, '10.0.0.3', received('d073d5aa0003'));
    expect(events).toEqual(['d073d5aa0003']);
  });

  test('unsubscribing or disposing from within a handler drops the events still waiting', () => {
    for (const stop of ['unsubscribe', 'dispose']) {
      const events: string[] = [];
      let unsubscribe = () => {};
      const devices = Devices({
        onAdded(device) {
          devices.remove(device.serialNumber);
          if (stop === 'unsubscribe') unsubscribe();
          else devices.dispose();
        },
      });
      unsubscribe = devices.subscribe({
        onAdded() { events.push('added'); },
        onRemoved() { events.push('removed'); },
      });

      devices.register(56700, '10.0.0.1', received('d073d5aa0001'));
      expect(events).toEqual([]);
    }
  });

  test('distinct subscriptions are independent', () => {
    const a: string[] = [];
    const b: string[] = [];
    const devices = Devices();
    const unsubscribeA = devices.subscribe({ onAdded: (device) => a.push(device.serialNumber) });
    devices.subscribe({ onAdded: (device) => b.push(device.serialNumber) });

    devices.register(56700, '10.0.0.1', received('d073d5aa0001'));
    unsubscribeA();
    devices.register(56700, '10.0.0.2', received('d073d5aa0002'));

    expect(a).toEqual(['d073d5aa0001']);
    expect(b).toEqual(['d073d5aa0001', 'd073d5aa0002']);
  });

  describe('register(port, address, received)', () => {
    const target = new Uint8Array([0xd0, 0x73, 0xd5, 0xaa, 0x00, 0x01]);

    test('registers the device a receive() result came from', () => {
      const devices = Devices();

      const device = devices.register(56700, '10.0.0.7', received('d073d5aa0001'));

      expect(device?.serialNumber).toBe('d073d5aa0001');
      expect(device?.address).toBe('10.0.0.7');
      expect(device?.port).toBe(56700);
      expect(devices.get('d073d5aa0001')).toBe(device);
    });

    test('derives the target from the received header', () => {
      const devices = Devices();
      const device = devices.register(56700, '10.0.0.7', received('d073d5aa0001'));
      expect(device?.target).toEqual(target);
    });

    test('copies the target out of the received datagram', () => {
      // header.target is a view into the datagram; a socket layer that
      // reuses its receive buffer must not re-address the registered device.
      const devices = Devices();
      const message = received('d073d5aa0001');
      const device = devices.register(56700, '10.0.0.7', message);
      message.header.target.fill(0xff);
      expect(device?.target).toEqual(target);
    });

    test('copies the target out of a Buffer datagram (node:dgram)', () => {
      // Buffer#slice() is a view, not a copy, so the copy must not rely on it.
      const devices = Devices();
      const datagram = Buffer.from(encode(false, 2, target, false, false, 0, Type.StateService, new Uint8Array(5)));
      const device = devices.register(56700, '10.0.0.7', Router({ onSend() {} }).receive(datagram));
      datagram.fill(0xff);
      expect(device?.target).toEqual(target);
      expect(device?.target.buffer).not.toBe(datagram.buffer);
    });

    test('a known device that moves address updates in place and emits onChanged', () => {
      const changed: string[] = [];
      const devices = Devices({ onChanged: (device) => changed.push(device.address) });

      devices.register(56700, '10.0.0.7', received('d073d5aa0001'));
      const moved = devices.register(56700, '10.0.0.9', received('d073d5aa0001'));

      expect(moved?.address).toBe('10.0.0.9');
      expect(devices.size).toBe(1);
      expect(changed).toEqual(['10.0.0.9']);
    });

    test('accepts a minimal RegistrationMessage from a custom decode pipeline', () => {
      // register() reads only these fields (plus an optional header.type), so a custom decode pipeline
      // can drive the registry without fabricating a full ReceivedMessage.
      const devices = Devices();
      const message: RegistrationMessage = {
        serialNumber: 'd073d5aa0001',
        header: { target },
      };

      const device = devices.register(56700, '10.0.0.7', message);

      expect(device?.serialNumber).toBe('d073d5aa0001');
      expect(device?.target).toEqual(target);
      expect(devices.get('d073d5aa0001')).toBe(device);
    });

    test('a request another controller sent to a device does not register or re-address it', () => {
      // A socket bound to 56700 also sees other controllers' targeted
      // requests: their target names the device, but the sender is the
      // controller.
      const router = Router({ onSend() {} });
      const request = (type: number) => router.receive(encode(false, 7, target, false, true, 0, type, new Uint8Array(13)));
      const changed: string[] = [];
      const devices = Devices({ onChanged: (device) => changed.push(device.address) });

      expect(devices.register(56700, '10.0.0.20', request(Type.GetColor))).toBeUndefined();
      expect(devices.size).toBe(0);

      const device = devices.register(56700, '10.0.0.7', received('d073d5aa0001'));
      expect(devices.register(56700, '10.0.0.20', request(Type.SetColor))).toBeUndefined();
      expect(device?.address).toBe('10.0.0.7');
      expect(changed).toEqual([]);

      // So is a request type missing from Type (CopyFrameBuffer, 716).
      expect(devices.register(56700, '10.0.0.20', request(716))).toBeUndefined();
      expect(device?.address).toBe('10.0.0.7');

      // A device's own replies (State types, acks) still update it —
      // including the common LightState and the non-State* reply types.
      devices.register(56700, '10.0.0.8', request(Type.Acknowledgement));
      expect(device?.address).toBe('10.0.0.8');
      devices.register(56700, '10.0.0.9', request(Type.LightState));
      expect(device?.address).toBe('10.0.0.9');
      devices.register(56700, '10.0.0.10', request(Type.EchoResponse));
      expect(device?.address).toBe('10.0.0.10');
      devices.register(56700, '10.0.0.11', request(Type.SensorStateAmbientLight));
      expect(device?.address).toBe('10.0.0.11');
      devices.register(56700, '10.0.0.12', request(Type.StateUnhandled));
      expect(device?.address).toBe('10.0.0.12');
    });

    test('every request type in Type is ignored and every reply type registers', () => {
      // Exhaustive over Type, classified by name independently of the
      // registry's own allowlist: any widening that admits a request (or
      // narrowing that drops a reply) fails here.
      const router = Router({ onSend() {} });
      const isRequest = (name: string) => /^(Sensor)?(Get|Set)|^EchoRequest$/.test(name);
      for (const [name, type] of Object.entries(Type)) {
        const devices = Devices();
        const message = router.receive(encode(false, 7, target, false, false, 0, type, new Uint8Array(0)));
        const device = devices.register(56700, '10.0.0.20', message);
        expect([name, device === undefined]).toEqual([name, isRequest(name)]);
      }
    });

    test('a datagram from an invalid source port (0) is ignored, not thrown', () => {
      // register() runs in the socket receive path; a throw there crashes
      // Node and ends Deno's read loop, and anyone can send from port 0.
      const changed: string[] = [];
      const devices = Devices({ onChanged: (device) => changed.push(device.address) });

      expect(devices.register(0, '10.0.0.7', received('d073d5aa0001'))).toBeUndefined();
      expect(devices.size).toBe(0);

      // A known device is not re-addressed to an unusable port either.
      const device = devices.register(56700, '10.0.0.7', received('d073d5aa0001'));
      expect(devices.register(0, '10.0.0.9', received('d073d5aa0001'))).toBeUndefined();
      expect(devices.register(Number.NaN, '10.0.0.9', received('d073d5aa0001'))).toBeUndefined();
      expect(device?.port).toBe(56700);
      expect(device?.address).toBe('10.0.0.7');
      expect(changed).toEqual([]);
    });

    test('an undefined result (malformed packet) registers nothing', () => {
      const added: string[] = [];
      const devices = Devices({ onAdded: (device) => added.push(device.serialNumber) });

      const device = devices.register(56700, '10.0.0.7', undefined);

      expect(device).toBeUndefined();
      expect(devices.size).toBe(0);
      expect(added).toEqual([]);
    });
  });
});

# lifxlan

[![npm version](https://img.shields.io/npm/v/lifxlan.svg)](https://www.npmjs.com/package/lifxlan)
[![npm downloads](https://img.shields.io/npm/dm/lifxlan.svg)](https://www.npmjs.com/package/lifxlan)
[![CI](https://github.com/jmmoser/lifxlan/actions/workflows/ci.yml/badge.svg)](https://github.com/jmmoser/lifxlan/actions/workflows/ci.yml)
![zero dependencies](https://img.shields.io/badge/dependencies-0-brightgreen)
![runtimes](https://img.shields.io/badge/runtime-Node.js%20%7C%20Bun%20%7C%20Deno-blueviolet)
[![license](https://img.shields.io/npm/l/lifxlan.svg)](LICENSE)

A fast, lightweight TypeScript library for controlling LIFX smart lights over your local network (LAN). Works with Node.js, Bun, and Deno with zero dependencies.

## What does this do?

This library lets you discover and control LIFX smart lights on your local network. You can:
- 🔍 **Discover devices** on your network
- 💡 **Control lights** (turn on/off, change colors, brightness)
- 🎯 **Target specific devices** or broadcast to all devices
- 🔗 **Read and assign device groups** (see the [Device Groups](#device-groups) recipe for batch operations)
- ⚡ **High performance** - optimized for speed
- 🚀 **Zero dependencies** - batteries-included socket setup for Node.js, Bun, and Deno — or bring your own UDP socket if you want
- 🎛️ **Direct packet control** - each client operation sends exactly one packet with no hidden behavior

Runnable scripts for every runtime live in [`examples/`](examples/).

## Quick Start

### Installation

```bash
npm install lifxlan@rc   # or: bun add lifxlan@rc, deno add npm:lifxlan@rc
```

1.0 is still a release candidate. A plain `npm install lifxlan` gets the last 0.0.x version, which has a different API from the one described here.

### Turn a light on

```javascript
import { SetPower } from 'lifxlan';
import { openLan } from 'lifxlan/node';
import { discover } from 'lifxlan/discovery';

// Bind a UDP socket and get a router, device registry, and client wired to it
const { client, devices, router, close } = await openLan();

// Discover devices in the background (broadcasts GetService on a backoff)
discover(router, devices);

// Wait for a specific device (replace with your device's serial number)
const device = await devices.waitFor('d07123456789');

// Turn the light on!
await client.send(SetPower(true), device);

// Close the socket, which ends the discovery too
await close();
```

[`openLan()`](#the-openlan-helper) is the shortcut: one call binds a UDP socket and returns the library's three building blocks connected to it (`lifxlan/node` on Node.js/Bun, `lifxlan/deno` on Deno — same call, same shape). It adds no abstraction of its own — the whole helper is [a screenful of the same public API](#the-openlan-helper) you can just as well write yourself, which is how the library runs over a custom transport (see [Examples by Runtime](#examples-by-runtime)). Everything below the socket is identical either way.

### Discover and control all devices

```javascript
import { SetPower } from 'lifxlan';
import { openLan } from 'lifxlan/node';
import { discover } from 'lifxlan/discovery';

const { client, devices, router, close } = await openLan();

// Discover for a few seconds, turning each light on as it's found
for await (const device of discover(router, devices, { timeoutMs: 3000 })) {
  await client.send(SetPower(true), device);
}

await close();
```

## Core Concepts

### Architecture Overview

The library uses three main components:

1. **Router** - Handles message routing and correlation between requests/responses
2. **Client** - High-level interface for sending commands with timeouts and response correlation  
3. **Devices** - Registry that tracks discovered LIFX devices on your network

Each `Client` gets a unique **source** id from the `Router` and tracks a per-device **sequence** number internally; together they correlate responses with their requests, so many clients can share one router and socket. Sequence is managed for you; a `Device` is just a network descriptor.

`Router`, `Client`, `Devices`, and `Device` each name both the factory function and the type it returns, so the same identifier works in either position: `const client: Client = Client({ router })`.

### Bring Your Own Socket

The core library doesn't include a UDP socket implementation - you provide it. This makes it work across different server-side JavaScript runtimes:

- **Node.js**: Use `dgram.createSocket('udp4')`
- **Bun**: Use `Bun.udpSocket()` (or `node:dgram`, which Bun also implements)
- **Deno**: Use `Deno.listenDatagram()`

The optional [`lifxlan/node`](#the-openlan-helper) (Node.js/Bun) and [`lifxlan/deno`](#the-openlan-helper) (Deno) subpaths package that wiring behind one call — `openLan()` — so providing your own socket is a choice (custom transports, per-device sockets, batching), not a prerequisite.

### Buffer Ownership

For performance, the buffer you pass to `router.receive()` is consumed, not copied. `header.target`, the raw `payload`, and the byte-array fields of decoded results — an `EchoRequest` reply, an effect's `parameters`, a button action's `target` — are views into that buffer; every other decoded value (numbers, strings, dates, colors) is copied out and owns nothing of it. Node's `dgram`, Bun's `udpSocket`, and Deno's `listenDatagram` all allocate a fresh buffer per datagram, so the examples in this README are safe as-is. If your socket layer reuses a receive buffer, pass a copy to `router.receive()` (e.g. `new Uint8Array(message)` — not `message.slice()`, which on a Node `Buffer` is a view), and copy any of those byte arrays you intend to keep long-term.

### Response Mode Control

Every command declares its natural exchange, and `client.send()` follows it: **Get commands** (GetColor, GetPower, etc.) wait for the response data packet, **Set commands** (SetColor, SetPower, etc.) wait for an acknowledgement. The return type tracks the exchange, so no type assertions are needed:

```javascript
const color = await client.send(GetColor(), device);   // Promise<LightState>
await client.send(SetPower(true), device);             // Promise<void> (Set commands default to ack-only)
```

For the rare call that needs a different exchange, `responseMode` overrides the command's default — and the return type follows the override:

```javascript
// Downgrade a Get to a receipt check
await client.send(GetColor(), device, { responseMode: 'ack-only' });  // Promise<void>

// Force the response packet out of a Set (see the caveat below)
const state = await client.send(SetPower(true), device, { responseMode: 'response' }); // Promise<number>
```

**Response Modes** (omit the option to use the command's default):
- `'ack-only'` - Wait for the acknowledgement packet (confirms the device received the message) → `Promise<void>`
- `'response'` - Wait for the response data packet → `Promise<T>`
- `'both'` - Wait for both packets → `Promise<T>`

> **Protocol caveat:** forcing `'response'` (or `'both'`) on a Set command asks the device for a State reply that may reflect the state from *before* the change was applied, and waiting on two UDP packets gives a call more ways to time out without confirming anything extra. To verify a change took effect, wait for the ack and then send the matching Get (see the [examples below](#response-mode-control-examples)).

**Fire-and-forget:** Use `client.sendUnacknowledged()` for commands that don't need confirmation

## Examples by Runtime

Each runtime has a different socket API, but the `Router`, `Devices`, and `Client` abstractions stay the same. These examples show the manual wiring — the library's actual surface; [`openLan()`](#the-openlan-helper) is nothing more than this wiring, packaged per runtime. They broadcast `GetService` directly; in your own code you can pass `router` and `devices` to [`discover()`](#discovery-helper) once the socket is listening rather than managing the broadcast loop by hand.

### Node.js / Bun

```javascript
import dgram from 'node:dgram';
import { Client, Router, Devices, GetService } from 'lifxlan';

const socket = dgram.createSocket('udp4');

// Router handles outgoing messages and forwards responses to clients
const router = Router({
  onSend(message, port, address) {
    // A message is ready to be sent
    socket.send(message, port, address);
  },
});

// Devices keeps track of devices discovered on the network
const devices = Devices({
  onAdded(device) {
    // A device has been discovered
    console.log(device);
  },
});

socket.on('message', (message, remote) => {
  // Decode each message and register the device it came from.
  // router.receive() returns undefined for malformed packets, and
  // devices.register() registers nothing when handed undefined.
  devices.register(remote.port, remote.address, router.receive(message));
});

// Client handles communication with devices
const client = Client({ router });

socket.once('listening', () => {
  socket.setBroadcast(true);
  // Discover devices on the network
  client.broadcast(GetService());
});

socket.bind();

setTimeout(() => {
  socket.close();
}, 1000);
```

### Bun (native socket)

The `node:dgram` example above works in Bun as-is, but Bun also has a native
UDP socket API. Incoming datagrams arrive through the `data` callback instead
of a `'message'` event:

```javascript
import { Client, Router, Devices, GetService } from 'lifxlan';

const router = Router({
  onSend(message, port, address) {
    socket.send(message, port, address);
  },
});

const devices = Devices({
  onAdded(device) {
    console.log(device);
  },
});

const socket = await Bun.udpSocket({
  socket: {
    data(_socket, message, port, address) {
      devices.register(port, address, router.receive(message));
    },
  },
});

socket.setBroadcast(true);

const client = Client({ router });

client.broadcast(GetService());

setTimeout(() => {
  socket.close();
}, 1000);
```

#### Batching sends with `sendMany`

Bun's `socket.sendMany()` can send multiple datagrams in a single syscall on
supported operating systems. Buffer outgoing messages in `onSend` and flush them
on a microtask to collapse every send issued in the same tick into one
`sendMany`. Ordinary `send()`, `sendUnacknowledged()`, `broadcast()`, and `Promise.all`
fan-outs then batch automatically, with no API changes:

```javascript
const socket = await Bun.udpSocket({});

const queue = [];
let scheduled = false;

const router = Router({
  onSend(message, port, address) {
    queue.push(message, port, address);
    if (!scheduled) {
      scheduled = true;
      queueMicrotask(() => {
        scheduled = false;
        const batch = queue.slice(); // copy before clearing
        queue.length = 0;
        socket.sendMany(batch);
      });
    }
  },
});
```

This replaces one syscall per packet with one per tick, reducing send-path
overhead when pushing frequent updates to many devices (such as color
animations across a group). Benchmark it against your own workload to decide
whether it is worth wiring up.

### Deno

`openLan()` from [`lifxlan/deno`](#the-openlan-helper) packages this wiring; here is the manual equivalent:

```javascript
import { Client, Router, Devices, GetService } from 'lifxlan';

const socket = Deno.listenDatagram({
  hostname: '0.0.0.0',
  port: 0,
  transport: 'udp',
});

const router = Router({
  onSend(message, port, hostname) {
    socket.send(message, { port, hostname });
  }
});

const devices = Devices({
  onAdded(device) {
    console.log(device);
  },
});

const client = Client({ router });

client.broadcast(GetService());

setTimeout(() => {
  socket.close();
}, 1000);

for await (const [message, remote] of socket) {
  devices.register(remote.port, remote.hostname, router.receive(message));
}
```

## Common Patterns

### The `openLan()` Helper

The optional `lifxlan/node` (Node.js/Bun) and `lifxlan/deno` (Deno) subpaths remove the socket boilerplate. Each exports the same `openLan()`: it creates the runtime's UDP socket (`node:dgram` or `Deno.listenDatagram`), wires it up — `Router` sends through it, inbound datagrams flow through `router.receive()` into `devices.register()` — binds it (an ephemeral port by default), and resolves to the same three building blocks. On Deno it needs `--allow-net --unstable-net`, exactly like the manual wiring it replaces.

```javascript
import { openLan } from 'lifxlan/node';

const lan = await openLan({
  onAdded(device) {
    console.log('registered', device.serialNumber);
  },
});

// lan.router, lan.devices, lan.client — the same three building blocks
// every other section of this README uses.

await lan.close();
```

**Which should you use — the helper or the core?** When one plain UDP socket is all you need (which is almost everyone, almost always): `openLan()`. Wire the socket yourself the moment you want the seam — [batching](#batching-sends-with-sendmany), [throttling](#rate-limits), [split sockets](#separate-sockets-for-broadcastunicast), Bun's [native socket API](#bun-native-socket), or any custom transport. There is no third consideration, and no migration cost in either direction: both paths hand you the same `Router`, `Devices`, and `Client`, so nothing you build or learn is specific to one of them.

That works because `openLan()` is not a layer over the library — it *is* the library, applied. Aside from option forwarding and `close()` bookkeeping, this is the whole helper, written in the same public API you'd otherwise write yourself:

```javascript
import dgram from 'node:dgram';
import { Client, Devices, Router } from 'lifxlan';

const socket = dgram.createSocket('udp4');

const router = Router({
  onSend(message, port, address) {
    socket.send(message, port, address);
  },
});

const devices = Devices();

socket.on('message', (message, remote) => {
  devices.register(remote.port, remote.address, router.receive(message));
});

await new Promise((resolve, reject) => {
  socket.once('error', reject);
  socket.once('listening', resolve);
  socket.bind();
});
socket.setBroadcast(true);

const client = Client({ router });
```

Outgrow the helper and that block is the exit: paste it, delete the import, keep everything else — if you destructured (`const { client, devices, router } = await openLan()`), even the variable names line up. (The Deno flavor is the same dozen lines over `Deno.listenDatagram` — shown in [Examples by Runtime](#deno).)

Everything `openLan()` returns is the ordinary public API, so every recipe in this README composes with it unchanged: pass the router and registry to [`discover()`](#discovery-helper), create extra clients with `Client({ router })`, iterate the registry, tap traffic with the `onMessage` option. Nothing on the returned object relies on `this`, so destructuring is always safe (including `close`) — that's how the Quick Start writes it; keep the object form when you want `await using` or the `socket` escape hatch. The options:

- `port` / `address` — the local bind; the default (ephemeral port, all interfaces) is right for almost everyone, since devices reply to whatever port the request came from.
- `defaultTimeoutMs` — forwarded to the [`Client`](#timeouts-and-cancellation).
- `onAdded` / `onChanged` / `onRemoved` — forwarded to the [`Devices`](#discovery-helper) registry.
- `onMessage` — the router-level [message tap](#message-callbacks).
- `onError` — forwarded to the router and the registry: observes inbound datagrams that fail to decode and errors thrown by your callbacks (`onMessage`, `onAdded`, `onChanged`, `onRemoved`, `onSocketError`). When omitted they're discarded, so a malformed packet or a buggy callback can neither crash the process nor stop reception.
- `onSocketError` — observes asynchronous send failures and socket errors after setup. When omitted they're discarded, matching the library's UDP-is-best-effort semantics: a lost packet already surfaces as `TimeoutError` on acknowledged sends. (Setup failures — a bind error, missing Deno permissions — instead reject the `openLan()` promise.)

The raw socket is exposed as `lan.socket` for anything the options don't cover (multicast, TTL, the bound port via `lan.socket.address()` on Node/Bun or `lan.socket.addr` on Deno). The zero-copy [buffer ownership](#buffer-ownership) caveat never applies here, because both runtimes allocate a fresh buffer per datagram.

`lan.close()` shuts everything down. Pending sends reject with `DisposedClientError` and pending `devices.waitFor()` calls with `DisposedDevicesError`, rather than dangling until their timeouts; a running `discover()` ends; and packets already sent, such as a last `sendUnacknowledged()`, still go out before the socket closes. Devices already found stay readable. It returns a promise because socket teardown is genuinely asynchronous — it settles once the OS has released the socket (Node) or the background read loop has fully stopped (Deno). Teardown *starts* synchronously, so awaiting is optional: await when you need the port free again or a hard guarantee that no more callbacks will fire. It's idempotent, and `Symbol.asyncDispose` means `await using lan = await openLan()` closes at end of scope ([where `using` is available](#using-declarations)).

Bun runs the `lifxlan/node` module through its `node:dgram` implementation, so the helper works there unchanged.

### Discovery Helper

The optional `lifxlan/discovery` subpath packages the repeat-broadcast loop from the Quick Start. `discover()` broadcasts `GetService` immediately and then on a widening backoff — starting at `intervalMs` (default 1s), quadrupling per broadcast, and settling at `maxIntervalMs` (default 1 minute), so with the defaults broadcasts go out immediately, then after 1s, 4s, 16s, and every minute from there — yielding devices as your handler registers them: known devices first, then new arrivals. The burst defeats UDP loss when it matters most; the capped heartbeat keeps a long-lived stream from broadcasting to every device on the network once a second. Set `maxIntervalMs` equal to `intervalMs` for a fixed interval. End to end:

```javascript
import { openLan } from 'lifxlan/node';
import { discover } from 'lifxlan/discovery';

const { devices, router, close } = await openLan(); // or wire the socket yourself — discover() only needs a router and a registry

for await (const device of discover(router, devices, { timeoutMs: 3000 })) {
  console.log('found', device.serialNumber, device.address);
}

await close();
```

`discover()` owns its broadcast timer and a client, releasing both when iteration ends — which is never an error. A `timeoutMs` budget, an aborted `signal`, or disposing the registry (as `lan.close()` does) ends it after draining already-queued devices; `break` or `dispose()` end it at once and discard the rest. Either way the timer is cleared, so the loop can't leak it. (Contrast `devices.waitFor()`, where abort *rejects* — there it means the device never appeared; here it just means "stop collecting".)

Broadcasts go to the limited broadcast address `255.255.255.255`, which the OS sends out a single interface of its choosing. On a host with several interfaces — Wi-Fi plus Ethernet, a VPN, Docker bridges — pass the subnet-directed broadcast address of the network the lights are on: `discover(router, devices, { broadcastAddress: '192.168.1.255' })`. `client.broadcast(command, { address })` takes the same address for one-off broadcasts.

To grab the *first* device found — no loop, no serial number — call the iterator directly:

```javascript
const discovery = discover(router, devices, { timeoutMs: 3000 });
const { value: device } = await discovery.next();
discovery.dispose();
if (!device) throw new Error('no devices found within 3s');
```

The `undefined` check is only needed because of the `timeoutMs` budget (or a `signal`): the stream only ever yields real devices, so iteration ending before yielding anything is the one way `value` comes back `undefined`. Without a budget, the promise simply stays pending until the first device registers.

With no `timeoutMs` it runs until disposed, broadcasting at the backed-off `maxIntervalMs` cadence and keeping the registry fresh as DHCP addresses change. If you wired the socket yourself, call `devices.dispose()` when you close it: that ends discovery and rejects pending `devices.waitFor()` calls, just as `lan.close()` does.

Internally `discover()` uses the public `devices.subscribe({ onAdded, onChanged, onRemoved, onDisposed })`, which observes registry events and returns an unsubscribe function. An error thrown by one of these callbacks doesn't disturb the registry or the other callbacks; pass `onError` to `Devices()` or `openLan()` to hear about it.

#### `using` Declarations

What `discover()`, `Client()`, and `Devices()` return can be cleaned up by a `using` declaration at the end of the scope, and so can `openLan()`'s result, with `await using`:

```javascript
{
  using discovery = discover(router, devices);
  const device = await devices.waitFor('d07123456789');
} // discovery.dispose() runs here automatically
```

Node.js 24, Bun, and Deno run `using` as is. On Node.js 22 it is a syntax error unless a compiler such as TypeScript or esbuild translates it; calling `dispose()` (or `close()`) does the same thing everywhere.

### Manually Controlling Discovery

`discover()` is purely a convenience: it owns a timer and a `Client` and broadcasts `GetService` for you. When you want full control over *when* and *how often* discovery runs — folding it into an existing timer, applying custom backoff, or broadcasting only on demand — drive it yourself with `client.broadcast(GetService())`. The only fixed part is registration: however you broadcast, your socket handler feeds `router.receive()` into `devices.register()`, exactly as in the examples above.

```javascript
import { Client, GetService } from 'lifxlan';

// ... router, devices, and socket setup as above ...

const client = Client({ router });

// Broadcast GetService yourself, on whatever schedule you like.
client.broadcast(GetService());
const scan = setInterval(() => client.broadcast(GetService()), 1000);

// Wait for one specific device...
const device = await devices.waitFor('d07123456789');
clearInterval(scan);

// ...or scan for a fixed window, then act on everything discovered:
//   await new Promise((resolve) => setTimeout(resolve, 3000));
//   clearInterval(scan);
//   for (const device of devices) { /* ... */ }
```

A single broadcast can be lost (UDP is best-effort), so repeat on an interval until you've found what you're looking for. `devices.waitFor()` resolves as soon as a matching device registers; for "all devices", broadcast for a few seconds, then iterate the `devices` registry. The registry also answers synchronously: `devices.get(serialNumber)` returns the device or `undefined`, alongside `devices.has(serialNumber)` and `devices.size` (serial numbers match case-insensitively throughout). Because `devices.register()` updates a known device's address in place, leaving a slow interval running also tracks devices whose IP changes (DHCP) — the same reason `discover()` keeps broadcasting until disposed.

### Error Handling with Retries

```javascript
for (let i = 0; i < 3; i++) {
  try {
    console.log(await client.send(GetColor(), device));
    break;
  } catch (err) {
    const delay = Math.random() * Math.min(Math.pow(2, i) * 1000, 30 * 1000);
    await new Promise((resolve) => setTimeout(resolve, delay));
  }
}
```

### Timeouts and Cancellation

Every `client.send()` is covered by a timeout (3 seconds by default — UDP packets get lost, so a call never hangs forever). Override it per client or per call:

```javascript
const client = Client({ router, defaultTimeoutMs: 5000 });

// Per-call override
await client.send(GetColor(), device, { timeoutMs: 100 });
```

An `AbortSignal` can be passed for cancellation. The signal is *additive* to the timeout — it does not replace it — and the promise rejects with the signal's reason:

```javascript
const controller = new AbortController();

const promise = client.send(GetColor(), device, { signal: controller.signal });

controller.abort(new Error('user navigated away'));

try {
  await promise;
} catch (err) {
  console.log(err.message); // 'user navigated away'
}
```

Pass `timeoutMs: 0` to disable the timeout for a call, leaving the signal (or a response) as the only way to settle it. `devices.waitFor()` accepts the same options: `devices.waitFor(serialNumber, { signal, timeoutMs })`.

**`send()` never throws synchronously.** Every failure — a disposed client, an aborted signal, a missing decoder, a throwing transport, sequence exhaustion, a `DecodeError` for a malformed reply, or a `ValidationError` for invalid input (a NaN or negative `timeoutMs`, or a device whose target is all zeros) — is delivered through the returned promise, so `Promise.all(devices.map(d => client.send(cmd, d)))` observes failures uniformly. Building the command comes first and can throw: `SetColor({ brightness: -1, ... })` throws its `ValidationError` on the spot, before `send()` is called. (The fire-and-forget `broadcast()` and `sendUnacknowledged()` throw synchronously instead, since they have no promise to reject.)

Each client can have up to 255 requests in flight per device; sequence numbers are recycled as responses arrive, skipping any still held by pending requests. If all 255 are genuinely in flight, `send()` rejects with `SequenceExhaustionError`.

### Rate Limits

LIFX's guidance is to send **at most 20 messages per second to any single device**. The library deliberately does not throttle — every operation maps to exactly one packet, and pacing policy (drop, queue, coalesce) belongs to your application — so staying under the limit is your code's job:

- For animations, space per-device updates at least 50ms apart; the [Party Mode](#party-mode-animated-colors) example's 100ms cadence stays comfortably inside the limit.
- Exceeding it doesn't produce an error — the protocol has no signal for overrun. LIFX documents the consequence only as "unexpected device or protocol message behavior"; in practice an overdriven device delays or silently discards messages, which surfaces as `TimeoutError` on acknowledged sends and skipped frames on `sendUnacknowledged()`.
- Broadcasts multiply: one `GetService` broadcast elicits a reply from *every* device on the network, so discovery traffic scales with fleet size — this is why `discover()` backs its broadcast interval off to once a minute.
- If you need a real throttle (a token bucket, per-device queues), `Router({ onSend })` is the seam: every outgoing packet passes through it, and the `serialNumber` argument identifies the destination device for per-device pacing. The [`sendMany` batching example](#batching-sends-with-sendmany) uses the same seam for the opposite purpose.

### Use Without Device Discovery

```javascript
import { Device, SetPower } from 'lifxlan';
import { openLan } from 'lifxlan/node';

const { client, close } = await openLan();

// Create the device directly — no discovery round trip needed. The serial
// number (or a 6-byte `target`) is required alongside the address: replies
// carry the device's serial, and that is how send() matches them up.
const device = Device({
  serialNumber: 'd07123456789',
  address: '192.168.1.50',
});

await client.send(SetPower(true), device);
await close();
```

### Multiple Clients

```javascript
const client1 = Client({ router });
const client2 = Client({ router });

// Both clients share the same router and can operate independently
client1.broadcast(GetService());
await client2.send(SetPower(true), device);
```

### Resource Management for Many Clients

```javascript
while (true) {
  const client = Client({ router });

  console.log(await client.send(GetPower(), device));

  // When creating a lot of clients, call dispose to avoid running out of source values
  client.dispose();
}
```

A client also implements `Symbol.dispose`, so a `using` declaration disposes it at the end of scope ([where `using` is available](#using-declarations)):

```javascript
{
  using client = Client({ router });
  console.log(await client.send(GetPower(), device));
} // client.dispose() runs here automatically
```

### Response Mode Control Examples

```javascript
// Confirm a change, then read back the applied state. This is the reliable
// verify pattern: a State reply forced out of a Set with responseMode:
// 'response' may reflect the state from before the change was applied.
// HSB fields are 16-bit (0-65535), not percentages or degrees: this is a
// fully saturated green at full brightness.
await client.send(SetColor({ hue: 21845, saturation: 65535, brightness: 65535, kelvin: 3500 }), device); // ack-only by default
const currentState = await client.send(GetColor(), device);  // Promise<LightState>
console.log('Light is now:', currentState.hue);

// Fast mode: fire-and-forget for animations (no promise)
for (let i = 0; i < 360; i += 10) {
  client.sendUnacknowledged(SetColor({ hue: i * 182, saturation: 65535, brightness: 65535, kelvin: 3500, durationMs: 100 }), device);
  await new Promise(resolve => setTimeout(resolve, 50));
}

// Downgrade a Get to a liveness check (void return)
await client.send(GetColor(), device, { 
  responseMode: 'ack-only' // returns Promise<void>
});
```

## Advanced Examples

### Device Groups

Groups are a property stored on each device: a UUID + label assigned by a
`SetGroup` message (the LIFX app does this, and so can this library via
`SetGroup()`) and reported back through `GetGroup()`. The
library deliberately has no group registry or group-send helper — collecting
devices by their reported group is a few lines of your own code, and batch
operations are just a fan-out over the members:

```javascript
import { GetGroup, SetPower } from 'lifxlan';

const byGroup = new Map(); // group uuid -> { label, devices: Map<serial, Device> }

const devices = Devices({
  async onAdded(device) {
    // The registry only guards against synchronous throws; an async
    // handler owns its own rejections, or one unreachable device becomes
    // an unhandled promise rejection.
    try {
      const state = await client.send(GetGroup(), device);
      let group = byGroup.get(state.group);
      if (!group) {
        group = { label: state.label, devices: new Map() };
        byGroup.set(state.group, group);
      }
      group.devices.set(device.serialNumber, device);
    } catch (err) {
      console.warn('could not read group of', device.serialNumber, err);
    }
  },
});

// Send a command to every device in a group
for (const group of byGroup.values()) {
  await Promise.all(
    Array.from(group.devices.values(), (device) =>
      client.send(SetPower(true), device),
    ),
  );
}
```

One protocol subtlety if you track labels: devices can disagree about a
group's label, because a rename only reaches devices that were powered on at
the time. `StateGroup` carries an `updatedAt` timestamp for exactly this —
the label reported with the newest `updatedAt` is the current one, so keep
the newest timestamp per UUID and ignore label reports older than it.

### Party Mode (Animated Colors)

```javascript
const PARTY_COLORS = [
  [48241, 65535, 65535, 3500], // Violet
  [43690, 49151, 65535, 3500], // Soft blue
  [54612, 65535, 65535, 3500], // Magenta
  [43690, 65535, 65535, 3500], // Blue
  [38956, 55704, 65535, 3500], // Azure
];

while (true) {
  for (const device of devices) {
    const [hue, saturation, brightness, kelvin] = 
      PARTY_COLORS[Math.floor(Math.random() * PARTY_COLORS.length)];
    
    client.sendUnacknowledged(
      SetColor({ hue, saturation, brightness, kelvin, durationMs: 1000 }),
      device
    );
    
    await new Promise(resolve => setTimeout(resolve, 100));
  }
}
```

### Product Capabilities

Not every device supports every command — multizone, extended multizone, HEV, infrared, relays, and buttons are all product-specific. The optional `lifxlan/products` subpath resolves the vendor/product ids from a `GetVersion` (plus, optionally, the firmware version from `GetHostFirmware`) against the official [products.json](https://github.com/LIFX/products) registry:

```javascript
import { GetVersion, GetHostFirmware } from 'lifxlan';
import { Products, PRODUCTS_URL } from 'lifxlan/products';

// Bring your own data: fetch it at runtime or vendor the file.
const products = Products(await (await fetch(PRODUCTS_URL)).json());

const version = await client.send(GetVersion(), device);
const firmware = await client.send(GetHostFirmware(), device);

const features = products.features(version.vendor, version.product, firmware);
if (features?.extended_multizone) {
  // safe to use SetExtendedColorZones
}
```

Feature names are passed through as LIFX publishes them, hence the snake_case.

### Multizone Strips

`GetColorZones` takes an inclusive zone range; the LIFX-documented way to read every zone is `0..255`. A device answers with as many packets as it needs (a 16-zone strip sends two), and `send()` assembles them: it resolves once every requested zone the device has is in, with one color per zone in zone order.

```javascript
import { GetColorZones, GetExtendedColorZones, SetColorZones } from 'lifxlan';

const zones = await client.send(GetColorZones({ startIndex: 0, endIndex: 255 }), device);
console.log(zones.zonesCount, 'zones');      // the device's total
console.log(zones.colors[3].hue);            // zones.colors[i] is zone zones.zoneIndex + i

// Devices with extended multizone support report every zone in one call.
const all = await client.send(GetExtendedColorZones(), device);

await client.send(SetColorZones({ startIndex: 0, endIndex: 7, hue: 0, saturation: 65535, brightness: 65535, kelvin: 3500 }), device);
```

Both getters, and `Get64` below, accept `onResponse` to observe each packet that adds something new as it arrives; return `false` from it to stop early and resolve with what has been received (zones up to the first one still missing; the tiles that answered).

Every decoded array holds only real entries — `zones.colors`, a chain's `devices`, an effect's `palette`, a switch's `buttons` — never the fixed-size padding of the wire message, so `.length` is the count.

### Tiles and Candles

`Get64` reads the pixels of a chain of tiles, resolving with one frame per tile ordered by `tileIndex`. It needs to know how many pixels make up a row, which differs between products: 8 on the LIFX Tile, 5 on the Candle. The wrong `width` scrambles the picture, so take it from `GetDeviceChain`:

```javascript
import { GetDeviceChain, Get64, Set64 } from 'lifxlan';

const chain = await client.send(GetDeviceChain(), device);
const { width } = chain.devices[0];

const tiles = await client.send(Get64({ tileIndex: 0, tileCount: chain.devices.length, width }), device);
console.log(tiles[0].colors[2 * width + 1].hue); // row 2, column 1 of the first tile

// A frame can be sent back just as it was read
await client.send(Set64({ ...tiles[0], durationMs: 500 }), device);
```

A frame always holds 64 colors; a smaller grid uses the first `width * height` of them (`height` is in the chain too). Effects can be sent back as they were read too: `SetTileEffect(await client.send(GetTileEffect(), device))`, and likewise for `SetMultiZoneEffect`.

### LIFX Switch (Relays and Buttons)

```javascript
import { GetRPower, SetRPower, GetButton, SetButton, ButtonGesture, ButtonTargetType } from 'lifxlan';

// Toggle relay 0
const { level } = await client.send(GetRPower(0), device);
await client.send(SetRPower(0, level === 0), device);

// Read the button configuration
const state = await client.send(GetButton(), device);
console.log(state.count, state.buttons[0].actions[0].gesture);
```

### Custom Commands

A command is a plain object: the request `type`, an optional request `payload`, and a `decode` function that turns the reply's payload into the result `send()` resolves with.

```javascript
/**
 * @param {Uint8Array} payload the reply's payload
 * @param {number} type the reply's message type
 */
function decodeCustom(payload, type) {
  return { val1: payload[0], val2: payload[1] };
}

function CustomCommand() {
  return {
    type: 1234,
    responseType: 1235, // the State packet type this command is answered with
    decode: decodeCustom,
  };
}

const res = await client.send(CustomCommand(), device);
console.log(res.val1, res.val2);
```

A command with nothing to decode (no `decode` and no `collect`) can only be acknowledged, so it must say so: `{ type: 1234, defaultResponseMode: 'ack-only' }` — or each call must, with `{ responseMode: 'ack-only' }`. In TypeScript that is an `AckOnlyCommand` rather than a `Command`, and asking it for response data is a compile error; a function that should accept both takes `Command<T, Mode> | AckOnlyCommand`.

`decode` must be stateless — the same command object may be sent multiple times, concurrently, to multiple devices. `responseType` is optional but recommended: with it set, `send()` ignores a reply of any other type (a late packet from an earlier exchange whose sequence number has been reused) instead of handing it to `decode`. Every built-in command that decodes a reply declares it, except `GetColorZones`, whose two possible reply types its own collector tells apart; commands with no reply packet (`SetReboot`, `Set64`, `SetUserPosition`) have nothing to declare. A `StateUnhandled` reply is filtered the same way: one naming a request type other than the command's own is ignored rather than rejecting the exchange.

### Custom Multi-Response Commands

For commands whose result spans *multiple* response packets, provide `collect` instead of `decode`. It is called once per `send()` and returns a collector: `add(payload, type)` takes each packet and returns `true` once the result is complete, and `result()` hands it over. Every exchange gets its own collector, so the command object stays safe to reuse. This is how the built-in `GetColorZones`, `GetExtendedColorZones`, and `Get64` work.

```javascript
function CustomMultiResponseCommand(expectedResponses) {
  return {
    type: 1234,
    collect() {
      // Fresh state for each send()
      const values = [];
      return {
        add(payload, type) {
          values.push(payload[0]);
          // Keep the exchange open until every packet has arrived
          return values.length === expectedResponses;
        },
        result: () => values,
      };
    },
  };
}

const values = await client.send(CustomMultiResponseCommand(2), device);
console.log(values.length); // 2
```

### Low-Level Protocol Access

The `lifxlan/encoding` subpath exposes the wire format directly: `encode` builds a full protocol message, `decodeHeader`/`getPayload` take one apart, and every device-to-client message has a `decode*` function (`decodeStateService`, `decodeLightState`, …) that takes its payload. Request payloads come from the command factories — `SetColor({ ... }).payload` is the encoded bytes — so there is one place that builds (and validates) them. Use it to drive a socket without Router/Client:

```javascript
import { Type, NO_TARGET } from 'lifxlan';
import { encode, decodeHeader, getPayload, decodeStateService } from 'lifxlan/encoding';

// Hand-roll a broadcast GetService and parse the reply yourself
// encode(tagged, source, target, resRequired, ackRequired, sequence, type, payload?)
const message = encode(true, 2, NO_TARGET, true, false, 0, Type.GetService);
socket.send(message, 56700, '255.255.255.255');

socket.on('message', (bytes) => {
  const header = decodeHeader(bytes);
  if (header.type === Type.StateService) {
    const payload = getPayload(bytes);
    console.log(decodeStateService(payload));
  }
});
```

The high-level API never requires importing it — `client.send()` already encodes and decodes for you.

### Separate Sockets for Broadcast/Unicast

```javascript
const broadcastSocket = dgram.createSocket('udp4');
const unicastSocket = dgram.createSocket('udp4');

const router = Router({
  onSend(message, port, address, serialNumber) {
    if (!serialNumber) {
      broadcastSocket.send(message, port, address);
    } else {
      unicastSocket.send(message, port, address);
    }
  },
});

// ... handle messages from both sockets ...
```

### Message Callbacks

```javascript
// Router-level message callback (every decoded inbound message)
const router = Router({
  onSend(message, port, address) {
    socket.send(message, port, address);
  },
  onMessage({ header, payload, serialNumber }) {
    console.log('Received:', header.type, 'from', serialNumber);
  },
});
```

The tap receives one message object — the same one `router.receive()` returns — holding the decoded `header`, the raw `payload`, and the sender's `serialNumber`. To watch a single client's traffic, compare sources inside the tap: `header.source === client.source`.

To turn tapped messages into typed data, switch on `header.type` and call the matching `decode*` function from `lifxlan/encoding` — every device-to-client message has one (`decodeStateService`, `decodeLightState`, `decodeStateGroup`, …), named after its `Type` constant:

```javascript
import { Type } from 'lifxlan';
import { decodeLightState, decodeStateGroup } from 'lifxlan/encoding';

const router = Router({
  onSend(message, port, address) {
    socket.send(message, port, address);
  },
  onMessage({ header, payload, serialNumber }) {
    switch (header.type) {
      case Type.LightState: {
        const state = decodeLightState(payload);
        console.log(serialNumber, 'reports power', state.power);
        break;
      }
      case Type.StateGroup: {
        const group = decodeStateGroup(payload);
        console.log(serialNumber, 'is in group', group.label);
        break;
      }
    }
  },
});
```

This is the building block for an event-driven state cache: every `State*` response that reaches your socket flows through one tap, whichever client's request produced it, and payloads outside your `switch` are never decoded at all. The same pattern works on `router.receive()`'s return value if you'd rather tap in your socket handler. Multi-packet replies (`StateZone`, `StateMultiZone`, `StateExtendedColorZones`, `State64`) decode one packet at a time here — assembling the full result across packets is what `client.send()` does for you.

One deliberate redundancy to be aware of: a response that settles a `client.send()` promise is decoded twice on this path — once by the command's decoder for the awaiting caller, once by the tap. Sharing a single decode would couple every client to the tap's lifecycle, and at LAN message rates (bounded by the [rate limit](#rate-limits)) a second decode of a ≤100-byte payload is noise.

## Troubleshooting

### Discovery finds no devices

- **Broadcast isn't enabled on the socket.** With Node's `dgram`, call `socket.setBroadcast(true)` *after* the socket is listening (calling it earlier throws). Without it, the `GetService` broadcast to `255.255.255.255:56700` never leaves the machine. ([`openLan()`](#the-openlan-helper) handles this for you.)
- **Discovery packets got lost.** UDP broadcasts are best-effort; a single `client.broadcast(GetService())` can simply vanish. Broadcast repeatedly (`discover()` starts at every 1 second, backing off to every minute) until you've found what you're looking for.
- **The broadcast left through the wrong interface.** On a machine with more than one network interface (Wi-Fi and Ethernet, a VPN, Docker bridges), `255.255.255.255` goes out whichever one the OS picks. Broadcast to the lights' subnet instead: `discover(router, devices, { broadcastAddress: '192.168.1.255' })`.
- **The devices are on a different subnet or VLAN.** The limited broadcast address `255.255.255.255` does not cross routers. Run on the same subnet as the lights, or skip discovery entirely and register devices by IP with `Device({ serialNumber, address })` (see [Use Without Device Discovery](#use-without-device-discovery)).
- **A firewall is dropping the replies.** Devices reply unicast from port 56700 to your socket's ephemeral port; host firewalls that block unsolicited-looking inbound UDP will eat them.
- **Replies arrive but nothing registers.** With manual socket wiring, registration is your code: the `'message'` handler must call `router.receive()` and pass the result to `devices.register(...)` as in the examples (`openLan()` attaches this handler for you). Verify packets are arriving with `Router({ onMessage })` (the `onMessage` option of `openLan()`) or a packet capture.
- **Deno needs permissions.** `Deno.listenDatagram` — and therefore `openLan()` from `lifxlan/deno` — requires `--allow-net --unstable-net`.

### `client.send()` rejects with `TimeoutError`

- **A packet was lost.** UDP is lossy even on a healthy network — wrap sends in a retry loop with backoff (see [Error Handling with Retries](#error-handling-with-retries)).
- **The device's IP changed** (DHCP lease, power cycle). Keep periodic discovery running; `devices.register()` updates the address of a known device in place, and `onChanged` fires when it does.
- **The network is slow.** Raise the timeout per call (`{ timeoutMs: 10000 }`) or per client (`Client({ router, defaultTimeoutMs })`).
- **You're sending faster than the device can absorb.** Past the recommended 20 messages per second, LIFX promises only "unexpected behavior" — in practice requests get delayed or silently discarded (see [Rate Limits](#rate-limits)), and a discarded request looks identical to a lost packet.

### `send()` rejects with `UnhandledCommandError`

The device received the command but doesn't support it. Per LIFX, only the Switch reports this; with any other device, no error doesn't mean the command worked, because an acknowledgement only says that the message arrived. Multizone, tile, HEV, infrared, relay, and button commands are all product-specific, so check capabilities first with [`lifxlan/products`](#product-capabilities).

### `send()` rejects with `DecodeError`

A reply arrived but was shorter than its message type requires — a truncated or corrupted datagram, or something on the LAN that is not a LIFX device answering on the same source and sequence. It is always about what the network delivered, never about your input (that is `ValidationError`), so it is safe to retry like a lost packet.

### `ValidationError` when building a command

Every numeric field is checked against its width on the wire before it is encoded, because the alternative is silently sending something else: `brightness: -1` would wrap to full brightness and `startIndex: 256` to zone 0. HSBK components are unsigned 16-bit values (0–65535, not degrees or percentages), zone and tile indices are integers from 0 to 255, a zone range can't run backwards, and durations are non-negative. Magnitudes may be fractional and are truncated; indices and counts must be integers.

### Decoded byte arrays turn into garbage later

The byte-array fields of decoded results (an echo payload, an effect's `parameters`, a button action's `target`), like `header.target` and the raw `payload`, are views into the datagram's receive buffer rather than copies (see [Buffer Ownership](#buffer-ownership)). The built-in sockets in Node.js, Bun, and Deno allocate a fresh buffer for every datagram, so they are unaffected. But if your socket layer reads each datagram into one reusable buffer, the next datagram overwrites the memory those views still point to. Either pass a copy to `router.receive()` (e.g. `router.receive(new Uint8Array(message))`; on a Node `Buffer`, `slice()` returns a view, not a copy) or copy the byte arrays you want to keep.

### `SourceExhaustionError` / `SequenceExhaustionError`

Creating clients in a loop without `client.dispose()` eventually exhausts the router's source ids. Sequence exhaustion means one client has 255 sends genuinely in flight to a single device — await or abort some of them.

## Versioning and Stability

The current release line is a 1.0 release candidate; breaking changes can still land between candidates and are listed in the [changelog](CHANGELOG.md). From version 1.0 onward the package follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html), with the semver surface being exactly:

- every export of the package root (`lifxlan`),
- every export of `lifxlan/encoding`,
- every export of `lifxlan/products`,
- every export of `lifxlan/discovery`,
- every export of `lifxlan/node`,
- every export of `lifxlan/deno`,
- documented runtime behavior: buffer ownership, timeout/abort semantics, and `send()`'s never-throws-synchronously guarantee.

Anything not reachable from those entry points — internal helpers, file layout under `dist/`, undocumented behavior — may change in any release. Specifically:

- **Breaking changes** to the surface above only happen in a major version, are documented in the [release notes](https://github.com/jmmoser/lifxlan/releases), and where practical the old API is marked `@deprecated` for at least one minor version first.
- **Supported runtimes** (Node.js ≥ 22.12, Bun, Deno 2 — all exercised in CI) are part of the contract; dropping one is a breaking change.
- **TypeScript**: the type declarations need TypeScript 5.7 or later (5.6 works with `skipLibCheck`), and `Disposable` in scope: a `lib` that includes `esnext.disposable`, or `@types/node`, which most Node projects have.
- **Module format**: the package is published as ESM only. CommonJS consumers on supported Node versions can still load it with `require('lifxlan')` via Node's [`require(esm)`](https://nodejs.org/api/modules.html#loading-ecmascript-modules-using-require) interop, which CI exercises.
- **Prereleases** are published under the `rc` npm dist-tag, so plain `npm install lifxlan` always resolves to the latest stable release.

## Contributing

This library follows a modular architecture with clear separation between protocol, transport, and application layers. See the source code for implementation details.

## License

MIT © Justin Moser
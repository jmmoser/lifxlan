# Changelog

Notable changes to the public API. The package is at a 1.0 release candidate,
so breaking changes still land between candidates; each one is listed here so
upgrading is a matter of reading this file.

## Unreleased

### Breaking

The first group reshapes the public surface ahead of 1.0; nothing here
changes what goes over the wire.

- **Factories and their types share a name.** `ClientInstance`,
  `RouterInstance`, `DevicesInstance` and `ProductsInstance` are now `Client`,
  `Router`, `Devices` and `Products` — the same identifier as the factory, as
  `Device` already was — and `LanInstance`/`DiscoveryInstance` are `Lan` and
  `Discovery`. `function f(client: Client)` now type-checks.
- **`devices.get()` is the synchronous lookup; the async wait is
  `devices.waitFor()`.** `devices.waitFor(serialNumber, options?)` is the old
  `get()` unchanged (`GetDeviceOptions` is `WaitForDeviceOptions`).
  `devices.get(serialNumber)` now returns `Device | undefined` at once, and
  `devices.registered` is gone: use `devices.get()`, `devices.has()`,
  `devices.size`, or iterate the registry. Unlike `registered.get()`, these
  match the serial number case-insensitively.
- **Decoded arrays hold only real entries.** The wire messages pad their
  arrays to a fixed size; decoders now stop at the count the device reports.
  `StateExtendedColorZones.colors` (was always 82), `StateMultiZone.colors`
  (8), `StateDeviceChain.devices` (16), `StateTileEffect.palette` (16),
  `StateButton.buttons` (8) and each button's `actions` (5) have the length
  that used to be a separate field, so `colorsCount`, `tileDevicesCount`,
  `paletteCount`, `buttonsCount` and `actionsCount` are removed — use
  `.length`.
- **Multi-packet commands resolve with the assembled result, not the
  packets.** `GetColorZones` and `GetExtendedColorZones` resolve with
  `ColorZones` — `{ zonesCount, zoneIndex, colors }`, one color per zone in
  zone order — instead of an array of `StateZone`/`StateMultiZone`/
  `StateExtendedColorZones` packets in arrival order. `Get64` still resolves
  with `State64[]`, now ordered by `tileIndex`. `onResponse` still sees each
  packet; returning `false` resolves with the zones received up to the first
  one missing (or the tiles that answered).
- **Reserved fields are gone from decoded types.** `Header`, `LightState`,
  `StateHostFirmware`, `StateWifiInfo`, `StateWifiFirmware`,
  `StateMultiZoneEffect`, `StateTileEffect` and `DeviceChainDevice` lose
  their `reserved*()` accessors; `Header.reserved3`, `State64.reserved6` and
  `StateTileEffect.reserved0` are removed. The raw `payload` still carries
  those bytes. Decoded results are plain objects that no longer reference
  the datagram (only `header.target`, an echo payload, an effect's
  `parameters` and a button action's `target` remain views).
- **Custom commands: `decode(payload, type)` and `collect()`.** A `Decoder`
  is now `(payload, type) => result` — no `offsetRef`, no `continuation`
  out-parameter. Multi-packet commands replace `createDecoder` with
  `collect()`, returning a `Collector`: `add(payload, type)` returns `true`
  when the result is complete, `result()` returns it.
- **`lifxlan/encoding` is curated.** It exports `encode`, `decodeHeader`,
  `getPayload`, the `decodeState*` family (with `decodeLightState`,
  `decodeEchoResponse`, `decodeSensorStateAmbientLight`) and the decoded
  types. Every decoder takes just the payload: `decodeLightState(payload)`,
  not `decodeLightState(payload, { current: 0 })`. Removed: the `encodeSet*`/
  `encodeGet*` payload builders (a command's `payload` is those bytes:
  `SetColor({ ... }).payload`), `encodeString`, `encodeStringTo`,
  `encodeUuidTo`, `encodeTimestampTo`, the ten `getHeader*` accessors (use
  `decodeHeader`), `decodeSetColor`/`SetColorPayload`, and `OffsetRef`.
- **Units are in the name.** `duration` is `durationMs` on `SetColor`,
  `SetColorZones`, `SetExtendedColorZones` and `Set64`, and `durationNs` (a
  bigint of nanoseconds, as before) on `SetMultiZoneEffect` and
  `SetTileEffect`; `period` is `periodMs` on `SetWaveform` and
  `SetWaveformOptional`; `speed` is `speedMs` on both effects. The decoded
  `StateMultiZoneEffect` and `StateTileEffect` use the same names
  (`speedMs`, `durationNs`), and their `type` is `effectType`, matching the
  option that sets it.
- **Message handlers take one object.** `RouterOptions.onMessage`, the
  `onMessage` option of `openLan()`, and handlers passed to
  `router.register()` are called with the `ReceivedMessage`
  `{ header, payload, serialNumber }` that `router.receive()` returns,
  instead of three positional arguments: `onMessage({ header, payload })`.
- **Errors.** `AbortError` is removed: an aborted signal has always rejected
  with the signal's own reason (a `DOMException` named `AbortError` unless
  you passed another), so the class was never the rejection.
  A malformed inbound packet — a truncated datagram, a payload shorter than
  its message — is a `DecodeError`, no longer a `ValidationError`, which now
  only ever means invalid caller input. `UnhandledCommandError.deviceSerial`
  is `serialNumber`, as on the other errors.
- **`StateHevCycleConfiguration.indication` is a boolean**, like the argument
  that sets it and like `StateHevCycle.lastPower`; it decoded as 0/1.
- `PRODUCTS_URL` is exported from `lifxlan/products`, next to the `Products`
  it feeds, not from the package root. `Direction` is no longer exported: no
  API took it.
- The `RESERVED*` values are gone from `ServiceType`, `MultiZoneEffectType`
  and `TileEffectType`. They stood for numbers LIFX has not assigned yet, so
  giving one its real name later would have been a breaking change.
- **Every numeric field is validated against its wire width.** Before, only
  uint32 fields were checked; the rest wrapped silently, so
  `SetColor({ hue: 70000, brightness: -1, kelvin: NaN })` sent hue 4464 at
  full brightness with kelvin 0, and `SetColorZones({ startIndex: 300 })`
  addressed zone 44. Now a `ValidationError`: HSBK components, power and
  relay levels, infrared brightness, and button gestures/target types
  outside 0–65535; zone, tile, relay and button indices, tile `x`/`y`/
  `width`, and enum values (`waveform`, `apply`, `effectType`, `skyType`)
  that are not integers in 0–255; `skewRatio` outside -32768–32767; cloud
  saturation outside 0–255; a non-finite `cycles` or tile position; a
  `SetExtendedColorZones` `zoneIndex` that is not an integer in 0–65535.
  So is a `GetColorZones` or `SetColorZones` range that runs backwards
  (`endIndex` below `startIndex`).
  Lengths that were silently cut are rejected too: effect `parameters` over
  32 bytes, a button action `target` over 16 bytes, more than 8 buttons or 5
  actions. Fractional magnitudes are still accepted and truncated.
- The published package is plain `tsc` output: unminified JavaScript without
  source maps. Stack traces and `node_modules` now show readable code
  directly, and the package is about half the size.

The rest are behaviour changes.

- `GetColorZones(startIndex, endIndex, onResponse?)` is now
  `GetColorZones({ startIndex, endIndex, onResponse? })`, and
  `GetExtendedColorZones(onResponse?)` is now
  `GetExtendedColorZones({ onResponse? })`. The option types are exported as
  `GetColorZonesOptions` and `GetExtendedColorZonesOptions`.
- `Device()` requires a `serialNumber` or a `target` alongside `address`. An
  address-only device could send but never match a reply, so every `send()` to
  it timed out; it is now a `ValidationError` at construction (and a type
  error).
- `StateLocation.location` is a 32-hex-digit string, matching
  `StateGroup.group`, instead of a 16-byte `Uint8Array`. `SetLocation()` still
  accepts either form.
- `client.sendUnacknowledged()` shares the device's sequence space with
  `send()` and skips sequence numbers held by in-flight exchanges. It throws
  `SequenceExhaustionError` when all 255 are in flight, where it previously
  could not fail.
- `devices.remove()` rejects any pending `devices.waitFor()` for that serial with
  the new `DeviceRemovedError`. Before, such a lookup was left to its timeout
  or signal, and one with neither hung forever.
- `router.receive()` no longer throws when a registered handler or the
  `onMessage` tap throws; the error goes to `onError` instead, and is
  discarded when no `onError` is given. Before, such a throw was an uncaught
  exception from the `lifxlan/node` socket and ended the `lifxlan/deno` read
  loop, so nothing more was received. Code that wrapped `receive()` in
  try/catch to observe these errors must pass `onError` now; `openLan()` on
  both runtimes accepts and forwards a new `onError` option, which also gets
  errors thrown by the registry's callbacks (see Added). Those have no
  datagram to go with them, so its second argument, `message`, is optional.
- `Device({ serialNumber, target })` throws `ValidationError` when both are
  given and the serial is not valid hex or names a different device than the
  target. Such a device sent to one device while correlating replies under
  another serial, so every `send()` timed out.
- `router.register(handler, source)` rejects a non-integer `source` with a
  `ValidationError`.
- Input that used to be accepted, and silently misbehaved, now throws (or,
  from `send()`/`devices.waitFor()`, rejects) with `ValidationError`; see Fixed
  below for each case. In short: a `NaN`, negative, or non-number timeout;
  a non-positive or non-number discovery `intervalMs`, or a `NaN` or
  non-number `maxIntervalMs`; a `signal` that is not an `AbortSignal`;
  out-of-range uint32/uint64 time fields and dates (including `NaN` or
  omitted durations and periods, and non-bigint effect durations, from
  untyped callers); `GetColorZones`/`Get64`
  indices past the uint8 wire range, a fractional `Get64` `tileCount`, and a
  `Get64` range past tile 255; a location/group byte id that is not 16 bytes and an echo
  payload over 64 bytes; a `devices.waitFor()` serial that is not 12 hex digits
  (or is all zeros); `send()` to an all-zero target; a `NaN` or fractional
  `Device()` port. `devices.register()` also now ignores request-type
  messages, invalid source ports, and message types missing from `Type`.
- `'ack-only'` exchanges no longer decode the State packet a Get still gets
  back, so a multi-packet command's `onResponse` (e.g. `GetColorZones`) is
  not called in ack-only mode. See Fixed.
- `onResponse` of `GetColorZones` and `GetExtendedColorZones` is called only
  for packets that report a requested zone for the first time, as `Get64`'s
  already was for tiles. It used to see UDP duplicates and, for
  `GetColorZones`, packets outside the requested range.
- `lan.close()` disposes the registry as well as the client: a pending
  `devices.waitFor()` rejects with the new `DisposedDevicesError` instead of
  waiting for its timeout, and a running `discover()` ends at once instead of
  at its next broadcast. `devices.get()` and iteration keep working.
- On `lifxlan/deno`, sending through the router throws synchronously (and
  `send()` rejects at once) once `close()` begins or the read loop ends —
  including after a receive error, which ends Deno's reception for good.
  Before, those sends went out asynchronously and failures only reached
  `onSocketError`. This matches `node:dgram` on a closed socket.
- `SendOptions<'response'>` and other definite modes now require the
  corresponding `responseMode` field. Use `SendOptions<'response' | undefined>`
  if the override is optional. In that case, `send()` includes the command's
  default result in its return type. `SendOptions` is now a type alias.
- `Command` now requires a `decode` or a `collect`: whether `send()` can
  wait on response data is decided by the command having something to
  decode it with, the rule `send()` already applied at runtime, rather than
  by its output type being `void`. A command with neither is the new
  `AckOnlyCommand`, which SetReboot, Set64 and SetUserPosition return; it
  must declare `defaultResponseMode: 'ack-only'`, and `send()` accepts only
  `'ack-only'` for it. What changes for callers:
  - Sending a command that has no decoder in a mode that needs one, such as
    `client.send({ type: 1234 }, device)`, is a compile error. It was a
    `ValidationError` at runtime only. Any command can still be sent with an
    explicit `{ responseMode: 'ack-only' }`, which always resolves `void`.
  - `Command` is a type alias (it cannot be extended by an interface) and no
    longer covers the three commands above. Code that takes every command
    spells it `Command<T, Mode> | AckOnlyCommand`; code that only reads a
    command's fields can take the new `CommandFields`, the former `Command`
    interface with `decode` and `collect` both optional.
  - `broadcast()` and `sendUnacknowledged()` take `CommandFields` and lost
    their unused type parameter.

### Added

- `Command.responseType`: the State packet type a command's reply arrives in.
  `send()` ignores a reply of any other type instead of handing it to `decode`,
  so a late packet on a reused sequence number cannot resolve an exchange with
  the wrong data. Every built-in command that decodes a reply declares it
  (except `GetColorZones`, whose collector tells its two reply types apart). A
  `StateUnhandled` naming a request type other than the command's own is
  ignored the same way.
- `devices.dispose()` (and `Symbol.dispose`) shuts a registry down: pending
  and later `waitFor()` calls reject with `DisposedDevicesError`, and
  `discover()` ends. Call it when you close a socket you wired yourself;
  `lan.close()` does it for you. `devices.subscribe()` takes a matching
  `onDisposed` handler.
- `Devices({ onError })` receives errors thrown by `onAdded`, `onChanged`,
  `onRemoved` and `subscribe()` handlers. They were discarded with no way to
  see them, even with an `onError` passed to `openLan()`.
- `SetTileEffect()` and `SetMultiZoneEffect()` accept what `GetTileEffect()`
  and `GetMultiZoneEffect()` resolved with, so an effect can be saved and
  restored: `effectType` and `skyType` are plain numbers, as they are in the
  decoded types. It worked before, but did not type-check.
- `Products()` takes `unknown`, the type of parsed JSON, so
  `Products(await response.json())` compiles without a cast. Data that is not
  the products list (the unparsed text, an error body) throws a
  `ValidationError` that says so, instead of a `TypeError`.
- `client.broadcast(command, { address, port })` and
  `discover(router, devices, { broadcastAddress })` send the broadcast to a
  chosen address instead of always `255.255.255.255`. On a host with several
  network interfaces the limited broadcast leaves through whichever one the
  OS picks; a subnet-directed address (`192.168.1.255`) reaches the right
  network. There was no supported way to send a tagged broadcast anywhere
  else.
- `devices.get(serialNumber)`, `devices.has(serialNumber)` and `devices.size`:
  synchronous, case-insensitive registry lookups.
- `DecodeError`, for malformed inbound packets (see Breaking).
- `SetRPower()` accepts a boolean like `SetPower()` and `SetLightPower()`.
- Every decoded-message type is a documented interface of plain data, so
  tests and mocks can satisfy them with object literals and results can be
  logged, spread, and structured-cloned.

### Fixed

- A function generic over a command's output can forward options to
  `send()` or force a response mode:
  `<T>(command: Command<T>, options?: SendOptions) => client.send(command, device, options)`
  failed to compile because the accepted modes were a conditional on `T`,
  which stays unresolved inside such a function. Such a function still
  cannot be handed a command with no decoder.
- Packets sent right before `lan.close()` are no longer lost on Node.js and
  Bun. `node:dgram` only queues a packet when `send()` returns, and closing
  the socket discarded the queue without an error, so switching a light off
  with `sendUnacknowledged()` and then closing did nothing. `close()` now
  waits for them, as it already did on Deno. There it now does so after a
  receive error too.
- An error thrown by `onSocketError` goes to `onError`, like those thrown by
  the other callbacks. Nothing caught it before, so it crashed the process.
- Registry events reach every subscriber in the order they happened. One
  raised from within a handler, say by calling `devices.remove()` in
  `onAdded`, was delivered at once, so subscribers further down the line heard
  `onRemoved` before `onAdded` and kept a device that was gone. It is now
  delivered once all of them have had the current event.
- `devices.waitFor()` called from within `onAdded`, after `remove()` of the
  device being added, waits for its next registration. It resolved with the
  device just removed.
- `err.name` survives minification. It was read from the class, which a
  bundler renames, so a check like `err.name === 'TimeoutError'` failed in a
  minified application.
- `JSON.stringify()` works on every library error. A bigint in its `context`,
  such as an invalid `durationNs`, made it throw a `TypeError`; such values
  now appear as text. Building a `ValidationError` for a symbol or a
  null-prototype object no longer throws a `TypeError` either.
- Errors capture their stack once instead of twice, which takes roughly 40%
  off the cost of a `client.send()` on Node.js 22.
- `getRssiStatus()` includes its thresholds, as LIFX's pseudo-code does: -80,
  -70 and -60 dBm were each reported one level too good.
- `SetExtendedColorZones` accepts an empty `colors` with
  `apply: APPLY_ONLY`, which applies what earlier messages buffered and
  ignores its own colors.
- In `'both'` mode, `send()` keeps the first complete response while waiting
  for the acknowledgement. Later packets, a `StateUnhandled` included, cannot
  change that result or call `onResponse` again after it returned `false`.
- Disposing a client during command preparation prevents transmission.
  `send()` rejects with `DisposedClientError` even with timeouts disabled.
- `devices.register()` matches mixed-case serial numbers from custom decoders
  to existing devices and pending `waitFor()` calls.
- A listener added during event dispatch waits for the next event even if
  another listener was removed during the same dispatch.
- An `'ack-only'` exchange no longer decodes the State packet a device sends
  anyway (Get messages are always answered), so a failing decoder or a
  throwing `onResponse` callback can no longer reject a call that only asked
  for the acknowledgement.
- `devices.register()` copies a new device's `target` out of the received
  datagram instead of keeping a view into it, so a socket layer that reuses
  its receive buffer can no longer silently re-address a registered device.
- `GetColorZones` throws `ValidationError` for a `startIndex` or `endIndex`
  outside the uint8 wire range. Before, `endIndex: 256` encoded as 0 while the
  decoder waited on zones the device was never asked for, so the call timed
  out.
- `SetLocation()`/`SetGroup()` throw `ValidationError` for a byte id that is
  not 16 bytes (a shorter one was zero-padded; a longer one left its extra
  bytes in the label field past the terminator, or threw a bare `RangeError`
  past 56 bytes), for an invalid `updatedAt` (previously a bare
  `RangeError`), and for one outside the wire
  field's 1970–2554 range, which silently wrapped to an unrelated timestamp.
  `SetMultiZoneEffect()`/`SetTileEffect()` likewise reject a `duration`
  outside the uint64 range instead of wrapping it (`-1n` encoded as an effect
  that never ends). `EchoRequest()` throws `ValidationError` for more than 64
  bytes instead of a `RangeError`.
- The uint32 time fields — every `duration`, the waveform `period`, effect
  `speed`, and the HEV `durationSeconds` — throw `ValidationError` for a
  negative, out-of-range, or `NaN` value instead of wrapping it (`-1` encoded
  as 0xFFFFFFFF: a ~49.7 day transition, or a ~136 year HEV cycle; `NaN`
  silently encoded 0, an instant transition).
- Timeouts and discovery intervals above 2^31 - 1 ms (about 24.8 days),
  `Infinity` included, are clamped to that. Node and Bun run a larger
  `setTimeout` delay after ~1ms instead, so `timeoutMs: Infinity` on `send()`
  or `devices.waitFor()` rejected with `TimeoutError` at once, a large discovery
  `timeoutMs` ended discovery at once, and a large `intervalMs` (or a
  `maxIntervalMs` the backoff eventually reached) rebroadcast `GetService` to
  the whole LAN about once a millisecond until disposed. `discover()` now
  throws `ValidationError` for an `intervalMs` that is not a positive number
  — `NaN` or an untyped non-number such as `'1s'` (which became NaN in the
  delay math), but also `0` or a negative value, which was clamped to 1ms —
  since each flooded the same way (unlike `timeoutMs`, an interval of `0`
  never meant "disabled"); and for a `maxIntervalMs` that is `NaN` or not a
  number. A low `maxIntervalMs` is still clamped up to `intervalMs`.
- `openLan()` (`lifxlan/node`) closes its socket when `bind()` throws
  synchronously (e.g. a non-string `address` from an untyped caller), not
  only when binding fails asynchronously. `discover()` leaves no registry
  subscription behind when the router's `register()` throws; before, that
  subscription queued every later registration with nothing to drain it.
  `discover()` also arms no broadcast timer when its initial broadcast ends
  discovery (e.g. `onSend` aborting the signal); that timer was never
  cleared and held the process open for up to a full interval.
- A `NaN` or negative timeout — `defaultTimeoutMs` on
  `Client()`/`Devices()`/`openLan()`, or `timeoutMs` on `send()`,
  `devices.waitFor()`, or `discover()` — is rejected with `ValidationError` (a
  rejected promise from `send()`/`get()`). Before, it failed the `> 0` arming
  check exactly like the documented `0` and silently disabled the timeout, so
  e.g. `Number()` of an unset environment variable, or a spent
  `deadline - Date.now()` budget, left every lost packet pending forever. An
  untyped non-number (e.g. a bigint, which passes a numeric comparison and
  then throws in the timer math mid-setup) is rejected the same way.
- `Get64` throws `ValidationError` for a `tileIndex` outside 0–255 or a
  `tileCount` outside 1–255 or not an integer. These fields are uint8 on the
  wire, and the decoder compared replies against the unwrapped values: a
  wrapped value (`tileCount: 256` encodes as 0) asked for tiles the decoder
  never accepted, and a fractional count (`1.5` sends 1) left it waiting for
  a fraction of a tile, so the call always timed out. It also rejects a range
  with `tileIndex + tileCount` past 256, which names tiles that cannot exist.
- `devices.waitFor()` rejects with `ValidationError` for a serial that is not 12
  hex digits (e.g. the MAC-style `d0:73:d5:12:34:56`). Registry keys are
  derived from the wire, so such a lookup could never match and waited out
  its timeout, or forever with `timeoutMs: 0`. The all-zero serial (the
  broadcast address, which `register()` never registers) is rejected the
  same way, and `client.send()` rejects a device whose target is all zeros:
  its reply carries the device's real serial, so it could only time out.
  `sendUnacknowledged()` to such a device still works. A non-string serial
  (e.g. an unset environment variable) also rejects with `ValidationError`;
  before, `get()` threw a `TypeError` synchronously.
- `send()`, `devices.waitFor()` and `discover()` reject a `signal` that is not an
  `AbortSignal` (e.g. an `AbortController` passed in place of its `.signal`)
  with `ValidationError`. Before, `get()` threw a `TypeError` synchronously,
  and `discover()` threw only after creating its client and subscribing to
  the registry, leaking both. A `null` signal still means "no signal", as in
  `fetch()`.
- `client.send()` reads each command and device field once, before taking
  its per-device state, and re-checks the signal after running caller code.
  A getter (e.g. `payload`) that re-entered `send()` on the same device could
  strand the outer exchange so its reply was dropped and it timed out, and an
  abort raised from such code (or from `collect()`) was ignored: the
  packet went out and the call waited for its timeout, or forever with
  `timeoutMs: 0`.
- `Device()` rejects a `NaN` or fractional `port`, which slipped past the
  range check. An untyped numeric string (e.g. `process.env.LIFX_PORT`),
  which worked before, is accepted and stored as a number.
- `devices.waitFor()` validates its `timeoutMs` even when the device is already
  registered, so a bad timeout surfaces at once rather than only once a
  device goes missing.
- On `lifxlan/deno`, the router's transport throws synchronously once
  `close()` begins or the read loop ends (e.g. the caller closed
  `lan.socket`), as `node:dgram` does on a closed socket. Deno's async
  `send()` only rejected, so `discover()` never saw a throwing transport and
  kept rebroadcasting (holding the process open), and `send()` waited for its
  timeout. Any client's `broadcast()`/`sendUnacknowledged()` through that
  router now throws at that point, and `send()` rejects at once.
- `SetHevCycle()` defaults `durationSeconds` to 0 (the device's configured
  default), so `SetHevCycle(false)` needs no meaningless duration; an omitted
  one previously encoded 0 by accident. `SetHevCycleConfiguration()` keeps it
  required, since its duration overwrites that stored default.
- `devices.register()` registers only from message types devices send (State
  replies, `Acknowledgement`, `EchoResponse`) and ignores everything else. A
  socket bound to 56700 also receives other controllers' requests, including
  targeted ones broadcast to reach a device by serial; their target names the
  device but their sender is the controller, so registering from them
  re-addressed the device to the other controller and every later `send()`
  timed out. A message type missing from `Type` is ignored too, so a reply
  of an unlisted type no longer registers or moves a device.
  `RegistrationMessage.header` gains an optional `type` for this; a custom
  pipeline that omits it keeps the previous behavior.
- `devices.register()` ignores a datagram from an invalid source port (UDP
  allows port 0, and anyone on the LAN can send one) instead of throwing.
  The throw came out of the socket's receive path: an uncaught exception that
  crashed a `lifxlan/node` process, and the end of all reception for
  `lifxlan/deno`. Such a datagram from a known device also no longer
  re-addresses it to an unusable port.
- A truncated `StateUnhandled` packet, which anyone on the LAN can send, no
  longer throws out of `router.receive()` inside the socket's receive path; it
  rejects the exchange it targets instead.
- `GetColorZones` completes once every zone the device actually has in the
  requested range has been reported, so the LIFX-documented `0..255` request
  for all zones no longer waits for its timeout.
- `devices.register()` ignores messages whose target is all zeros (other
  controllers' `GetService` broadcasts) instead of registering a phantom device
  with serial `000000000000`.
- Serial numbers are case-insensitive. `Device()` stores the serial in
  lowercase, and `devices.waitFor()` and `devices.remove()` accept either case.
  Before, a serial written in uppercase (as printed on labels and in the LIFX
  app) never matched the lowercase serial derived from replies, so every
  `send()` to that device timed out and `devices.waitFor()` never resolved.
- `Get64` counts distinct tiles in the requested range instead of packets, so
  a duplicated `State64`, or a stray one for another tile, no longer finishes
  the exchange before every requested tile has replied. Such packets are left
  out of the result and do not reach `onResponse`.

## 1.0.0-rc.1

First release candidate. ESM-only package with `lifxlan/node`, `lifxlan/deno`,
`lifxlan/discovery`, `lifxlan/products`, and `lifxlan/encoding` subpath
exports.

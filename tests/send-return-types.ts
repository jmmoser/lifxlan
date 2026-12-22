/**
 * Type-level regression tests for `client.send()` return types.
 *
 * These assertions are verified by `npx tsc` (tsconfig `include` covers
 * `tests/**`), NOT by `bun test`. The filename intentionally avoids the
 * `*.test.ts` pattern so the runtime runner skips it — there is nothing here
 * to execute, only types to check. A failing assertion is a *compile* error.
 *
 * They guard the contract that the awaited result of send() follows the
 * *effective* response mode: an 'ack-only' exchange resolves with no payload
 * (`void`), every other mode resolves the decoded payload. Without this, an
 * ack-only-default command was mistyped as resolving its decoder's payload
 * even though it resolves `undefined` at runtime.
 */
import type { Client, SendOptions } from '../src/client.js';
import type { Device } from '../src/devices.js';
import type { LightState } from '../src/wire.js';
import type { AckOnlyCommand, Command, CommandFields, ResponseMode } from '../src/commands/index.js';
import { SetPower, GetColor } from '../src/commands/index.js';

/** True iff X and Y are the exact same type. */
type Equal<X, Y> =
  (<T>() => T extends X ? 1 : 2) extends (<T>() => T extends Y ? 1 : 2) ? true : false;

/** Compiles only when the argument type is exactly `true`. */
type Expect<T extends true> = T;

declare const client: Client;
declare const device: Device;

// --- Command defaults ------------------------------------------------------

// GetColor defaults to 'response' → resolves the decoded LightState.
const getColor = () => client.send(GetColor(), device);
export type _getColorIsLightState = Expect<Equal<Awaited<ReturnType<typeof getColor>>, LightState>>;

// SetPower defaults to 'ack-only' → resolves nothing, matching runtime.
const setPower = () => client.send(SetPower(true), device);
export type _setPowerIsVoid = Expect<Equal<Awaited<ReturnType<typeof setPower>>, void>>;

// --- Explicit overrides win over the command default -----------------------

// Force a response out of a Set command → the decoded payload (number here).
const setPowerResponse = () => client.send(SetPower(true), device, { responseMode: 'response' });
export type _setPowerResponseIsNumber = Expect<Equal<Awaited<ReturnType<typeof setPowerResponse>>, number>>;

const setPowerBoth = () => client.send(SetPower(true), device, { responseMode: 'both' });
export type _setPowerBothIsNumber = Expect<Equal<Awaited<ReturnType<typeof setPowerBoth>>, number>>;

// Downgrade a Get command to ack-only → void.
const getColorAckOnly = () => client.send(GetColor(), device, { responseMode: 'ack-only' });
export type _getColorAckOnlyIsVoid = Expect<Equal<Awaited<ReturnType<typeof getColorAckOnly>>, void>>;

// Passing options without a responseMode leaves the command default in charge.
const setPowerOtherOptions = () => client.send(SetPower(true), device, { timeoutMs: 1000 });
export type _setPowerOtherOptionsIsVoid = Expect<Equal<Awaited<ReturnType<typeof setPowerOtherOptions>>, void>>;

// An explicit `responseMode: undefined` also means "use the command default".
const setPowerUndefinedMode = () => client.send(SetPower(true), device, { responseMode: undefined });
export type _setPowerUndefinedModeIsVoid = Expect<Equal<Awaited<ReturnType<typeof setPowerUndefinedMode>>, void>>;

// A definite override must be present at runtime, including in typed variables.
// @ts-expect-error omitting responseMode would make SetPower resolve void
const missingMode: SendOptions<'response'> = { timeoutMs: 1000 };
void missingMode;
// @ts-expect-error the generic alone cannot guarantee a number without options
const withoutOptions: Promise<number> = client.send<number, 'ack-only', 'response'>(SetPower(true), device);
void withoutOptions;
const responseOptions: SendOptions<'response'> = { responseMode: 'response' };
const typedResponse = () => client.send(SetPower(true), device, responseOptions);
export type _typedResponseIsNumber = Expect<Equal<Awaited<ReturnType<typeof typedResponse>>, number>>;
declare const optionalOptions: SendOptions<'response'> | undefined;
const maybeOptions = () => client.send(SetPower(true), device, optionalOptions);
export type _maybeOptionsIncludesVoid = Expect<Equal<Awaited<ReturnType<typeof maybeOptions>>, number | void>>;
declare const optionalMode: SendOptions<'response' | undefined>;
const maybeResponse = () => client.send(SetPower(true), device, optionalMode);
export type _maybeResponseIncludesVoid = Expect<Equal<Awaited<ReturnType<typeof maybeResponse>>, number | void>>;

// --- Multi-response commands (collect) ---------------------------------------

// A collect-based command infers its result type the same way decode does:
// GetColorZones resolves the assembled zones, Get64 one frame per tile.
import { GetColorZones } from '../src/commands/multizone.js';
import type { ColorZones } from '../src/commands/multizone.js';
import { Get64 } from '../src/commands/tile.js';
import type { State64 } from '../src/wire.js';

const getZones = () => client.send(GetColorZones({ startIndex: 0, endIndex: 1 }), device);
export type _getZonesIsAssembled = Expect<Equal<Awaited<ReturnType<typeof getZones>>, ColorZones>>;

const getTiles = () => client.send(Get64({ tileIndex: 0, tileCount: 2, width: 8 }), device);
export type _getTilesIsFrameArray = Expect<Equal<Awaited<ReturnType<typeof getTiles>>, State64[]>>;

// --- Effects round-trip -------------------------------------------------------

// What a device reports can be passed straight back to restore it.
import { SetTileEffect } from '../src/commands/tile.js';
import { SetMultiZoneEffect } from '../src/commands/multizone.js';
import type { StateMultiZoneEffect, StateTileEffect } from '../src/wire.js';
declare const tileEffect: StateTileEffect;
void SetTileEffect(tileEffect);
declare const multiZoneEffect: StateMultiZoneEffect;
void SetMultiZoneEffect(multiZoneEffect);

// --- Commands with no response packet ---------------------------------------

// The protocol documents SetReboot, Set64, and SetUserPosition as having no
// response packet even with res_required set. They are AckOnlyCommand, so
// requesting 'response' or 'both' is a compile error — the request can never
// be satisfied and would otherwise ride to a guaranteed timeout.
import { SetReboot } from '../src/commands/device.js';
import { Set64, SetUserPosition } from '../src/commands/tile.js';

// Their ack-only default resolves void, like any other ack-only command.
const setReboot = () => client.send(SetReboot(), device);
export type _setRebootIsVoid = Expect<Equal<Awaited<ReturnType<typeof setReboot>>, void>>;

// An explicit ack-only override (and mode-free options) remain fine.
void client.send(SetReboot(), device, { responseMode: 'ack-only' });
void client.send(Set64({ tileIndex: 0, width: 8, colors: [] }), device, { timeoutMs: 1000 });

// @ts-expect-error SetReboot has no response packet to wait for
void client.send(SetReboot(), device, { responseMode: 'response' });
// @ts-expect-error Set64 has no response packet to wait for
void client.send(Set64({ tileIndex: 0, width: 8, colors: [] }), device, { responseMode: 'both' });
// @ts-expect-error SetUserPosition has no response packet to wait for
void client.send(SetUserPosition(0, 0, 0), device, { responseMode: 'response' });

// --- Generic wrappers --------------------------------------------------------

// Whether a command can be asked for response data is a property of its
// shape (it has decode or collect), not a conditional on its output type, so
// code generic over the output can forward options or force a mode. (A
// conditional on T stays unresolved inside such a function and rejects every
// mode but 'ack-only'.)
const forward = <T>(command: Command<T>, options?: SendOptions) => client.send(command, device, options);
export type _forwardIncludesVoid = Expect<Equal<Awaited<ReturnType<typeof forward<number>>>, number | void>>;

const forceBoth = <T, D extends ResponseMode>(command: Command<T, D>) => client.send(command, device, { responseMode: 'both' });
const forcedBoth = () => forceBoth(SetPower(true));
export type _forcedBothIsNumber = Expect<Equal<Awaited<ReturnType<typeof forcedBoth>>, number>>;
// @ts-expect-error SetReboot has no decoder, so it is not a Command
void forceBoth(SetReboot());

const withMode = <T, M extends ResponseMode>(command: Command<T, ResponseMode>, responseMode: M) => client.send(command, device, { responseMode });
const withAckOnly = () => withMode(GetColor(), 'ack-only');
export type _withAckOnlyIsVoid = Expect<Equal<Awaited<ReturnType<typeof withAckOnly>>, void>>;

// A wrapper for every command takes both kinds. It can only forward options
// that do not ask for response data.
const sendAny = <T, D extends ResponseMode>(command: Command<T, D> | AckOnlyCommand, options?: SendOptions<undefined>) =>
  client.send(command, device, options);
const anyGet = () => sendAny(GetColor());
export type _anyGetIncludesVoid = Expect<Equal<Awaited<ReturnType<typeof anyGet>>, LightState | void>>;
const anySet = () => sendAny(SetPower(true));
export type _anySetIsVoid = Expect<Equal<Awaited<ReturnType<typeof anySet>>, void>>;
const anyReboot = () => sendAny(SetReboot(), { timeoutMs: 1000 });
export type _anyRebootIsVoid = Expect<Equal<Awaited<ReturnType<typeof anyReboot>>, void>>;

// A list of every kind of command goes through the same overload.
const everyKind: (Command<unknown, ResponseMode> | AckOnlyCommand)[] = [GetColor(), SetPower(true), SetReboot()];
const sendEveryKind = () => everyKind.map((command) => client.send(command, device));
export type _everyKindIsUnknown = Expect<Equal<Awaited<ReturnType<typeof sendEveryKind>[number]>, unknown>>;

// --- Commands without a decoder ----------------------------------------------

// A custom command with no decoder is an AckOnlyCommand when it says so.
const customAck = { type: 9999, defaultResponseMode: 'ack-only' } satisfies AckOnlyCommand;
const sendCustomAck = () => client.send(customAck, device);
export type _customAckIsVoid = Expect<Equal<Awaited<ReturnType<typeof sendCustomAck>>, void>>;
// @ts-expect-error no decoder to produce response data with
void client.send(customAck, device, { responseMode: 'response' });
// @ts-expect-error no decoder, and the default mode is 'response'
void client.send({ type: 9999 }, device);
declare const maybeDecodes: CommandFields<number>;
// @ts-expect-error a decoder that may be absent is not enough
void client.send(maybeDecodes, device);

// A definite 'ack-only' needs no decoder, whatever the command.
const bareAck = () => client.send({ type: 9999 }, device, { responseMode: 'ack-only' });
export type _bareAckIsVoid = Expect<Equal<Awaited<ReturnType<typeof bareAck>>, void>>;
const maybeAck = () => client.send(maybeDecodes, device, { responseMode: 'ack-only', timeoutMs: 1000 });
export type _maybeAckIsVoid = Expect<Equal<Awaited<ReturnType<typeof maybeAck>>, void>>;
// ...and resolves void for every member of a mixed list.
const everyKindAck = () => everyKind.map((command) => client.send(command, device, { responseMode: 'ack-only' }));
export type _everyKindAckIsVoid = Expect<Equal<Awaited<ReturnType<typeof everyKindAck>[number]>, void>>;
const inferredAck = () => [GetColor(), SetReboot()].map((command) => client.send(command, device, { responseMode: 'ack-only' }));
export type _inferredAckIsVoid = Expect<Equal<Awaited<ReturnType<typeof inferredAck>[number]>, void>>;
// A mode that is only possibly 'ack-only' does not qualify.
declare const someMode: ResponseMode;
// @ts-expect-error the mode may need a decoder the command may not have
void client.send(maybeDecodes, device, { responseMode: someMode });

// --- Fire-and-forget accepts any default mode --------------------------------

// broadcast() and sendUnacknowledged() perform no exchange, so a command's
// defaultResponseMode must not restrict them — high-rate Set commands are
// their primary use case.
import { SetColor } from '../src/commands/light.js';
void client.sendUnacknowledged(SetColor({ hue: 0, saturation: 0, brightness: 0, kelvin: 3500 }), device);
void client.broadcast(SetColor({ hue: 0, saturation: 0, brightness: 0, kelvin: 3500 }));
void client.sendUnacknowledged(GetColor(), device);
// Commands without a decoder too: Set64 is the frame-animation workhorse.
void client.sendUnacknowledged(Set64({ tileIndex: 0, width: 8, colors: [] }), device);
void client.broadcast(SetReboot());

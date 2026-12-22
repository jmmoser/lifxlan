/**
 * The public API of the library. Every export here is deliberate: this list
 * is the semver surface. Helpers that are not listed (internal utilities,
 * scratch state, etc.) are implementation details and may change without a
 * major version bump.
 *
 * The wire-format encode/decode functions live in the 'lifxlan/encoding'
 * subpath entry point; the optional products.json registry lives in
 * 'lifxlan/products' (with its PRODUCTS_URL); the optional discovery helper lives in
 * 'lifxlan/discovery'; the optional socket wiring lives in 'lifxlan/node'
 * (Node.js/Bun) and 'lifxlan/deno' (Deno). All are equally part of the
 * semver surface.
 */

/** Protocol constants */
export {
  PORT,
  BROADCAST_ADDRESS,
  NO_TARGET,
  ServiceType,
} from './constants/core.js';
export { Type } from './constants/types.js';
export { Waveform, LightLastHevCycleResult } from './constants/light.js';
export {
  MultiZoneApplicationRequest,
  MultiZoneEffectType,
  MultiZoneExtendedApplicationRequest,
} from './constants/multizone.js';
export { TileEffectType, TileEffectSkyType } from './constants/tile.js';
export { ButtonGesture, ButtonTargetType } from './constants/button.js';

/**
 * Core abstractions. `Router`, `Client`, `Devices`, and `Device` are each
 * both the factory function and the type of what it returns.
 */
export { Router } from './router.js';
export type { ClientRouter, RouterOptions, MessageHandler, ReceivedMessage } from './router.js';
export { Client } from './client.js';
export type { ClientOptions, SendOptions, BroadcastOptions, ResponseMode } from './client.js';
export { Device, Devices } from './devices.js';
export type { DeviceConfig, DevicesOptions, WaitForDeviceOptions, DeviceEventHandlers, DeviceSubscriber, RegistrationMessage } from './devices.js';

/** Errors */
export {
  LifxError,
  TimeoutError,
  UnhandledCommandError,
  SourceExhaustionError,
  SequenceExhaustionError,
  DisposedClientError,
  DisposedDevicesError,
  DeviceRemovedError,
  DecodeError,
  ValidationError,
} from './errors.js';

/** Commands */
export type { Command, AckOnlyCommand, CommandFields, Decoder, Collector } from './commands/index.js';
export {
  GetService,
  GetHostFirmware,
  GetWifiInfo,
  GetWifiFirmware,
  GetPower,
  SetPower,
  GetLabel,
  SetLabel,
  GetVersion,
  GetInfo,
  SetReboot,
  GetLocation,
  SetLocation,
  GetGroup,
  SetGroup,
  EchoRequest,
} from './commands/device.js';
export type { SetColorOptions, SetWaveformOptions, SetWaveformOptionalOptions } from './commands/light.js';
export type { GetColorZonesOptions, SetColorZonesOptions, SetMultiZoneEffectOptions, GetExtendedColorZonesOptions, SetExtendedColorZonesOptions } from './commands/multizone.js';
export type { Get64Options, Set64Options, SetTileEffectOptions } from './commands/tile.js';
export {
  GetColor,
  SetColor,
  SetWaveform,
  GetLightPower,
  SetLightPower,
  SetWaveformOptional,
  GetInfrared,
  SetInfrared,
  GetHevCycle,
  SetHevCycle,
  GetHevCycleConfiguration,
  SetHevCycleConfiguration,
  GetLastHevCycleResult,
} from './commands/light.js';
export {
  GetColorZones,
  SetColorZones,
  GetMultiZoneEffect,
  SetMultiZoneEffect,
  GetExtendedColorZones,
  SetExtendedColorZones,
} from './commands/multizone.js';
export type { ColorZones, ColorZoneResponse } from './commands/multizone.js';
export {
  GetDeviceChain,
  Get64,
  SetUserPosition,
  Set64,
  GetTileEffect,
  SetTileEffect,
} from './commands/tile.js';
export { GetRPower, SetRPower } from './commands/relay.js';
export { GetButton, SetButton } from './commands/button.js';
export { SensorGetAmbientLight } from './commands/sensor.js';

/**
 * Decoded protocol message types. The decode functions that produce these
 * shapes live in the 'lifxlan/encoding' subpath entry point, keeping the
 * wire-format helpers out of the high-level surface.
 */
export type {
  Header,
  Color,
  StateService,
  StateHostFirmware,
  StateWifiInfo,
  StateWifiFirmware,
  StateVersion,
  StateInfo,
  StateLocation,
  StateGroup,
  LightState,
  StateHevCycle,
  StateHevCycleConfiguration,
  StateRPower,
  StateDeviceChain,
  DeviceChainDevice,
  State64,
  StateZone,
  StateMultiZone,
  StateMultiZoneEffect,
  StateExtendedColorZones,
  StateTileEffect,
  SensorStateAmbientLight,
  StateButton,
  Button,
  ButtonAction,
  ButtonInput,
  ButtonActionInput,
} from './wire.js';

/** Utilities */
export {
  convertTargetToSerialNumber,
  convertSerialNumberToTarget,
  getRssiStatus,
  convertSignalToRssi,
} from './utils/core.js';
export type { RssiStatus } from './utils/core.js';
export { hsbToRgb, rgbToHsb } from './utils/color.js';

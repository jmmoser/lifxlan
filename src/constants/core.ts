export const PORT = 56700;
export const BROADCAST_ADDRESS = '255.255.255.255';
export const NO_TARGET = new Uint8Array([0, 0, 0, 0, 0, 0]);

export const ServiceType = {
  UDP: 1,
} as const;

export type ServiceType = typeof ServiceType[keyof typeof ServiceType];

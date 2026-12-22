import { describe, test } from 'bun:test';
import assert from 'node:assert';
import { Products } from '../src/products.js';
import type { VendorDefinition } from '../src/products.js';
import { ValidationError } from '../src/errors.js';

// A trimmed-down slice of the real products.json shape.
const vendors: VendorDefinition[] = [
  {
    vid: 1,
    name: 'LIFX',
    defaults: {
      hev: false,
      color: false,
      chain: false,
      matrix: false,
      relays: false,
      buttons: false,
      infrared: false,
      multizone: false,
      temperature_range: null,
      extended_multizone: false,
    },
    products: [
      {
        pid: 32,
        name: 'LIFX Z',
        features: {
          color: true,
          multizone: true,
          temperature_range: [2500, 9000],
        },
        upgrades: [
          { major: 2, minor: 77, features: { extended_multizone: true } },
          { major: 2, minor: 80, features: { temperature_range: [1500, 9000] } },
        ],
      },
      {
        pid: 89,
        name: 'LIFX Switch',
        features: {
          relays: true,
          buttons: true,
        },
      },
    ],
  },
];

describe('products', () => {
  test('resolves base features against vendor defaults', () => {
    const products = Products(vendors);
    const z = products.get(1, 32);
    assert.ok(z);
    assert.equal(z.name, 'LIFX Z');
    assert.equal(z.vendorName, 'LIFX');
    assert.equal(z.features.color, true);
    assert.equal(z.features.multizone, true);
    // Vendor default applies where the product is silent.
    assert.equal(z.features.hev, false);
    // Upgrades are not applied without a firmware version.
    assert.equal(z.features.extended_multizone, false);
  });

  test('takes parsed JSON as it comes, without a cast', () => {
    const parsed: unknown = JSON.parse(JSON.stringify(vendors));
    assert.equal(Products(parsed).get(1, 89)?.name, 'LIFX Switch');
    assert.deepEqual([...Products([])], []);
  });

  test('passes through capabilities it does not know about', () => {
    const products = Products([{ vid: 1, name: 'LIFX', products: [{ pid: 999, name: 'New', features: { color: true, scent: 'pine' } }] }]);
    const features: object | undefined = products.features(1, 999);
    assert.ok(features && 'scent' in features);
    assert.equal(features.scent, 'pine');
  });

  test('rejects data that is not the products list', () => {
    const product = { pid: 1, name: 'x', features: {} };
    const wrong: unknown[] = [
      undefined,
      null,
      {},
      { message: 'Not Found' },
      [null],
      [{ vid: '1', products: [] }],
      [{ vid: 1 }],
      [{ vid: 1, products: [null] }],
      [{ vid: 1, products: [{ ...product, pid: undefined }] }],
      [{ vid: 1, products: [{ ...product, upgrades: {} }] }],
    ];
    for (const data of wrong) {
      assert.throws(
        () => Products(data),
        (error) => error instanceof ValidationError && error.parameter === 'vendors',
        JSON.stringify(data),
      );
    }
    // The likeliest mistake is passing the text before parsing it. The error
    // must not quote the whole file back.
    const text = JSON.stringify(vendors);
    assert.throws(() => Products(text), /^ValidationError: Invalid vendors: string \(must be the parsed LIFX products\.json, an array of vendors\)$/);
  });

  test('features() without firmware returns the conservative baseline', () => {
    const products = Products(vendors);
    const features = products.features(1, 32);
    assert.ok(features);
    assert.equal(features.extended_multizone, false);
    assert.deepEqual(features.temperature_range, [2500, 9000]);
  });

  test('features() applies every upgrade the firmware satisfies', () => {
    const products = Products(vendors);

    const old = products.features(1, 32, { major: 2, minor: 60 });
    assert.equal(old?.extended_multizone, false);

    const mid = products.features(1, 32, { major: 2, minor: 77 });
    assert.equal(mid?.extended_multizone, true);
    assert.deepEqual(mid?.temperature_range, [2500, 9000]);

    const latest = products.features(1, 32, { major: 3, minor: 0 });
    assert.equal(latest?.extended_multizone, true);
    assert.deepEqual(latest?.temperature_range, [1500, 9000]);
  });

  test('features() accepts the decodeStateHostFirmware shape directly', () => {
    const products = Products(vendors);
    const features = products.features(1, 32, { versionMajor: 2, versionMinor: 80 });
    assert.equal(features?.extended_multizone, true);
    assert.deepEqual(features?.temperature_range, [1500, 9000]);
  });

  test('applying upgrades does not mutate the base features', () => {
    const products = Products(vendors);
    products.features(1, 32, { major: 3, minor: 0 });
    assert.equal(products.get(1, 32)?.features.extended_multizone, false);
  });

  test('unknown vendor or product ids return undefined', () => {
    const products = Products(vendors);
    assert.equal(products.get(2, 32), undefined);
    assert.equal(products.get(1, 9999), undefined);
    assert.equal(products.features(2, 32), undefined);
  });

  test('iterates all registered products', () => {
    const products = Products(vendors);
    const names = Array.from(products, (product) => product.name);
    assert.deepEqual(names.sort(), ['LIFX Switch', 'LIFX Z']);
  });

  test('switch capabilities resolve from product features', () => {
    const products = Products(vendors);
    const features = products.features(1, 89);
    assert.equal(features?.relays, true);
    assert.equal(features?.buttons, true);
    assert.equal(features?.color, false);
    assert.equal(features?.temperature_range, null);
  });
});

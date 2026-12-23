import { $Enums } from '@prisma/client';
import { describe, expect, it } from 'vitest';

import {
  METERS,
  USAGE_ACTORS,
  USAGE_FEATURES,
  channelName,
  featureForChannel,
  meterFor,
} from '../../src/config/meters.js';

/**
 * Phase 48.1 — the meter catalogue matches the database, so no metric can be
 * recorded that the catalogue cannot describe, or described that cannot be stored.
 */
describe('meter catalogue', () => {
  it('has exactly one entry per UsageMetric value', () => {
    expect(METERS.map((meter) => meter.key).sort()).toEqual(Object.values($Enums.UsageMetric).sort());
  });

  it('uses only real features and describes every meter', () => {
    expect([...USAGE_FEATURES].sort()).toEqual(Object.values($Enums.UsageFeature).sort());
    expect([...USAGE_ACTORS].sort()).toEqual(Object.values($Enums.UsageActor).sort());
    for (const meter of METERS) {
      expect(USAGE_FEATURES).toContain(meter.feature);
      expect(['counter', 'gauge']).toContain(meter.kind);
      expect(meter.label.length).toBeGreaterThan(2);
      expect(meter.help.length).toBeGreaterThan(10);
    }
  });

  it('finds meters by key', () => {
    expect(meterFor('API_CALLS').unit).toBe('calls');
    expect(meterFor('NOPE')).toBeNull();
  });

  it('maps channels to features and names', () => {
    expect(featureForChannel('API')).toBe('API');
    expect(featureForChannel('api')).toBe('API');
    expect(featureForChannel('VOICE')).toBe('CALLING');
    expect(featureForChannel('phone')).toBe('CALLING');
    expect(featureForChannel('WEB_WIDGET')).toBe('CHAT');
    expect(featureForChannel('PLAYGROUND')).toBe('CHAT');
    expect(featureForChannel(undefined)).toBe('CHAT');
    expect(channelName('WEB_WIDGET')).toBe('widget');
    expect(channelName('WHATSAPP')).toBe('whatsapp');
    expect(channelName(null)).toBeNull();
  });
});

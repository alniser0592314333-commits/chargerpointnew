import { describe, expect, it } from 'vitest';
import {
  BUSINESS_TIME_ZONE,
  DEFAULT_BUSINESS_HOURS,
  computeOperationalStatus,
  getLocalDateString,
} from '../services/businessHoursService';
import { formatTime, getLocalBusinessDateStr } from '../utils/dateFormatter';

describe('business time is anchored to Gaza', () => {
  it('uses the Gaza calendar date regardless of the runtime device timezone', () => {
    expect(BUSINESS_TIME_ZONE).toBe('Asia/Gaza');
    expect(getLocalDateString(new Date('2026-12-08T22:30:00.000Z'))).toBe('2026-12-09');
    expect(getLocalBusinessDateStr('2026-12-08T22:30:00.000Z')).toBe('2026-12-09');
    expect(getLocalBusinessDateStr('2026-12-08')).toBe('2026-12-08');
  });

  it('computes operating status using the Gaza clock, not the device clock', () => {
    const config = {
      ...DEFAULT_BUSINESS_HOURS,
      isActive: true,
      todayOpenTime: '08:00',
      todayCloseTime: '22:00',
    };
    // 20:30 UTC is 22:30 in Gaza during standard time.
    const status = computeOperationalStatus(config, new Date('2026-12-08T20:30:00.000Z'));
    expect(status.phase).toBe('AFTER_CLOSE');
    expect(status.isOpen).toBe(false);
    expect(formatTime(new Date('2026-12-08T20:30:00.000Z'), 'ar')).toBe('10:30');
  });
});

import { Locale } from '../i18n/translations';

export const BUSINESS_TIME_ZONE = 'Asia/Gaza';

/**
 * Centralized Locale Date, Time and Currency Formatter
 * Complies with strict RTL/LTR and Arabic/English locale requirements.
 */

export function formatDate(
  dateInput: string | Date | undefined | null,
  locale: Locale = 'ar'
): string {
  if (!dateInput) return '';

  try {
    let date: Date;
    if (typeof dateInput === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(dateInput)) {
      const [year, month, day] = dateInput.split('-').map(Number);
      date = new Date(Date.UTC(year, month - 1, day));
    } else {
      date = new Date(dateInput);
    }

    if (isNaN(date.getTime())) return String(dateInput);

    return date.toLocaleDateString(locale === 'ar' ? 'ar-EG-u-nu-latn' : 'en-US', {
      day: 'numeric',
      month: 'long',
      year: 'numeric',
      timeZone: typeof dateInput === 'string' && /^\\d{4}-\\d{2}-\\d{2}$/.test(dateInput) ? 'UTC' : BUSINESS_TIME_ZONE,
    });
  } catch {
    return String(dateInput);
  }
}

export function formatWeekday(
  dateInput: string | Date | undefined | null,
  locale: Locale = 'ar'
): string {
  if (!dateInput) return '';

  try {
    // Business days are calendar dates, not moments in time. Preserve the
    // YYYY-MM-DD portion from Postgres even if a client serializes it as an
    // ISO timestamp, and calculate the weekday in UTC to avoid device timezone
    // differences changing the displayed day.
    let weekdayIndex: number;
    if (typeof dateInput === 'string') {
      const calendarDate = /^(\d{4})-(\d{2})-(\d{2})(?:$|T)/.exec(dateInput);
      if (calendarDate) {
        const year = Number(calendarDate[1]);
        const month = Number(calendarDate[2]);
        const day = Number(calendarDate[3]);
        const utcDate = new Date(Date.UTC(year, month - 1, day));
        if (
          utcDate.getUTCFullYear() !== year ||
          utcDate.getUTCMonth() !== month - 1 ||
          utcDate.getUTCDate() !== day
        ) return '';

        weekdayIndex = utcDate.getUTCDay();
      } else {
        const date = new Date(dateInput);
        if (isNaN(date.getTime())) return '';
        weekdayIndex = date.getDay();
      }
    } else {
      if (isNaN(dateInput.getTime())) return '';
      weekdayIndex = dateInput.getDay();
    }

    const weekdays = locale === 'ar'
      ? ['الأحد', 'الاثنين', 'الثلاثاء', 'الأربعاء', 'الخميس', 'الجمعة', 'السبت']
      : ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
    return weekdays[weekdayIndex] || '';
  } catch {
    return '';
  }
}

export function formatTime(
  dateInput: string | Date | undefined | null,
  locale: Locale = 'ar'
): string {
  if (!dateInput) return '';

  try {
    const date = new Date(dateInput);
    if (isNaN(date.getTime())) return '';

    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: BUSINESS_TIME_ZONE,
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(date);
    const hours = Number(parts.find((part) => part.type === 'hour')?.value);
    const minutes = Number(parts.find((part) => part.type === 'minute')?.value);
    if (!Number.isInteger(hours) || !Number.isInteger(minutes)) return '';
    const h12 = hours % 12 === 0 ? 12 : hours % 12;
    const mStr = minutes < 10 ? `0${minutes}` : `${minutes}`;
    return `${h12}:${mStr}`;
  } catch {
    return '';
  }
}

export function formatDateTime(
  dateInput: string | Date | undefined | null,
  locale: Locale = 'ar'
): string {
  if (!dateInput) return '';

  try {
    const date = new Date(dateInput);
    if (isNaN(date.getTime())) return String(dateInput);

    const dStr = formatDate(date, locale);
    const tStr = formatTime(date, locale);
    return `${dStr} · ${tStr}`;
  } catch {
    return String(dateInput);
  }
}

export function formatCurrency(minor: number): string {
  const val = minor / 100;
  const formatted = val % 1 === 0 ? `${val}` : `${val.toFixed(2)}`;
  return `${formatted} ₪`;
}

/**
 * Business calendar dates are always evaluated in Gaza, independent of device locale/timezone.
 * Date-only inputs are already calendar dates and must not be shifted.
 */
export function getLocalBusinessDateStr(dateInput: string | Date = new Date()): string {
  if (typeof dateInput === 'string' && /^\\d{4}-\\d{2}-\\d{2}$/.test(dateInput)) {
    return dateInput;
  }
  const d = typeof dateInput === 'string' ? new Date(dateInput) : dateInput;
  const safeDate = Number.isFinite(d.getTime()) ? d : new Date();
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: BUSINESS_TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(safeDate);
  const value = (type: string) => parts.find((part) => part.type === type)?.value || '00';
  return `${value('year')}-${value('month')}-${value('day')}`;
}


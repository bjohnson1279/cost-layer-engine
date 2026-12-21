import { InvalidTimestampError } from '../errors.js';

const UTC_ISO_REGEX =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/;

export function assertValidUtcTimestamp(timestamp: string, fieldName = 'timestamp'): string {
  if (typeof timestamp !== 'string' || !UTC_ISO_REGEX.test(timestamp)) {
    throw new InvalidTimestampError(
      `Field "${fieldName}" must be an ISO-8601 UTC timestamp ending in "Z" (received "${String(timestamp)}")`,
      { fieldName, value: timestamp }
    );
  }
  const parsed = Date.parse(timestamp);
  if (Number.isNaN(parsed)) {
    throw new InvalidTimestampError(
      `Field "${fieldName}" is not a valid calendar date (received "${timestamp}")`,
      { fieldName, value: timestamp }
    );
  }
  return new Date(parsed).toISOString();
}

/** Zones already confirmed valid; building an Intl.DateTimeFormat per event is costly. */
const VALID_TIMEZONES = new Set<string>();

export function assertValidIanaTimezone(timezone: string, fieldName = 'timezone'): string {
  if (typeof timezone !== 'string' || timezone.trim().length === 0) {
    throw new InvalidTimestampError(
      `Field "${fieldName}" must be a non-empty IANA timezone identifier`,
      { fieldName, value: timezone }
    );
  }
  if (VALID_TIMEZONES.has(timezone)) {
    return timezone;
  }
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone });
    VALID_TIMEZONES.add(timezone);
  } catch {
    throw new InvalidTimestampError(
      `Field "${fieldName}" is not a valid IANA timezone identifier (received "${timezone}")`,
      { fieldName, value: timezone }
    );
  }
  return timezone;
}

export function compareUtcTimestamps(a: string, b: string): number {
  const diff = Date.parse(a) - Date.parse(b);
  if (diff < 0) return -1;
  if (diff > 0) return 1;
  return 0;
}

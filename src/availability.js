/**
 * Converts "HH:MM" to minutes since midnight.
 */
export function timeToMinutes(hhmm) {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
}

/**
 * Converts minutes since midnight to "HH:MM".
 */
export function minutesToTime(mins) {
  const h = String(Math.floor(mins / 60)).padStart(2, '0');
  const m = String(mins % 60).padStart(2, '0');
  return `${h}:${m}`;
}

/**
 * Formats a YYYY-MM-DD date string into a friendly label like "Mon, Dec 1".
 */
export function formatDateLabel(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.toLocaleDateString('en-US', {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  });
}

/**
 * Returns up to `count` upcoming working dates (YYYY-MM-DD) starting from `fromDate`.
 */
export function getUpcomingWorkingDates(workingDays, count = 5, fromDate = new Date()) {
  const allowed = new Set(Array.isArray(workingDays) ? workingDays : [1, 2, 3, 4, 5]);
  if (allowed.size === 0) return [];

  const dates = [];
  const cursor = new Date(Date.UTC(
    fromDate.getUTCFullYear(),
    fromDate.getUTCMonth(),
    fromDate.getUTCDate()
  ));

  for (let i = 0; i < 30 && dates.length < count; i++) {
    const dayOfWeek = cursor.getUTCDay();
    if (allowed.has(dayOfWeek)) {
      const yyyy = cursor.getUTCFullYear();
      const mm = String(cursor.getUTCMonth() + 1).padStart(2, '0');
      const dd = String(cursor.getUTCDate()).padStart(2, '0');
      dates.push(`${yyyy}-${mm}-${dd}`);
    }
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }

  return dates;
}

/**
 * Returns available HH:MM slots for a business on `dateStr` for a service of `durationMin`,
 * excluding any slots that overlap existing non-cancelled bookings.
 */
export async function getAvailableSlots(db, business, dateStr, durationMin = 30) {
  const openMin = (business.open_hour ?? 9) * 60;
  const closeMin = (business.close_hour ?? 18) * 60;
  const interval = Math.max(15, business.slot_interval_min || 30);
  const serviceDur = Math.max(15, durationMin || 30);

  const existing = await db.all(
    `SELECT time_slot, duration_min FROM bookings
     WHERE business_id = ? AND date = ? AND status != 'cancelled'`,
    business.id,
    dateStr
  );

  const busyRanges = existing.map((b) => {
    const start = timeToMinutes(b.time_slot);
    const end = start + Math.max(15, b.duration_min || 30);
    return [start, end];
  });

  const slots = [];
  for (let start = openMin; start + serviceDur <= closeMin; start += interval) {
    const end = start + serviceDur;
    const overlaps = busyRanges.some(([bStart, bEnd]) => start < bEnd && end > bStart);
    if (!overlaps) {
      slots.push(minutesToTime(start));
    }
  }

  return slots;
}

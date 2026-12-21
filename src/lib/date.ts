const MS_PER_DAY = 24 * 60 * 60 * 1000;
const LOCAL_DATE_REGEX = /^(\d{4})-(\d{2})-(\d{2})$/;

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

export function isValidLocalDateStr(dateStr: string): boolean {
  const match = LOCAL_DATE_REGEX.exec(dateStr);
  if (!match) return false;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);

  const date = new Date(0);
  date.setFullYear(year, month - 1, day);
  date.setHours(0, 0, 0, 0);

  return (
    date.getFullYear() === year &&
    date.getMonth() === month - 1 &&
    date.getDate() === day
  );
}

/**
 * Mem-parse string tanggal 'YYYY-MM-DD' menjadi Date lokal pada pukul 00:00:00.000
 * (menghindari parsing UTC bawaan dari new Date('YYYY-MM-DD')).
 */
export function parseLocalDate(dateStr: string): Date {
  const match = LOCAL_DATE_REGEX.exec(dateStr);
  if (!match) {
    return new Date(NaN);
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);

  const date = new Date(0);
  date.setFullYear(year, month - 1, day);
  date.setHours(0, 0, 0, 0);

  if (
    date.getFullYear() !== year ||
    date.getMonth() !== month - 1 ||
    date.getDate() !== day
  ) {
    return new Date(NaN);
  }

  return date;
}

/**
 * Memformat objek Date ke string tanggal lokal 'YYYY-MM-DD'.
 */
export function formatLocalDate(date: Date): string {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

/**
 * Mengembalikan tanggal hari ini dalam timezone lokal ('YYYY-MM-DD').
 */
export function todayLocalStr(now: Date = new Date()): string {
  return formatLocalDate(now);
}

/**
 * Mengubah timestamp ISO atau Date menjadi string tanggal lokal 'YYYY-MM-DD'.
 * Bila input sudah berbentuk 'YYYY-MM-DD', dikembalikan apa adanya jika valid.
 */
export function toLocalDateStr(input: string | Date): string {
  if (typeof input === 'string') {
    if (LOCAL_DATE_REGEX.test(input)) {
      return isValidLocalDateStr(input) ? input : '';
    }
    const parsed = new Date(input);
    return Number.isNaN(parsed.getTime()) ? '' : formatLocalDate(parsed);
  }
  return Number.isNaN(input.getTime()) ? '' : formatLocalDate(input);
}

/**
 * Menambah/mengurangi sejumlah hari kalender pada tanggal lokal 'YYYY-MM-DD'
 * (aman DST karena memakai kalender lokal setDate).
 */
export function addLocalDays(dateStr: string, days: number): string {
  const date = parseLocalDate(dateStr);
  if (Number.isNaN(date.getTime())) {
    return '';
  }
  date.setDate(date.getDate() + days);
  return formatLocalDate(date);
}

function toUtcCalendarMidnightMs(input: string | Date): number {
  const date = typeof input === 'string' ? parseLocalDate(input) : input;
  if (Number.isNaN(date.getTime())) {
    return NaN;
  }
  return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate());
}

/**
 * Menghitung selisih hari kalender (later - earlier) dalam timezone lokal.
 * Memakai Date.UTC dari komponen tahun/bulan/tanggal lokal sehingga kebal DST.
 */
export function diffLocalDays(later: string | Date, earlier: string | Date): number {
  const laterMs = toUtcCalendarMidnightMs(later);
  const earlierMs = toUtcCalendarMidnightMs(earlier);
  if (Number.isNaN(laterMs) || Number.isNaN(earlierMs)) {
    return NaN;
  }
  return Math.round((laterMs - earlierMs) / MS_PER_DAY);
}

/**
 * Menghitung jeda milidetik menuju pergantian tengah malam lokal berikutnya (+50ms buffer).
 */
export function msUntilNextLocalMidnight(now: Date = new Date()): number {
  const nextMidnight = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate() + 1,
    0,
    0,
    0,
    0,
  );
  return Math.max(1000, nextMidnight.getTime() - now.getTime() + 50);
}

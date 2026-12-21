import type { Habit, HabitLog, HabitStats } from '@/types/habit';
import {
  addLocalDays,
  diffLocalDays,
  isValidLocalDateStr,
  toLocalDateStr,
  todayLocalStr,
} from './date';

export const DELETE_BATCH_LIMIT = 450;

export interface DailyProgress {
  totalGoodHabits: number;
  completedGoodCount: number;
  occurredBadCount: number;
  progressPercent: number;
  isAllGoodDone: boolean;
}

export interface HabitTrend {
  firstHalfRate: number;
  secondHalfRate: number;
  diff: number;
}

export interface ContributionPoint {
  date: string;
  goodCount: number;
  badCount: number;
}

function getUniqueCompletedDates(
  habitId: string,
  logs: HabitLog[],
  todayStr: string,
): string[] {
  const uniqueDates = new Set<string>();
  for (const log of logs) {
    if (
      log.habitId === habitId &&
      log.completed &&
      isValidLocalDateStr(log.date) &&
      log.date <= todayStr
    ) {
      uniqueDates.add(log.date);
    }
  }
  return [...uniqueDates];
}

function resolveHabitCreatedDateStr(habit: Habit, todayStr: string): string {
  const createdStr = toLocalDateStr(habit.createdAt);
  if (!createdStr || createdStr > todayStr) {
    return todayStr;
  }
  return createdStr;
}

/**
 * Menghitung statistik habit secara murni (dedupe tanggal, filter masa depan,
 * streak aman DST, completionRate dibatasi 0..100%).
 */
export function calculateHabitStats(
  habit: Habit | undefined,
  logs: HabitLog[],
  todayStr: string = todayLocalStr(),
): HabitStats {
  const habitId = habit?.id ?? '';
  if (!habit) {
    return {
      habitId,
      currentStreak: 0,
      longestStreak: 0,
      totalCompleted: 0,
      completionRate: 0,
    };
  }

  const uniqueDates = getUniqueCompletedDates(habit.id, logs, todayStr);
  if (uniqueDates.length === 0) {
    return {
      habitId: habit.id,
      currentStreak: 0,
      longestStreak: 0,
      totalCompleted: 0,
      completionRate: 0,
    };
  }

  // Current streak: hanya hidup jika log terakhir hari ini (0) atau kemarin (1)
  const sortedDesc = [...uniqueDates].sort((a, b) => b.localeCompare(a));
  const daysSinceLast = diffLocalDays(todayStr, sortedDesc[0]);

  let currentStreak = 0;
  if (daysSinceLast === 0 || daysSinceLast === 1) {
    currentStreak = 1;
    for (let i = 1; i < sortedDesc.length; i++) {
      if (diffLocalDays(sortedDesc[i - 1], sortedDesc[i]) === 1) {
        currentStreak++;
      } else {
        break;
      }
    }
  }

  // Longest streak dari tanggal unik menaik
  const sortedAsc = [...uniqueDates].sort((a, b) => a.localeCompare(b));
  let longestStreak = 1;
  let tempStreak = 1;
  for (let i = 1; i < sortedAsc.length; i++) {
    if (diffLocalDays(sortedAsc[i], sortedAsc[i - 1]) === 1) {
      tempStreak++;
    } else {
      tempStreak = 1;
    }
    longestStreak = Math.max(longestStreak, tempStreak);
  }

  // Completion rate 30 hari terakhir inklusif [today-29, today], dibatasi usia habit & maks 100%
  const thirtyDayWindowStart = addLocalDays(todayStr, -29);
  const createdDateStr = resolveHabitCreatedDateStr(habit, todayStr);
  const daysSinceCreationInclusive = Math.max(
    1,
    diffLocalDays(todayStr, createdDateStr) + 1,
  );
  const relevantDays = Math.min(30, daysSinceCreationInclusive);

  const completedInPeriod = sortedAsc.filter(
    date => date >= thirtyDayWindowStart && date <= todayStr,
  ).length;

  const completionRate = relevantDays > 0
    ? Math.min(100, Math.round((completedInPeriod / relevantDays) * 100))
    : 0;

  return {
    habitId: habit.id,
    currentStreak,
    longestStreak,
    totalCompleted: uniqueDates.length,
    completionRate,
  };
}

/**
 * Menghitung tren 30 hari terakhir (15 hari pertama vs 15 hari terakhir)
 * dengan penyebut dibatasi usia habit (createdAt).
 */
export function calculateHabitTrend(
  habit: Habit,
  logs: HabitLog[],
  todayStr: string = todayLocalStr(),
): HabitTrend {
  const firstStart = addLocalDays(todayStr, -29);
  const firstEnd = addLocalDays(todayStr, -15);
  const secondStart = addLocalDays(todayStr, -14);
  const secondEnd = todayStr;

  const createdDateStr = resolveHabitCreatedDateStr(habit, todayStr);

  const firstHalfDays = createdDateStr > firstEnd
    ? 0
    : diffLocalDays(firstEnd, createdDateStr > firstStart ? createdDateStr : firstStart) + 1;

  const secondHalfDays = Math.max(
    1,
    diffLocalDays(secondEnd, createdDateStr > secondStart ? createdDateStr : secondStart) + 1,
  );

  const uniqueDates = getUniqueCompletedDates(habit.id, logs, todayStr);
  const firstHalfCompleted = uniqueDates.filter(
    date => date >= firstStart && date <= firstEnd,
  ).length;
  const secondHalfCompleted = uniqueDates.filter(
    date => date >= secondStart && date <= secondEnd,
  ).length;

  const firstHalfRate = firstHalfDays > 0
    ? Math.min(100, Math.round((firstHalfCompleted / firstHalfDays) * 100))
    : 0;
  const secondHalfRate = Math.min(
    100,
    Math.round((secondHalfCompleted / secondHalfDays) * 100),
  );

  return {
    firstHalfRate,
    secondHalfRate,
    diff: secondHalfRate - firstHalfRate,
  };
}

/**
 * Menghitung progres harian. Centang habit buruk = kejadian/relapse,
 * sehingga tidak menaikkan progres dan tidak memicu AllDone.
 * Log tanggal masa depan (selectedDate > todayStr) tidak dihitung.
 */
export function calculateDailyProgress(
  activeHabits: Habit[],
  logs: HabitLog[],
  selectedDate: string,
  todayStr: string = todayLocalStr(),
): DailyProgress {
  const goodHabits = activeHabits.filter(h => h.type === 'good');
  const badHabits = activeHabits.filter(h => h.type === 'bad');

  const totalGoodHabits = goodHabits.length;
  if (selectedDate > todayStr) {
    return {
      totalGoodHabits,
      completedGoodCount: 0,
      occurredBadCount: 0,
      progressPercent: 0,
      isAllGoodDone: false,
    };
  }

  const completedHabitIds = new Set<string>();
  for (const log of logs) {
    if (log.date === selectedDate && log.completed) {
      completedHabitIds.add(log.habitId);
    }
  }

  const completedGoodCount = goodHabits.filter(h => completedHabitIds.has(h.id)).length;
  const occurredBadCount = badHabits.filter(h => completedHabitIds.has(h.id)).length;
  const progressPercent = totalGoodHabits > 0
    ? Math.round((completedGoodCount / totalGoodHabits) * 100)
    : 0;

  return {
    totalGoodHabits,
    completedGoodCount,
    occurredBadCount,
    progressPercent,
    isAllGoodDone: totalGoodHabits > 0 && completedGoodCount === totalGoodHabits,
  };
}

/**
 * Menyusun data heatmap tanpa memotong jumlah asli (cap 4 hanya untuk warna).
 * Log didedupe per (habitId, date) dan tanggal masa depan diabaikan.
 */
export function buildContributionData(
  activeHabits: Habit[],
  logs: HabitLog[],
  dates: string[],
  todayStr: string = todayLocalStr(),
): ContributionPoint[] {
  const habitTypeById = new Map<string, Habit['type']>();
  for (const habit of activeHabits) {
    habitTypeById.set(habit.id, habit.type);
  }

  const seenCompleted = new Set<string>();
  const logsByDate = new Map<string, { good: number; bad: number }>();

  for (const log of logs) {
    if (!log.completed || !isValidLocalDateStr(log.date) || log.date > todayStr) {
      continue;
    }
    const habitType = habitTypeById.get(log.habitId);
    if (!habitType) continue;

    const dedupeKey = `${log.habitId}_${log.date}`;
    if (seenCompleted.has(dedupeKey)) continue;
    seenCompleted.add(dedupeKey);

    const existing = logsByDate.get(log.date);
    if (existing) {
      if (habitType === 'good') existing.good++;
      else existing.bad++;
    } else {
      logsByDate.set(log.date, {
        good: habitType === 'good' ? 1 : 0,
        bad: habitType === 'bad' ? 1 : 0,
      });
    }
  }

  return dates.map(date => {
    if (date > todayStr) {
      return { date, goodCount: 0, badCount: 0 };
    }
    const counts = logsByDate.get(date);
    return {
      date,
      goodCount: counts?.good ?? 0,
      badCount: counts?.bad ?? 0,
    };
  });
}

export function upsertHabitLog(
  logs: HabitLog[],
  habitId: string,
  date: string,
  completed: boolean,
): HabitLog[] {
  const existingIndex = logs.findIndex(l => l.habitId === habitId && l.date === date);
  if (existingIndex >= 0) {
    return logs.map((log, i) =>
      i === existingIndex ? { ...log, completed } : log,
    );
  }
  return [...logs, { habitId, date, completed }];
}

export function rollbackHabitLog(
  logs: HabitLog[],
  habitId: string,
  date: string,
  hadPrevious: boolean,
  previousCompleted: boolean,
): HabitLog[] {
  if (hadPrevious) {
    return upsertHabitLog(logs, habitId, date, previousCompleted);
  }
  return logs.filter(l => !(l.habitId === habitId && l.date === date));
}

export function chunkArray<T>(items: T[], size: number = DELETE_BATCH_LIMIT): T[][] {
  if (size <= 0) {
    throw new Error('Chunk size must be positive');
  }
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

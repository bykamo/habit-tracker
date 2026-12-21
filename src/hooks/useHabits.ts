import { useState, useEffect, useCallback, useRef } from 'react';
import type { Habit, HabitType, HabitLog, HabitStats, DayActivityDetail } from '@/types/habit';
import { db } from '@/lib/firebase';
import { useAuth } from '@/hooks/useAuth';
import { getUserCacheKeys } from '@/lib/user-cache';
import { addLocalDays, todayLocalStr } from '@/lib/date';
import {
  DELETE_BATCH_LIMIT,
  calculateHabitStats,
  chunkArray,
  rollbackHabitLog,
  upsertHabitLog,
} from '@/lib/habit-stats';
import { toast } from 'sonner';
import {
  collection,
  doc,
  setDoc,
  onSnapshot,
  query,
  where,
  writeBatch,
  type QuerySnapshot,
  type DocumentData,
  type FirestoreError,
  type QueryDocumentSnapshot,
} from 'firebase/firestore';

// Dummy data for dev mode
function createDevHabits(): Habit[] {
  const createdAt = new Date().toISOString();
  return [
    { id: 'dev-1', name: 'Minum Air 2L', type: 'good', createdAt, archived: false },
    { id: 'dev-2', name: 'Olahraga 30 Menit', type: 'good', createdAt, archived: false },
    { id: 'dev-3', name: 'Baca Buku 10 Halaman', type: 'good', createdAt, archived: false },
    { id: 'dev-4', name: 'Begadang', type: 'bad', createdAt, archived: false },
    { id: 'dev-5', name: 'Scroll Sosmed Berlebihan', type: 'bad', createdAt, archived: false },
  ];
}

function createDevLogs(today: string = todayLocalStr()): HabitLog[] {
  return [
    { habitId: 'dev-1', date: today, completed: true },
    { habitId: 'dev-2', date: today, completed: false },
    { habitId: 'dev-3', date: today, completed: true },
    { habitId: 'dev-4', date: today, completed: false },
    { habitId: 'dev-5', date: today, completed: true },
  ];
}

interface HabitsCacheState {
  ownerKey: string;
  habits: Habit[];
  logs: HabitLog[];
  isLoaded: boolean;
}

function readHabitsCache(ownerKey: string): { habits: Habit[]; logs: HabitLog[]; found: boolean } {
  if (typeof window === 'undefined') {
    return { habits: [], logs: [], found: false };
  }
  try {
    const cached = localStorage.getItem(getUserCacheKeys(ownerKey).habits);
    if (!cached) {
      return { habits: [], logs: [], found: false };
    }
    const parsed = JSON.parse(cached) as { habits?: unknown; logs?: unknown };
    return {
      habits: Array.isArray(parsed.habits) ? (parsed.habits as Habit[]) : [],
      logs: Array.isArray(parsed.logs) ? (parsed.logs as HabitLog[]) : [],
      found: true,
    };
  } catch {
    return { habits: [], logs: [], found: false };
  }
}

function getInitialHabitsState(
  userId: string | null,
  isPreviewMode: boolean,
  isDevMode: boolean,
): HabitsCacheState {
  if (isDevMode) {
    return { ownerKey: 'dev', habits: createDevHabits(), logs: createDevLogs(), isLoaded: true };
  }
  if (!userId || isPreviewMode) {
    return { ownerKey: 'guest', habits: [], logs: [], isLoaded: true };
  }
  const { habits, logs, found } = readHabitsCache(userId);
  return {
    ownerKey: userId,
    habits: found ? habits : [],
    logs: found ? logs : [],
    isLoaded: found,
  };
}

export function useHabits() {
  const { user, isPreviewMode, isDevMode } = useAuth();
  const userId = user?.uid ?? null;
  const currentOwnerKey = isDevMode ? 'dev' : (!userId || isPreviewMode ? 'guest' : userId);

  const [cacheState, setCacheState] = useState<HabitsCacheState>(() =>
    getInitialHabitsState(userId, isPreviewMode, isDevMode),
  );

  // Segera reset/muat ulang state saat UID/mode berganti agar data akun lama tidak pernah tampil
  if (cacheState.ownerKey !== currentOwnerKey) {
    setCacheState(getInitialHabitsState(userId, isPreviewMode, isDevMode));
  }

  const { habits, logs, isLoaded } = cacheState;

  const setHabits = useCallback((updater: Habit[] | ((prev: Habit[]) => Habit[])) => {
    setCacheState(prev => ({
      ...prev,
      habits: typeof updater === 'function' ? updater(prev.habits) : updater,
    }));
  }, []);

  const setLogs = useCallback((updater: HabitLog[] | ((prev: HabitLog[]) => HabitLog[])) => {
    setCacheState(prev => ({
      ...prev,
      logs: typeof updater === 'function' ? updater(prev.logs) : updater,
    }));
  }, []);

  // Refs to avoid stale closures in snapshot callbacks and optimistic updates
  const habitsRef = useRef<Habit[]>(habits);
  const logsRef = useRef<HabitLog[]>(logs);
  const currentOwnerKeyRef = useRef<string>(currentOwnerKey);

  useEffect(() => {
    habitsRef.current = habits;
  }, [habits]);

  useEffect(() => {
    logsRef.current = logs;
  }, [logs]);

  useEffect(() => {
    currentOwnerKeyRef.current = currentOwnerKey;
  }, [currentOwnerKey]);

  const persistCache = useCallback((nextHabits: Habit[], nextLogs: HabitLog[], targetUid?: string) => {
    if (!targetUid || typeof window === 'undefined') return;
    try {
      localStorage.setItem(
        getUserCacheKeys(targetUid).habits,
        JSON.stringify({ habits: nextHabits, logs: nextLogs }),
      );
    } catch {
      // Ignore cache write failures
    }
  }, []);

  // Sync Firestore in background with strict per-UID isolation
  useEffect(() => {
    // Segera kosongkan refs sebelum memuat cache UID baru
    habitsRef.current = [];
    logsRef.current = [];

    if (isDevMode) {
      habitsRef.current = createDevHabits();
      logsRef.current = createDevLogs();
      return;
    }

    if (!userId || isPreviewMode) {
      return;
    }

    const currentUid = userId;
    let isActive = true;
    let habitsLoaded = false;
    let logsLoaded = false;
    let habitsError = false;
    let logsError = false;
    let latestHabits: Habit[] = [];
    let latestLogs: HabitLog[] = [];

    // 1. Load localStorage cache for current UID into refs
    const cached = readHabitsCache(currentUid);
    if (cached.found) {
      latestHabits = cached.habits;
      latestLogs = cached.logs;
      habitsRef.current = cached.habits;
      logsRef.current = cached.logs;
    }

    const checkAllLoaded = () => {
      if (!isActive) return;
      if (habitsLoaded && logsLoaded) {
        // Hanya simpan ke cache setelah kedua snapshot UID ini selesai tanpa error
        if (!habitsError && !logsError) {
          persistCache(latestHabits, latestLogs, currentUid);
        }
        setCacheState(prev =>
          prev.ownerKey === currentUid && !prev.isLoaded ? { ...prev, isLoaded: true } : prev,
        );
      }
    };

    // 2. Setup real-time Firestore listeners (background sync)
    const habitsQuery = query(
      collection(db, 'habits'),
      where('userId', '==', currentUid)
    );

    const logsQuery = query(
      collection(db, 'logs'),
      where('userId', '==', currentUid)
    );

    const unsubscribeHabits = onSnapshot(habitsQuery, (snapshot: QuerySnapshot<DocumentData>) => {
      if (!isActive) return;
      const habitsData = snapshot.docs.map((d: QueryDocumentSnapshot<DocumentData>) => ({
        id: d.id,
        ...d.data(),
      })) as Habit[];
      latestHabits = habitsData;
      habitsRef.current = habitsData;
      habitsLoaded = true;
      habitsError = false;
      setCacheState(prev =>
        prev.ownerKey === currentUid ? { ...prev, habits: habitsData } : prev,
      );
      checkAllLoaded();
    }, (error: FirestoreError) => {
      console.error('Error loading habits:', error);
      habitsLoaded = true;
      habitsError = true;
      checkAllLoaded();
    });

    const unsubscribeLogs = onSnapshot(logsQuery, (snapshot: QuerySnapshot<DocumentData>) => {
      if (!isActive) return;
      const logsData = snapshot.docs.map((d: QueryDocumentSnapshot<DocumentData>) => ({
        habitId: d.data().habitId as string,
        date: d.data().date as string,
        completed: d.data().completed as boolean,
      })) as HabitLog[];
      latestLogs = logsData;
      logsRef.current = logsData;
      logsLoaded = true;
      logsError = false;
      setCacheState(prev =>
        prev.ownerKey === currentUid ? { ...prev, logs: logsData } : prev,
      );
      checkAllLoaded();
    }, (error: FirestoreError) => {
      console.error('Error loading logs:', error);
      logsLoaded = true;
      logsError = true;
      checkAllLoaded();
    });

    // Timeout fallback: show UI even if data not fully loaded
    const timeoutId = setTimeout(() => {
      if (!isActive) return;
      setCacheState(prev =>
        prev.ownerKey === currentUid && !prev.isLoaded ? { ...prev, isLoaded: true } : prev,
      );
    }, 1200);

    return () => {
      isActive = false;
      clearTimeout(timeoutId);
      unsubscribeHabits();
      unsubscribeLogs();
    };
  }, [userId, isPreviewMode, isDevMode, persistCache]);

  const addHabit = useCallback(async (name: string, type: HabitType) => {
    const id = crypto.randomUUID();
    const newHabit: Habit = {
      id,
      name: name.trim(),
      type,
      createdAt: new Date().toISOString(),
      archived: false,
    };
    
    if (isPreviewMode || isDevMode) {
      setHabits(prev => [...prev, newHabit]);
      return id;
    }

    if (!user) throw new Error('User not authenticated');
    
    await setDoc(doc(db, 'habits', id), {
      ...newHabit,
      userId: user.uid,
    });
    return id;
  }, [user, isPreviewMode, isDevMode, setHabits]);

  const updateHabit = useCallback(async (id: string, updates: Partial<Habit>) => {
    if (isPreviewMode || isDevMode) {
      setHabits(prev => prev.map(h => h.id === id ? { ...h, ...updates } : h));
      return;
    }

    if (!user) throw new Error('User not authenticated');
    
    const habitRef = doc(db, 'habits', id);
    await setDoc(habitRef, updates, { merge: true });
  }, [user, isPreviewMode, isDevMode, setHabits]);

  const deleteHabit = useCallback(async (id: string) => {
    if (isPreviewMode || isDevMode) {
      setHabits(prev => {
        const next = prev.filter(h => h.id !== id);
        habitsRef.current = next;
        return next;
      });
      setLogs(prev => {
        const next = prev.filter(log => log.habitId !== id);
        logsRef.current = next;
        return next;
      });
      return;
    }

    if (!user) throw new Error('User not authenticated');

    // Dedupe log refs dan letakkan dokumen habit di akhir agar tidak meninggalkan log yatim jika chunk gagal
    const uniqueLogIds = new Set<string>();
    const refsToDelete = [];
    for (const log of logsRef.current) {
      if (log.habitId !== id) continue;
      const logId = `${log.habitId}_${log.date}`;
      if (uniqueLogIds.has(logId)) continue;
      uniqueLogIds.add(logId);
      refsToDelete.push(doc(db, 'logs', logId));
    }
    refsToDelete.push(doc(db, 'habits', id));

    const chunks = chunkArray(refsToDelete, DELETE_BATCH_LIMIT);
    for (const chunk of chunks) {
      const batch = writeBatch(db);
      chunk.forEach(ref => batch.delete(ref));
      await batch.commit();
    }
  }, [user, isPreviewMode, isDevMode, setHabits, setLogs]);

  const deleteAllHabits = useCallback(async () => {
    const ownerKeyAtStart = currentOwnerKey;

    if (isPreviewMode || isDevMode) {
      habitsRef.current = [];
      logsRef.current = [];
      setHabits([]);
      setLogs([]);
      return;
    }

    if (!user) throw new Error('User not authenticated');

    // Hapus semua log dulu, baru dokumen habit di akhir, per chunk <= 450 operasi
    const uniqueLogIds = new Set<string>();
    const uniqueHabitIds = new Set<string>();
    const refsToDelete = [];

    for (const log of logsRef.current) {
      const logId = `${log.habitId}_${log.date}`;
      if (uniqueLogIds.has(logId)) continue;
      uniqueLogIds.add(logId);
      refsToDelete.push(doc(db, 'logs', logId));
    }

    for (const habit of habitsRef.current) {
      if (uniqueHabitIds.has(habit.id)) continue;
      uniqueHabitIds.add(habit.id);
      refsToDelete.push(doc(db, 'habits', habit.id));
    }

    const chunks = chunkArray(refsToDelete, DELETE_BATCH_LIMIT);
    for (const chunk of chunks) {
      const batch = writeBatch(db);
      chunk.forEach(ref => batch.delete(ref));
      await batch.commit();
    }

    if (currentOwnerKeyRef.current === ownerKeyAtStart) {
      habitsRef.current = [];
      logsRef.current = [];
      setCacheState(prev =>
        prev.ownerKey === ownerKeyAtStart ? { ...prev, habits: [], logs: [] } : prev,
      );
    }
  }, [user, currentOwnerKey, isPreviewMode, isDevMode, setHabits, setLogs]);

  const archiveHabit = useCallback(async (id: string) => {
    if (isPreviewMode || isDevMode) {
      setHabits(prev => prev.map(h => h.id === id ? { ...h, archived: true } : h));
      return;
    }

    if (!user) throw new Error('User not authenticated');
    
    const habitRef = doc(db, 'habits', id);
    await setDoc(habitRef, { archived: true }, { merge: true });
  }, [user, isPreviewMode, isDevMode, setHabits]);

  const unarchiveHabit = useCallback(async (id: string) => {
    if (isPreviewMode || isDevMode) {
      setHabits(prev => prev.map(h => h.id === id ? { ...h, archived: false } : h));
      return;
    }

    if (!user) throw new Error('User not authenticated');
    
    const habitRef = doc(db, 'habits', id);
    await setDoc(habitRef, { archived: false }, { merge: true });
  }, [user, isPreviewMode, isDevMode, setHabits]);

  const toggleHabitLog = useCallback(async (habitId: string, date: string): Promise<boolean> => {
    const ownerKeyAtStart = currentOwnerKey;

    if (!isPreviewMode && !isDevMode && !user) {
      toast.error('Gagal menyimpan perubahan kebiasaan', {
        description: 'Sesi akun tidak ditemukan. Silakan masuk kembali.',
      });
      throw new Error('User not authenticated');
    }

    // Baca dari logsRef terbaru (bukan closure stale)
    const existingLog = logsRef.current.find(log => log.habitId === habitId && log.date === date);
    const hadPrevious = existingLog !== undefined;
    const previousCompleted = existingLog?.completed ?? false;
    const newCompleted = existingLog ? !existingLog.completed : true;

    // Optimistic update ke ref dan state secara sinkron
    logsRef.current = upsertHabitLog(logsRef.current, habitId, date, newCompleted);
    setCacheState(prev =>
      prev.ownerKey === ownerKeyAtStart
        ? { ...prev, logs: upsertHabitLog(prev.logs, habitId, date, newCompleted) }
        : prev,
    );

    if (isPreviewMode || isDevMode) {
      return newCompleted;
    }

    const logId = `${habitId}_${date}`;
    try {
      await setDoc(doc(db, 'logs', logId), {
        habitId,
        date,
        completed: newCompleted,
        userId: user!.uid,
      });
      return newCompleted;
    } catch (error) {
      console.error('Error toggling habit log:', error);
      // Rollback hanya entri (habitId, date) terkait jika masih di akun yang sama
      if (currentOwnerKeyRef.current === ownerKeyAtStart) {
        logsRef.current = rollbackHabitLog(
          logsRef.current,
          habitId,
          date,
          hadPrevious,
          previousCompleted,
        );
        setCacheState(prev =>
          prev.ownerKey === ownerKeyAtStart
            ? {
                ...prev,
                logs: rollbackHabitLog(
                  prev.logs,
                  habitId,
                  date,
                  hadPrevious,
                  previousCompleted,
                ),
              }
            : prev,
        );
      }
      toast.error('Gagal menyimpan perubahan kebiasaan', {
        description: 'Perubahan dibatalkan. Periksa koneksi lalu coba lagi.',
      });
      throw error;
    }
  }, [user, currentOwnerKey, isPreviewMode, isDevMode]);

  const setHabitLog = useCallback(async (habitId: string, date: string, completed: boolean) => {
    if (isPreviewMode || isDevMode) {
      setLogs(prevLogs => {
        const existingIndex = prevLogs.findIndex(l => l.habitId === habitId && l.date === date);
        if (existingIndex >= 0) {
          return prevLogs.map((log, i) =>
            i === existingIndex ? { ...log, completed } : log
          );
        } else {
          return [...prevLogs, { habitId, date, completed }];
        }
      });
      return;
    }

    if (!user) throw new Error('User not authenticated');
    
    const logId = `${habitId}_${date}`;
    await setDoc(doc(db, 'logs', logId), {
      habitId,
      date,
      completed,
      userId: user.uid,
    });
  }, [user, isPreviewMode, isDevMode, setLogs]);

  const getHabitLog = useCallback((habitId: string, date: string): boolean => {
    const log = logs.find(l => l.habitId === habitId && l.date === date);
    return log?.completed || false;
  }, [logs]);

  const getRecentHabitLogs = useCallback((
    habitId: string,
    days: number = 7,
    todayStr: string = todayLocalStr(),
  ): { date: string; completed: boolean }[] => {
    const recent: { date: string; completed: boolean }[] = [];

    // Create an array of the last N days (from oldest to newest) using local dates
    for (let i = days - 1; i >= 0; i--) {
      const dateStr = addLocalDays(todayStr, -i);
      const completed = logs.some(l => l.habitId === habitId && l.date === dateStr && l.completed);
      recent.push({ date: dateStr, completed });
    }
    return recent;
  }, [logs]);

  const getHabitStats = useCallback((
    habitId: string,
    todayStr: string = todayLocalStr(),
  ): HabitStats => {
    const habit = habits.find(h => h.id === habitId);
    return calculateHabitStats(habit, logs, todayStr);
  }, [logs, habits]);

  const getAllLogsForDate = useCallback((date: string): Map<string, boolean> => {
    const result = new Map<string, boolean>();
    logs
      .filter(log => log.date === date)
      .forEach(log => result.set(log.habitId, log.completed));
    return result;
  }, [logs]);

  const getDayDetail = useCallback((date: string): DayActivityDetail => {
    const completedHabitIds = new Set(
      logs.filter(log => log.date === date && log.completed).map(log => log.habitId),
    );
    const goodHabitsList = habits.filter(h => h.type === 'good' && !h.archived);
    const badHabitsList = habits.filter(h => h.type === 'bad' && !h.archived);

    const goodCompleted = goodHabitsList.filter(h => completedHabitIds.has(h.id)).length;
    const badCompleted = badHabitsList.filter(h => completedHabitIds.has(h.id)).length;

    return {
      goodCompleted,
      goodTotal: goodHabitsList.length,
      badCompleted,
      badTotal: badHabitsList.length,
      netScore: goodCompleted - badCompleted,
    };
  }, [logs, habits]);

  const getActivityLevel = useCallback((date: string): number => {
    const completedHabitIds = new Set(
      logs.filter(log => log.date === date && log.completed).map(log => log.habitId),
    );
    const goodHabitsList = habits.filter(h => h.type === 'good' && !h.archived);
    const badHabitsList = habits.filter(h => h.type === 'bad' && !h.archived);

    const maxScore = goodHabitsList.length + badHabitsList.length;
    if (maxScore === 0) return 0;

    const goodCompleted = goodHabitsList.filter(h => completedHabitIds.has(h.id)).length;
    const badCompleted = badHabitsList.filter(h => completedHabitIds.has(h.id)).length;

    // Calculate net score: good habits add, bad habits subtract
    const netScore = goodCompleted - badCompleted;

    // Normalize to 0-4 scale
    if (netScore <= 0) return 0;
    const ratio = netScore / maxScore;
    if (ratio <= 0.25) return 1;
    if (ratio <= 0.5) return 2;
    if (ratio <= 0.75) return 3;
    return 4;
  }, [logs, habits]);

  const activeHabits = habits.filter(h => !h.archived);
  const archivedHabits = habits.filter(h => h.archived);

  return {
    habits,
    activeHabits,
    archivedHabits,
    logs,
    isLoaded,
    addHabit,
    updateHabit,
    deleteHabit,
    deleteAllHabits,
    archiveHabit,
    unarchiveHabit,
    toggleHabitLog,
    setHabitLog,
    getHabitLog,
    getRecentHabitLogs,
    getHabitStats,
    getAllLogsForDate,
    getActivityLevel,
    getDayDetail,
  };
}

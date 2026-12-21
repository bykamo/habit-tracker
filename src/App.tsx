import { useState, useEffect, useMemo, useRef, useCallback, lazy, Suspense, memo } from 'react';
import { useHabits } from '@/hooks/useHabits';
import { useAuth } from '@/hooks/useAuth';
import { useTelegram } from '@/hooks/useTelegram';
import { useLanguage } from '@/context/language-context';
import {
  getUserCacheKeys,
  parseNotifiedResets,
  parseTodayHabitOrder,
} from '@/lib/user-cache';
import { addLocalDays, msUntilNextLocalMidnight, todayLocalStr } from '@/lib/date';
import { buildContributionData, calculateDailyProgress } from '@/lib/habit-stats';
import { Navbar1 } from '@/components/ui/navbar-1';
import { FloatingBottomNav } from '@/components/ui/floating-bottom-nav';
import { DailyHero } from '@/components/DailyHero';
import { StatsSkeleton, ShimmerSkeleton, HabitCardSkeleton } from '@/components/ui/shimmer-skeleton';
import { TodayPageSkeleton, StatsPageSkeleton } from '@/components/ui/page-skeletons';
import type { ContributionDay } from '@/components/ui/git-hub-calendar';
import { HabitCard } from '@/components/HabitCard';
import { DateSelector } from '@/components/DateSelector';
import { Login } from '@/components/Login';
import { Card } from '@/components/ui/card';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { BadHabitIcon } from '@/components/icons/BadHabitIcon';
import { GoodHabitIcon } from '@/components/icons/GoodHabitIcon';
import type { HabitType } from '@/types/habit';
import { Toaster, toast } from 'sonner';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Trash2 } from 'lucide-react';

// Lazy load popup components (heavy Dialog from Radix)
const DayDetailPopup = lazy(() => import('@/components/DayDetailPopup'));
const AddHabitDialog = lazy(() => import('@/components/AddHabitDialog'));
const StatsOverview = lazy(() => import('@/components/StatsOverview'));
const EmptyState = lazy(() => import('@/components/EmptyState'));
const AllDoneState = lazy(() => import('@/components/AllDoneState'));
const GitHubCalendar = lazy(() => import('@/components/ui/git-hub-calendar').then(m => ({ default: m.GitHubCalendar })));

// Memoized HabitCard to prevent unnecessary re-renders
const MemoizedHabitCard = memo(HabitCard);

// Generate last 365 days ending at todayStr (local date)
const generateDates = (todayStr: string): string[] => {
  const dates: string[] = [];
  for (let i = 364; i >= 0; i--) {
    dates.push(addLocalDays(todayStr, -i));
  }
  return dates;
};

function readUserPrefs(userKey: string): { customAvatar: string | null; todayOrder: string[] } {
  if (typeof window === 'undefined') {
    return { customAvatar: null, todayOrder: [] };
  }
  const keys = getUserCacheKeys(userKey);
  try {
    const savedAvatar = localStorage.getItem(keys.customAvatar);
    const savedOrder = localStorage.getItem(keys.todayHabitOrder);
    return {
      customAvatar: savedAvatar || null,
      todayOrder: parseTodayHabitOrder(savedOrder),
    };
  } catch {
    return { customAvatar: null, todayOrder: [] };
  }
}

function App() {
  const { t, currentTranslations } = useLanguage();
  const { user, loading: authLoading, isPreviewMode, isDevMode, logout, requestSignIn, setDevMode } = useAuth();
  const { triggerHapticImpact } = useTelegram();

  const userKey = user && !isPreviewMode ? user.uid : 'guest';
  const cacheKeys = useMemo(() => getUserCacheKeys(userKey), [userKey]);

  // Reload customAvatar & todayOrder setiap userKey berubah tanpa fallback ke key legacy global
  const [prefsState, setPrefsState] = useState<{
    loadedKey: string;
    customAvatar: string | null;
    todayOrder: string[];
  }>(() => ({
    loadedKey: userKey,
    ...readUserPrefs(userKey),
  }));

  if (prefsState.loadedKey !== userKey) {
    setPrefsState({
      loadedKey: userKey,
      ...readUserPrefs(userKey),
    });
  }

  const { loadedKey, customAvatar, todayOrder } = prefsState;

  const setCustomAvatar = useCallback((avatar: string | null) => {
    setPrefsState(prev => ({ ...prev, customAvatar: avatar }));
  }, []);

  const setTodayOrder = useCallback((updater: string[] | ((prev: string[]) => string[])) => {
    setPrefsState(prev => ({
      ...prev,
      todayOrder: typeof updater === 'function' ? updater(prev.todayOrder) : updater,
    }));
  }, []);

  // Save custom avatar to localStorage only after state matches active userKey
  useEffect(() => {
    if (loadedKey !== userKey) return;
    try {
      if (customAvatar) {
        localStorage.setItem(cacheKeys.customAvatar, customAvatar);
      } else {
        localStorage.removeItem(cacheKeys.customAvatar);
      }
    } catch {
      // Ignore storage write failures
    }
  }, [customAvatar, userKey, loadedKey, cacheKeys.customAvatar]);



  const {
    activeHabits,
    logs,
    isLoaded,
    addHabit,
    updateHabit,
    deleteHabit,
    deleteAllHabits,
    toggleHabitLog,
    getHabitLog,
    getRecentHabitLogs,
    getHabitStats,
  } = useHabits();

  // Reactive local todayStr that updates across midnight (timer + visibilitychange + focus)
  const [todayStr, setTodayStr] = useState(() => todayLocalStr());

  useEffect(() => {
    let timerId: ReturnType<typeof setTimeout> | null = null;

    const syncToday = () => {
      const currentToday = todayLocalStr();
      setTodayStr(prev => (prev !== currentToday ? currentToday : prev));
    };

    const scheduleNextMidnight = () => {
      if (timerId !== null) clearTimeout(timerId);
      timerId = setTimeout(() => {
        syncToday();
        scheduleNextMidnight();
      }, msUntilNextLocalMidnight());
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        syncToday();
        scheduleNextMidnight();
      }
    };

    scheduleNextMidnight();
    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('focus', syncToday);

    return () => {
      if (timerId !== null) clearTimeout(timerId);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('focus', syncToday);
    };
  }, []);

  const allDates = useMemo(() => generateDates(todayStr), [todayStr]);

  const isMountedRef = useRef(true);
  const activeUserKeyRef = useRef(userKey);
  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);
  useEffect(() => {
    activeUserKeyRef.current = userKey;
  }, [userKey]);

  // All hooks must be before any early return
  const [selectedDate, setSelectedDate] = useState(() => todayLocalStr());
  const [isAddDialogOpen, setIsAddDialogOpen] = useState(false);
  const [activeTab, setActiveTab] = useState('today');
  const activeTabRef = useRef(activeTab);
  useEffect(() => {
    activeTabRef.current = activeTab;
  }, [activeTab]);
  
  // Deteksi streak reset (Brian Tracy concept) - hanya untuk Good Habit
  useEffect(() => {
    if (!isLoaded || loadedKey !== userKey || activeHabits.length === 0) return;
    
    try {
      const resetCacheKey = cacheKeys.notifiedResets;
      const notifiedResets = parseNotifiedResets(localStorage.getItem(resetCacheKey));
      let updated = false;

      activeHabits.forEach(habit => {
        // Hanya cek streak reset untuk Good Habit (abaikan Bad Habit)
        if (habit.type !== 'good') return;

        const stats = getHabitStats(habit.id, todayStr);
        // Jika streak 0 tapi pernah ada history
        if (stats.currentStreak === 0 && stats.totalCompleted > 0) {
          const habitLogs = logs.filter(
            l => l.habitId === habit.id && l.completed && l.date <= todayStr,
          );
          if (habitLogs.length > 0) {
            habitLogs.sort((a, b) => b.date.localeCompare(a.date));
            const lastDate = habitLogs[0].date;

            // Jika reset ini belum pernah dinotifikasi
            if (notifiedResets[habit.id] !== lastDate) {
              toast.error(t('toast.streakReset', { name: habit.name }), {
                duration: 8000,
                icon: '⚠️'
              });
              notifiedResets[habit.id] = lastDate;
              updated = true;
            }
          }
        }
      });

      if (updated) {
        localStorage.setItem(resetCacheKey, JSON.stringify(notifiedResets));
      }
    } catch (e) {
      console.error("Error checking streak resets", e);
    }
  }, [isLoaded, loadedKey, activeHabits, logs, getHabitStats, todayStr, t, userKey, cacheKeys.notifiedResets]);
  
  const [addHabitType, setAddHabitType] = useState<HabitType>('good');
  const [isDeleteAllDialogOpen, setIsDeleteAllDialogOpen] = useState(false);
  
  // Track which habits are animating (fading out)
  const [animatingHabits, setAnimatingHabits] = useState<Set<string>>(new Set());
  
  // Track habits waiting to be hidden in Today tab (keep visible during delay)
  const [pendingHideHabits, setPendingHideHabits] = useState<Set<string>>(new Set());
  
  // Completion popup state
  // [REMOVED] - Popup penyelesaian dihapus sesuai permintaan user

  // Day detail popup state
  const [dayDetailPopup, setDayDetailPopup] = useState<{
    isOpen: boolean;
    date: string | null;
  }>({
    isOpen: false,
    date: null,
  });

  // Drag and drop state - MUST be before any early return
  const [draggedHabitId, setDraggedHabitId] = useState<string | null>(null);
  
  // Save order to localStorage only after state matches active userKey
  useEffect(() => {
    if (loadedKey !== userKey) return;
    try {
      localStorage.setItem(cacheKeys.todayHabitOrder, JSON.stringify(todayOrder));
    } catch {
      // Ignore storage write failures
    }
  }, [todayOrder, userKey, loadedKey, cacheKeys.todayHabitOrder]);

  // Clear pending/animating habits when leaving Today tab or habits change
  useEffect(() => {
    if (activeTab !== 'today') {
      setPendingHideHabits(prev => prev.size > 0 ? new Set() : prev);
      setAnimatingHabits(prev => prev.size > 0 ? new Set() : prev);
    }
  }, [activeTab]);

  // Initialize todayOrder when habits change - MUST be before any early return
  useEffect(() => {
    if (loadedKey !== userKey || !isLoaded) return;
    const habitIds = activeHabits.map(h => h.id);
    const hasNewIds = habitIds.some(id => !todayOrder.includes(id));
    const hasRemovedIds = todayOrder.some(id => !habitIds.includes(id));

    if (hasNewIds || hasRemovedIds) {
      setTodayOrder(prev => {
        const newIds = habitIds.filter(id => !prev.includes(id));
        const validOrder = prev.filter(id => habitIds.includes(id));
        return [...validOrder, ...newIds];
      });
    }
  }, [activeHabits, todayOrder, loadedKey, userKey, isLoaded, setTodayOrder]);

  // Initialize dark mode on mount from localStorage (compatibility with old key or new key)
  useEffect(() => {
    const savedTheme = localStorage.getItem('theme') || localStorage.getItem('darkMode');
    const isDark = savedTheme === 'dark' || savedTheme === 'true' ||
      (!savedTheme && window.matchMedia('(prefers-color-scheme: dark)').matches);
    if (isDark) {
      document.documentElement.classList.add('dark');
    }
  }, []);

  // Generate contribution data with raw good/bad counts (berjalan juga di Preview/Dev Mode)
  const contributionData: ContributionDay[] = useMemo(() => {
    if ((!user && !isPreviewMode && !isDevMode) || !isLoaded) return [];
    return buildContributionData(activeHabits, logs, allDates, todayStr);
  }, [logs, activeHabits, user, isPreviewMode, isDevMode, isLoaded, allDates, todayStr]);

  // Create key for calendar re-render - use total activity count + todayStr for efficient change detection
  const calendarKey = useMemo(() => {
    const totalActivity = contributionData.reduce((sum, d) => sum + d.goodCount + d.badCount, 0);
    const nonZeroDays = contributionData.filter(d => d.goodCount > 0 || d.badCount > 0).length;
    return `${totalActivity}-${nonZeroDays}-${contributionData.length}-${todayStr}`;
  }, [contributionData, todayStr]);

  // Progres harian hanya menghitung habit baik (centang habit buruk = kejadian/relapse)
  const dailyProgress = useMemo(
    () => calculateDailyProgress(activeHabits, logs, selectedDate, todayStr),
    [activeHabits, logs, selectedDate, todayStr],
  );

  // Show welcome toast on first load (always call hook)
  useEffect(() => {
    // Welcome toast removed to keep the interface clean
  }, [isLoaded, user, activeHabits.length]);

  // Show skeleton instead of spinner during auth initialization
  if (authLoading && !user) {
    return (
      <div className="min-h-screen bg-background">
        <ShimmerSkeleton height="56px" borderRadius="0" className="w-full border-b" />
        <main className="max-w-4xl mx-auto px-4 pt-8 pb-6 space-y-6">
          <StatsSkeleton />
          <div className="space-y-4 mt-8">
            <div className="flex gap-2">
              {[...Array(3)].map((_, i) => (
                <ShimmerSkeleton key={i} width="96px" height="40px" borderRadius="6px" />
              ))}
            </div>
            <ShimmerSkeleton height="48px" borderRadius="12px" />
            {[...Array(3)].map((_, i) => (
              <HabitCardSkeleton key={i} />
            ))}
          </div>
        </main>
      </div>
    );
  }

  // Redirect to login if not authenticated and not in preview mode
  if (!user && !isPreviewMode && !isDevMode) {
    return <Login />;
  }

  // Use guest user object for preview mode
  const currentUser = user || (isPreviewMode ? {
    displayName: 'Guest User',
    email: 'guest@example.com',
    photoURL: null,
  } as any : null);

  const handleAddHabit = async (name: string, type: HabitType) => {
    try {
      await addHabit(name, type);
      if (isPreviewMode) {
        toast.info('Masuk untuk menyimpan kebiasaan secara permanen!', {
          description: 'Kamu sedang berada di Mode Pratinjau.',
        });
      }
      toast.success('Kebiasaan berhasil ditambahkan!', {
        description: `"${name}" telah ditambahkan ke daftar kebiasaan ${type === 'good' ? 'baik' : 'buruk'}.`,
      });
    } catch (error) {
      console.error('Error adding habit:', error);
      toast.error('Gagal menambahkan kebiasaan', {
        description: 'Terjadi kesalahan saat menyimpan kebiasaan. Silakan coba lagi.',
      });
    }
  };

  const handleUpdateHabit = async (id: string, updates: Parameters<typeof updateHabit>[1]) => {
    try {
      await updateHabit(id, updates);
    } catch (error) {
      console.error('Error updating habit:', error);
      toast.error('Gagal memperbarui kebiasaan', {
        description: 'Terjadi kesalahan saat menyimpan perubahan. Silakan coba lagi.',
      });
    }
  };

  const handleAddFromTemplate = async (templateKey: string) => {
    const templatesMap = currentTranslations.templates;
    const templateData = templatesMap[templateKey as keyof typeof templatesMap];

    if (!templateData || typeof templateData !== 'object' || !('habits' in templateData)) {
      return;
    }

    const habitsList = (templateData as { name: string; habits: string[] }).habits;
    const templateName = (templateData as { name: string; habits: string[] }).name;
    const startUserKey = activeUserKeyRef.current;

    let addedCount = 0;
    let failedCount = 0;

    for (const habitName of habitsList) {
      if (!isMountedRef.current || activeUserKeyRef.current !== startUserKey) {
        return;
      }
      try {
        await addHabit(habitName, 'good');
        addedCount++;
      } catch (error) {
        console.error('Error adding habit from template:', habitName, error);
        failedCount++;
      }
    }

    if (!isMountedRef.current || activeUserKeyRef.current !== startUserKey) {
      return;
    }

    if (addedCount > 0 && failedCount === 0) {
      const titleMsg = templatesMap.templateAdded.replace('{name}', templateName);
      const descMsg = templatesMap.habitsAddedCount.replace('{count}', String(addedCount));
      toast.success(titleMsg, {
        description: descMsg,
      });
    } else if (addedCount > 0) {
      toast.warning(`Sebagian template "${templateName}" ditambahkan`, {
        description: `${addedCount} berhasil ditambahkan, ${failedCount} gagal.`,
      });
    } else {
      toast.error(`Gagal menambahkan template "${templateName}"`, {
        description: 'Tidak ada kebiasaan yang berhasil disimpan. Silakan coba lagi.',
      });
    }
  };

  const handleDeleteHabit = async (id: string, name: string) => {
    try {
      await deleteHabit(id);
      toast.success('Kebiasaan dihapus', {
        description: `"${name}" telah dihapus dari daftar.`,
      });
    } catch (error) {
      console.error('Error deleting habit:', error);
      toast.error('Gagal menghapus kebiasaan', {
        description: `Tidak dapat menghapus "${name}". Silakan coba lagi.`,
      });
    }
  };

  const handleToggleHabit = async (habitId: string, _habitName: string, type: HabitType) => {
    const wasCompleted = getHabitLog(habitId, selectedDate);
    const shouldHideAfterCheck = type === 'good' && !wasCompleted && activeTabRef.current === 'today';

    // For Today tab (habit baik saja): IMMEDIATELY add to pendingHide BEFORE async operation
    // Habit buruk tidak pernah disembunyikan sebagai "selesai" di tab Hari Ini
    if (shouldHideAfterCheck) {
      setPendingHideHabits(prev => new Set([...prev, habitId]));
    }

    let isCompleted: boolean;
    try {
      isCompleted = await toggleHabitLog(habitId, selectedDate);
    } catch {
      if (shouldHideAfterCheck) {
        setPendingHideHabits(prev => {
          const next = new Set([...prev]);
          next.delete(habitId);
          return next;
        });
        setAnimatingHabits(prev => {
          const next = new Set([...prev]);
          next.delete(habitId);
          return next;
        });
      }
      return;
    }

    // Add fade animation only when completing (checking) a GOOD habit
    if (type === 'good' && isCompleted && !wasCompleted) {
      // Haptic feedback for successful completion (Telegram native + navigator fallback)
      triggerHapticImpact('medium');

      // Delay before starting fade animation:
      // - Today tab: 500ms to see checkmark + strikethrough before fading
      // - Other tabs: 200ms quick feedback
      const isTodayTab = activeTabRef.current === 'today';
      const animDelay = isTodayTab ? 500 : 200;

      setTimeout(() => {
        if (!isMountedRef.current) return;
        setAnimatingHabits(prev => new Set([...prev, habitId]));

        // Remove from pendingHide and animating after animation completes
        const animDuration = isTodayTab ? 800 : 600;
        setTimeout(() => {
          if (!isMountedRef.current) return;
          setAnimatingHabits(prev => {
            const next = new Set([...prev]);
            next.delete(habitId);
            return next;
          });
          setPendingHideHabits(prev => {
            const next = new Set([...prev]);
            next.delete(habitId);
            return next;
          });
        }, animDuration);
      }, animDelay);
    }
  };

  const handleDragStart = (e: React.DragEvent, habitId: string) => {
    setDraggedHabitId(habitId);
    e.dataTransfer.effectAllowed = 'move';
  };

  const handleDragOver = (e: React.DragEvent, habitId: string) => {
    e.preventDefault();
    if (!draggedHabitId || draggedHabitId === habitId) return;
    
    // Reorder habits
    const allTodayIds = [...todayOrder];
    const draggedIndex = allTodayIds.indexOf(draggedHabitId);
    const targetIndex = allTodayIds.indexOf(habitId);
    
    if (draggedIndex !== -1 && targetIndex !== -1) {
      // Remove dragged item
      allTodayIds.splice(draggedIndex, 1);
      // Insert at new position
      allTodayIds.splice(targetIndex, 0, draggedHabitId);
      setTodayOrder(allTodayIds);
    }
  };

  const handleDrop = (e: React.DragEvent, _habitId: string) => {
    e.preventDefault();
    setDraggedHabitId(null);
    // iOS-style haptic feedback on successful drop
    if (navigator.vibrate) {
      navigator.vibrate([10, 30, 10]);
    }
  };

  const handleDeleteAllHabits = async () => {
    setIsDeleteAllDialogOpen(true);
  };

  const confirmDeleteAllHabits = async () => {
    setIsDeleteAllDialogOpen(false);
    try {
      await deleteAllHabits();
      toast.success('Semua kebiasaan dihapus', {
        description: 'Semua kebiasaan dan log telah dihapus.',
      });
    } catch (error) {
      console.error('Error deleting all habits:', error);
      toast.error('Gagal menghapus semua kebiasaan', {
        description: 'Terjadi kesalahan saat menghapus data. Silakan coba lagi.',
      });
    }
  };

  // Sort helper by todayOrder
  const sortByTodayOrder = (items: typeof activeHabits) => {
    if (todayOrder.length === 0) return items;
    return [...items].sort((a, b) => {
      const indexA = todayOrder.indexOf(a.id);
      const indexB = todayOrder.indexOf(b.id);
      if (indexA === -1 && indexB === -1) return 0;
      if (indexA === -1) return 1;
      if (indexB === -1) return -1;
      return indexA - indexB;
    });
  };

  // Get ordered habits for Today tab:
  // - Habit baik yang selesai disembunyikan setelah animasi
  // - Habit buruk tetap tampil dengan status "Terjadi" (tidak dianggap selesai)
  const todayHabits = (() => {
    const visibleHabits = activeHabits.filter(h => {
      if (h.type === 'bad') return true;
      const isCompleted = getHabitLog(h.id, selectedDate);
      return !isCompleted || pendingHideHabits.has(h.id) || animatingHabits.has(h.id);
    });

    const incomplete = visibleHabits.filter(h => !getHabitLog(h.id, selectedDate));
    const completed = visibleHabits.filter(h => getHabitLog(h.id, selectedDate));

    return [...sortByTodayOrder(incomplete), ...sortByTodayOrder(completed)];
  })();

  // Get all habits for Good/Bad tabs (checked go to bottom)
  const allHabits = (() => {
    const incomplete = activeHabits.filter(h => !getHabitLog(h.id, selectedDate));
    const completed = activeHabits.filter(h => getHabitLog(h.id, selectedDate));

    return [...sortByTodayOrder(incomplete), ...sortByTodayOrder(completed)];
  })();

  // Today tab
  const goodHabitsToday = todayHabits.filter(h => h.type === 'good');
  const badHabitsToday = todayHabits.filter(h => h.type === 'bad');

  // AllDone hanya dipicu saat semua habit baik selesai (dan tidak ada animasi habit baik tersisa)
  const allHabitsCompleted = dailyProgress.isAllGoodDone && goodHabitsToday.length === 0;

  // Good/Bad tabs - show all habits
  const goodHabitsAll = allHabits.filter(h => h.type === 'good');
  const badHabitsAll = allHabits.filter(h => h.type === 'bad');

  const maxActiveGoodStreak = activeHabits
    .filter(h => h.type === 'good')
    .reduce((acc, h) => Math.max(acc, getHabitStats(h.id, todayStr).currentStreak), 0);

  if (!isLoaded) {
    return (
      <div 
        className="min-h-screen bg-background transition-all"
        style={{
          paddingTop: 'calc(max(16px, env(safe-area-inset-top, 0px), var(--tg-safe-area-inset-top, 0px), var(--tg-content-safe-area-inset-top, 0px)) + 40px)',
        }}
      >
        <Navbar1
          user={currentUser ? { ...currentUser, photoURL: customAvatar || currentUser.photoURL } : null}
          activeHabitsCount={0}
          onLogout={logout}
          onRequestSignIn={requestSignIn}
          onDeleteAll={handleDeleteAllHabits}
          onScrollToTop={() => window.scrollTo({ top: 0, behavior: 'smooth' })}
          onAvatarChange={setCustomAvatar}
          isPreviewMode={isPreviewMode}
        />
        <main className="max-w-4xl mx-auto px-4 pt-4 pb-6 space-y-6">
          {activeTab === 'stats' ? <StatsPageSkeleton /> : <TodayPageSkeleton />}
        </main>
      </div>
    );
  }

  return (
    <div 
      className="min-h-screen bg-background transition-all"
      style={{
        paddingTop: 'calc(max(16px, env(safe-area-inset-top, 0px), var(--tg-safe-area-inset-top, 0px), var(--tg-content-safe-area-inset-top, 0px)) + 40px)',
      }}
    >
      <Toaster 
        position="top-center" 
        richColors 
        toastOptions={{
          className: "rounded-2xl border-none shadow-xl backdrop-blur-xl bg-white/80 dark:bg-black/80 font-sans",
          style: {
            boxShadow: "0 10px 40px -10px rgba(0,0,0,0.1)",
          },
          duration: 3000,
        }}
      />
      
      {/* Navbar */}
      <Navbar1
        user={currentUser ? { ...currentUser, photoURL: customAvatar || currentUser.photoURL } : null}
        activeHabitsCount={activeHabits.length}
        onLogout={logout}
        onRequestSignIn={requestSignIn}
        onDeleteAll={handleDeleteAllHabits}
        onScrollToTop={() => window.scrollTo({ top: 0, behavior: 'smooth' })}
        onAvatarChange={setCustomAvatar}
        isPreviewMode={isPreviewMode}
      />

      <main className="max-w-4xl mx-auto px-4 pt-4 pb-6 space-y-6">
        {/* Daily Hero Section - Only show on Today tab */}
        {activeTab === 'today' && (
          <DailyHero 
            userName={currentUser?.displayName || 'User'}
            totalHabits={dailyProgress.totalGoodHabits}
            completedCount={dailyProgress.completedGoodCount}
            streak={maxActiveGoodStreak}
            goodCount={dailyProgress.completedGoodCount}
            badCount={dailyProgress.occurredBadCount}
          />
        )}

        {/* Main Content Tabs */}
        {activeTab !== 'stats' && (
          <Tabs value={activeTab} onValueChange={setActiveTab}>
            <TabsList className="grid w-full grid-cols-3">
              <TabsTrigger value="today">{t('tabs.today')}</TabsTrigger>
              <TabsTrigger value="good">{t('stats.goodHabits')}</TabsTrigger>
              <TabsTrigger value="bad">{t('stats.badHabits')}</TabsTrigger>
            </TabsList>

            {/* Today Tab */}
            <TabsContent value="today" className="space-y-4 mt-4 pb-32">
            <DateSelector
              selectedDate={selectedDate}
              onDateChange={setSelectedDate}
              todayStr={todayStr}
            />
            
            {activeHabits.length === 0 ? (
              <Suspense fallback={null}>
                <EmptyState
                  onAddHabit={() => {
                    setAddHabitType('good');
                    setIsAddDialogOpen(true);
                  }}
                  onAddFromTemplate={handleAddFromTemplate}
                />
              </Suspense>
            ) : allHabitsCompleted ? (
              <Suspense fallback={null}>
                <AllDoneState
                  totalHabits={dailyProgress.totalGoodHabits}
                  onViewGoodHabits={() => setActiveTab('good')}
                  onViewBadHabits={() => setActiveTab('bad')}
                />
              </Suspense>
            ) : (
              <div className="space-y-3">
                {goodHabitsToday.length > 0 && (
                  <div className="space-y-2">
                    <h3 className="text-sm font-semibold text-muted-foreground flex items-center gap-2">
                      <GoodHabitIcon className="h-4 w-4 text-emerald-500" />
                      {t('stats.goodHabits')}
                    </h3>
                    <div className="space-y-2">
                      {goodHabitsToday.map(habit => (
                        <MemoizedHabitCard
                          key={habit.id}
                          habit={habit}
                          isCompleted={getHabitLog(habit.id, selectedDate)}
                          stats={getHabitStats(habit.id, todayStr)}
                          recentLogs={getRecentHabitLogs(habit.id, 7, todayStr)}
                          onToggle={() => handleToggleHabit(habit.id, habit.name, habit.type)}
                          onUpdate={(updates) => handleUpdateHabit(habit.id, updates)}
                          onDelete={() => handleDeleteHabit(habit.id, habit.name)}
                          selectedDate={selectedDate}
                          todayStr={todayStr}
                          isDraggable={true}
                          onDragStart={handleDragStart}
                          onDragOver={handleDragOver}
                          onDrop={handleDrop}
                          isAnimating={animatingHabits.has(habit.id)}
                          hideAfterComplete={true}
                        />
                      ))}
                    </div>
                  </div>
                )}

                {badHabitsToday.length > 0 && (
                  <div className="space-y-2">
                    <h3 className="text-sm font-semibold text-muted-foreground flex items-center gap-2">
                      <BadHabitIcon className="h-4 w-4 text-rose-500" />
                      {t('stats.badHabits')}
                    </h3>
                    <div className="space-y-2">
                      {badHabitsToday.map(habit => (
                        <MemoizedHabitCard
                          key={habit.id}
                          habit={habit}
                          isCompleted={getHabitLog(habit.id, selectedDate)}
                          stats={getHabitStats(habit.id, todayStr)}
                          recentLogs={getRecentHabitLogs(habit.id, 7, todayStr)}
                          onToggle={() => handleToggleHabit(habit.id, habit.name, habit.type)}
                          onUpdate={(updates) => handleUpdateHabit(habit.id, updates)}
                          onDelete={() => handleDeleteHabit(habit.id, habit.name)}
                          selectedDate={selectedDate}
                          todayStr={todayStr}
                          isDraggable={true}
                          onDragStart={handleDragStart}
                          onDragOver={handleDragOver}
                          onDrop={handleDrop}
                          isAnimating={false}
                          hideAfterComplete={false}
                        />
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}
          </TabsContent>

          {/* Good Habits Tab */}
          <TabsContent value="good" className="space-y-4 mt-4 pb-32">
            <div className="flex justify-center px-4">
              <Card className="p-2.5 bg-emerald-50/50 border-emerald-100 dark:bg-emerald-950/30 dark:border-emerald-900/50 w-fit max-w-[90vw] sm:max-w-md">
                <p className="text-[11px] sm:text-xs text-emerald-800 dark:text-emerald-400 text-center sm:text-left leading-relaxed">
                  <GoodHabitIcon className="h-3.5 w-3.5 inline mr-1 -translate-y-[1px]" />
                  {t('emptyState.goodBanner')}
                </p>
              </Card>
            </div>

            {goodHabitsAll.length === 0 ? (
              <Card className="p-8 text-center flex flex-col items-center border-dashed">
                <p className="text-muted-foreground text-sm">{t('emptyState.noGoodHabits')}</p>
                <div className="mt-4 flex items-center gap-3 text-left max-w-xs p-3 rounded-xl bg-muted/40 border border-border/40">
                  <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-emerald-500/10 text-emerald-600 dark:text-emerald-400">
                    <GoodHabitIcon className="h-4 w-4" />
                  </div>
                  <div>
                    <p className="text-xs font-semibold text-foreground">{t('emptyState.clickPlusHint')}</p>
                    <p className="text-[10px] text-muted-foreground">{t('emptyState.toCreateGood')}</p>
                  </div>
                </div>
              </Card>
            ) : (
              <div className="space-y-2">
                {goodHabitsAll.map(habit => (
                  <MemoizedHabitCard
                    key={habit.id}
                    habit={habit}
                    isCompleted={getHabitLog(habit.id, selectedDate)}
                    stats={getHabitStats(habit.id, todayStr)}
                    recentLogs={getRecentHabitLogs(habit.id, 7, todayStr)}
                    onToggle={() => handleToggleHabit(habit.id, habit.name, habit.type)}
                    onUpdate={(updates) => handleUpdateHabit(habit.id, updates)}
                    onDelete={() => handleDeleteHabit(habit.id, habit.name)}
                    selectedDate={selectedDate}
                    todayStr={todayStr}
                    isAnimating={animatingHabits.has(habit.id)}
                  />
                ))}
              </div>
            )}
            
            {/* Add Good Habit Button removed - use Bottom Nav instead */}
          </TabsContent>

          {/* Bad Habits Tab */}
          <TabsContent value="bad" className="space-y-4 mt-4 pb-32">
            <div className="flex justify-center px-4">
              <Card className="p-2.5 bg-rose-50/50 border-rose-100 dark:bg-rose-950/30 dark:border-rose-900/50 w-fit max-w-[90vw] sm:max-w-md">
                <p className="text-[11px] sm:text-xs text-rose-800 dark:text-rose-400 text-center sm:text-left leading-relaxed">
                  <BadHabitIcon className="h-3.5 w-3.5 inline mr-1 -translate-y-[1px]" />
                  {t('emptyState.badBanner')}
                </p>
              </Card>
            </div>

            {badHabitsAll.length === 0 ? (
              <Card className="p-8 text-center flex flex-col items-center border-dashed">
                <p className="text-muted-foreground text-sm">{t('emptyState.noBadHabits')}</p>
                <div className="mt-4 flex items-center gap-3 text-left max-w-xs p-3 rounded-xl bg-muted/40 border border-border/40">
                  <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-rose-500/10 text-rose-600 dark:text-rose-400">
                    <BadHabitIcon className="h-4 w-4" />
                  </div>
                  <div>
                    <p className="text-xs font-semibold text-foreground">{t('emptyState.clickPlusHint')}</p>
                    <p className="text-[10px] text-muted-foreground">{t('emptyState.toCreateBad')}</p>
                  </div>
                </div>
              </Card>
            ) : (
              <div className="space-y-2">
                {badHabitsAll.map(habit => (
                  <MemoizedHabitCard
                    key={habit.id}
                    habit={habit}
                    isCompleted={getHabitLog(habit.id, selectedDate)}
                    stats={getHabitStats(habit.id, todayStr)}
                    recentLogs={getRecentHabitLogs(habit.id, 7, todayStr)}
                    onToggle={() => handleToggleHabit(habit.id, habit.name, habit.type)}
                    onUpdate={(updates) => handleUpdateHabit(habit.id, updates)}
                    onDelete={() => handleDeleteHabit(habit.id, habit.name)}
                    selectedDate={selectedDate}
                    todayStr={todayStr}
                    isAnimating={false}
                  />
                ))}
              </div>
            )}
            
            {/* Add Bad Habit Button removed - use Bottom Nav instead */}
          </TabsContent>
          </Tabs>
        )}

        {/* Stats Content - standalone without tabs wrapper */}
        {activeTab === 'stats' && (
          <div className="space-y-6 pb-32">
            <Suspense fallback={<StatsSkeleton />}>
              <StatsOverview
                habits={activeHabits}
                getHabitStats={getHabitStats}
                logs={logs}
                todayStr={todayStr}
              />
            </Suspense>

            <Card className="p-5 relative">
              <h2 className="text-sm font-medium mb-4">{t('stats.activityChart')}</h2>
              <Suspense fallback={<ShimmerSkeleton height="150px" borderRadius="6px" />}>
                <GitHubCalendar 
                  key={calendarKey} 
                  data={contributionData}
                  todayStr={todayStr}
                  onDayClick={(date) => setDayDetailPopup({ isOpen: true, date })}
                />
              </Suspense>
            </Card>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <Card className="p-4">
                <h3 className="text-sm font-medium mb-3">{t('stats.performanceSummary')}</h3>
                <div className="space-y-3">
                  <div className="flex items-center justify-between text-sm">
                    <span className="text-muted-foreground">{t('stats.totalHabits')}</span>
                    <span className="font-semibold">{activeHabits.length}</span>
                  </div>
                  <div className="flex items-center justify-between text-sm">
                    <span className="text-muted-foreground">{t('stats.goodHabits')}</span>
                    <span className="font-semibold text-emerald-600">
                      {activeHabits.filter(h => h.type === 'good').length}
                    </span>
                  </div>
                  <div className="flex items-center justify-between text-sm">
                    <span className="text-muted-foreground">{t('stats.badHabits')}</span>
                    <span className="font-semibold text-rose-600">
                      {activeHabits.filter(h => h.type === 'bad').length}
                    </span>
                  </div>
                </div>
              </Card>
            </div>
          </div>
        )}

      </main>

      {/* Add Habit Dialog */}
      <Suspense fallback={null}>
        <AddHabitDialog
          isOpen={isAddDialogOpen}
          onOpenChange={setIsAddDialogOpen}
          onAdd={handleAddHabit}
          defaultType={addHabitType}
        />
      </Suspense>


      {/* Day Detail Popup */}
      <Suspense fallback={null}>
        <DayDetailPopup
          isOpen={dayDetailPopup.isOpen}
          onClose={() => setDayDetailPopup({ isOpen: false, date: null })}
          detail={dayDetailPopup.date ? {
            date: dayDetailPopup.date,
            goodHabits: activeHabits
              .filter(h => h.type === 'good')
              .map(h => ({
                id: h.id,
                name: h.name,
                completed: logs.some(l => l.habitId === h.id && l.date === dayDetailPopup.date && l.completed)
              })),
            badHabits: activeHabits
              .filter(h => h.type === 'bad')
              .map(h => ({
                id: h.id,
                name: h.name,
                completed: logs.some(l => l.habitId === h.id && l.date === dayDetailPopup.date && l.completed)
              }))
          } : null}
        />
      </Suspense>

      {/* Floating Bottom Navigation */}
      <FloatingBottomNav
        activeTab={activeTab}
        onTabChange={(tab) => {
          setActiveTab(tab);
        }}
        onAddClick={() => {
          // If we are on bad habits tab, default to bad habit, else good
          setAddHabitType(activeTab === 'bad' ? 'bad' : 'good');
          setIsAddDialogOpen(true);
        }}
      />

      {/* Dev Mode Toggle Button (Development mode only) */}
      {import.meta.env.DEV && (
        <>
          {!isDevMode ? (
            <button
              onClick={() => setDevMode(true)}
              className="fixed bottom-28 right-4 z-[9999] px-3 py-1.5 rounded-full text-[10px] font-bold bg-purple-600 text-white shadow-xl hover:bg-purple-700 transition-colors pointer-events-auto"
              title="Enter Dev Mode with dummy data"
            >
              DEV
            </button>
          ) : (
            <button
              onClick={() => setDevMode(false)}
              className="fixed bottom-28 right-4 z-[9999] px-3 py-1.5 rounded-full text-[10px] font-bold bg-amber-600 text-white shadow-xl hover:bg-amber-700 transition-colors pointer-events-auto"
              title="Exit Dev Mode"
            >
              EXIT DEV
            </button>
          )}
        </>
      )}

      {/* Delete All Habits Confirmation Dialog */}
      <Dialog open={isDeleteAllDialogOpen} onOpenChange={setIsDeleteAllDialogOpen}>
        <DialogContent className="sm:max-w-[400px] rounded-2xl p-0 overflow-hidden border border-border/60 shadow-[0_0_0_1px_rgba(0,0,0,0.04),0_8px_24px_rgba(0,0,0,0.08)] dark:shadow-[0_0_0_1px_rgba(255,255,255,0.06),0_8px_24px_rgba(0,0,0,0.4)]">
          <div className="p-6">
            <div className="flex items-start gap-4">
              <div className="flex-shrink-0 w-12 h-12 rounded-full bg-rose-500/10 dark:bg-rose-500/20 flex items-center justify-center">
                <Trash2 className="w-5 h-5 text-rose-600 dark:text-rose-400" />
              </div>
              <div className="flex-1 pt-0.5">
                <DialogHeader className="text-left">
                  <DialogTitle className="text-lg font-semibold text-foreground">
                    Hapus Semua Kebiasaan?
                  </DialogTitle>
                  <DialogDescription className="text-sm text-muted-foreground leading-relaxed mt-1.5">
                    Tindakan ini tidak dapat dibatalkan. Seluruh data kebiasaan dan riwayatmu akan hilang permanen.
                  </DialogDescription>
                </DialogHeader>
              </div>
            </div>
          </div>

          <div className="flex items-center gap-3 px-6 pb-6 pt-0">
            <button
              onClick={() => setIsDeleteAllDialogOpen(false)}
              className="flex-1 py-2.5 px-4 rounded-xl text-sm font-medium bg-secondary hover:bg-secondary/80 text-secondary-foreground border border-border/40 transition-colors"
            >
              Batal
            </button>
            <button
              onClick={confirmDeleteAllHabits}
              className="flex-1 py-2.5 px-4 rounded-xl text-sm font-medium bg-rose-600 hover:bg-rose-700 text-white transition-colors"
            >
              Ya, Hapus Semua
            </button>
          </div>
        </DialogContent>
      </Dialog>

    </div>
  );
}

export default App;

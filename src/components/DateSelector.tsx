import { useMemo } from 'react';
import { Button } from '@/components/ui/button';
import { ChevronLeft, ChevronRight, Calendar } from 'lucide-react';
import { useLanguage } from '@/context/language-context';
import { addLocalDays, parseLocalDate, todayLocalStr } from '@/lib/date';

interface DateSelectorProps {
  selectedDate: string;
  onDateChange: (date: string) => void;
  todayStr?: string;
}

export function DateSelector({ selectedDate, onDateChange, todayStr }: DateSelectorProps) {
  const { t, language } = useLanguage();
  const effectiveToday = todayStr ?? todayLocalStr();

  const { displayDate, isToday, isAtOrAfterToday } = useMemo(() => {
    const date = parseLocalDate(selectedDate);
    const isToday = selectedDate === effectiveToday;
    const isAtOrAfterToday = selectedDate >= effectiveToday;

    const options: Intl.DateTimeFormatOptions = {
      weekday: 'long',
      year: 'numeric',
      month: 'long',
      day: 'numeric',
    };

    const localeStr = language === 'id' ? 'id-ID' : 'en-US';
    return {
      displayDate: Number.isNaN(date.getTime())
        ? selectedDate
        : date.toLocaleDateString(localeStr, options),
      isToday,
      isAtOrAfterToday,
    };
  }, [selectedDate, effectiveToday, language]);

  const goToPreviousDay = () => {
    const prev = addLocalDays(selectedDate, -1);
    if (prev) onDateChange(prev);
  };

  const goToNextDay = () => {
    const currentToday = todayLocalStr();
    if (selectedDate >= currentToday) return;
    const next = addLocalDays(selectedDate, 1);
    if (!next) return;
    onDateChange(next > currentToday ? currentToday : next);
  };

  const goToToday = () => {
    onDateChange(todayLocalStr());
  };

  return (
    <div className="flex items-center justify-between">
      <div className="flex items-center gap-2">
        <Button
          variant="outline"
          size="icon"
          onClick={goToPreviousDay}
          className="h-9 w-9"
          aria-label="Hari sebelumnya"
        >
          <ChevronLeft className="h-4 w-4" />
        </Button>

        <div className="flex items-center gap-2 px-3 py-2 bg-secondary rounded-lg min-w-[200px] justify-center">
          <Calendar className="h-4 w-4 text-muted-foreground" />
          <span className="text-sm font-medium">{displayDate}</span>
          {isToday && (
            <span className="text-[10px] bg-primary text-primary-foreground px-1.5 py-0.5 rounded">
              {t('dateSelector.today')}
            </span>
          )}
        </div>

        <Button
          variant="outline"
          size="icon"
          onClick={goToNextDay}
          disabled={isAtOrAfterToday}
          className="h-9 w-9"
          aria-label="Hari berikutnya"
        >
          <ChevronRight className="h-4 w-4" />
        </Button>
      </div>

      {!isToday && (
        <Button
          variant="ghost"
          size="sm"
          onClick={goToToday}
          className="text-sm"
        >
          {t('dateSelector.today')}
        </Button>
      )}
    </div>
  );
}

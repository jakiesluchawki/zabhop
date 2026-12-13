import { CalendarBlank, WarningCircle } from "@phosphor-icons/react";
import { parkCalendarFreshness } from "./parkCalendar.js";
import { OFFICIAL_PARK_CALENDAR_URL } from "./weather.js";
import { visitContext } from "./visitContext.js";

export function VisitStatus({ parkDay, dateKey, today, nowMinutes, calendar, loading = false }) {
  const context = visitContext(parkDay, { dateKey, today, nowMinutes });
  const Icon = context.tone === "warning" ? WarningCircle : CalendarBlank;
  return <aside className={`visit-status ${context.tone}`} role="status">
    <Icon size={22} weight="duotone" aria-hidden="true" />
    <div><strong>{loading ? "Sprawdzam kalendarz parku…" : context.title}</strong>
      <p>{loading ? "Na razie nie potwierdzamy godzin ani dostępności atrakcji." : context.detail}</p>
      <small>{parkCalendarFreshness(calendar).label} · <a href={parkDay?.sourceUrl || OFFICIAL_PARK_CALENDAR_URL} target="_blank" rel="noreferrer">Oficjalny kalendarz</a></small>
    </div>
  </aside>;
}

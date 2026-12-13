import { queueFreshness } from "./appUtils.js";

// Presentation rules shared by the forecast and the live itinerary. A weather
// score, an open calendar day and an operating ride are different facts.
export function visitContext(parkDay, { dateKey = parkDay?.date, today, nowMinutes = null } = {}) {
  if (dateKey && today && dateKey < today) return {
    state: "past", tone: "quiet", actionable: false,
    title: "Plan z minionej wizyty",
    detail: "Zachowujemy trasę i zaliczone punkty. Dzisiejsze kolejki nie opisują tego dnia; przed kolejną wizytą zmień datę.",
  };
  if (parkDay?.confirmed && parkDay.state === "closed") return {
    state: "closed", tone: "warning", actionable: false,
    title: "Tego dnia park jest zamknięty",
    detail: "Potwierdza to oficjalny kalendarz. Pogoda nie zmienia dostępności parku — wybierz inny termin.",
  };
  if (!parkDay?.confirmed || parkDay.state !== "open") return {
    state: "draft", tone: "warning", actionable: false,
    title: "To jeszcze szkic wizyty",
    detail: `${parkDay?.reason === "stale" ? "Kalendarz jest nieaktualny." : "Nie mamy potwierdzenia otwarcia w tym dniu."} Możesz przygotować trasę, ale godziny i dostępność atrakcji wymagają sprawdzenia przed wyjazdem.`,
  };
  const [hour, minute] = String(parkDay.closesAt).split(":").map(Number);
  if (dateKey === today && Number.isFinite(nowMinutes) && nowMinutes >= hour * 60 + minute) return {
    state: "ended", tone: "quiet", actionable: false,
    title: "Na dziś park już zakończył działanie",
    detail: `Oficjalne godziny: ${parkDay.opensAt}–${parkDay.closesAt}. Zapisana trasa pozostaje dostępna; na kolejną wizytę wybierz nową datę.`,
  };
  const seasonal = /winter|zimow/i.test(parkDay.title || "");
  return {
    state: seasonal ? "seasonal" : "open", tone: seasonal ? "warning" : "confirmed", actionable: true,
    title: `${parkDay.title || "Potwierdzone otwarcie"} · ${parkDay.opensAt}–${parkDay.closesAt}`,
    detail: seasonal
      ? "To sezon zimowy. Otwarcie parku nie oznacza dostępności wszystkich atrakcji. Sprawdź ofertę na miejscu."
      : "Godziny potwierdza kalendarz Energylandii. Dostępność pojedynczych atrakcji i pomiar wzrostu potwierdza obsługa na miejscu.",
  };
}

export function weatherHeadline(day) {
  if (day?.park?.confirmed && day.park.state === "closed") return "Park jest zamknięty.";
  if (day?.recommendation?.score == null) return day?.recommendation?.headline || "Brak uczciwego werdyktu.";
  if (!day?.park?.confirmed || day.park.state !== "open") return "Najpierw potwierdź termin.";
  if (/winter|zimow/i.test(day.park.title || "")) return day.recommendation.score >= 70
    ? "Pogoda sprzyja spacerowi."
    : day.recommendation.score >= 45 ? "Pogoda z planem B." : "Trudne warunki na zewnątrz.";
  return day.recommendation.headline;
}

export function temperatureRange(min, max) {
  if (!Number.isFinite(min) || !Number.isFinite(max)) return "—";
  const format = (value) => String(Math.round(value)).replace("-", "−");
  return Math.round(min) === Math.round(max) ? `${format(min)}°C` : `${format(min)} do ${format(max)}°C`;
}

export function queueWindow({ isToday = false, parkDay = null, nowMinutes = null } = {}) {
  if (!isToday) return { state: "estimate", label: "Kolejka: dopiero w dniu wizyty" };
  if (parkDay?.confirmed && parkDay.state === "closed") return { state: "outside-hours", label: "Park zamknięty · kolejki nie opisują wizyty" };
  if (parkDay?.confirmed && parkDay.state === "open" && Number.isFinite(nowMinutes)) {
    const minutes = (time) => String(time).split(":").map(Number).reduce((sum, part) => sum * 60 + part, 0);
    if (nowMinutes < minutes(parkDay.opensAt) || nowMinutes >= minutes(parkDay.closesAt)) return {
      state: "outside-hours", label: `Kolejki sprawdzimy w godzinach ${parkDay.opensAt}–${parkDay.closesAt}`,
    };
  }
  return null;
}

export function queueContext(queue, { plannedMinutes = null, now = Date.now(), ...options } = {}) {
  const unavailable = queueWindow(options);
  if (unavailable) return unavailable;
  const age = queueFreshness(queue?.updatedAt, now);
  if (queue?.freshness === "fresh" && queue.stale !== true && age.state === "fresh") {
    if (queue.isOpen === false) return { state: "closed", label: `Może być chwilowo niedostępna · ${age.label}` };
    if (queue.isOpen === true && Number.isFinite(queue.waitTime)) return {
      state: "live", label: `Kolejka: około ${queue.waitTime} min · ${age.label}`,
    };
  }
  return { state: "unknown", label: Number.isFinite(plannedMinutes)
    ? `W planie: ${plannedMinutes} min · brak świeżej kolejki`
    : "Brak świeżej kolejki · w planie jest rezerwa" };
}

export function keepStartedPlan(completedIds = []) {
  // Rebuilding from the morning could move completed rides, meals and show
  // anchors. During a visit refresh the evidence; replace one safe slot at a
  // time instead of silently rescheduling the group's history.
  return Array.isArray(completedIds) && completedIds.length > 0;
}

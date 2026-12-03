import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Location from 'expo-location';
import * as Battery from 'expo-battery';
import * as Crypto from 'expo-crypto';
import { Platform } from 'react-native';
import { api, ApiError, getToken, type Me, type Trip } from './api';
import { enqueuePoint, flushQueue, readQueue } from './queue';
import { DEFAULT_SCHEDULE, dueSlot, type Schedule } from './slots';
import { flushTrack, startTracking, stopTracking } from './tracking';
import { flushChat } from './chat';

/**
 * Один «цикл» работы в фоне. Его запускают: периодическая фоновая задача (раз в ~15 минут),
 * push от сервера в момент среза, открытие приложения. Цикл:
 * 1) запрашивает у сервера рейс по госномеру машины (если нет связи — берёт сохранённый);
 * 2) сообщает серверу состояние геолокации (для уведомления логисту);
 * 3) если наступил срез и точка не снята — снимает координаты и кладёт в очередь;
 * 4) отправляет очередь.
 * Постоянного слежения нет: GPS включается только в окне среза (п. 6.2).
 */

const STATE_KEY = 'reDriver.state.v1';
const ACCURACY_TARGET_M = 100;

export type LocationHealth = { permission: 'always' | 'when_in_use' | 'denied' | 'unknown'; servicesEnabled: boolean };

export interface LocalState {
  trip: Trip | null;
  plannedTrip: Trip | null;
  vehiclePlate: string | null;
  tracking: { enabled: boolean; intervalMinutes: number };
  schedule: Schedule;
  lastCapturedSlot: string | null;
  lastSentAt: string | null;
  lastReportedHealth: string | null;
  lastError: string | null;
  /** Непрочитанные сообщения логиста и быстрые ответы (из /me) */
  chatUnread: number;
  quickReplies: string[];
}

const EMPTY: LocalState = { trip: null, plannedTrip: null, vehiclePlate: null, tracking: { enabled: true, intervalMinutes: 5 }, schedule: DEFAULT_SCHEDULE, lastCapturedSlot: null, lastSentAt: null, lastReportedHealth: null, lastError: null, chatUnread: 0, quickReplies: [] };

export async function readState(): Promise<LocalState> {
  try {
    const raw = await AsyncStorage.getItem(STATE_KEY);
    return raw ? { ...EMPTY, ...JSON.parse(raw) } : EMPTY;
  } catch {
    return EMPTY;
  }
}

async function patchState(patch: Partial<LocalState>): Promise<LocalState> {
  const next = { ...(await readState()), ...patch };
  await AsyncStorage.setItem(STATE_KEY, JSON.stringify(next));
  return next;
}

export async function clearState(): Promise<void> {
  await AsyncStorage.removeItem(STATE_KEY);
}

export async function getLocationHealth(): Promise<LocationHealth> {
  const servicesEnabled = await Location.hasServicesEnabledAsync().catch(() => false);
  const bg = await Location.getBackgroundPermissionsAsync().catch(() => null);
  if (bg?.granted) return { permission: 'always', servicesEnabled };
  const fg = await Location.getForegroundPermissionsAsync().catch(() => null);
  if (fg?.granted) return { permission: 'when_in_use', servicesEnabled };
  if (fg && fg.status === 'denied') return { permission: 'denied', servicesEnabled };
  return { permission: 'unknown', servicesEnabled };
}

/** Применяет ответ /me: госномер, рейс машины и расписание. Если рейса «в пути» нет — передача не ведётся. */
export async function applyMe(me: Me): Promise<LocalState> {
  return patchState({
    trip: me.trip,
    plannedTrip: me.plannedTrip ?? null,
    vehiclePlate: me.driver.vehiclePlate ?? null,
    tracking: me.tracking ?? EMPTY.tracking,
    schedule: { slotHoursBishkek: me.schedule.slotHoursBishkek, windowMinutes: me.schedule.windowMinutes },
    ...(me.chat ? { chatUnread: me.chat.unread, quickReplies: me.chat.quickReplies } : {}),
  });
}

let running: Promise<LocalState> | null = null;

/** Защита от параллельного запуска (push и фоновая задача могут прийти одновременно) */
export function runCycle(reason: string): Promise<LocalState> {
  if (!running) running = doCycle(reason).finally(() => (running = null));
  return running;
}

async function doCycle(_reason: string): Promise<LocalState> {
  if (!(await getToken())) return readState();
  let state = await readState();

  try {
    state = await applyMe(await api.me());
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) return state; // вышли из учётки — ничего не делаем
    // нет связи — работаем по сохранённому рейсу
  }

  const health = await getLocationHealth();
  const healthKey = `${health.permission}:${health.servicesEnabled}`;
  if (state.trip && healthKey !== state.lastReportedHealth) {
    try {
      await api.locationStatus(health.permission, health.servicesEnabled);
      state = await patchState({ lastReportedHealth: healthKey });
    } catch {
      /* отправим в следующий раз */
    }
  }

  // Живой трек: включён, пока есть рейс и разрешение «Всегда»
  const trackOk = !!state.trip && state.tracking.enabled && health.permission === 'always' && health.servicesEnabled;
  try {
    if (trackOk) await startTracking(state.trip!.id, state.tracking.intervalMinutes);
    else if (!state.trip || !state.tracking.enabled) await stopTracking();
  } catch {
    /* из фона Android может не дать запустить сервис — запустится при открытии приложения */
  }
  await flushTrack().catch(() => {});

  const slot = state.trip ? dueSlot(new Date(), state.lastCapturedSlot, state.schedule) : null;
  if (slot && state.trip && health.servicesEnabled && health.permission !== 'denied' && health.permission !== 'unknown') {
    try {
      const fix = await getFix();
      const battery = await Battery.getBatteryLevelAsync().catch(() => -1);
      await enqueuePoint(AsyncStorage, {
        clientUuid: Crypto.randomUUID(),
        tripId: state.trip.id,
        lat: fix.coords.latitude,
        lon: fix.coords.longitude,
        accuracy: fix.coords.accuracy ?? null,
        recordedAt: new Date(fix.timestamp).toISOString(),
        battery: battery >= 0 ? Math.round(battery * 100) : null,
      });
      state = await patchState({ lastCapturedSlot: slot.toISOString(), lastError: null });
    } catch (e) {
      state = await patchState({ lastError: `Не удалось получить координаты: ${(e as Error).message}` });
    }
  }

  const res = await flushQueue(AsyncStorage, api.sendPoints);
  if (res.sent > 0) state = await patchState({ lastSentAt: new Date().toISOString() });
  if (res.tracking === false) {
    state = await patchState({ trip: null });
    await stopTracking().catch(() => {});
  }
  // Сообщения чата, которые ждали связи (файлы докачиваются и при открытом чате)
  await flushChat().catch(() => {});
  return state;
}

/** Получение координат с точностью до 100 м: до двух попыток, берём лучшую */
async function getFix(): Promise<Location.LocationObject> {
  let best: Location.LocationObject | null = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fix = await withTimeout(
        Location.getCurrentPositionAsync({ accuracy: Platform.OS === 'android' ? Location.Accuracy.High : Location.Accuracy.BestForNavigation }),
        60_000,
      );
      if (!best || (fix.coords.accuracy ?? Infinity) < (best.coords.accuracy ?? Infinity)) best = fix;
      if ((fix.coords.accuracy ?? Infinity) <= ACCURACY_TARGET_M) break;
    } catch {
      /* попробуем ещё раз */
    }
  }
  if (!best) {
    // Последняя известная точка не старше 10 минут — лучше, чем ничего
    best = await Location.getLastKnownPositionAsync({ maxAge: 10 * 60_000, requiredAccuracy: 500 });
  }
  if (!best) throw new Error('GPS не ответил');
  return best;
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('таймаут')), ms);
    p.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
  });
}

export async function pendingCount(): Promise<number> {
  return (await readQueue(AsyncStorage)).length;
}

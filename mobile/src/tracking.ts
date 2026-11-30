/**
 * Живой трек для логиста: приложение само, без действий водителя, отправляет местоположение
 * раз в N минут (по умолчанию 5, интервал задаёт логист в админ-панели).
 *
 * Android: системный сервис геолокации (foreground service) с постоянным уведомлением
 * «Рейс в пути» — только так Android даёт получать координаты каждые несколько минут в фоне.
 * iOS: фоновые обновления геолокации (UIBackgroundModes: location), синяя стрелка в статус-баре.
 *
 * Трек работает только пока водитель привязан к активному рейсу; после закрытия рейса сервис останавливается.
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Location from 'expo-location';
import * as TaskManager from 'expo-task-manager';
import * as Battery from 'expo-battery';
import * as Crypto from 'expo-crypto';
import { api } from './api';
import { enqueuePoints, flushQueue, readQueue, TRACK_QUEUE, type QueuedPoint } from './queue';
import { pickTrackPoints } from './trackFilter';

export const TRACK_TASK = 're-driver-track';
const TRACK_STATE_KEY = 'reDriver.trackState.v1';

interface TrackState {
  tripId: number | null;
  intervalMinutes: number;
  /** С каким интервалом сейчас запущен системный сервис */
  runningInterval: number | null;
  lastPointAt: string | null;
  lastSentAt: string | null;
}

const DEFAULT: TrackState = { tripId: null, intervalMinutes: 5, runningInterval: null, lastPointAt: null, lastSentAt: null };

export async function readTrackState(): Promise<TrackState> {
  try {
    const raw = await AsyncStorage.getItem(TRACK_STATE_KEY);
    return raw ? { ...DEFAULT, ...JSON.parse(raw) } : DEFAULT;
  } catch {
    return DEFAULT;
  }
}

async function patchTrackState(patch: Partial<TrackState>): Promise<TrackState> {
  const next = { ...(await readTrackState()), ...patch };
  await AsyncStorage.setItem(TRACK_STATE_KEY, JSON.stringify(next));
  return next;
}

TaskManager.defineTask<{ locations: Location.LocationObject[] }>(TRACK_TASK, async ({ data, error }) => {
  if (error || !data?.locations?.length) return;
  const st = await readTrackState();
  if (!st.tripId) return;
  // Система может присылать точки чаще заданного — оставляем не чаще одной за интервал
  const picked = pickTrackPoints(data.locations, st.lastPointAt, st.intervalMinutes);
  if (picked.length) {
    const battery = await Battery.getBatteryLevelAsync().catch(() => -1);
    const points: QueuedPoint[] = picked.map((l) => ({
      clientUuid: Crypto.randomUUID(),
      tripId: st.tripId!,
      lat: l.coords.latitude,
      lon: l.coords.longitude,
      accuracy: l.coords.accuracy ?? null,
      speed: l.coords.speed != null && l.coords.speed >= 0 ? Math.round(l.coords.speed * 3.6) : null,
      recordedAt: new Date(l.timestamp).toISOString(),
      battery: battery >= 0 ? Math.round(battery * 100) : null,
    }));
    await enqueuePoints(AsyncStorage, points, TRACK_QUEUE);
    await patchTrackState({ lastPointAt: points[points.length - 1].recordedAt });
  }
  await flushTrack();
});

let flushing: Promise<void> | null = null;

export function flushTrack(): Promise<void> {
  if (!flushing) {
    flushing = (async () => {
      const res = await flushQueue(AsyncStorage, api.sendTrack, TRACK_QUEUE, 200);
      if (res.sent > 0) await patchTrackState({ lastSentAt: new Date().toISOString() });
      if (res.intervalMinutes) await patchTrackState({ intervalMinutes: res.intervalMinutes });
      if (res.tracking === false) await stopTracking();
      else if (res.intervalMinutes && res.intervalMinutes !== (await readTrackState()).runningInterval) {
        // Логист поменял интервал — перезапускаем сервис с новым
        const st = await readTrackState();
        if (st.tripId) await startTracking(st.tripId, res.intervalMinutes).catch(() => {});
      }
    })().finally(() => (flushing = null));
  }
  return flushing;
}

/** Запуск трека. На Android 12+ сервис можно запустить только когда приложение на экране, поэтому вызываем при открытии приложения. */
export async function startTracking(tripId: number, intervalMinutes: number): Promise<void> {
  const running = await Location.hasStartedLocationUpdatesAsync(TRACK_TASK).catch(() => false);
  const st = await readTrackState();
  if (running && st.runningInterval === intervalMinutes && st.tripId === tripId) return;
  await patchTrackState({ tripId, intervalMinutes });
  if (running) await Location.stopLocationUpdatesAsync(TRACK_TASK).catch(() => {});
  const ms = intervalMinutes * 60_000;
  await Location.startLocationUpdatesAsync(TRACK_TASK, {
    accuracy: Location.Accuracy.High,
    timeInterval: ms,
    distanceInterval: 0,
    deferredUpdatesInterval: ms,
    pausesUpdatesAutomatically: false,
    activityType: Location.ActivityType.AutomotiveNavigation,
    showsBackgroundLocationIndicator: true,
    foregroundService: {
      notificationTitle: 'RE Driver: рейс в пути',
      notificationBody: 'Местоположение передаётся логисту автоматически',
      notificationColor: '#C8102E',
      killServiceOnDestroy: false,
    },
  });
  await patchTrackState({ runningInterval: intervalMinutes });
}

export async function stopTracking(): Promise<void> {
  if (await Location.hasStartedLocationUpdatesAsync(TRACK_TASK).catch(() => false)) {
    await Location.stopLocationUpdatesAsync(TRACK_TASK).catch(() => {});
  }
  await patchTrackState({ tripId: null, runningInterval: null });
}

export async function isTrackingRunning(): Promise<boolean> {
  return Location.hasStartedLocationUpdatesAsync(TRACK_TASK).catch(() => false);
}

export async function pendingTrackCount(): Promise<number> {
  return (await readQueue(AsyncStorage, TRACK_QUEUE)).length;
}

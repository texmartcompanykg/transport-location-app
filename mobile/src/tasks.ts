/**
 * Фоновые задачи. Модуль импортируется первым в index.ts: TaskManager требует, чтобы задачи
 * были определены на верхнем уровне, тогда ОС может запустить их, даже если приложение закрыто.
 *
 * Два независимых способа разбудить приложение в окне среза:
 * 1. Периодическая фоновая задача (WorkManager на Android, BGTaskScheduler на iOS) — не чаще раза в 15 минут.
 * 2. Data-push от сервера в момент среза (FCM high priority на Android проходит Doze; на iOS — silent push).
 * Оба вызывают один и тот же runCycle, повторная съёмка по одному срезу исключена.
 * Задача живого трека (каждые N минут) определена в ./tracking и подключается через ./capture.
 */
import * as TaskManager from 'expo-task-manager';
import * as BackgroundTask from 'expo-background-task';
import * as Notifications from 'expo-notifications';
import { Platform } from 'react-native';
import Constants from 'expo-constants';
import { runCycle } from './capture';
import { api } from './api';

export const PERIODIC_TASK = 're-driver-periodic';
export const PUSH_TASK = 're-driver-push';

TaskManager.defineTask(PERIODIC_TASK, async () => {
  try {
    await runCycle('periodic');
    return BackgroundTask.BackgroundTaskResult.Success;
  } catch {
    return BackgroundTask.BackgroundTaskResult.Failed;
  }
});

TaskManager.defineTask<Notifications.NotificationTaskPayload>(PUSH_TASK, async ({ data }) => {
  const payload = data && 'data' in data ? parsePayload(data.data) : null;
  if (payload?.type !== 'capture_location') return Notifications.BackgroundNotificationTaskResult.NoData;
  try {
    await runCycle('push');
    return Notifications.BackgroundNotificationTaskResult.NewData;
  } catch {
    return Notifications.BackgroundNotificationTaskResult.Failed;
  }
});

function parsePayload(d: { dataString?: string; [k: string]: unknown }): { type?: string } | null {
  if (typeof d.dataString === 'string') {
    try {
      return JSON.parse(d.dataString);
    } catch {
      return null;
    }
  }
  return d as { type?: string };
}

/** Регистрирует фоновые задачи и push-токен. Вызывается после входа и при каждом запуске. */
export async function registerBackgroundWork(): Promise<void> {
  const status = await BackgroundTask.getStatusAsync();
  if (status === BackgroundTask.BackgroundTaskStatus.Available && !(await TaskManager.isTaskRegisteredAsync(PERIODIC_TASK))) {
    await BackgroundTask.registerTaskAsync(PERIODIC_TASK, { minimumInterval: 15 });
  }
  if (!(await TaskManager.isTaskRegisteredAsync(PUSH_TASK))) {
    await Notifications.registerTaskAsync(PUSH_TASK);
  }
  try {
    // Expo push token: сервер шлёт через Expo Push Service, тот доставляет через FCM/APNs
    const projectId = Constants.expoConfig?.extra?.eas?.projectId as string | undefined;
    const token = await Notifications.getExpoPushTokenAsync(projectId ? { projectId } : undefined);
    await api.pushToken(token.data, Platform.OS === 'ios' ? 'ios' : 'android');
  } catch {
    /* без push приложение всё равно работает по периодической задаче */
  }
}

export async function unregisterBackgroundWork(): Promise<void> {
  await BackgroundTask.unregisterTaskAsync(PERIODIC_TASK).catch(() => {});
  await Notifications.unregisterTaskAsync(PUSH_TASK).catch(() => {});
}

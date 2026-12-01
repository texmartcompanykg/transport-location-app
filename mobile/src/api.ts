import Constants from 'expo-constants';
import * as SecureStore from 'expo-secure-store';
import type { QueuedPoint, PointResult } from './queue';
import type { Schedule } from './slots';

/** Адрес сервера: EXPO_PUBLIC_API_URL при сборке или extra.apiUrl в app.json */
export const API_URL: string = process.env.EXPO_PUBLIC_API_URL || (Constants.expoConfig?.extra?.apiUrl as string) || 'http://localhost:3000';

const TOKEN_KEY = 'reDriver.token';

export async function getToken(): Promise<string | null> {
  return SecureStore.getItemAsync(TOKEN_KEY);
}

export async function setToken(token: string | null): Promise<void> {
  if (token) await SecureStore.setItemAsync(TOKEN_KEY, token, { keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK });
  else await SecureStore.deleteItemAsync(TOKEN_KEY);
}

export class ApiError extends Error {
  constructor(public status: number, public code: string, message: string) {
    super(message);
  }
}

async function request<T>(method: string, path: string, body?: unknown, auth = true): Promise<T> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (auth) {
    const token = await getToken();
    if (!token) throw new ApiError(401, 'UNAUTHORIZED', 'Требуется вход');
    headers.Authorization = `Bearer ${token}`;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20_000);
  try {
    const res = await fetch(`${API_URL}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: controller.signal });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new ApiError(res.status, data.error ?? 'HTTP', data.message ?? `Ошибка сервера ${res.status}`);
    return data as T;
  } finally {
    clearTimeout(timer);
  }
}

export interface Trip {
  id: number;
  number: string;
  route: string;
  departureDate: string | null;
  vehiclePlate: string;
  status: string;
}

export interface Me {
  driver: { id: number; fullName: string; phone: string; vehiclePlate: string | null };
  /** Рейс «в пути», найденный сервером по госномеру машины; только для него идёт передача */
  trip: Trip | null;
  /** Запланированный рейс машины — водитель нажимает «Начать рейс» при выезде */
  plannedTrip: Trip | null;
  tracking: { enabled: boolean; intervalMinutes: number };
  schedule: Schedule & { previousSlot: string; nextSlot: string };
  serverTime: string;
}

export const api = {
  login: (phone: string, password: string) =>
    request<{ token: string; driver: Me['driver'] }>('POST', '/api/driver/login', { phone, password }, false),
  logout: () => request('POST', '/api/driver/logout'),
  me: () => request<Me>('GET', '/api/driver/me'),
  startTrip: () => request<Trip>('POST', '/api/driver/trip/start'),
  pushToken: (token: string, platform: 'android' | 'ios') => request('POST', '/api/driver/push-token', { token, platform }),
  locationStatus: (permission: 'always' | 'when_in_use' | 'denied' | 'unknown', servicesEnabled: boolean) =>
    request('POST', '/api/driver/location-status', { permission, servicesEnabled }),
  sendPoints: (points: QueuedPoint[]) =>
    request<{ results: PointResult[]; tracking: boolean }>('POST', '/api/driver/points', { points }),
  sendTrack: (points: QueuedPoint[]) =>
    request<{ results: PointResult[]; tracking: boolean; intervalMinutes: number }>('POST', '/api/driver/track', { points }),
};

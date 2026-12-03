/**
 * Чат с логистом: подготовка медиа (сжатие на телефоне), офлайн-очередь и отправка.
 * Логика очереди — в ./chatQueue, здесь только связка с React Native и Expo.
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Crypto from 'expo-crypto';
import * as Location from 'expo-location';
import { Directory, File, FileMode, Paths } from 'expo-file-system';
import { ImageManipulator, SaveFormat } from 'expo-image-manipulator';
import { Video } from 'react-native-compressor';
import { api } from './api';
import {
  enqueueMessage,
  flushOutbox,
  readOutbox,
  removeMessage,
  retryMessage,
  type ChatKind,
  type ChatTransport,
  type LocalFile,
  type OutgoingMessage,
} from './chatQueue';

const MB = 1024 * 1024;
export const CHAT_LIMITS = { photo: 15 * MB, video: 50 * MB, file: 25 * MB, voice: 10 * MB, voiceMaxSec: 300, videoMaxSec: 180, warnVideo: 20 * MB };

const outboxDir = () => new Directory(Paths.document, 'chat-outbox');

const transport: ChatTransport = {
  startUpload: (u) => api.chatStartUpload(u),
  putChunk: (id, offset, bytes) => api.chatPutChunk(id, offset, bytes),
  async readChunk(file, offset, length) {
    const handle = new File(file.uri).open(FileMode.ReadOnly);
    try {
      handle.offset = offset;
      return await handle.readBytes(length);
    } finally {
      handle.close();
    }
  },
  sendMessage: (m) => api.chatSend(m),
  async removeLocal(file) {
    const f = new File(file.uri);
    if (f.uri.startsWith(outboxDir().uri) && f.exists) f.delete();
  },
};

// ---------- подписка экрана чата на изменения очереди ----------
type Listener = () => void;
const listeners = new Set<Listener>();
const progress = new Map<string, number>();
export function onOutboxChange(l: Listener): () => void {
  listeners.add(l);
  return () => listeners.delete(l);
}
const emit = () => listeners.forEach((l) => l());

export function uploadProgress(clientUuid: string): number | undefined {
  return progress.get(clientUuid);
}

export async function outbox(): Promise<OutgoingMessage[]> {
  return readOutbox(AsyncStorage);
}

export async function flushChat() {
  try {
    return await flushOutbox(AsyncStorage, transport, {
      onProgress: (id, p) => {
        progress.set(id, p);
        emit();
      },
    });
  } finally {
    emit();
  }
}

export async function retry(clientUuid: string) {
  await retryMessage(AsyncStorage, clientUuid);
  emit();
  void flushChat().catch(() => {});
}

export async function discard(clientUuid: string) {
  const m = await removeMessage(AsyncStorage, clientUuid);
  if (m?.file) await transport.removeLocal!(m.file).catch(() => {});
  emit();
}

// ---------- отправка ----------

/** Последнее известное местоположение не старше 15 минут — прикладывается к сообщению для логиста (п. 12.2.1) */
async function recentLocation(): Promise<{ lat: number; lon: number } | null> {
  try {
    const perm = await Location.getForegroundPermissionsAsync();
    if (!perm.granted) return null;
    const p = await Location.getLastKnownPositionAsync({ maxAge: 15 * 60_000 });
    return p ? { lat: p.coords.latitude, lon: p.coords.longitude } : null;
  } catch {
    return null;
  }
}

export async function send(kind: ChatKind, input: { text?: string | null; file?: LocalFile | null; durationSec?: number | null; location?: { lat: number; lon: number } | null } = {}) {
  const loc = input.location ?? (await recentLocation());
  await enqueueMessage(AsyncStorage, {
    clientUuid: Crypto.randomUUID(),
    kind,
    text: input.text?.trim() || null,
    file: input.file ?? null,
    uploadId: input.file ? Crypto.randomUUID().replace(/-/g, '') : null,
    durationSec: input.durationSec ?? null,
    lat: loc?.lat ?? null,
    lon: loc?.lon ?? null,
    sentAt: new Date().toISOString(),
  });
  emit();
  void flushChat().catch(() => {});
}

/** «Моё местоположение»: свежие координаты, а не последние известные */
export async function sendMyLocation() {
  const perm = await Location.getForegroundPermissionsAsync();
  if (!perm.granted) throw new Error('Нет разрешения на геолокацию');
  const p = await Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.High });
  await send('location', { location: { lat: p.coords.latitude, lon: p.coords.longitude } });
}

// ---------- подготовка файлов ----------

/** Копия в папку приложения: файл из кэша камеры или выбора может исчезнуть, пока сообщение ждёт связи */
function keep(uri: string, name: string, mime: string): LocalFile {
  const dir = outboxDir();
  if (!dir.exists) dir.create({ intermediates: true });
  const target = new File(dir, `${Date.now()}-${name.replace(/[^\p{L}\p{N}._-]+/gu, '_')}`);
  new File(uri).copySync(target);
  return { uri: target.uri, name, mime, size: target.size };
}

/** Фото: до 1600 px по длинной стороне, JPEG ~75% — обычно 200–500 КБ */
export async function preparePhoto(uri: string): Promise<LocalFile> {
  const img = await ImageManipulator.manipulate(uri, { maxWidth: 1600, maxHeight: 1600 }).renderAsync();
  const out = await img.saveAsync({ format: SaveFormat.JPEG, compress: 0.75 });
  const f = keep(out.uri, `photo-${stamp()}.jpg`, 'image/jpeg');
  if (f.size > CHAT_LIMITS.photo) throw new Error('Фото слишком большое');
  return f;
}

/** Видео: сжатие до 720p (~1,5 Мбит/с), 3 минуты ≈ 35 МБ */
export async function prepareVideo(uri: string, onProgress?: (p: number) => void): Promise<LocalFile> {
  const out = await Video.compress(uri, { compressionMethod: 'manual', maxSize: 1280, bitrate: 1_500_000 }, onProgress);
  const f = keep(out, `video-${stamp()}.mp4`, 'video/mp4');
  if (f.size > CHAT_LIMITS.video) {
    await transport.removeLocal!(f);
    throw new Error('Видео больше 50 МБ даже после сжатия. Снимите покороче.');
  }
  return f;
}

export function prepareVoice(uri: string): LocalFile {
  return keep(uri, `voice-${stamp()}.m4a`, 'audio/mp4');
}

export function prepareDocument(asset: { uri: string; name: string; mimeType?: string | null; size?: number | null }): LocalFile {
  if ((asset.size ?? 0) > CHAT_LIMITS.file) throw new Error('Файл больше 25 МБ');
  const f = keep(asset.uri, asset.name, asset.mimeType || 'application/octet-stream');
  if (f.size > CHAT_LIMITS.file) {
    void transport.removeLocal!(f);
    throw new Error('Файл больше 25 МБ');
  }
  return f;
}

function stamp() {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

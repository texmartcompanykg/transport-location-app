import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  AppState,
  FlatList,
  Image,
  KeyboardAvoidingView,
  Linking,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  Text,
  TextInput,
  View,
} from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as ImagePicker from 'expo-image-picker';
import * as DocumentPicker from 'expo-document-picker';
import {
  AudioQuality,
  IOSOutputFormat,
  createAudioPlayer,
  requestRecordingPermissionsAsync,
  setAudioModeAsync,
  useAudioRecorder,
  type AudioPlayer,
  type RecordingOptions,
} from 'expo-audio';
import { VideoView, useVideoPlayer } from 'expo-video';
import { api, fileUrl, type ChatMessage } from '../api';
import { CHAT_LIMITS, discard, flushChat, onOutboxChange, outbox, prepareDocument, preparePhoto, prepareVideo, prepareVoice, retry, send, sendMyLocation, uploadProgress } from '../chat';
import type { OutgoingMessage } from '../chatQueue';
import { colors, s } from '../theme';

/** Голосовые: AAC моно 32 кбит/с — около 1 МБ за 5 минут, разборчиво и быстро уходит по плохой связи */
const VOICE: RecordingOptions = {
  extension: '.m4a',
  sampleRate: 22050,
  numberOfChannels: 1,
  bitRate: 32000,
  android: { outputFormat: 'mpeg4', audioEncoder: 'aac' },
  ios: { outputFormat: IOSOutputFormat.MPEG4AAC, audioQuality: AudioQuality.MEDIUM },
  web: { mimeType: 'audio/webm', bitsPerSecond: 32000 },
};

const CACHE_KEY = 'reDriver.chatCache.v1';
const POLL_MS = 8000;

type Row = { key: string; server?: ChatMessage; pending?: OutgoingMessage };

export function ChatScreen({ onBack, quickReplies }: { onBack: () => void; quickReplies: string[] }) {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [pending, setPending] = useState<OutgoingMessage[]>([]);
  const [replies, setReplies] = useState(quickReplies);
  const [text, setText] = useState('');
  const [loading, setLoading] = useState(true);
  const [offline, setOffline] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [viewer, setViewer] = useState<{ kind: 'photo' | 'video'; uri: string } | null>(null);
  const [noMore, setNoMore] = useState(false);
  const messagesRef = useRef<ChatMessage[]>([]);
  messagesRef.current = messages;

  const save = useCallback((list: ChatMessage[]) => {
    setMessages(list);
    void AsyncStorage.setItem(CACHE_KEY, JSON.stringify(list.slice(-100))).catch(() => {});
  }, []);

  // Новые сообщения и статусы «прочитано»; при открытом чате сообщения логиста сразу отмечаются прочитанными
  const poll = useCallback(async () => {
    try {
      const cur = messagesRef.current;
      const lastId = cur.length ? cur[cur.length - 1].id : undefined;
      const r = await api.chat(lastId !== undefined ? { afterId: lastId } : {});
      setReplies(r.quickReplies);
      let next = lastId !== undefined ? [...cur, ...r.messages.filter((m) => !cur.some((x) => x.id === m.id))] : r.messages;
      if (next.length && lastId !== undefined) {
        const st = await api.chatStatuses(next[0].id);
        const byId = new Map(st.map((x) => [x.id, x]));
        next = next.map((m) => {
          const x = byId.get(m.id);
          return x ? { ...m, readAt: x.readAt, deleted: !!x.deleted, text: x.deleted ? null : m.text, file: x.deleted ? null : m.file } : m;
        });
      }
      save(next);
      if (next.some((m) => m.direction === 'out' && !m.readAt) && AppState.currentState === 'active') await api.chatRead();
      setOffline(false);
    } catch {
      setOffline(true);
    } finally {
      setLoading(false);
    }
  }, [save]);

  const loadPending = useCallback(async () => setPending(await outbox()), []);

  useEffect(() => {
    void (async () => {
      const cached = await AsyncStorage.getItem(CACHE_KEY).catch(() => null);
      if (cached) {
        setMessages(JSON.parse(cached));
        setLoading(false);
      }
      await loadPending();
      await poll();
      void flushChat().catch(() => {});
    })();
    const off = onOutboxChange(() => {
      void loadPending();
      void poll();
    });
    const timer = setInterval(() => AppState.currentState === 'active' && void poll(), POLL_MS);
    const sub = AppState.addEventListener('change', (st) => {
      if (st === 'active') {
        void poll();
        void flushChat().catch(() => {});
      }
    });
    return () => {
      off();
      clearInterval(timer);
      sub.remove();
    };
  }, [poll, loadPending]);

  const loadOlder = useCallback(async () => {
    const cur = messagesRef.current;
    if (noMore || !cur.length) return;
    try {
      const r = await api.chat({ beforeId: cur[0].id });
      if (!r.messages.length) setNoMore(true);
      else setMessages([...r.messages, ...messagesRef.current]);
    } catch {
      /* нет связи */
    }
  }, [noMore]);

  // Список снизу вверх: новые внизу. Неотправленные — после отправленных, в порядке отправки
  const rows: Row[] = useMemo(() => {
    const sentUuids = new Set(messages.map((m) => m.clientUuid));
    const all: Row[] = [
      ...messages.map((m) => ({ key: `s${m.id}`, server: m })),
      ...pending.filter((p) => !sentUuids.has(p.clientUuid)).map((p) => ({ key: `p${p.clientUuid}`, pending: p })),
    ];
    return all.reverse();
  }, [messages, pending]);

  const sendText = async (t: string) => {
    const value = t.trim();
    if (!value) return;
    setText('');
    await send('text', { text: value });
  };

  // ---------- вложения ----------
  async function withBusy(label: string, fn: () => Promise<void>) {
    setBusy(label);
    try {
      await fn();
    } catch (e) {
      Alert.alert('Не удалось отправить', (e as Error).message);
    } finally {
      setBusy(null);
    }
  }

  async function cameraAllowed() {
    const p = await ImagePicker.requestCameraPermissionsAsync();
    if (p.granted) return true;
    permissionDenied('камере', 'Чтобы снимать фото и видео для логиста, разрешите доступ к камере в настройках телефона.', p.canAskAgain);
    return false;
  }

  const takePhoto = () =>
    withBusy('Сжимаем фото…', async () => {
      if (!(await cameraAllowed())) return;
      const r = await ImagePicker.launchCameraAsync({ mediaTypes: ['images'], quality: 0.9 });
      if (r.canceled) return;
      const caption = text.trim();
      setText('');
      await send('photo', { file: await preparePhoto(r.assets[0].uri), text: caption });
    });

  const takeVideo = () =>
    withBusy('Сжимаем видео…', async () => {
      if (!(await cameraAllowed())) return;
      const r = await ImagePicker.launchCameraAsync({
        mediaTypes: ['videos'],
        videoMaxDuration: CHAT_LIMITS.videoMaxSec,
        videoQuality: ImagePicker.UIImagePickerControllerQualityType.IFrame1280x720,
      });
      if (r.canceled) return;
      await sendVideo(r.assets[0]);
    });

  async function sendVideo(asset: ImagePicker.ImagePickerAsset) {
    if (asset.duration && asset.duration / 1000 > CHAT_LIMITS.videoMaxSec + 1) throw new Error('Видео длиннее 3 минут. Снимите покороче.');
    const file = await prepareVideo(asset.uri, (p) => setBusy(`Сжимаем видео… ${Math.round(p * 100)}%`));
    if (file.size > CHAT_LIMITS.warnVideo) {
      const ok = await confirm(`Видео ${(file.size / 1048576).toFixed(0)} МБ`, 'На мобильном интернете отправка займёт время и трафик. Отправить?');
      if (!ok) return;
    }
    const caption = text.trim();
    setText('');
    await send('video', { file, text: caption, durationSec: asset.duration ? Math.round(asset.duration / 1000) : null });
  }

  // Галерея открывается системным выбором: разрешение на доступ ко всем фото не нужно
  const pickGallery = () =>
    withBusy('Готовим…', async () => {
      const r = await ImagePicker.launchImageLibraryAsync({ mediaTypes: ['images', 'videos'], allowsMultipleSelection: true, selectionLimit: 10, quality: 0.9 });
      if (r.canceled) return;
      const caption = text.trim();
      setText('');
      for (const [i, a] of r.assets.entries()) {
        if (a.type === 'video') await sendVideo(a);
        else await send('photo', { file: await preparePhoto(a.uri), text: i === 0 ? caption : null });
      }
    });

  const pickFile = () =>
    withBusy('Готовим файл…', async () => {
      const r = await DocumentPicker.getDocumentAsync({ copyToCacheDirectory: true, multiple: false });
      if (r.canceled) return;
      const caption = text.trim();
      setText('');
      await send('file', { file: prepareDocument(r.assets[0]), text: caption });
    });

  const shareLocation = () => withBusy('Определяем местоположение…', sendMyLocation);

  function attachMenu() {
    Alert.alert('Отправить логисту', undefined, [
      { text: 'Сделать фото', onPress: takePhoto },
      { text: 'Снять видео (до 3 мин)', onPress: takeVideo },
      { text: 'Фото или видео из галереи', onPress: pickGallery },
      { text: 'Файл (PDF, документ)', onPress: pickFile },
      { text: 'Моё местоположение', onPress: shareLocation },
      { text: 'Отмена', style: 'cancel' },
    ]);
  }

  // ---------- голосовое: удерживать кнопку ----------
  const recorder = useAudioRecorder(VOICE);
  const [recording, setRecording] = useState<number | null>(null);
  const recStart = useRef(0);
  const recTimer = useRef<ReturnType<typeof setInterval> | null>(null);

  const isRecording = useRef(false);
  const holding = useRef(false);

  async function startVoice() {
    holding.current = true;
    const p = await requestRecordingPermissionsAsync();
    if (!p.granted) {
      holding.current = false;
      permissionDenied('микрофону', 'Чтобы записывать голосовые сообщения, разрешите доступ к микрофону в настройках телефона. Текст, фото и файлы работают и без него.', p.canAskAgain);
      return;
    }
    // Первое разрешение показывает системное окно: кнопку уже отпустили, запись не начинаем
    if (!holding.current) return;
    await setAudioModeAsync({ allowsRecording: true, playsInSilentMode: true });
    await recorder.prepareToRecordAsync();
    recorder.record({ forDuration: CHAT_LIMITS.voiceMaxSec });
    isRecording.current = true;
    recStart.current = Date.now();
    setRecording(0);
    recTimer.current = setInterval(() => setRecording(Math.floor((Date.now() - recStart.current) / 1000)), 250);
    if (!holding.current) await stopVoice();
  }

  async function stopVoice() {
    holding.current = false;
    if (!isRecording.current) return;
    isRecording.current = false;
    if (recTimer.current) clearInterval(recTimer.current);
    recTimer.current = null;
    setRecording(null);
    const secs = (Date.now() - recStart.current) / 1000;
    await recorder.stop().catch(() => {});
    await setAudioModeAsync({ allowsRecording: false, playsInSilentMode: true }).catch(() => {});
    if (!recorder.uri) return;
    if (secs < 1) {
      Alert.alert('Слишком коротко', 'Удерживайте кнопку микрофона, пока говорите, и отпустите, чтобы отправить.');
      return;
    }
    await withBusy('Готовим голосовое…', async () => send('voice', { file: prepareVoice(recorder.uri!), durationSec: Math.round(Math.min(secs, CHAT_LIMITS.voiceMaxSec)) }));
  }

  return (
    <KeyboardAvoidingView style={s.screen} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
      <View style={st.header}>
        <Pressable onPress={onBack} hitSlop={12} style={{ paddingVertical: 6 }}>
          <Text style={[s.text, { color: colors.accent }]}>‹ Рейс</Text>
        </Pressable>
        <Text style={s.h2}>Логист</Text>
        <View style={{ width: 60 }} />
      </View>
      {offline && <Text style={st.offline}>Нет связи. Сообщения уйдут, когда появится интернет.</Text>}

      {loading ? (
        <ActivityIndicator style={{ flex: 1 }} />
      ) : (
        <FlatList
          inverted
          data={rows}
          keyExtractor={(r) => r.key}
          contentContainerStyle={{ padding: 12, gap: 8 }}
          onEndReached={loadOlder}
          onEndReachedThreshold={0.3}
          ListEmptyComponent={<Text style={[s.muted, { textAlign: 'center', transform: [{ scaleY: -1 }] }]}>Напишите логисту: текст, голосовое, фото, видео или файл.</Text>}
          renderItem={({ item }) => (item.server ? <Bubble m={item.server} onOpen={setViewer} /> : <PendingBubble m={item.pending!} />)}
        />
      )}

      {!!replies.length && (
        <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ flexGrow: 0 }} contentContainerStyle={{ gap: 8, paddingHorizontal: 12, paddingVertical: 6 }}>
          {replies.map((r) => (
            <Pressable key={r} style={st.chip} onPress={() => void sendText(r)}>
              <Text style={st.chipText}>{r}</Text>
            </Pressable>
          ))}
        </ScrollView>
      )}

      {busy && <Text style={[s.muted, { paddingHorizontal: 12 }]}>{busy}</Text>}
      {/* Кнопка микрофона одна и та же во время записи: иначе отпускание пальца не дойдёт до неё */}
      <View style={st.composer}>
        {recording !== null ? (
          <Text style={[s.text, { flex: 1, color: colors.accent, paddingVertical: 12 }]}>● Запись {fmt(recording)} — отпустите, чтобы отправить</Text>
        ) : (
          <>
            <Pressable onPress={attachMenu} style={st.round} disabled={!!busy} accessibilityLabel="Прикрепить">
              <Text style={[st.roundText, { color: colors.text }]}>＋</Text>
            </Pressable>
            <TextInput style={st.input} value={text} onChangeText={setText} placeholder="Сообщение" multiline maxLength={4000} />
          </>
        )}
        {text.trim() && recording === null ? (
          <Pressable key="send" onPress={() => void sendText(text)} style={[st.round, { backgroundColor: colors.accent }]} accessibilityLabel="Отправить">
            <Text style={st.roundText}>➤</Text>
          </Pressable>
        ) : (
          <Pressable
            key="mic"
            onPressIn={() => void startVoice().catch((e) => Alert.alert('Микрофон', (e as Error).message))}
            onPressOut={() => void stopVoice()}
            style={[st.round, { backgroundColor: colors.accent }, recording !== null && { transform: [{ scale: 1.25 }] }]}
            accessibilityLabel="Удерживайте для записи голосового"
          >
            <Text style={st.roundText}>🎤</Text>
          </Pressable>
        )}
      </View>

      <Modal visible={!!viewer} animationType="fade" onRequestClose={() => setViewer(null)}>
        <View style={{ flex: 1, backgroundColor: '#000', justifyContent: 'center' }}>
          {viewer?.kind === 'photo' && <Image source={{ uri: viewer.uri }} style={{ flex: 1 }} resizeMode="contain" />}
          {viewer?.kind === 'video' && <VideoPlayerView uri={viewer.uri} />}
          <Pressable onPress={() => setViewer(null)} style={st.close}>
            <Text style={{ color: '#fff', fontSize: 17 }}>Закрыть</Text>
          </Pressable>
        </View>
      </Modal>
    </KeyboardAvoidingView>
  );
}

function VideoPlayerView({ uri }: { uri: string }) {
  const player = useVideoPlayer(uri, (p) => p.play());
  return <VideoView player={player} style={{ flex: 1 }} nativeControls contentFit="contain" />;
}

// Один проигрыватель голосовых на весь чат
let voicePlayer: AudioPlayer | null = null;
let voicePlaying: string | null = null;

function VoiceButton({ uri, duration }: { uri: string; duration: number | null }) {
  const [playing, setPlaying] = useState(false);
  useEffect(() => {
    const t = setInterval(() => setPlaying(voicePlaying === uri && !!voicePlayer?.playing), 400);
    return () => clearInterval(t);
  }, [uri]);
  const toggle = async () => {
    if (voicePlaying === uri && voicePlayer?.playing) {
      voicePlayer.pause();
      return;
    }
    await setAudioModeAsync({ playsInSilentMode: true, allowsRecording: false }).catch(() => {});
    if (!voicePlayer) voicePlayer = createAudioPlayer(uri);
    else if (voicePlaying !== uri) voicePlayer.replace(uri);
    else if (voicePlayer.currentTime >= (voicePlayer.duration || 0) - 0.2) await voicePlayer.seekTo(0);
    voicePlaying = uri;
    voicePlayer.play();
  };
  return (
    <Pressable onPress={() => void toggle()} style={st.voice}>
      <Text style={{ fontSize: 18 }}>{playing ? '⏸' : '▶️'}</Text>
      <Text style={s.text}>Голосовое {duration ? fmt(duration) : ''}</Text>
    </Pressable>
  );
}

function Bubble({ m, onOpen }: { m: ChatMessage; onOpen: (v: { kind: 'photo' | 'video'; uri: string }) => void }) {
  const mine = m.direction === 'in'; // in — от водителя, то есть «моё»
  const url = m.file?.url ? fileUrl(m.file.url) : null;
  return (
    <View style={[st.bubble, mine ? st.mine : st.theirs]}>
      {!mine && m.logist && <Text style={st.author}>{m.logist.fullName}</Text>}
      {m.deleted ? (
        <Text style={[s.muted, { fontStyle: 'italic' }]}>Сообщение удалено</Text>
      ) : (
        <>
          {m.file && !url && <Text style={s.muted}>Файл удалён по сроку хранения</Text>}
          {m.kind === 'photo' && url && (
            <Pressable onPress={() => onOpen({ kind: 'photo', uri: url })}>
              <Image source={{ uri: url }} style={st.photo} resizeMode="cover" />
            </Pressable>
          )}
          {m.kind === 'video' && url && (
            <Pressable onPress={() => onOpen({ kind: 'video', uri: url })} style={st.voice}>
              <Text style={{ fontSize: 18 }}>🎬</Text>
              <Text style={s.text}>Видео {m.durationSec ? fmt(m.durationSec) : ''}</Text>
            </Pressable>
          )}
          {m.kind === 'voice' && url && <VoiceButton uri={url} duration={m.durationSec} />}
          {m.kind === 'file' && url && (
            <Pressable onPress={() => Linking.openURL(url)} style={st.voice}>
              <Text style={{ fontSize: 18 }}>📄</Text>
              <Text style={[s.text, { flexShrink: 1, textDecorationLine: 'underline' }]}>
                {m.file!.name} · {size(m.file!.size)}
              </Text>
            </Pressable>
          )}
          {m.kind === 'location' && m.location && (
            <Pressable onPress={() => Linking.openURL(`https://www.openstreetmap.org/?mlat=${m.location!.lat}&mlon=${m.location!.lon}#map=13/${m.location!.lat}/${m.location!.lon}`)}>
              <Text style={[s.text, { textDecorationLine: 'underline' }]}>📍 Моё местоположение</Text>
            </Pressable>
          )}
          {!!m.text && <Text style={s.text}>{m.text}</Text>}
        </>
      )}
      <Text style={st.meta}>
        {time(m.sentAt)}
        {mine ? (m.readAt ? '  ✓✓' : '  ✓') : ''}
      </Text>
    </View>
  );
}

function PendingBubble({ m }: { m: OutgoingMessage }) {
  const p = uploadProgress(m.clientUuid) ?? m.progress ?? 0;
  const label = { text: '', voice: 'Голосовое', photo: 'Фото', video: 'Видео', file: m.file?.name ?? 'Файл', location: '📍 Местоположение' }[m.kind];
  return (
    <View style={[st.bubble, st.mine, { opacity: m.status === 'failed' ? 1 : 0.75 }]}>
      {m.kind === 'photo' && m.file && <Image source={{ uri: m.file.uri }} style={st.photo} resizeMode="cover" />}
      {m.kind !== 'text' && m.kind !== 'photo' && <Text style={s.text}>{label}{m.durationSec ? ` ${fmt(m.durationSec)}` : ''}</Text>}
      {!!m.text && <Text style={s.text}>{m.text}</Text>}
      {m.status === 'failed' ? (
        <View style={{ gap: 6 }}>
          <Text style={[s.muted, { color: colors.accent }]}>Не отправлено{m.error ? `: ${m.error}` : ''}</Text>
          <View style={{ flexDirection: 'row', gap: 16 }}>
            <Pressable onPress={() => void retry(m.clientUuid)}>
              <Text style={{ color: colors.accent, fontWeight: '600' }}>Повторить</Text>
            </Pressable>
            <Pressable onPress={() => void discard(m.clientUuid)}>
              <Text style={{ color: colors.muted }}>Удалить</Text>
            </Pressable>
          </View>
        </View>
      ) : (
        <View style={{ flexDirection: 'row', justifyContent: 'space-between', gap: 12 }}>
          <Pressable
            onPress={() =>
              Alert.alert('Удалить неотправленное сообщение?', undefined, [
                { text: 'Отмена', style: 'cancel' },
                { text: 'Удалить', style: 'destructive', onPress: () => void discard(m.clientUuid) },
              ])
            }
          >
            <Text style={[st.meta, { textAlign: 'left' }]}>отменить</Text>
          </Pressable>
          <Text style={st.meta}>
            🕓 {m.file ? `${Math.round(p * 100)}%` : 'отправляется'} · {time(m.sentAt)}
          </Text>
        </View>
      )}
    </View>
  );
}

function permissionDenied(what: string, why: string, canAskAgain: boolean) {
  Alert.alert(`Нет доступа к ${what}`, why, canAskAgain ? [{ text: 'Понятно' }] : [{ text: 'Отмена', style: 'cancel' }, { text: 'Открыть настройки', onPress: () => Linking.openSettings() }]);
}

function confirm(title: string, message: string): Promise<boolean> {
  return new Promise((resolve) =>
    Alert.alert(title, message, [
      { text: 'Отмена', style: 'cancel', onPress: () => resolve(false) },
      { text: 'Отправить', onPress: () => resolve(true) },
    ]),
  );
}

const fmt = (sec: number) => `${Math.floor(sec / 60)}:${String(Math.round(sec % 60)).padStart(2, '0')}`;
const size = (b: number) => (b > 1048576 ? `${(b / 1048576).toFixed(1)} МБ` : `${Math.max(1, Math.round(b / 1024))} КБ`);
function time(iso: string) {
  const d = new Date(iso);
  const p = (n: number) => String(n).padStart(2, '0');
  const today = new Date().toDateString() === d.toDateString();
  return today ? `${p(d.getHours())}:${p(d.getMinutes())}` : `${p(d.getDate())}.${p(d.getMonth() + 1)} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

const st = {
  header: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingHorizontal: 16, paddingTop: 52, paddingBottom: 10, backgroundColor: '#fff', borderBottomWidth: 1, borderColor: colors.line },
  offline: { backgroundColor: colors.warnBg, color: colors.warn, padding: 8, textAlign: 'center', fontSize: 14 },
  bubble: { maxWidth: '82%', borderRadius: 14, padding: 10, gap: 6, borderWidth: 1 },
  mine: { alignSelf: 'flex-end', backgroundColor: '#FDECEE', borderColor: '#F6C9CF' },
  theirs: { alignSelf: 'flex-start', backgroundColor: '#fff', borderColor: colors.line },
  author: { fontSize: 13, color: colors.muted, fontWeight: '600' },
  meta: { fontSize: 12, color: colors.muted, textAlign: 'right' },
  photo: { width: 220, height: 220, borderRadius: 10, backgroundColor: colors.line },
  voice: { flexDirection: 'row', alignItems: 'center', gap: 8, minHeight: 36 },
  chip: { borderWidth: 1, borderColor: colors.line, backgroundColor: '#fff', borderRadius: 999, paddingHorizontal: 14, paddingVertical: 8 },
  chipText: { fontSize: 15, color: colors.text },
  composer: { flexDirection: 'row', alignItems: 'flex-end', gap: 8, padding: 10, paddingBottom: Platform.OS === 'ios' ? 28 : 12, backgroundColor: '#fff', borderTopWidth: 1, borderColor: colors.line },
  input: { flex: 1, maxHeight: 120, minHeight: 44, backgroundColor: colors.bg, borderRadius: 22, paddingHorizontal: 16, paddingTop: 11, paddingBottom: 11, fontSize: 16 },
  round: { width: 48, height: 48, borderRadius: 24, alignItems: 'center', justifyContent: 'center', backgroundColor: colors.bg },
  roundText: { color: '#fff', fontSize: 20 },
  close: { position: 'absolute', top: 52, right: 20, padding: 10 },
} as const;

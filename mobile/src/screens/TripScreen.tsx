import { useCallback, useEffect, useState } from 'react';
import { Alert, AppState, Linking, Pressable, RefreshControl, ScrollView, Text, View } from 'react-native';
import { api } from '../api';
import { getLocationHealth, pendingCount, readState, runCycle, type LocalState, type LocationHealth } from '../capture';
import { formatBishkek, nextSlot } from '../slots';
import { isTrackingRunning, pendingTrackCount, readTrackState } from '../tracking';
import { colors, s } from '../theme';

export function TripScreen({ driverName, onLogout, onFixPermission, onOpenChat }: { driverName: string; onLogout: () => void; onFixPermission: () => void; onOpenChat: () => void }) {
  const [state, setState] = useState<LocalState | null>(null);
  const [health, setHealth] = useState<LocationHealth | null>(null);
  const [queued, setQueued] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const [track, setTrack] = useState<{ running: boolean; lastSentAt: string | null; queued: number } | null>(null);

  const refresh = useCallback(async () => {
    setRefreshing(true);
    try {
      setState(await runCycle('foreground'));
    } catch {
      setState(await readState());
    }
    setHealth(await getLocationHealth());
    setQueued(await pendingCount());
    const ts = await readTrackState();
    setTrack({ running: await isTrackingRunning(), lastSentAt: ts.lastSentAt, queued: await pendingTrackCount() });
    setRefreshing(false);
  }, []);

  useEffect(() => {
    void refresh();
    const sub = AppState.addEventListener('change', (st) => st === 'active' && void refresh());
    const timer = setInterval(() => void refresh(), 60_000);
    return () => {
      sub.remove();
      clearInterval(timer);
    };
  }, [refresh]);

  const [starting, setStarting] = useState(false);
  const startTrip = useCallback(async () => {
    setStarting(true);
    try {
      await api.startTrip();
      await refresh();
    } catch (e) {
      Alert.alert('Не удалось начать рейс', (e as Error).message);
    } finally {
      setStarting(false);
    }
  }, [refresh]);

  const trip = state?.trip;
  const planned = state?.plannedTrip;
  const locationOk = health?.permission === 'always' && health.servicesEnabled;

  return (
    <ScrollView style={s.screen} contentContainerStyle={s.scroll} refreshControl={<RefreshControl refreshing={refreshing} onRefresh={refresh} />}>
      <Text style={s.muted}>{driverName}</Text>

      {/* Постоянное предупреждение, пока геолокация выключена или нет разрешения «Всегда» (п. 4.1.4) */}
      {health && !locationOk && (
        <View style={s.warning}>
          <Text style={s.warningTitle}>Геолокация не работает</Text>
          <Text style={s.warningText}>
            {!health.servicesEnabled
              ? 'Геолокация на телефоне выключена. Включите её в шторке уведомлений.'
              : 'Нет разрешения на геолокацию «Всегда». Без него местоположение не передаётся, логист получил уведомление.'}
          </Text>
          <Pressable style={s.buttonSecondary} onPress={health.servicesEnabled ? onFixPermission : () => Linking.openSettings()}>
            <Text style={s.buttonSecondaryText}>{health.servicesEnabled ? 'Выдать разрешение' : 'Открыть настройки'}</Text>
          </Pressable>
        </View>
      )}

      <View style={s.card}>
        <Row label="Машина" value={state?.vehiclePlate ?? 'не указана'} />
      </View>

      {/* Чат с логистом: текст, голосовые, фото, видео, файлы (ТЗ, раздел 12) */}
      <Pressable style={[s.card, { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }]} onPress={onOpenChat}>
        <View style={{ flexShrink: 1 }}>
          <Text style={[s.text, { fontWeight: '600' }]}>💬 Написать логисту</Text>
          <Text style={s.muted}>Текст, голосовое, фото, видео, файлы</Text>
        </View>
        {!!state?.chatUnread && (
          <View style={{ backgroundColor: colors.accent, borderRadius: 999, minWidth: 28, paddingHorizontal: 8, paddingVertical: 3, alignItems: 'center' }}>
            <Text style={{ color: '#fff', fontWeight: '700' }}>{state.chatUnread}</Text>
          </View>
        )}
      </Pressable>

      {trip ? (
        <View style={s.card}>
          <Text style={s.h2}>Рейс {trip.number}</Text>
          <Row label="Маршрут" value={trip.route} />
          <Row label="Статус" value="В пути" />
        </View>
      ) : planned ? (
        <View style={s.card}>
          <Text style={s.h2}>Рейс {planned.number}</Text>
          <Row label="Маршрут" value={planned.route} />
          <Row label="Дата выезда" value={planned.departureDate ? planned.departureDate.split('-').reverse().join('.') : '—'} />
          <Text style={s.muted}>Нажмите при выезде. После этого местоположение будет передаваться само.</Text>
          <Pressable style={s.button} onPress={startTrip} disabled={starting}>
            <Text style={s.buttonText}>{starting ? 'Отправляем…' : 'Начать рейс'}</Text>
          </Pressable>
        </View>
      ) : (
        <View style={s.card}>
          <Text style={s.h2}>Рейса нет</Text>
          <Text style={s.muted}>
            {state?.vehiclePlate
              ? `Для машины ${state.vehiclePlate} рейс пока не заведён. Как только логист его создаст, он появится здесь.`
              : 'В вашей учётной записи не указан госномер машины. Обратитесь к логисту.'}
            {' '}До выезда местоположение не передаётся.
          </Text>
        </View>
      )}

      {trip && (
        <View style={s.card}>
          <Text style={[s.text, { fontWeight: '600' }]}>Передача местоположения</Text>
          <Row
            label="Логисту"
            value={state?.tracking.enabled ? (track?.running ? `каждые ${state.tracking.intervalMinutes} мин` : 'не запущено') : 'выключено'}
          />
          {state?.tracking.enabled && <Row label="Отправлено логисту" value={track?.lastSentAt ? formatBishkek(new Date(track.lastSentAt)) : '—'} />}
          {!!track?.queued && <Text style={[s.muted, { color: colors.warn }]}>Точек трека ждут связи: {track.queued}</Text>}
          <Row label="Точка для клиента" value={state ? formatBishkek(nextSlot(new Date(), state.schedule)) + ' (Бишкек)' : '—'} />
          <Row label="Отправлена клиенту" value={state?.lastSentAt ? formatBishkek(new Date(state.lastSentAt)) : '—'} />
          {queued > 0 && <Text style={[s.muted, { color: colors.warn }]}>Ждут связи: {queued}. Уйдут автоматически с исходным временем.</Text>}
          {state?.lastError && <Text style={[s.muted, { color: colors.warn }]}>{state.lastError}</Text>}
          <Text style={s.muted}>Держите приложение установленным и не закрывайте его принудительно. Отправка идёт сама, ничего нажимать не нужно.</Text>
        </View>
      )}

      <Pressable style={s.buttonSecondary} onPress={onLogout}>
        <Text style={s.buttonSecondaryText}>Выйти</Text>
      </Pressable>
    </ScrollView>
  );
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <View style={s.row}>
      <Text style={s.label}>{label}</Text>
      <Text style={s.value}>{value}</Text>
    </View>
  );
}

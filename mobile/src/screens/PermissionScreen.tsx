import { useState } from 'react';
import { Linking, Platform, Pressable, ScrollView, Text, View } from 'react-native';
import * as Location from 'expo-location';
import { s } from '../theme';

/**
 * Экран-пояснение перед запросом разрешения (п. 4.1.3). Это же «заметное раскрытие» (prominent disclosure),
 * которое Google Play требует показать до запроса фоновой геолокации, и пояснение для App Review.
 */
export function PermissionScreen({ onDone }: { onDone: () => void }) {
  const [step, setStep] = useState<'explain' | 'needSettings'>('explain');

  async function request() {
    const fg = await Location.requestForegroundPermissionsAsync();
    if (!fg.granted) {
      if (!fg.canAskAgain) setStep('needSettings');
      return;
    }
    // Android 11+: система откроет настройки, где нужно выбрать «Разрешить в любом режиме».
    // iOS: появится запрос «Изменить на „Всегда“».
    const bg = await Location.requestBackgroundPermissionsAsync();
    if (bg.granted) onDone();
    else setStep('needSettings');
  }

  const alwaysName = Platform.OS === 'android' ? '«Разрешить в любом режиме»' : '«Всегда»';

  return (
    <ScrollView style={s.screen} contentContainerStyle={s.scroll}>
      <Text style={s.h2}>Доступ к местоположению</Text>
      <Text style={s.text}>
        Приложение RE Driver собирает данные о местоположении телефона, чтобы клиенты Red Express видели, где находится их груз.
        Это работает, даже когда приложение закрыто или не используется.
      </Text>
      <View style={s.card}>
        <Text style={s.bullet}>• Во время рейса приложение само, без ваших действий, передаёт логисту местоположение машины — по умолчанию раз в 5 минут.</Text>
        <Text style={s.bullet}>• В 10:00 и 22:00 по Бишкеку формируется точка для клиента. Клиент видит только общее место: страна, граница или город.</Text>
        <Text style={s.bullet}>• Передача идёт только во время рейса, к которому вас привязал логист. После завершения рейса она прекращается. Пока идёт передача, в шторке уведомлений видно «Рейс в пути».</Text>
        <Text style={s.bullet}>• Точные координаты видит только логист. Вместе с ними передаются точность, скорость и заряд батареи.</Text>
      </View>
      <Text style={s.text}>На следующем шаге выберите {alwaysName}. Без этого местоположение не будет передаваться, а логист получит уведомление.</Text>

      {step === 'needSettings' && (
        <View style={s.warning}>
          <Text style={s.warningTitle}>Разрешение не выдано</Text>
          <Text style={s.warningText}>Откройте настройки приложения → Местоположение → {alwaysName}.</Text>
          <Pressable style={s.buttonSecondary} onPress={() => Linking.openSettings()}>
            <Text style={s.buttonSecondaryText}>Открыть настройки</Text>
          </Pressable>
        </View>
      )}

      <Pressable style={s.button} onPress={request}>
        <Text style={s.buttonText}>Продолжить</Text>
      </Pressable>
      <Pressable style={s.buttonSecondary} onPress={onDone}>
        <Text style={s.buttonSecondaryText}>Не сейчас</Text>
      </Pressable>
    </ScrollView>
  );
}

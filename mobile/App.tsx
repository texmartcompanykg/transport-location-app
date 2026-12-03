import { useCallback, useEffect, useState } from 'react';
import { ActivityIndicator, View } from 'react-native';
import { StatusBar } from 'expo-status-bar';
import { api, ApiError, getToken, setToken } from './src/api';
import { applyMe, clearState, getLocationHealth } from './src/capture';
import { registerBackgroundWork, unregisterBackgroundWork } from './src/tasks';
import { stopTracking } from './src/tracking';
import { LoginScreen } from './src/screens/LoginScreen';
import { PermissionScreen } from './src/screens/PermissionScreen';
import { TripScreen } from './src/screens/TripScreen';
import { ChatScreen } from './src/screens/ChatScreen';
import { readState } from './src/capture';
import * as Notifications from 'expo-notifications';
import { Platform } from 'react-native';
import { s } from './src/theme';

type Screen = 'loading' | 'login' | 'permission' | 'trip' | 'chat';

// Сообщения логиста показываются и при открытом приложении
Notifications.setNotificationHandler({
  handleNotification: async (n) => {
    const chat = (n.request.content.data as { type?: string } | undefined)?.type === 'chat_message';
    return { shouldShowBanner: chat, shouldShowList: chat, shouldPlaySound: chat, shouldSetBadge: chat };
  },
});

if (Platform.OS === 'android') {
  void Notifications.setNotificationChannelAsync('chat', {
    name: 'Сообщения логиста',
    importance: Notifications.AndroidImportance.HIGH,
    sound: 'default',
  }).catch(() => {});
}

export default function App() {
  const [screen, setScreen] = useState<Screen>('loading');
  const [driverName, setDriverName] = useState('');
  const [quickReplies, setQuickReplies] = useState<string[]>([]);
  const [chatRequested, setChatRequested] = useState(false);

  // Нажатие на уведомление о сообщении логиста открывает чат
  const lastResponse = Notifications.useLastNotificationResponse();
  useEffect(() => {
    if ((lastResponse?.notification.request.content.data as { type?: string } | undefined)?.type === 'chat_message') setChatRequested(true);
  }, [lastResponse]);
  useEffect(() => {
    if (chatRequested && screen === 'trip') {
      setChatRequested(false);
      void openChat();
    }
  }, [chatRequested, screen]);

  async function openChat() {
    setQuickReplies((await readState()).quickReplies);
    setScreen('chat');
  }

  const afterLogin = useCallback(async () => {
    try {
      const me = await api.me();
      setDriverName(me.driver.fullName);
      await applyMe(me);
    } catch (e) {
      if (e instanceof ApiError && (e.status === 401 || e.status === 403)) {
        await setToken(null);
        setScreen('login');
        return;
      }
      // нет связи — продолжаем с сохранёнными данными
    }
    await registerBackgroundWork().catch(() => {});
    const health = await getLocationHealth();
    setScreen(health.permission === 'always' ? 'trip' : 'permission');
  }, []);

  useEffect(() => {
    void (async () => ((await getToken()) ? afterLogin() : setScreen('login')))();
  }, [afterLogin]);

  async function logout() {
    await api.logout().catch(() => {});
    await unregisterBackgroundWork();
    await stopTracking().catch(() => {});
    await setToken(null);
    await clearState();
    setScreen('login');
  }

  return (
    <View style={s.screen}>
      <StatusBar style="dark" />
      {screen === 'loading' && <ActivityIndicator style={{ flex: 1 }} />}
      {screen === 'login' && <LoginScreen onLoggedIn={afterLogin} />}
      {screen === 'permission' && <PermissionScreen onDone={() => setScreen('trip')} />}
      {screen === 'trip' && <TripScreen driverName={driverName} onLogout={logout} onFixPermission={() => setScreen('permission')} onOpenChat={openChat} />}
      {screen === 'chat' && <ChatScreen quickReplies={quickReplies} onBack={() => setScreen('trip')} />}
    </View>
  );
}

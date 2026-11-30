import { useState } from 'react';
import { ActivityIndicator, KeyboardAvoidingView, Platform, Pressable, Text, TextInput, View } from 'react-native';
import { api, setToken } from '../api';
import { s } from '../theme';

export function LoginScreen({ onLoggedIn }: { onLoggedIn: () => void }) {
  const [phone, setPhone] = useState('+996');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit() {
    setBusy(true);
    setError(null);
    try {
      const r = await api.login(phone.trim(), password);
      await setToken(r.token);
      onLoggedIn();
    } catch (e) {
      setError((e as Error).message === 'Network request failed' ? 'Нет связи с сервером' : (e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <KeyboardAvoidingView style={s.screen} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
      <View style={s.center}>
        <Text style={s.title}>RE Driver</Text>
        <Text style={s.subtitle}>Международные рейсы</Text>
        <TextInput style={s.input} value={phone} onChangeText={setPhone} keyboardType="phone-pad" autoComplete="tel" placeholder="Телефон" />
        <TextInput style={s.input} value={password} onChangeText={setPassword} secureTextEntry placeholder="Пароль" onSubmitEditing={submit} />
        {error && <Text style={s.error}>{error}</Text>}
        <Pressable style={[s.button, busy && s.buttonDisabled]} onPress={submit} disabled={busy}>
          {busy ? <ActivityIndicator color="#fff" /> : <Text style={s.buttonText}>Войти</Text>}
        </Pressable>
        <Text style={s.muted}>Логин и пароль выдаёт логист Red Express.</Text>
      </View>
    </KeyboardAvoidingView>
  );
}

import { StyleSheet } from 'react-native';

export const colors = { accent: '#C8102E', text: '#1D2330', muted: '#6B7280', line: '#E3E6EB', bg: '#F5F6F8', warnBg: '#FFF4E5', warn: '#9A3412', ok: '#157F3B' };

export const s = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  scroll: { padding: 20, paddingTop: 56, gap: 14 },
  center: { flex: 1, justifyContent: 'center', padding: 24, gap: 12 },
  title: { fontSize: 28, fontWeight: '700', color: colors.text },
  subtitle: { fontSize: 16, color: colors.muted, marginBottom: 12 },
  h2: { fontSize: 20, fontWeight: '700', color: colors.text },
  text: { fontSize: 16, color: colors.text, lineHeight: 22 },
  muted: { fontSize: 14, color: colors.muted, lineHeight: 20 },
  input: { backgroundColor: '#fff', borderWidth: 1, borderColor: colors.line, borderRadius: 10, paddingHorizontal: 14, paddingVertical: 12, fontSize: 17 },
  button: { backgroundColor: colors.accent, borderRadius: 10, paddingVertical: 15, alignItems: 'center', minHeight: 52, justifyContent: 'center' },
  buttonDisabled: { opacity: 0.6 },
  buttonText: { color: '#fff', fontSize: 17, fontWeight: '600' },
  buttonSecondary: { borderRadius: 10, paddingVertical: 14, alignItems: 'center', borderWidth: 1, borderColor: colors.line, backgroundColor: '#fff' },
  buttonSecondaryText: { color: colors.text, fontSize: 16 },
  error: { color: colors.accent, fontSize: 15 },
  card: { backgroundColor: '#fff', borderRadius: 14, padding: 16, gap: 6, borderWidth: 1, borderColor: colors.line },
  row: { flexDirection: 'row', justifyContent: 'space-between', gap: 12 },
  label: { fontSize: 14, color: colors.muted },
  value: { fontSize: 16, color: colors.text, fontWeight: '600', flexShrink: 1, textAlign: 'right' },
  warning: { backgroundColor: colors.warnBg, borderRadius: 14, padding: 16, gap: 10, borderWidth: 1, borderColor: '#FED7AA' },
  warningTitle: { color: colors.warn, fontSize: 17, fontWeight: '700' },
  warningText: { color: colors.warn, fontSize: 15, lineHeight: 21 },
  bullet: { fontSize: 16, color: colors.text, lineHeight: 23 },
});

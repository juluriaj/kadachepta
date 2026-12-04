import Ionicons from '@expo/vector-icons/Ionicons';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { useEffect, useState } from 'react';
import { Pressable, View } from 'react-native';

import { Card, Text, useColors } from '@/components/ui';
import { useI18n } from '@/lib/i18n';
import { space } from '@/lib/theme';

// The news at the top of Home, until it's closed on this device or the date passes (it's only news for a while).
// For the next announcement, change the id, the date and the two notice.* texts.
const NOTICE = { id: 'no-login', until: '2027-02-01' };
const KEY = `kc.notice.${NOTICE.id}`;

export function Notice() {
  const { t } = useI18n();
  const colors = useColors();
  const [open, setOpen] = useState(false);  // closed until storage answers, so a dismissed notice never flashes
  useEffect(() => {
    if (Date.now() > Date.parse(NOTICE.until)) return;
    AsyncStorage.getItem(KEY).then((closed) => setOpen(!closed)).catch(() => {});
  }, []);
  if (!open) return null;
  return (
    <Card style={{ marginHorizontal: space.lg, borderColor: colors.primary }}>
      <View style={{ flexDirection: 'row', alignItems: 'flex-start', gap: space.md }}>
        <View style={{ flex: 1, gap: space.xs }}>
          <Text variant="heading">{t('notice.title')}</Text>
          <Text>{t('notice.text')}</Text>
        </View>
        <Pressable accessibilityRole="button" accessibilityLabel={t('notice.close')} hitSlop={12}
          onPress={() => { setOpen(false); AsyncStorage.setItem(KEY, '1').catch(() => {}); }}>
          <Ionicons name="close" size={22} color={colors.text} />
        </Pressable>
      </View>
    </Card>
  );
}

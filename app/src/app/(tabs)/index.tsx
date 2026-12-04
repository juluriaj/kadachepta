import Ionicons from '@expo/vector-icons/Ionicons';
import { useQuery } from '@tanstack/react-query';
import { router } from 'expo-router';
import { useMemo, useState } from 'react';
import { Pressable, RefreshControl, ScrollView, View } from 'react-native';

import { LanguageSwitch } from '@/components/LanguageSwitch';
import { BookTile, SetTile } from '@/components/sets';
import { Notice } from '@/components/Notice';
import { NarratorTile, Shelf, ShelfRow } from '@/components/stories';
import { Avatar, Button, Chip, ErrorState, Loading, Screen, Text, useColors } from '@/components/ui';
import { api } from '@/lib/api';
import { useI18n, type TranslationKey } from '@/lib/i18n';
import { useSession } from '@/lib/session';
import { space } from '@/lib/theme';
import type { Shelf as ShelfType, Updates } from '@/lib/types';

const DURATIONS = [
  { id: 'any', max: Infinity },
  { id: '5', max: 5 * 60 },
  { id: '15', max: 15 * 60 },
  { id: '30', max: 30 * 60 },
];

function greetingKey(): TranslationKey {
  const hour = new Date().getHours();
  return hour < 12 ? 'home.greeting.morning' : hour < 17 ? 'home.greeting.afternoon' : 'home.greeting.evening';
}

export default function Home() {
  const { t, title, language } = useI18n();
  const colors = useColors();
  const { profile, isGuest } = useSession();
  const [duration, setDuration] = useState('any');
  const [moment, setMoment] = useState<string | null>(null);
  const home = useQuery({
    queryKey: ['home', profile?.id], enabled: !!profile,
    queryFn: () => api<{ shelves: ShelfType[]; totalStories: number }>('/api/home'),
  });

  const shelves = useMemo(() => {
    const max = DURATIONS.find((d) => d.id === duration)?.max ?? Infinity;
    // Story-set, audiobook and narrator tiles stand for many stories, so a moment or length filter hides them.
    const filtering = !!moment || duration !== 'any';
    return (home.data?.shelves ?? [])
      .filter((shelf) => !moment || shelf.id === moment || shelf.id === 'continue')
      .map((shelf) => ({ ...shelf, items: shelf.items.filter((story) => (story.duration || 0) <= max) }))
      .filter((shelf) => shelf.items.length || (!filtering && (shelf.sets?.length || shelf.books?.length || shelf.narrators?.length)));
  }, [home.data, duration, moment]);

  const updates = useQuery({ queryKey: ['updates', profile?.id], enabled: profile?.kind === 'adult' && !isGuest,
    queryFn: () => api<Updates>('/api/me/updates') });
  const unread = updates.data?.unread ?? 0;
  const shelfTitle = (shelf: ShelfType) => shelf.collection
    ? shelf.collection.titles[`${language}-IN`] ?? Object.values(shelf.collection.titles)[0] ?? ''
    : shelf.id === 'because' && shelf.basedOn ? t('shelf.because', { title: title(shelf.basedOn) })
      : t(`shelf.${shelf.id}` as TranslationKey);

  const moments = (home.data?.shelves ?? []).filter((shelf) => shelf.moment).map((shelf) => shelf.moment!);

  if (!profile || home.isLoading) return <Loading />;
  return (
    <Screen tabs padded={false} actions={
      <>
        <Pressable onPress={() => router.push('/search')} accessibilityRole="button" accessibilityLabel={t('home.search')}
          hitSlop={8} style={{ padding: space.xs }}>
          <Ionicons name="search" size={24} color={colors.text} />
        </Pressable>
        {profile.kind === 'adult' && !isGuest ? (
          <Pressable onPress={() => router.push('/updates')} accessibilityRole="button" hitSlop={8} style={{ padding: space.xs }}
            accessibilityLabel={unread ? `${t('home.updates')} (${unread})` : t('home.updates')}>
            <Ionicons name="notifications-outline" size={24} color={colors.text} />
            {unread ? (
              <View style={{ position: 'absolute', top: 2, right: 2, width: 10, height: 10, borderRadius: 5,
                backgroundColor: colors.accent }} />
            ) : null}
          </Pressable>
        ) : null}
        {isGuest ? (
          <Button kind="ghost" title={t('signin.verify')} onPress={() => router.push('/sign-in')} />
        ) : (
          <Pressable onPress={() => router.push('/profiles')} accessibilityRole="button" accessibilityLabel={t('profiles.who')}>
            <Avatar avatar={profile.avatar} size={36} />
          </Pressable>
        )}
      </>
    }>
      <ScrollView contentContainerStyle={{ gap: space.xl, paddingBottom: space.xxl }}
        refreshControl={<RefreshControl refreshing={home.isRefetching} onRefresh={() => void home.refetch()} />}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: space.md, paddingHorizontal: space.lg, paddingTop: space.sm,
          marginBottom: -space.md }}>
          <Text variant="small" muted style={{ flex: 1 }}>{t('app.tagline')}</Text>
          <LanguageSwitch />
        </View>
        <Text variant="title" accessibilityRole="header" style={{ paddingHorizontal: space.lg }}>
          {isGuest ? t(greetingKey(), { name: '' }).replace(/,\s*$/, '') : t(greetingKey(), { name: profile.name })}
        </Text>
        {profile.kind === 'adult' ? <Notice /> : null}

        {moments.length ? (
          <ScrollView horizontal accessibilityRole="radiogroup" accessibilityLabel={t('family.moments')} showsHorizontalScrollIndicator={false}
            contentContainerStyle={{ gap: space.sm, paddingHorizontal: space.lg }}>
            {moments.map((m) => (
              <Chip key={m} role="radio" label={t(`moment.${m}` as TranslationKey)} selected={moment === m} onPress={() => setMoment(moment === m ? null : m)} />
            ))}
          </ScrollView>
        ) : null}
        <ScrollView horizontal accessibilityRole="radiogroup" accessibilityLabel={t('home.length')} showsHorizontalScrollIndicator={false}
          contentContainerStyle={{ gap: space.sm, paddingHorizontal: space.lg }}>
          {DURATIONS.map((d) => (
            <Chip key={d.id} role="radio" label={d.id === 'any' ? t('home.allDurations') : `≤ ${t('common.min', { n: d.id })}`}
              selected={duration === d.id} onPress={() => setDuration(d.id)}
              icon={d.id === 'any' ? undefined : <Ionicons name="time-outline" size={14} color={duration === d.id ? colors.onPrimary : colors.text} />} />
          ))}
        </ScrollView>

        {home.error ? <ErrorState error={home.error} onRetry={() => void home.refetch()} /> : null}
        {!home.error && !shelves.length ? (
          <View style={{ padding: space.xl, alignItems: 'center', gap: space.sm }}>
            <Ionicons name="book-outline" size={40} color={colors.muted} />
            <Text variant="heading">{t('home.empty')}</Text>
            <Text muted style={{ textAlign: 'center' }}>{t('home.emptyHint')}</Text>
          </View>
        ) : null}
        {shelves.map((shelf) => shelf.sets?.length ? (
          <ShelfRow key={shelf.id} title={shelfTitle(shelf)} items={shelf.sets} keyOf={(set) => `set-${set.id}`}
            render={(set) => <SetTile set={set} />} />
        ) : shelf.books?.length ? (
          <ShelfRow key={shelf.id} title={shelfTitle(shelf)} items={shelf.books} keyOf={(book) => `book-${book.id}`}
            render={(book) => <BookTile book={book} />} />
        ) : shelf.narrators?.length ? (
          <ShelfRow key={shelf.id} title={shelfTitle(shelf)} items={shelf.narrators} keyOf={(person) => `narrator-${person.id ?? person.name}`}
            render={(person) => <NarratorTile person={person} />} />
        ) : (
          <Shelf key={shelf.id} title={shelfTitle(shelf)} items={shelf.items} />
        ))}
      </ScrollView>
    </Screen>
  );
}

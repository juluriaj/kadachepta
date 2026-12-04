import { useQueryClient } from '@tanstack/react-query';
import { router, useFocusEffect } from 'expo-router';
import { useCallback, useEffect } from 'react';

import { Loading } from '@/components/ui';
import { getProfileId } from '@/lib/api';
import { useSession, type Household, type Session } from '@/lib/session';

type Target = 'guest' | '/sign-in' | '/studio' | '/onboarding' | '/profiles' | '/(tabs)' | null;

function decide(session: Session | undefined, household: Household | undefined, profileId: number | null): Target {
  if (!session) return null;
  if (!session.authenticated) return 'guest';
  if (session.mfaRequired || session.mfaEnrollmentRequired) return '/sign-in';
  if (['editor', 'admin'].includes(session.role ?? '')) return '/studio';
  if (!household) return null;
  if (!household.household.onboarded && session.role !== 'guest') return '/onboarding';
  const profiles = household.profiles;
  if (profiles.some((p) => p.id === profileId)) return '/(tabs)';
  return profiles.length === 1 ? null : '/profiles'; // one profile: the session selects it by itself
}

// Decides where a person lands: straight into the stories as a guest when signed out, the rest of a team sign-in, the editor studio, onboarding, "who's listening?", or home.
// This screen stays underneath others in the stack, so each time it's shown it reads the *current* cache
// (not the values from its last render), which otherwise sent people back to onboarding after finishing it.
export default function Gate() {
  const queryClient = useQueryClient();
  const { ready, household, profile, startGuest } = useSession();

  const go = useCallback(() => {
    const target = decide(queryClient.getQueryData<Session>(['session']),
      queryClient.getQueryData<Household>(['household']), getProfileId());
    if (target === 'guest') void startGuest().then((ok) => { if (!ok) router.replace('/sign-in'); });
    else if (target) router.replace(target);
  }, [queryClient, startGuest]);

  useEffect(() => {
    if (!ready) return;
    // No answer about the session at all: the server can't be reached. Sign-in says so and can change the address.
    if (!queryClient.getQueryData(['session'])) router.replace('/sign-in');
    else go();
  }, [ready, household, profile, go, queryClient]);

  useFocusEffect(go);

  return <Loading />;
}

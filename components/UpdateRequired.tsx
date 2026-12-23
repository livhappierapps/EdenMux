import React, { useEffect, useRef, useState } from 'react';
import { View, Text, StyleSheet, Pressable, Linking, Platform } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import Constants from 'expo-constants';
import { useAppConfig } from '@/lib/app-config-context';

const RETRY_INTERVAL_MS = 30_000;

function getAppStoreUrl(): string {
  const id: string =
    (process.env.EXPO_PUBLIC_APP_STORE_ID ?? '') ||
    (Constants.expoConfig?.extra?.appStoreId ?? '');
  if (id) {
    return `https://apps.apple.com/app/id${id}`;
  }
  return 'https://apps.apple.com/search?term=EdenMux';
}

export function UpdateRequired() {
  const insets = useSafeAreaInsets();
  const { recheckConfig } = useAppConfig();
  const [linkError, setLinkError] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const recheckRef = useRef(recheckConfig);
  useEffect(() => { recheckRef.current = recheckConfig; }, [recheckConfig]);

  useEffect(() => {
    const interval = setInterval(() => {
      recheckRef.current();
    }, RETRY_INTERVAL_MS);
    return () => clearInterval(interval);
  }, []);

  // Liv's decision (Dec 23, 2026): the APK is not a distribution channel.
  // Updates come only from the App Store. On any non-iOS internal test build
  // the button re-checks the version gate instead of opening an APK link.
  async function handleUpdate() {
    if (Platform.OS === 'ios') {
      Linking.openURL(getAppStoreUrl()).catch(() => {
        setLinkError('Could not open the App Store. Search for "EdenMux" in the App Store to update.');
      });
    } else {
      setLinkError(null);
      setChecking(true);
      const reached = await recheckRef.current();
      // If this version is allowed again, this screen has already gone away.
      setChecking(false);
      setLinkError(reached
        ? 'This build is still out of date. Install a newer internal build.'
        : 'Could not reach the server. Check your connection and try again.');
    }
  }

  const buttonLabel = Platform.OS === 'ios' ? 'Update on App Store' : 'Check Again';

  return (
    <View style={[styles.container, { paddingTop: insets.top, paddingBottom: insets.bottom }]}>
      <View style={styles.content}>
        <Text style={styles.glyph}>⬆</Text>
        <Text style={styles.title}>Update Required</Text>
        <Text style={styles.body}>
          This version of EdenMux is no longer supported.{' '}
          {Platform.OS === 'ios'
            ? 'Update from the App Store to keep using the app.'
            : 'This internal test build is out of date. Install a newer internal build from the developer.'}
        </Text>
        {linkError && <Text style={styles.error}>{linkError}</Text>}
        <Text style={styles.hint}>Checking again automatically every 30 seconds…</Text>
        <Pressable
          style={({ pressed }) => [styles.button, pressed && styles.buttonPressed]}
          onPress={handleUpdate}
          disabled={checking}
        >
          <Text style={styles.buttonText}>{checking ? 'Checking…' : buttonLabel}</Text>
        </Pressable>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: '#1a1015',
    alignItems: 'center',
    justifyContent: 'center',
  },
  content: {
    alignItems: 'center',
    paddingHorizontal: 36,
    gap: 16,
  },
  glyph: {
    fontSize: 48,
    color: '#c8506a',
    marginBottom: 4,
  },
  title: {
    fontFamily: 'Cinzel_700Bold',
    fontSize: 24,
    color: '#f0d6de',
    textAlign: 'center',
  },
  body: {
    fontFamily: 'JetBrainsMono_400Regular',
    fontSize: 14,
    color: '#a08090',
    textAlign: 'center',
    lineHeight: 22,
  },
  error: {
    fontFamily: 'JetBrainsMono_400Regular',
    fontSize: 12,
    color: '#ff8a9a',
    textAlign: 'center',
    lineHeight: 18,
  },
  hint: {
    fontFamily: 'JetBrainsMono_400Regular',
    fontSize: 11,
    color: '#6e5560',
    textAlign: 'center',
  },
  button: {
    marginTop: 8,
    backgroundColor: '#c8506a',
    paddingVertical: 14,
    paddingHorizontal: 36,
    borderRadius: 8,
  },
  buttonPressed: {
    opacity: 0.75,
  },
  buttonText: {
    fontFamily: 'JetBrainsMono_700Bold',
    fontSize: 15,
    color: '#fff',
    letterSpacing: 0.5,
  },
});

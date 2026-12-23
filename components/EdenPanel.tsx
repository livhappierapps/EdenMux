import React, { useState, useRef, useEffect, useCallback } from 'react';
import {
  View, Text, TextInput, ScrollView, StyleSheet, Pressable,
  Animated, Image, Platform, ActivityIndicator, Switch, Linking, PanResponder,
  Keyboard, Alert, useWindowDimensions,
} from 'react-native';
import { router } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Audio } from 'expo-av';
import * as FileSystem from 'expo-file-system/legacy';
import * as Updates from 'expo-updates';
import { useEden, type EdenMessage } from '@/lib/eden-context';
import { ApiError, getApiUrl, fetchWithTimeout, requestErrorMessage } from '@/lib/query-client';
import { useTheme, useTerminalColors, THEMES } from '@/lib/theme-context';
import { useAuth } from '@/lib/auth-context';
import { useAppConfig } from '@/lib/app-config-context';
import ThemeShop from '@/components/ThemeShop';
import PaywallModal from '@/components/PaywallModal';
import { useSubscription, PAID_THEME_IDS } from '@/lib/revenuecat';

const monoFont = Platform.select({ ios: 'JetBrainsMono_400Regular', default: 'JetBrainsMono_400Regular' });
const titleFont = Platform.select({ ios: 'Cinzel_700Bold', default: 'Cinzel_700Bold' });

function EdenBubble({ msg, accent, cream, textDim }: { msg: EdenMessage; accent: string; cream: string; textDim: string }) {
  const isEden = msg.role === 'eden';
  const displayContent = msg.content.replace(/\[WARN\]/g, '').trim();
  return (
    <View style={[bubbleStyles.row, isEden ? bubbleStyles.rowEden : bubbleStyles.rowUser]}>
      <View style={[
        bubbleStyles.bubble,
        isEden
          ? { backgroundColor: `${accent}1e`, borderColor: `${accent}40` }
          : { backgroundColor: `${textDim}26`, borderColor: `${textDim}33` },
        isEden ? bubbleStyles.bubbleEden : bubbleStyles.bubbleUser,
      ]}>
        <Text style={[
          bubbleStyles.text, { fontFamily: monoFont },
          isEden ? { color: cream } : { color: textDim },
        ]}>
          {displayContent}
        </Text>
      </View>
    </View>
  );
}

function ThinkingDots({ accent }: { accent: string }) {
  const dot1 = useRef(new Animated.Value(0.3)).current;
  const dot2 = useRef(new Animated.Value(0.3)).current;
  const dot3 = useRef(new Animated.Value(0.3)).current;

  useEffect(() => {
    const animate = (dot: Animated.Value, delay: number) =>
      Animated.loop(
        Animated.sequence([
          Animated.delay(delay),
          Animated.timing(dot, { toValue: 1, duration: 400, useNativeDriver: true }),
          Animated.timing(dot, { toValue: 0.3, duration: 400, useNativeDriver: true }),
        ])
      ).start();
    animate(dot1, 0); animate(dot2, 150); animate(dot3, 300);
  }, []);

  return (
    <View style={bubbleStyles.row}>
      <View style={[bubbleStyles.bubble, bubbleStyles.bubbleEden, { backgroundColor: `${accent}1e`, borderColor: `${accent}40`, flexDirection: 'row', gap: 4, paddingVertical: 10, paddingHorizontal: 14, alignItems: 'center' }]}>
        {[dot1, dot2, dot3].map((dot, i) => (
          <Animated.View key={i} style={[bubbleStyles.dot, { opacity: dot, backgroundColor: accent }]} />
        ))}
      </View>
    </View>
  );
}

function VolumeSlider({ volume, onChange, rose }: { volume: number; onChange: (v: number) => void; rose: string }) {
  const trackWidthRef = useRef(0);
  const onChangeRef = useRef(onChange);
  useEffect(() => { onChangeRef.current = onChange; }, [onChange]);

  const panResponder = useRef(PanResponder.create({
    onStartShouldSetPanResponder: () => true,
    onMoveShouldSetPanResponder: () => true,
    onPanResponderGrant: (e) => {
      if (!trackWidthRef.current) return;
      onChangeRef.current(Math.max(0, Math.min(1, e.nativeEvent.locationX / trackWidthRef.current)));
    },
    onPanResponderMove: (e) => {
      if (!trackWidthRef.current) return;
      onChangeRef.current(Math.max(0, Math.min(1, e.nativeEvent.locationX / trackWidthRef.current)));
    },
  })).current;

  return (
    <View
      style={{ flex: 1, height: 20, justifyContent: 'center' }}
      onLayout={(e) => { trackWidthRef.current = e.nativeEvent.layout.width; }}
      {...panResponder.panHandlers}
    >
      <View style={{ height: 3, borderRadius: 2, overflow: 'hidden', backgroundColor: 'rgba(255,255,255,0.12)' }}>
        <View style={{ height: '100%', width: `${Math.round(volume * 100)}%`, backgroundColor: rose, borderRadius: 2 }} />
      </View>
      <View style={[StyleSheet.absoluteFillObject, { justifyContent: 'center', alignItems: 'flex-start' }]}>
        <View style={{ width: `${Math.round(volume * 100)}%`, alignItems: 'flex-end' }}>
          <View style={{ width: 12, height: 12, borderRadius: 6, backgroundColor: rose, transform: [{ translateX: 6 }] }} />
        </View>
      </View>
    </View>
  );
}

function SettingsDrawer({
  edenMode, isHidden, isAutoSpeak, setEdenMode, setHidden, setAutoSpeak, onThemesPress, themeShopEnabled,
  onRestore, hasCoreAccess, onVoiceLocked,
}: {
  edenMode: 'sugar' | 'spice'; isHidden: boolean; isAutoSpeak: boolean;
  setEdenMode: (v: 'sugar' | 'spice') => void; setHidden: (v: boolean) => void;
  setAutoSpeak: (v: boolean) => void;
  onThemesPress: () => void;
  themeShopEnabled: boolean;
  onRestore: () => void;
  hasCoreAccess: boolean;
  onVoiceLocked: () => void;
}) {
  const tc = useTerminalColors();
  const { user, redeemCode } = useAuth();
  const { isRestoring } = useSubscription();
  const [codeInput, setCodeInput] = useState('');
  const [codeStatus, setCodeStatus] = useState<'idle' | 'ok' | 'fail'>('idle');
  const [codeError, setCodeError] = useState('');
  const [codeLoading, setCodeLoading] = useState(false);
  const { currentlyRunning } = Updates.useUpdates();
  const [updateStatus, setUpdateStatus] = useState<'idle' | 'checking' | 'available' | 'downloading' | 'ready' | 'error' | 'current'>('idle');

  const handleCheckUpdate = async () => {
    if (updateStatus === 'checking' || updateStatus === 'downloading') return;
    if (__DEV__ || Platform.OS === 'web' || !Updates.isEnabled) {
      setUpdateStatus('error');
      Alert.alert('Updates unavailable', 'Update checks only work in an installed release build of EdenMux.');
      setTimeout(() => setUpdateStatus('idle'), 3000);
      return;
    }
    setUpdateStatus('checking');
    try {
      const checkResult = await Updates.checkForUpdateAsync();
      if (checkResult.isAvailable) {
        setUpdateStatus('available');
        const fetchResult = await Updates.fetchUpdateAsync();
        if (fetchResult.isNew) {
          setUpdateStatus('ready');
        } else {
          // Rollback-to-embedded or no new bundle — treat as error so user can retry
          setUpdateStatus('error');
          Alert.alert('Nothing to install', 'The update could not be downloaded, or it is the version you already have. Try again later.');
          setTimeout(() => setUpdateStatus('idle'), 3000);
        }
      } else {
        setUpdateStatus('current');
        setTimeout(() => setUpdateStatus('idle'), 3000);
      }
    } catch {
      setUpdateStatus('error');
      Alert.alert('Update check failed', 'Could not check for or download an update. Check your connection and try again.');
      setTimeout(() => setUpdateStatus('idle'), 3000);
    }
  };

  const handleApplyUpdate = async () => {
    try { await Updates.reloadAsync(); } catch {
      Alert.alert('Restart failed', 'Could not restart to apply the update. Close EdenMux completely and open it again.');
    }
  };

  const updateId = currentlyRunning.updateId
    ? currentlyRunning.updateId.slice(0, 8)
    : currentlyRunning.isEmbeddedLaunch ? 'embedded' : 'dev';

  const handleRedeem = async () => {
    if (!codeInput.trim() || codeLoading) return;
    setCodeLoading(true);
    const error = await redeemCode(codeInput.trim());
    setCodeError(error ?? '');
    setCodeStatus(error ? 'fail' : 'ok');
    setCodeLoading(false);
    if (!error) setCodeInput('');
  };

  return (
    <ScrollView
      style={{ flex: 1 }}
      contentContainerStyle={settingsStyles.drawer}
      keyboardShouldPersistTaps="handled"
      showsVerticalScrollIndicator={false}
    >
      <View style={settingsStyles.row}>
        <View style={settingsStyles.textCol}>
          <Text style={[settingsStyles.label, { fontFamily: titleFont, color: tc.cream }]}>Auto-Speak</Text>
          <Text style={[settingsStyles.desc, { fontFamily: monoFont, color: tc.textDim }]}>
            Eden reads every response aloud automatically. ON by default — great for hands-free use.
          </Text>
        </View>
        {hasCoreAccess ? (
          <Switch
            value={isAutoSpeak}
            onValueChange={setAutoSpeak}
            trackColor={{ false: 'rgba(255,255,255,0.1)', true: `${tc.accent}80` }}
            thumbColor={isAutoSpeak ? tc.rose : 'rgba(255,255,255,0.4)'}
          />
        ) : (
          <Pressable onPress={onVoiceLocked} style={{ padding: 4 }}>
            <Ionicons name="lock-closed-outline" size={18} color={tc.textMuted} />
          </Pressable>
        )}
      </View>
      <View style={[settingsStyles.divider, { backgroundColor: `${tc.accent}33` }]} />
      <View style={settingsStyles.row}>
        <View style={settingsStyles.textCol}>
          <Text style={[settingsStyles.label, { fontFamily: titleFont, color: tc.cream }]}>Eden Mode</Text>
          <Text style={[settingsStyles.desc, { fontFamily: monoFont, color: tc.textDim }]}>
            {edenMode === 'sugar'
              ? 'Sugar — Eden listens quietly. She won\'t interrupt or auto-open.'
              : 'Spice — Eden actively engages. She\'ll jump in when you need her.'}
          </Text>
        </View>
      </View>
      <View style={modeStyles.row}>
        <Pressable
          onPress={() => setEdenMode('sugar')}
          style={[
            modeStyles.pill,
            { borderColor: `${tc.accent}40` },
            edenMode === 'sugar' && { backgroundColor: `${tc.accent}30`, borderColor: tc.accent },
          ]}
        >
          <Text style={[modeStyles.pillText, { fontFamily: monoFont, color: edenMode === 'sugar' ? tc.cream : tc.textDim }]}>
            🍬 Sugar
          </Text>
        </Pressable>
        <Pressable
          onPress={() => setEdenMode('spice')}
          style={[
            modeStyles.pill,
            { borderColor: `${tc.accent}40` },
            edenMode === 'spice' && { backgroundColor: `${tc.accent}30`, borderColor: tc.accent },
          ]}
        >
          <Text style={[modeStyles.pillText, { fontFamily: monoFont, color: edenMode === 'spice' ? tc.cream : tc.textDim }]}>
            🌶️ Spice
          </Text>
        </Pressable>
      </View>
      <View style={[settingsStyles.divider, { backgroundColor: `${tc.accent}33` }]} />
      <View style={settingsStyles.row}>
        <View style={settingsStyles.textCol}>
          <Text style={[settingsStyles.label, { fontFamily: titleFont, color: tc.cream }]}>Hide Eden</Text>
          <Text style={[settingsStyles.desc, { fontFamily: monoFont, color: tc.textDim }]}>
            Fades Eden&apos;s icon and stops her opening on her own. Tap the icon to bring her back any time.
          </Text>
        </View>
        <Switch
          value={isHidden}
          onValueChange={setHidden}
          trackColor={{ false: 'rgba(255,255,255,0.1)', true: `${tc.accent}80` }}
          thumbColor={isHidden ? tc.rose : 'rgba(255,255,255,0.4)'}
        />
      </View>
      <View style={[settingsStyles.divider, { backgroundColor: `${tc.accent}33` }]} />

      {themeShopEnabled && (
        <Pressable
          onPress={onThemesPress}
          style={({ pressed }) => [
            settingsStyles.themesBtn,
            { borderColor: `${tc.accent}40`, backgroundColor: `${tc.accent}0d` },
            pressed && { opacity: 0.75 },
          ]}
        >
          <Ionicons name="color-palette-outline" size={15} color={tc.rose} />
          <Text style={[settingsStyles.themesLabel, { fontFamily: titleFont, color: tc.cream }]}>Themes & Shop</Text>
          <Ionicons name="chevron-forward" size={13} color={tc.textDim} />
        </Pressable>
      )}

      <View style={[settingsStyles.divider, { backgroundColor: `${tc.accent}33` }]} />

      <View style={settingsStyles.donationSection}>
        <Text style={[settingsStyles.donationMsg, { fontFamily: monoFont }]}>
          EdenMux was created by a broke single mother of four, if anyone could use a coffee it&apos;s her. :p Want to buy her a coffee?
        </Text>
        <Pressable
          onPress={() => { Linking.openURL('https://cash.app/$OblivionHappier58137').catch(() => Alert.alert('Could not open link', 'No app could open the Cash App link. You can visit cash.app/$OblivionHappier58137 in your browser.')); }}
          style={({ pressed }) => [
            settingsStyles.donationBar,
            { backgroundColor: `${tc.accent}0d`, borderColor: `${tc.accent}33` },
            pressed && { opacity: 0.7 },
          ]}
        >
          <Ionicons name="cafe-outline" size={15} color={`${tc.accent}99`} />
          <Text style={[settingsStyles.donationAmount, { fontFamily: monoFont }]}>$0.00 USD</Text>
          <Ionicons name="arrow-forward" size={13} color={`${tc.accent}80`} />
        </Pressable>
      </View>

      <View style={[settingsStyles.divider, { backgroundColor: `${tc.accent}22` }]} />

      <Pressable
        onPress={() => { Linking.openURL('mailto:oblivionhappier@icloud.com?subject=EdenMux%20Prayer&body=Hey%2C%20I%20need%20your%20help%20with%20something%20in%20EdenMux...').catch(() => Alert.alert('No mail app found', 'Set up a mail app, or email oblivionhappier@icloud.com directly.')); }}
        style={({ pressed }) => [
          settingsStyles.themesBtn,
          { borderColor: `${tc.accent}40`, backgroundColor: `${tc.accent}0d` },
          pressed && { opacity: 0.75 },
        ]}
      >
        <Ionicons name="mail-outline" size={15} color={tc.rose} />
        <Text style={[settingsStyles.themesLabel, { fontFamily: titleFont, color: tc.cream }]}>Contact Developer</Text>
        <Ionicons name="chevron-forward" size={13} color={tc.textDim} />
      </Pressable>

      <Pressable
        onPress={() => router.push('/privacy')}
        style={({ pressed }) => [
          settingsStyles.themesBtn,
          { borderColor: `${tc.accent}40`, backgroundColor: `${tc.accent}0d` },
          pressed && { opacity: 0.75 },
        ]}
      >
        <Ionicons name="shield-checkmark-outline" size={15} color={tc.rose} />
        <Text style={[settingsStyles.themesLabel, { fontFamily: titleFont, color: tc.cream }]}>Privacy Policy</Text>
        <Ionicons name="chevron-forward" size={13} color={tc.textDim} />
      </Pressable>

      <Pressable
        onPress={onRestore}
        style={({ pressed }) => [
          settingsStyles.themesBtn,
          { borderColor: `${tc.accent}40`, backgroundColor: `${tc.accent}0d` },
          pressed && { opacity: 0.75 },
        ]}
      >
        {isRestoring ? (
          <ActivityIndicator size="small" color={tc.textDim} />
        ) : (
          <>
            <Ionicons name="refresh-outline" size={15} color={tc.textDim} />
            <Text style={[settingsStyles.themesLabel, { fontFamily: titleFont, color: tc.textDim }]}>Restore Purchases</Text>
          </>
        )}
      </Pressable>

      {!user?._p && (
        <>
          <View style={[settingsStyles.divider, { backgroundColor: `${tc.accent}22` }]} />
          <View style={settingsStyles.codeSection}>
            <View style={settingsStyles.codeRow}>
              <TextInput
                style={[settingsStyles.codeInput, { fontFamily: monoFont, color: tc.cream, borderColor: `${tc.accent}33` }]}
                value={codeInput}
                onChangeText={t => { setCodeInput(t); setCodeStatus('idle'); }}
                placeholder="Invite code"
                placeholderTextColor={`${tc.mauve}55`}
                autoCapitalize="none"
                autoCorrect={false}
                editable={!codeLoading && codeStatus !== 'ok'}
              />
              <Pressable
                onPress={handleRedeem}
                disabled={!codeInput.trim() || codeLoading || codeStatus === 'ok'}
                style={({ pressed }) => [
                  settingsStyles.codeBtn,
                  { backgroundColor: `${tc.accent}22`, borderColor: `${tc.accent}44` },
                  pressed && { opacity: 0.7 },
                ]}
              >
                {codeLoading
                  ? <ActivityIndicator size="small" color={tc.rose} />
                  : <Ionicons name={codeStatus === 'ok' ? 'checkmark' : 'arrow-forward'} size={14} color={codeStatus === 'ok' ? tc.success : tc.rose} />
                }
              </Pressable>
            </View>
            {codeStatus === 'fail' && (
              <Text style={[settingsStyles.codeMsg, { fontFamily: monoFont, color: tc.error }]}>{codeError}</Text>
            )}
            {codeStatus === 'ok' && (
              <Text style={[settingsStyles.codeMsg, { fontFamily: monoFont, color: tc.success }]}>Welcome to the garden. ✦</Text>
            )}
          </View>
        </>
      )}

      <View style={[settingsStyles.divider, { backgroundColor: `${tc.accent}15`, marginTop: 12 }]} />
      <View style={settingsStyles.buildRow}>
        <Text style={[settingsStyles.buildLabel, { fontFamily: monoFont, color: `${tc.textMuted}99` }]}>
          build {updateId}
        </Text>
        {updateStatus === 'ready' ? (
          <Pressable onPress={handleApplyUpdate} style={[settingsStyles.updatePill, { borderColor: `${tc.success}60`, backgroundColor: `${tc.success}15` }]}>
            <Text style={[settingsStyles.updatePillText, { fontFamily: monoFont, color: tc.success }]}>restart to apply</Text>
          </Pressable>
        ) : updateStatus === 'available' || updateStatus === 'downloading' ? (
          <View style={[settingsStyles.updatePill, { borderColor: `${tc.accent}40` }]}>
            <ActivityIndicator size="small" color={tc.accent} style={{ transform: [{ scale: 0.65 }] }} />
            <Text style={[settingsStyles.updatePillText, { fontFamily: monoFont, color: tc.textDim }]}>downloading…</Text>
          </View>
        ) : updateStatus === 'checking' ? (
          <View style={[settingsStyles.updatePill, { borderColor: `${tc.accent}30` }]}>
            <ActivityIndicator size="small" color={tc.textDim} style={{ transform: [{ scale: 0.65 }] }} />
            <Text style={[settingsStyles.updatePillText, { fontFamily: monoFont, color: tc.textDim }]}>checking…</Text>
          </View>
        ) : updateStatus === 'current' ? (
          <View style={[settingsStyles.updatePill, { borderColor: `${tc.success}40` }]}>
            <Text style={[settingsStyles.updatePillText, { fontFamily: monoFont, color: `${tc.success}cc` }]}>up to date</Text>
          </View>
        ) : updateStatus === 'error' ? (
          <Pressable onPress={handleCheckUpdate} style={[settingsStyles.updatePill, { borderColor: `${tc.error}40` }]}>
            <Text style={[settingsStyles.updatePillText, { fontFamily: monoFont, color: `${tc.error}cc` }]}>retry</Text>
          </Pressable>
        ) : (
          <Pressable onPress={handleCheckUpdate} style={[settingsStyles.updatePill, { borderColor: `${tc.accent}30` }]}>
            <Text style={[settingsStyles.updatePillText, { fontFamily: monoFont, color: `${tc.textMuted}99` }]}>check for update</Text>
          </Pressable>
        )}
      </View>
    </ScrollView>
  );
}

function voiceErrorMessage(status: number, fallback: string): string {
  if (status === 401 || status === 403) return 'Voice needs an active sign-in. Sign out and back in, then try again.';
  if (status === 413) return 'That recording is too long. Try a shorter one.';
  if (status === 429) return "That's a lot at once. Wait a minute, then try again.";
  if (status === 503) return "Eden's voice isn't available right now. She can still read and write.";
  return fallback;
}

export default function EdenPanel() {
  const {
    messages, isOpen, isThinking, toggleEden, closeEden, sendMessage,
    edenMode, isHidden, isAutoSpeak,
    setEdenMode, setHidden, setAutoSpeak,
    pendingGreeting, clearPendingGreeting,
    isAtDailyLimit, dailyCount, setCoreUnlocked,
  } = useEden();
  const { theme, unlockThemes } = useTheme();
  const tc = useTerminalColors();
  const { config } = useAppConfig();
  const { user } = useAuth();
  const { hasCoreUnlock, unlockedThemeIds, restore, isRestoring } = useSubscription();
  const hasCoreAccess = hasCoreUnlock || !!user?._p;

  useEffect(() => {
    setCoreUnlocked(hasCoreAccess);
  }, [hasCoreAccess, setCoreUnlocked]);

  const { unlockedThemes } = useTheme();
  useEffect(() => {
    const toAdd = unlockedThemeIds.filter(id => !unlockedThemes.includes(id));
    if (toAdd.length > 0) unlockThemes(unlockedThemeIds);
  }, [unlockedThemeIds]);

  const [input, setInput] = useState('');
  const [isSpeaking, setIsSpeaking] = useState(false);
  const [isLoadingVoice, setIsLoadingVoice] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [showThemes, setShowThemes] = useState(false);
  const [showPaywall, setShowPaywall] = useState(false);
  const [isRecording, setIsRecording] = useState(false);
  const [isTranscribing, setIsTranscribing] = useState(false);
  const [volume, setVolume] = useState(1.0);
  const volumeRef = useRef(1.0);
  const scrollRef = useRef<ScrollView>(null);
  const expandAnim = useRef(new Animated.Value(0)).current;
  const soundRef = useRef<Audio.Sound | null>(null);
  const recordingRef = useRef<Audio.Recording | null>(null);
  const autoSpeakRef = useRef(false);
  // Goes up each time speech starts or stops, so a slow reply from the voice
  // service can tell it has been cancelled or replaced.
  const speechTurnRef = useRef(0);
  const voiceErrorShownRef = useRef(false);
  const micBusyRef = useRef(false);
  const micStartingRef = useRef(false);
  const isOpenRef = useRef(isOpen);
  const isThinkingRef = useRef(isThinking);
  const isAutoSpeakRef = useRef(isAutoSpeak);
  const lastEdenMsgIdRef = useRef<string | null>(null);
  const pulseAnim = useRef(new Animated.Value(1)).current;
  const insets = useSafeAreaInsets();
  const keyboardY = useRef(new Animated.Value(0)).current;
  const [keyboardTop, setKeyboardTop] = useState<number | null>(null);
  const { height: windowHeight } = useWindowDimensions();

  useEffect(() => {
    Animated.spring(expandAnim, {
      toValue: isOpen ? 1 : 0,
      useNativeDriver: false,
      tension: 80,
      friction: 10,
    }).start();
  }, [isOpen]);

  useEffect(() => {
    if (isOpen) setTimeout(() => scrollRef.current?.scrollToEnd({ animated: true }), 100);
  }, [messages.length, isOpen]);

  useEffect(() => { isThinkingRef.current = isThinking; }, [isThinking]);
  useEffect(() => { isAutoSpeakRef.current = isAutoSpeak; }, [isAutoSpeak]);
  useEffect(() => {
    volumeRef.current = volume;
    soundRef.current?.setVolumeAsync(volume).catch(() => {});
  }, [volume]);

  useEffect(() => { return () => {
    speechTurnRef.current++;
    soundRef.current?.unloadAsync().catch(() => {});
    recordingRef.current?.stopAndUnloadAsync().catch(() => {});
    recordingRef.current = null;
  }; }, []);

  // The mic must not stay on behind a closed panel, where nothing shows it.
  useEffect(() => {
    isOpenRef.current = isOpen;
    if (isOpen || !recordingRef.current) return;
    recordingRef.current.stopAndUnloadAsync().catch(() => {});
    recordingRef.current = null;
    setIsRecording(false);
  }, [isOpen]);

  useEffect(() => {
    if (isRecording) {
      Animated.loop(
        Animated.sequence([
          Animated.timing(pulseAnim, { toValue: 0.3, duration: 700, useNativeDriver: true }),
          Animated.timing(pulseAnim, { toValue: 1, duration: 700, useNativeDriver: true }),
        ])
      ).start();
    } else {
      pulseAnim.stopAnimation();
      Animated.timing(pulseAnim, { toValue: 1, duration: 150, useNativeDriver: true }).start();
    }
  }, [isRecording]);

  // Read each new reply aloud, once. Saved history, greetings (handled below)
  // and error notices are skipped.
  useEffect(() => {
    const last = messages[messages.length - 1];
    if (isThinking || !last || last.role !== 'eden' || last.id === lastEdenMsgIdRef.current) return;
    lastEdenMsgIdRef.current = last.id;
    const askedByVoice = autoSpeakRef.current;
    autoSpeakRef.current = false;
    if (pendingGreeting || last.isError || Date.now() - last.timestamp > 10_000) return;
    if (hasCoreAccess && config.features.voiceInput && (askedByVoice || isAutoSpeakRef.current)) {
      speakText(last.content, true);
    }
  }, [messages, isThinking, pendingGreeting, hasCoreAccess]);

  useEffect(() => {
    if (!pendingGreeting) return;
    const timer = setTimeout(() => {
      if (hasCoreAccess && isAutoSpeakRef.current && config.features.voiceInput) speakText(pendingGreeting, true);
      clearPendingGreeting();
    }, 2000);
    return () => clearTimeout(timer);
  }, [pendingGreeting, hasCoreAccess]);

  useEffect(() => {
    const showEvent = Platform.OS === 'ios' ? 'keyboardWillShow' : 'keyboardDidShow';
    const hideEvent = Platform.OS === 'ios' ? 'keyboardWillHide' : 'keyboardDidHide';
    const onShow = Keyboard.addListener(showEvent, (e) => setKeyboardTop(e.endCoordinates.screenY));
    const onHide = Keyboard.addListener(hideEvent, () => setKeyboardTop(null));
    return () => { onShow.remove(); onHide.remove(); };
  }, []);

  const handleSend = async () => {
    const text = input.trim();
    if (!text) return;
    // Keep the text: Send shows a spinner until Eden has answered the last one.
    if (isThinking) return;
    if (isAtDailyLimit) { setShowPaywall(true); return; }
    setInput('');
    setShowSettings(false);
    await sendMessage(text);
  };

  const handleRestore = async () => {
    if (isRestoring) return;
    try {
      const info = await restore();
      const active = info.entitlements.active ?? {};
      const hasCoreNow = 'core_unlock' in active;
      const restoredThemes = PAID_THEME_IDS.filter(id => {
        const entId = THEMES[id]?.rcEntitlementId;
        return !!entId && entId in active;
      });
      if (restoredThemes.length > 0) unlockThemes(restoredThemes);
      if (hasCoreNow) {
        setCoreUnlocked(true);
        Alert.alert('Purchases restored', 'Core access restored. ✦');
      } else if (restoredThemes.length > 0) {
        Alert.alert('Purchases restored', `Restored ${restoredThemes.length} theme(s). ✦`);
      } else {
        Alert.alert('Nothing to restore', 'No previous purchases were found for this store account.');
      }
    } catch {
      Alert.alert('Restore failed', 'Could not restore purchases. Check your connection and try again.');
    }
  };

  const handleToggle = () => { toggleEden(); if (showSettings) setShowSettings(false); };

  const stopSpeaking = async () => {
    speechTurnRef.current++;
    const sound = soundRef.current;
    soundRef.current = null;
    setIsSpeaking(false);
    setIsLoadingVoice(false);
    try { await sound?.stopAsync(); } catch {}
    try { await sound?.unloadAsync(); } catch {}
  };

  /** `auto` marks speech the user didn't tap for, which must not nag when it fails. */
  const speakText = async (text: string, auto = false) => {
    // Switching the audio session to playback would cut off a recording.
    if (!text || recordingRef.current || micStartingRef.current) return;
    await stopSpeaking();
    const turn = ++speechTurnRef.current;
    const isCurrent = () => speechTurnRef.current === turn;
    setIsLoadingVoice(true);
    try {
      const url = new URL('/api/eden/speak', getApiUrl()).toString();
      const speakHeaders: Record<string, string> = { 'Content-Type': 'application/json' };
      if (user?.token) speakHeaders['Authorization'] = `Bearer ${user.token}`;
      const res = await fetchWithTimeout(url, {
        method: 'POST',
        headers: speakHeaders,
        body: JSON.stringify({ text }),
      }, 60000);
      if (!res.ok) throw new ApiError(res.status, voiceErrorMessage(res.status, "Eden's voice could not be played right now. Please try again."));
      const buffer = await res.arrayBuffer();
      if (!isCurrent()) return;
      const bytes = new Uint8Array(buffer);
      let binary = '';
      const chunkSize = 8192;
      for (let i = 0; i < bytes.length; i += chunkSize) binary += String.fromCharCode(...Array.from(bytes.subarray(i, i + chunkSize)));
      const tempUri = (FileSystem.cacheDirectory ?? '') + 'eden_voice.mp3';
      await FileSystem.writeAsStringAsync(tempUri, btoa(binary), { encoding: FileSystem.EncodingType.Base64 });
      if (!isCurrent()) return;
      await Audio.setAudioModeAsync({ allowsRecordingIOS: false, playsInSilentModeIOS: true, staysActiveInBackground: false });
      const { sound } = await Audio.Sound.createAsync({ uri: tempUri }, { shouldPlay: isCurrent(), volume: volumeRef.current });
      if (!isCurrent()) { await sound.unloadAsync(); return; }
      soundRef.current = sound;
      setIsSpeaking(true);
      sound.setOnPlaybackStatusUpdate((status) => {
        if (!status.isLoaded || !status.didJustFinish) return;
        sound.unloadAsync().catch(() => {});
        if (soundRef.current === sound) { soundRef.current = null; setIsSpeaking(false); }
      });
    } catch (e) {
      if (!isCurrent()) return;
      setIsSpeaking(false);
      // Auto-speak runs after every reply. Say why it's silent once, not each time.
      if (auto && voiceErrorShownRef.current) return;
      if (auto) voiceErrorShownRef.current = true;
      Alert.alert('Voice unavailable', requestErrorMessage(e));
    }
    finally { if (isCurrent()) setIsLoadingVoice(false); }
  };

  const handleSpeak = async () => {
    const lastEden = [...messages].reverse().find(m => m.role === 'eden');
    if (!lastEden) {
      Alert.alert('Nothing to read yet', 'Ask Eden something first, then tap here to hear the reply.');
      return;
    }
    if (isSpeaking) { await stopSpeaking(); return; }
    if (recordingRef.current) {
      Alert.alert('Still recording', 'Tap the mic to finish your recording first.');
      return;
    }
    await speakText(lastEden.content);
  };

  const stopRecording = async () => {
    const recording = recordingRef.current;
    recordingRef.current = null;
    setIsRecording(false);
    if (!recording) return;
    setIsTranscribing(true);
    try {
      await recording.stopAndUnloadAsync();
      const uri = recording.getURI();
      if (!uri) {
        Alert.alert('Recording failed', 'No audio was captured. Tap the mic and try again.');
        return;
      }
      const base64 = await FileSystem.readAsStringAsync(uri, { encoding: FileSystem.EncodingType.Base64 });
      const url = new URL('/api/eden/transcribe', getApiUrl()).toString();
      const transcribeHeaders: Record<string, string> = { 'Content-Type': 'application/json' };
      if (user?.token) transcribeHeaders['Authorization'] = `Bearer ${user.token}`;
      const res = await fetchWithTimeout(url, {
        method: 'POST',
        headers: transcribeHeaders,
        body: JSON.stringify({ audio: base64 }),
      }, 60000);
      if (!res.ok) {
        Alert.alert('Voice input failed', voiceErrorMessage(res.status, 'Could not transcribe that recording. Please try again.'));
        return;
      }
      const data = await res.json();
      const transcribed = (data.text || '').trim();
      if (!transcribed) {
        Alert.alert('No speech detected', "Eden couldn't hear anything in that recording. Tap the mic and try again.");
        return;
      }
      if (isThinkingRef.current) {
        // Eden is still answering, so this can't be sent yet. Don't lose it.
        setInput(transcribed);
        return;
      }
      if (isAtDailyLimit) {
        setInput(transcribed);
        setShowPaywall(true);
        return;
      }
      autoSpeakRef.current = true;
      void sendMessage(transcribed);
    } catch (e) {
      console.error('Mic stop failed.');
      Alert.alert('Voice input failed', requestErrorMessage(e));
    } finally {
      setIsTranscribing(false);
    }
  };

  const startRecording = async () => {
    micStartingRef.current = true;
    try {
      const { status, canAskAgain } = await Audio.requestPermissionsAsync();
      if (status !== 'granted') {
        Alert.alert('Microphone blocked', canAskAgain === false
          ? 'Microphone access is off for EdenMux. Turn it on in your device Settings to talk to Eden.'
          : 'Eden needs microphone access to hear you. Allow it when asked, or type your message instead.');
        return;
      }
      if (!isAutoSpeakRef.current) setAutoSpeak(true);
      // Otherwise Eden's own voice ends up in the recording.
      await stopSpeaking();
      await Audio.setAudioModeAsync({ allowsRecordingIOS: true, playsInSilentModeIOS: true });
      const { recording } = await Audio.Recording.createAsync(
        Audio.RecordingOptionsPresets.HIGH_QUALITY
      );
      if (!isOpenRef.current) { await recording.stopAndUnloadAsync(); return; }
      recordingRef.current = recording;
      setIsRecording(true);
    } catch {
      console.error('Mic start failed.');
      setIsRecording(false);
      Alert.alert('Microphone unavailable', 'Could not start recording. Check that no other app is using the mic, then try again.');
    } finally {
      micStartingRef.current = false;
    }
  };

  const handleMicPress = async () => {
    // A second tap while the mic is starting or stopping would run both at once.
    if (isTranscribing || micBusyRef.current) return;
    micBusyRef.current = true;
    try {
      if (recordingRef.current) await stopRecording();
      else await startRecording();
    } finally {
      micBusyRef.current = false;
    }
  };

  const handleVolumeChange = useCallback((v: number) => {
    setVolume(v);
  }, []);

  // Keep the whole panel between the status bar and the keyboard: shrink it if
  // it can't fit, and move it up only as far as the keyboard covers it.
  const topOffset = Platform.OS === 'web' ? 67 + insets.top + 50 : insets.top + 50;
  const bottomLimit = (keyboardTop ?? windowHeight - insets.bottom) - 8;
  const openHeight = Math.max(200, Math.min(showSettings ? 580 : 460, bottomLimit - insets.top - 8));
  const lift = isOpen ? Math.max(0, topOffset + openHeight - bottomLimit) : 0;
  useEffect(() => {
    Animated.timing(keyboardY, { toValue: -lift, duration: 200, useNativeDriver: true }).start();
  }, [lift, keyboardY]);

  const panelWidth = expandAnim.interpolate({ inputRange: [0, 1], outputRange: [52, 300] });
  const panelHeight = expandAnim.interpolate({ inputRange: [0, 1], outputRange: [52, openHeight] });
  const panelRadius = expandAnim.interpolate({ inputRange: [0, 1], outputRange: [26, 16] });
  const headerOpacity = expandAnim.interpolate({ inputRange: [0.6, 1], outputRange: [0, 1] });
  const avatarScale = expandAnim.interpolate({ inputRange: [0, 0.5], outputRange: [1, 0], extrapolate: 'clamp' });

  return (
    <>
      <Animated.View style={[
        styles.outerContainer,
        { top: topOffset, right: 10, transform: [{ translateY: keyboardY }] },
      ]}>
      <Animated.View style={[
        styles.container,
        { width: panelWidth, height: panelHeight, borderRadius: panelRadius, shadowColor: tc.accent },
      ]}>
        <Image source={theme.edenPortrait} style={styles.bgImage} resizeMode="cover" />
        <View style={styles.bgOverlay} />

        <Pressable onPress={handleToggle} style={styles.avatarBtn} pointerEvents={isOpen ? 'none' : 'auto'}>
          <Animated.View style={{ opacity: avatarScale }}>
            <View style={[styles.avatarCircle, { borderColor: isHidden ? `${tc.accent}33` : `${tc.accent}99`, opacity: isHidden ? 0.45 : 1 }]}>
              <Image source={theme.edenPortrait} style={styles.avatarImg} />
              <View style={[styles.avatarGlow, { borderColor: `${tc.accent}4d` }]} />
            </View>
          </Animated.View>
        </Pressable>

        <Animated.View pointerEvents={isOpen ? 'auto' : 'none'} style={[styles.panelContent, { opacity: headerOpacity }]}>
          <View style={[styles.panelHeader, { borderBottomColor: `${tc.accent}40` }]}>
            <View style={styles.headerLeft}>
              <View style={[styles.headerDot, { backgroundColor: tc.rose }]} />
              <Text style={[styles.headerTitle, { fontFamily: titleFont, color: tc.cream }]}>Eden</Text>
            </View>
            <View style={styles.headerActions}>
              <Pressable
                onPress={hasCoreAccess ? handleSpeak : () => setShowPaywall(true)}
                style={styles.headerBtn}
                hitSlop={6}
                disabled={hasCoreAccess && isLoadingVoice}
              >
                {isLoadingVoice
                  ? <ActivityIndicator size="small" color={tc.rose} />
                  : <Ionicons
                      name={hasCoreAccess ? (isSpeaking ? 'volume-high' : 'volume-medium-outline') : 'lock-closed-outline'}
                      size={16}
                      color={hasCoreAccess && isSpeaking ? tc.rose : tc.textDim}
                    />
                }
              </Pressable>
              <Pressable testID="eden-settings" onPress={() => setShowSettings(s => !s)} style={styles.headerBtn} hitSlop={6}>
                <Ionicons name={showSettings ? 'close-circle-outline' : 'settings-outline'} size={15} color={showSettings ? tc.rose : tc.textDim} />
              </Pressable>
              <Pressable onPress={closeEden} style={styles.headerBtn} hitSlop={6}>
                <Ionicons name="chevron-down" size={16} color={tc.textDim} />
              </Pressable>
            </View>
          </View>

          {!showSettings && (
            <View style={[modeBarStyles.bar, { borderBottomColor: `${tc.accent}33` }]}>
              <View style={{ flexDirection: 'row', gap: 6, alignItems: 'center' }}>
                <Pressable
                  onPress={hasCoreAccess ? () => setAutoSpeak(true) : () => setShowPaywall(true)}
                  style={({ pressed }) => [
                    modeBarStyles.modeBtn,
                    hasCoreAccess && isAutoSpeak && { backgroundColor: `${tc.rose}22`, borderColor: `${tc.rose}66` },
                    (!hasCoreAccess || !isAutoSpeak) && { borderColor: `${tc.accent}33` },
                    pressed && { opacity: 0.7 },
                  ]}
                >
                  {hasCoreAccess
                    ? <Ionicons name="volume-high" size={12} color={isAutoSpeak ? tc.rose : tc.textDim} />
                    : <Ionicons name="lock-closed-outline" size={12} color={tc.textMuted} />
                  }
                  <Text style={[modeBarStyles.modeBtnText, { fontFamily: monoFont, color: hasCoreAccess && isAutoSpeak ? tc.rose : tc.textDim }]}>Speak</Text>
                </Pressable>
                <Pressable
                  onPress={() => {
                    if (hasCoreAccess) { setAutoSpeak(false); stopSpeaking(); }
                    // Without Core, Eden is already in Type mode; explain instead of doing nothing.
                    else Alert.alert('Already in Type mode', 'Eden replies in text. Spoken replies need Core, which you can unlock from the Speak button.');
                  }}
                  style={({ pressed }) => [
                    modeBarStyles.modeBtn,
                    (!hasCoreAccess || !isAutoSpeak) && { backgroundColor: `${tc.accent}1a`, borderColor: `${tc.accent}55` },
                    hasCoreAccess && isAutoSpeak && { borderColor: `${tc.accent}33` },
                    pressed && { opacity: 0.7 },
                  ]}
                >
                  <Ionicons name="chatbubble-ellipses-outline" size={12} color={!hasCoreAccess || !isAutoSpeak ? tc.cream : tc.textDim} />
                  <Text style={[modeBarStyles.modeBtnText, { fontFamily: monoFont, color: !hasCoreAccess || !isAutoSpeak ? tc.cream : tc.textDim }]}>Type</Text>
                </Pressable>
              </View>
              {hasCoreAccess && isAutoSpeak && (
                <View style={modeBarStyles.sliderRow}>
                  <Ionicons name="volume-low" size={11} color={tc.textDim} />
                  <VolumeSlider volume={volume} onChange={handleVolumeChange} rose={tc.rose} />
                  <Ionicons name="volume-high" size={11} color={tc.textDim} />
                </View>
              )}
            </View>
          )}

          {showSettings ? (
            <SettingsDrawer
              edenMode={edenMode}
              isHidden={isHidden}
              isAutoSpeak={isAutoSpeak}
              setEdenMode={setEdenMode}
              setHidden={setHidden}
              setAutoSpeak={setAutoSpeak}
              onThemesPress={() => setShowThemes(true)}
              themeShopEnabled={config.features.themeShop}
              onRestore={handleRestore}
              hasCoreAccess={hasCoreAccess}
              onVoiceLocked={() => setShowPaywall(true)}
            />
          ) : (
            <>
              <ScrollView
                ref={scrollRef}
                style={styles.chatArea}
                contentContainerStyle={styles.chatContent}
                keyboardShouldPersistTaps="handled"
                showsVerticalScrollIndicator={false}
              >
                {messages.map(msg => (
                  <EdenBubble key={msg.id} msg={msg} accent={tc.accent} cream={tc.cream} textDim={tc.textDim} />
                ))}
                {isThinking && <ThinkingDots accent={tc.accent} />}
              </ScrollView>

              {isAtDailyLimit && (
                <Pressable
                  onPress={() => setShowPaywall(true)}
                  style={[styles.limitBanner, { backgroundColor: `${tc.accent}18`, borderColor: `${tc.accent}44` }]}
                >
                  <Ionicons name="lock-closed-outline" size={12} color={tc.accent} />
                  <Text style={[styles.limitBannerText, { fontFamily: monoFont, color: tc.accent }]}>
                    {`Daily limit reached (${dailyCount}/15) — Unlock Core for unlimited`}
                  </Text>
                  <Ionicons name="chevron-forward" size={12} color={tc.accent} />
                </Pressable>
              )}
              <View style={[styles.inputRow, { borderTopColor: `${tc.accent}33` }]}>
                {config.features.voiceInput && (
                  <Pressable
                    onPress={hasCoreAccess ? handleMicPress : () => setShowPaywall(true)}
                    disabled={hasCoreAccess && isTranscribing}
                    style={({ pressed }) => [
                      styles.micBtn,
                      {
                        backgroundColor: isRecording ? `${tc.rose}22` : `${tc.accent}1a`,
                        borderColor: isRecording ? `${tc.rose}99` : hasCoreAccess ? `${tc.accent}4d` : `${tc.accent}22`,
                      },
                      pressed && { opacity: 0.7 },
                    ]}
                  >
                    {!hasCoreAccess
                      ? <Ionicons name="lock-closed-outline" size={13} color={tc.textMuted} />
                      : isTranscribing
                        ? <ActivityIndicator size="small" color={tc.rose} />
                        : <Animated.View style={{ opacity: pulseAnim }}>
                            <Ionicons
                              name={isRecording ? 'mic' : 'mic-outline'}
                              size={15}
                              color={isRecording ? tc.rose : tc.textDim}
                            />
                          </Animated.View>
                    }
                  </Pressable>
                )}
                {config.features.voiceInput && (
                  <Pressable
                    onPress={hasCoreAccess ? stopSpeaking : () => setShowPaywall(true)}
                    disabled={hasCoreAccess && !isSpeaking && !isLoadingVoice}
                    style={({ pressed }) => [
                      styles.micBtn,
                      {
                        backgroundColor: isSpeaking ? `${tc.rose}22` : `${tc.accent}0d`,
                        borderColor: isSpeaking ? `${tc.rose}80` : `${tc.accent}2a`,
                      },
                      pressed && { opacity: 0.7 },
                    ]}
                  >
                    {isLoadingVoice
                      ? <ActivityIndicator size="small" color={tc.rose} />
                      : <Ionicons
                          name={hasCoreAccess ? 'volume-mute' : 'lock-closed-outline'}
                          size={14}
                          color={hasCoreAccess && isSpeaking ? tc.rose : tc.textMuted}
                        />
                    }
                  </Pressable>
                )}
                <TextInput
                  testID="eden-input"
                  style={[styles.input, { fontFamily: monoFont, color: tc.text, borderColor: `${tc.accent}33` }]}
                  value={input}
                  onChangeText={setInput}
                  placeholder={isRecording ? 'Listening...' : 'Ask Eden...'}
                  placeholderTextColor={isRecording ? `${tc.rose}99` : `${tc.mauve}80`}
                  onSubmitEditing={handleSend}
                  returnKeyType="send"
                  blurOnSubmit={false}
                  multiline={false}
                  editable={!isRecording && !isTranscribing}
                />
                <Pressable
                  testID="eden-send"
                  onPress={handleSend}
                  style={({ pressed }) => [
                    styles.sendBtn,
                    { backgroundColor: `${tc.accent}1a`, borderColor: `${tc.accent}4d` },
                    pressed && { backgroundColor: `${tc.accent}40` },
                  ]}
                  disabled={!input.trim() || isThinking || isRecording}
                >
                  {isThinking
                    ? <ActivityIndicator size="small" color={tc.rose} />
                    : <Ionicons name="arrow-up" size={16} color={input.trim() && !isRecording ? tc.rose : tc.textMuted} />
                  }
                </Pressable>
              </View>
            </>
          )}
        </Animated.View>
      </Animated.View>
      </Animated.View>

      <ThemeShop visible={showThemes} onClose={() => setShowThemes(false)} />
      <PaywallModal
        visible={showPaywall}
        reason={isAtDailyLimit ? 'limit' : 'voice'}
        onClose={() => setShowPaywall(false)}
        onCoreUnlocked={() => { setCoreUnlocked(true); setShowPaywall(false); }}
      />
    </>
  );
}

const styles = StyleSheet.create({
  outerContainer: {
    position: 'absolute', zIndex: 100, elevation: 10,
  },
  container: {
    overflow: 'hidden',
    shadowOffset: { width: 0, height: 4 }, shadowOpacity: 0.35, shadowRadius: 12,
  },
  bgImage: { position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, width: '100%', height: '100%' },
  bgOverlay: { position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, backgroundColor: 'rgba(15,8,12,0.78)' },
  avatarBtn: { position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, alignItems: 'center', justifyContent: 'center' },
  avatarCircle: { width: 46, height: 46, borderRadius: 23, overflow: 'hidden', borderWidth: 1.5 },
  avatarImg: { width: '100%', height: '100%' },
  avatarGlow: { position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, borderRadius: 23, borderWidth: 1 },
  panelContent: { flex: 1 },
  panelHeader: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between',
    paddingHorizontal: 12, paddingTop: 10, paddingBottom: 6,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  headerLeft: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  headerDot: { width: 6, height: 6, borderRadius: 3 },
  headerTitle: { fontSize: 14, letterSpacing: 1.5 },
  headerActions: { flexDirection: 'row', gap: 4 },
  headerBtn: { width: 24, height: 24, alignItems: 'center', justifyContent: 'center' },
  chatArea: { flex: 1 },
  chatContent: { paddingHorizontal: 10, paddingVertical: 8, gap: 6 },
  inputRow: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 10, paddingVertical: 8, borderTopWidth: StyleSheet.hairlineWidth, gap: 6 },
  input: { flex: 1, minHeight: 42, backgroundColor: 'rgba(255,255,255,0.07)', borderRadius: 10, paddingHorizontal: 14, paddingVertical: 10, fontSize: 14, borderWidth: StyleSheet.hairlineWidth },
  sendBtn: { width: 30, height: 30, borderRadius: 15, alignItems: 'center', justifyContent: 'center', borderWidth: StyleSheet.hairlineWidth },
  micBtn: { width: 28, height: 28, borderRadius: 14, alignItems: 'center', justifyContent: 'center', borderWidth: StyleSheet.hairlineWidth },
  limitBanner: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 10, paddingVertical: 6, borderTopWidth: StyleSheet.hairlineWidth },
  limitBannerText: { flex: 1, fontSize: 10, letterSpacing: 0.3 },
});

const bubbleStyles = StyleSheet.create({
  row: { flexDirection: 'row', marginBottom: 4 },
  rowEden: { justifyContent: 'flex-start' },
  rowUser: { justifyContent: 'flex-end' },
  bubble: { maxWidth: '85%', borderRadius: 12, paddingHorizontal: 10, paddingVertical: 7, borderWidth: StyleSheet.hairlineWidth },
  bubbleEden: { borderBottomLeftRadius: 4 },
  bubbleUser: { borderBottomRightRadius: 4 },
  text: { fontSize: 11, lineHeight: 16 },
  dot: { width: 5, height: 5, borderRadius: 2.5 },
});

const modeBarStyles = StyleSheet.create({
  bar: {
    paddingHorizontal: 10, paddingVertical: 7,
    borderBottomWidth: StyleSheet.hairlineWidth,
    gap: 6,
  },
  topRow: { flexDirection: 'row', gap: 6, alignItems: 'center' },
  modeBtn: {
    flexDirection: 'row', alignItems: 'center', gap: 5,
    borderWidth: 1, borderRadius: 20,
    paddingVertical: 4, paddingHorizontal: 10,
  },
  modeBtnText: { fontSize: 10, letterSpacing: 0.6 },
  sliderRow: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingTop: 4, paddingHorizontal: 2 },
});

const modeStyles = StyleSheet.create({
  row: { flexDirection: 'row', gap: 8, paddingBottom: 10, paddingHorizontal: 2 },
  pill: {
    flex: 1, alignItems: 'center', justifyContent: 'center',
    paddingVertical: 8, borderRadius: 10, borderWidth: 1,
    backgroundColor: 'rgba(255,255,255,0.04)',
  },
  pillText: { fontSize: 12, letterSpacing: 0.5 },
});

const settingsStyles = StyleSheet.create({
  drawer: { paddingHorizontal: 14, paddingTop: 12, paddingBottom: 8 },
  row: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 10, paddingVertical: 10 },
  textCol: { flex: 1 },
  label: { fontSize: 12, letterSpacing: 0.8, marginBottom: 4 },
  desc: { fontSize: 10, lineHeight: 14 },
  divider: { height: StyleSheet.hairlineWidth },
  themesBtn: { flexDirection: 'row', alignItems: 'center', gap: 8, borderWidth: 1, borderRadius: 10, paddingVertical: 10, paddingHorizontal: 12, marginVertical: 10 },
  themesLabel: { flex: 1, fontSize: 12, letterSpacing: 0.8 },
  donationSection: { paddingTop: 10, gap: 8, alignItems: 'center' },
  donationMsg: { fontSize: 10, color: 'rgba(255,255,255,0.35)', textAlign: 'center', lineHeight: 15, fontStyle: 'italic' },
  donationBar: { flexDirection: 'row', alignItems: 'center', gap: 8, borderWidth: 1, borderRadius: 8, paddingVertical: 8, paddingHorizontal: 14, width: '100%' },
  donationAmount: { flex: 1, fontSize: 12, color: 'rgba(255,255,255,0.3)' },
  codeSection: { paddingTop: 8, gap: 4 },
  codeRow: { flexDirection: 'row', gap: 6, alignItems: 'center' },
  codeInput: { flex: 1, height: 30, backgroundColor: 'rgba(255,255,255,0.04)', borderWidth: StyleSheet.hairlineWidth, borderRadius: 8, paddingHorizontal: 10, fontSize: 11 },
  codeBtn: { width: 30, height: 30, borderRadius: 8, alignItems: 'center', justifyContent: 'center', borderWidth: StyleSheet.hairlineWidth },
  codeMsg: { fontSize: 10, paddingLeft: 2 },
  buildRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingTop: 10, paddingBottom: 4 },
  buildLabel: { fontSize: 9, letterSpacing: 0.5 },
  updatePill: { flexDirection: 'row', alignItems: 'center', gap: 4, borderWidth: StyleSheet.hairlineWidth, borderRadius: 6, paddingVertical: 3, paddingHorizontal: 7 },
  updatePillText: { fontSize: 9, letterSpacing: 0.3 },
});

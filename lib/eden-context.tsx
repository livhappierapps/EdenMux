import React, { createContext, useContext, useState, useEffect, useRef, useCallback } from 'react';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { AppState, Platform } from 'react-native';
import { ApiError, apiRequest, requestErrorMessage } from '@/lib/query-client';
import { useAuth } from '@/lib/auth-context';

export interface EdenMessage {
  id: string;
  role: 'user' | 'eden';
  content: string;
  timestamp: number;
  /** A problem report rather than something Eden said. Not spoken, saved or sent back to her. */
  isError?: boolean;
}

export interface ModerationStatus {
  banned: boolean;
  permanent: boolean;
  banUntil: string | null;
  remainingMs: number;
  warningCount: number;
  banCount: number;
}

export type EdenMode = 'sugar' | 'spice';

const FREE_DAILY_LIMIT = 15;
const DAILY_COUNT_KEY = '@eden_daily_count';
const DAILY_DATE_KEY = '@eden_daily_date';
const CHAT_HISTORY_KEY = '@eden_chat_history';

interface EdenContextType {
  messages: EdenMessage[];
  isOpen: boolean;
  isThinking: boolean;
  moderation: ModerationStatus | null;
  deviceId: string | null;
  edenMode: EdenMode;
  isHidden: boolean;
  isAutoSpeak: boolean;
  pendingGreeting: string | null;
  dailyCount: number;
  isAtDailyLimit: boolean;
  sendMessage: (text: string) => Promise<void>;
  openEden: () => void;
  closeEden: () => void;
  toggleEden: () => void;
  clearChat: () => void;
  setEdenMode: (v: EdenMode) => void;
  setHidden: (v: boolean) => void;
  setAutoSpeak: (v: boolean) => void;
  triggerError: () => void;
  clearPendingGreeting: () => void;
  setCoreUnlocked: (v: boolean) => void;
}

const EdenContext = createContext<EdenContextType | null>(null);

const STORAGE_KEYS = {
  deviceId: '@eden_device_id',
  moderation: '@eden_moderation',
  edenMode: '@eden_mode',
  hidden: '@eden_hidden',
  autoSpeak: '@eden_auto_speak',
  firstOpen: '@eden_first_open',
};

function generateDeviceId(): string {
  return 'dev_' + Date.now().toString(36) + Math.random().toString(36).substr(2, 12);
}

function genId(): string {
  return Date.now().toString() + Math.random().toString(36).substr(2, 6);
}

/** The user's own calendar day, so the free limit resets at their midnight. */
function todayString(): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

const historyKey = (userId: string) => `${CHAT_HISTORY_KEY}:${userId}`;

function systemMessage(content: string, isError = false): EdenMessage {
  return { id: genId(), role: 'eden', content, timestamp: Date.now(), ...(isError ? { isError } : {}) };
}

function chatErrorMessage(e: unknown): string {
  if (e instanceof ApiError) {
    if (e.status === 401) return 'Your session has ended. Sign out from the terminal bar, sign back in, and I\'ll be right here.';
    if (e.status === 429 || e.status === 503 || e.status === 502) return e.message;
    return 'Something went wrong on my end. Try again in a moment.';
  }
  return `I couldn't reach my garden. ${requestErrorMessage(e)}`;
}

export function EdenProvider({ children }: { children: React.ReactNode }) {
  const { user } = useAuth();
  const [messages, setMessages] = useState<EdenMessage[]>([]);
  const [isOpen, setIsOpen] = useState(false);
  const [isThinking, setIsThinking] = useState(false);
  const [moderation, setModeration] = useState<ModerationStatus | null>(null);
  const [deviceId, setDeviceId] = useState<string | null>(null);
  const [edenMode, setEdenModeState] = useState<EdenMode>('spice');
  const [isHidden, setIsHiddenState] = useState(false);
  const [isAutoSpeak, setIsAutoSpeakState] = useState(true);
  const [pendingGreeting, setPendingGreetingState] = useState<string | null>(null);
  const [dailyCount, setDailyCount] = useState(0);
  const [coreUnlocked, setCoreUnlockedState] = useState(false);
  const errorCooldown = useRef(false);
  const userId = user?.userId ?? null;
  const token = user?.token;
  const userIdRef = useRef(userId);
  // Whose conversation `messages` holds. Null while one is being loaded.
  const [chatOwner, setChatOwner] = useState<string | null>(null);

  const isAtDailyLimit = !coreUnlocked && !user?._p && dailyCount >= FREE_DAILY_LIMIT;

  const setCoreUnlocked = useCallback((v: boolean) => {
    setCoreUnlockedState(v);
  }, []);

  const isPrivileged = coreUnlocked || !!user?._p;

  useEffect(() => {
    initEden();
  }, []);

  // Each account has its own conversation. Without this, whoever signed in next
  // on the same phone saw the last person's chat.
  useEffect(() => {
    userIdRef.current = userId;
    setChatOwner(null);
    setMessages([]);
    setPendingGreetingState(null);
    setIsThinking(false);
    if (!userId) {
      setIsOpen(false);
      setModeration(null);
      return;
    }
    let cancelled = false;
    (async () => {
      const history = await loadChatHistory(userId);
      const firstOpen = history.length === 0 ? await isFirstOpen() : false;
      if (cancelled) return;
      if (history.length > 0) {
        setMessages(history);
      } else {
        const greeting = firstOpen
          ? "Hello, I'm Eden. The Goddess in charge of this garden. I'm here to walk you through my garden and explain the rules according to Apple, answer all your questions, assist you with errors you encounter, and anything else you could possibly ever need in the EdenMux app. Just tap my icon if you ever need me. Let's jump in!"
          : "Hello again! I'm always here to walk you through my garden. Let me know if you need anything.";
        setMessages([systemMessage(greeting)]);
        setPendingGreetingState(greeting);
      }
      setChatOwner(userId);
    })();
    return () => { cancelled = true; };
  }, [userId]);

  useEffect(() => {
    if (!isPrivileged || !chatOwner || chatOwner !== userId) return;
    if (!messages.some(m => m.role === 'user')) return;
    AsyncStorage.setItem(
      historyKey(chatOwner),
      JSON.stringify(messages.filter(m => !m.isError).slice(-50)),
    ).catch(() => {});
  }, [messages, chatOwner, userId, isPrivileged]);

  useEffect(() => {
    if (deviceId && token) checkModeration(deviceId, token);
  }, [deviceId, token]);

  // The free limit must reset at midnight even if the app is never closed.
  useEffect(() => {
    let day = todayString();
    const checkDay = () => {
      if (todayString() === day) return;
      day = todayString();
      loadDailyCount();
    };
    const timer = setInterval(checkDay, 60_000);
    const sub = AppState.addEventListener('change', next => { if (next === 'active') checkDay(); });
    return () => { clearInterval(timer); sub.remove(); };
  }, []);

  async function isFirstOpen(): Promise<boolean> {
    try {
      if (await AsyncStorage.getItem(STORAGE_KEYS.firstOpen)) return false;
      await AsyncStorage.setItem(STORAGE_KEYS.firstOpen, 'true');
    } catch {}
    return true;
  }

  async function loadChatHistory(owner: string): Promise<EdenMessage[]> {
    try {
      let raw = await AsyncStorage.getItem(historyKey(owner));
      // Older builds kept one history for the whole device. It goes to the
      // account that is signed in when this build first runs.
      const legacy = await AsyncStorage.getItem(CHAT_HISTORY_KEY);
      if (legacy) {
        if (!raw) {
          raw = legacy;
          await AsyncStorage.setItem(historyKey(owner), legacy);
        }
        await AsyncStorage.removeItem(CHAT_HISTORY_KEY);
      }
      if (raw) {
        const parsed = JSON.parse(raw) as EdenMessage[];
        if (Array.isArray(parsed) && parsed.length > 0) return parsed;
      }
    } catch {}
    return [];
  }

  async function loadDailyCount() {
    try {
      const [storedCount, storedDate] = await Promise.all([
        AsyncStorage.getItem(DAILY_COUNT_KEY),
        AsyncStorage.getItem(DAILY_DATE_KEY),
      ]);
      const today = todayString();
      if (storedDate === today && storedCount) {
        setDailyCount(parseInt(storedCount, 10) || 0);
      } else {
        await Promise.all([
          AsyncStorage.setItem(DAILY_COUNT_KEY, '0'),
          AsyncStorage.setItem(DAILY_DATE_KEY, today),
        ]);
        setDailyCount(0);
      }
    } catch {}
  }

  async function incrementDailyCount() {
    try {
      const today = todayString();
      const storedDate = await AsyncStorage.getItem(DAILY_DATE_KEY);
      let count = 0;
      if (storedDate === today) {
        const stored = await AsyncStorage.getItem(DAILY_COUNT_KEY);
        count = parseInt(stored ?? '0', 10) || 0;
      }
      count += 1;
      await Promise.all([
        AsyncStorage.setItem(DAILY_COUNT_KEY, String(count)),
        AsyncStorage.setItem(DAILY_DATE_KEY, today),
      ]);
      setDailyCount(count);
    } catch {}
  }

  async function initEden() {
    try {
      let id = await AsyncStorage.getItem(STORAGE_KEYS.deviceId);
      if (!id) {
        id = generateDeviceId();
        await AsyncStorage.setItem(STORAGE_KEYS.deviceId, id);
      }
      setDeviceId(id);

      const savedMode = await AsyncStorage.getItem(STORAGE_KEYS.edenMode);
      if (savedMode === 'sugar' || savedMode === 'spice') setEdenModeState(savedMode);

      const hidden = await AsyncStorage.getItem(STORAGE_KEYS.hidden);
      if (hidden === 'true') setIsHiddenState(true);

      const autoSpeak = await AsyncStorage.getItem(STORAGE_KEYS.autoSpeak);
      if (autoSpeak !== null) setIsAutoSpeakState(autoSpeak === 'true');

      await loadDailyCount();
    } catch {
      // Storage failed: still give Eden a device id so Send keeps working.
      setDeviceId(prev => prev ?? generateDeviceId());
    }
  }

  async function checkModeration(id: string, authToken: string) {
    try {
      const res = await apiRequest('GET', `/api/eden/moderation/${id}`, undefined, { Authorization: `Bearer ${authToken}` });
      const data = await res.json();
      if (!userIdRef.current) return;
      setModeration(data);
      await AsyncStorage.setItem(STORAGE_KEYS.moderation, JSON.stringify(data));
    } catch {}
  }

  const setEdenMode = useCallback((v: EdenMode) => {
    setEdenModeState(v);
    AsyncStorage.setItem(STORAGE_KEYS.edenMode, v);
  }, []);

  const setHidden = useCallback((v: boolean) => {
    setIsHiddenState(v);
    AsyncStorage.setItem(STORAGE_KEYS.hidden, v ? 'true' : 'false');
  }, []);

  const setAutoSpeak = useCallback((v: boolean) => {
    setIsAutoSpeakState(v);
    AsyncStorage.setItem(STORAGE_KEYS.autoSpeak, v ? 'true' : 'false');
  }, []);

  const clearPendingGreeting = useCallback(() => {
    setPendingGreetingState(null);
  }, []);

  const triggerError = useCallback(() => {
    if (edenMode === 'sugar' || isHidden || errorCooldown.current) return;
    errorCooldown.current = true;
    setTimeout(() => { errorCooldown.current = false; }, 8000);

    setMessages(prev => [...prev, systemMessage('Can I help?')]);
    setIsOpen(true);
  }, [edenMode, isHidden]);

  const sendMessage = useCallback(async (text: string) => {
    if (!text.trim() || isThinking) return;
    if (!deviceId) {
      setMessages(prev => [...prev, systemMessage("I'm still getting ready. Give me a moment and send that again.", true)]);
      return;
    }

    if (isAtDailyLimit) return;

    const userMsg: EdenMessage = {
      id: genId(),
      role: 'user',
      content: text.trim(),
      timestamp: Date.now(),
    };

    const updatedMessages = [...messages, userMsg];
    setMessages(prev => [...prev, userMsg]);
    setIsThinking(true);
    // A reply that lands after this account signed out must be dropped.
    const sender = userIdRef.current;
    const isCurrent = () => userIdRef.current === sender;

    try {
      const apiHistory = updatedMessages
        .filter(m => !m.isError)
        .slice(-20)
        .map(m => ({ role: m.role === 'eden' ? 'assistant' : 'user', content: m.content }));

      const authHeaders: Record<string, string> = user?.token
        ? { Authorization: `Bearer ${user.token}` }
        : {};
      const res = await apiRequest('POST', '/api/eden/chat', {
        messages: apiHistory,
        deviceId,
        platform: Platform.OS,
      }, authHeaders);
      const data = await res.json();

      if (!isCurrent()) return;

      if (data.banned) {
        setModeration({
          banned: true,
          permanent: !!data.permanent,
          banUntil: data.banUntil ?? null,
          remainingMs: data.remainingMs ?? 0,
          warningCount: 0,
          banCount: 0,
        });
        return;
      }
      if (typeof data.reply !== 'string' || !data.reply) throw new ApiError(502, "I'm having a moment. Try again?");

      setMessages(prev => [...prev, systemMessage(data.reply)]);
      if (!isPrivileged) await incrementDailyCount();
    } catch (e) {
      if (isCurrent()) setMessages(prev => [...prev, systemMessage(chatErrorMessage(e), true)]);
    } finally {
      if (isCurrent()) setIsThinking(false);
    }
  }, [deviceId, messages, isThinking, user, isAtDailyLimit, isPrivileged]);

  const openEden = useCallback(() => setIsOpen(true), []);
  const closeEden = useCallback(() => setIsOpen(false), []);
  const toggleEden = useCallback(() => setIsOpen(prev => !prev), []);
  const clearChat = useCallback(() => {
    setMessages([systemMessage("A fresh start — always welcome in my garden. What can I help you with?")]);
    if (userIdRef.current) AsyncStorage.removeItem(historyKey(userIdRef.current)).catch(() => {});
  }, []);

  return (
    <EdenContext.Provider value={{
      messages,
      isOpen,
      isThinking,
      moderation,
      deviceId,
      edenMode,
      isHidden,
      isAutoSpeak,
      pendingGreeting,
      dailyCount,
      isAtDailyLimit,
      sendMessage,
      openEden,
      closeEden,
      toggleEden,
      clearChat,
      setEdenMode,
      setHidden,
      setAutoSpeak,
      triggerError,
      clearPendingGreeting,
      setCoreUnlocked,
    }}>
      {children}
    </EdenContext.Provider>
  );
}

export function useEden() {
  const ctx = useContext(EdenContext);
  if (!ctx) throw new Error('useEden must be used within EdenProvider');
  return ctx;
}

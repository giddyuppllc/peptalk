import React, { useRef, useEffect, useCallback } from 'react';
import {
  View,
  Text,
  TextInput,
  FlatList,
  TouchableOpacity,
  KeyboardAvoidingView,
  Platform,
  StyleSheet,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { LinearGradient } from 'expo-linear-gradient';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import Animated, { useSharedValue, useAnimatedStyle, withTiming, withDelay, Easing } from 'react-native-reanimated';
import { ChatBubble, TypingIndicator } from '../../src/components/ChatBubble';
import { AimeePendingActionCard } from '../../src/components/AimeePendingActionCard';
import { AimeeToolResultCard } from '../../src/components/AimeeToolResultCard';
import { getAimeeNudges } from '../../src/services/aimeeNudges';
import { AimeeSparkIcon } from '../../src/components/AimeeSparkIcon';
import { AnimatedPress } from '../../src/components/AnimatedPress';
import { ChatHistoryDrawer } from '../../src/components/ChatHistoryDrawer';
import { AimeeVoiceButton } from '../../src/components/AimeeVoiceButton';
import * as Speech from 'expo-speech';
import { CoachMark } from '../../src/components/tutorial/CoachMark';
import { tapMedium } from '../../src/utils/haptics';
import { useChatStore } from '../../src/store/useChatStore';
import { useCheckinStore } from '../../src/store/useCheckinStore';
import { useOnboardingStore } from '../../src/store/useOnboardingStore';
import { useStackStore } from '../../src/store/useStackStore';
import { useDoseLogStore } from '../../src/store/useDoseLogStore';
import { useMealStore } from '../../src/store/useMealStore';
import { useAppetiteLogStore } from '../../src/store/useAppetiteLogStore';
import { usePantryStore } from '../../src/store/usePantryStore';
import { useSubscriptionStore } from '../../src/store/useSubscriptionStore';
import { useWorkoutStore } from '../../src/store/useWorkoutStore';
import { useHealthProfileStore } from '../../src/store/useHealthProfileStore';
import { checkDoseGuards } from '../../src/services/doseSafety';
import { confirmDoseGuards } from '../../src/utils/doseGuardPrompt';
import { PEPTIDES , getPeptideById } from '../../src/data/peptides';
import { generateLocalBotResponse } from '../../src/services/peptalkBot';
import { cancelAimeeTurn, newAimeeTurn, runAimeeTurn, type AimeeTurn } from '../../src/lib/aimeeTurn';
import { MAX_HISTORY_TURNS, wrapObservation } from '../../src/lib/aimeeHistory';
import {
  generateAIResponse,
  generateAIResponseStream,
  isAIAvailable,
  SIGN_IN_AGAIN,
} from '../../src/services/llmService';
import { canSendToCloud } from '../../src/services/privacyGuard';
import { generateCorrelationInsights, buildCorrelationSummaryForBot } from '../../src/services/watchCorrelationService';
import { useJournalStore } from '../../src/store/useJournalStore';
import { ChatMessage, EnhancedBotContext } from '../../src/types';
// Layout primitives only — Spacing / BorderRadius / FontSizes are
// purely numeric tokens shared across v2 and v3. Colors is kept for
// the three static `darkBg` / `darkText*` fallbacks inside StyleSheet
// (every render site overrides them with v3 bridge values via inline
// styles — see `useV3BridgeTheme` import above). Fonts + Gradients
// were unused; dropped.
import {
  Colors,
  FontSizes,
  Spacing,
  BorderRadius,
} from '../../src/constants/theme';
// peptalk is v3-backed via the bridge shim — keeps the existing JSX
// references (`t.bg`, `t.text`, etc.) but sources colors from the v3
// palette so the chat surface matches the rest of the v3 app. Full
// JSX-level migration is tracked but deferred — bridge satisfies the
// audit by removing the v2 palette underneath.
import { useV3BridgeTheme as useTheme } from '../../src/hooks/useTheme.v3Bridge';
import { useSectionAccent } from '../../src/hooks/useSectionAccent';
import { useTourTarget } from '../../src/hooks/useTourTarget';
import { useIsOnline } from '../../src/hooks/useNetworkStatus';
import { isAllowedNavigationPath } from '../../src/lib/aimeeNavAllowlist';
// All validation/clamping for Aimee `client_action` payloads lives in
// a pure module so it can be unit-tested without a renderer. See
// scripts/verify-aimee-action-sanitize.ts for the contract.
import {
  sanitizeLogDose,
  sanitizeLogMeal,
  sanitizeLogWater,
  sanitizeLogAppetite,
  sanitizeAddToPantry,
  sanitizeScheduleWorkout,
} from '../../src/utils/aimeeActionSanitize';

/** How long to wait for Aimee's response before giving up and falling back
 *  to the local bot. Longer than the LLM's own timeout so we don't race
 *  it, short enough that a truly hung network doesn't leave the typing
 *  indicator spinning forever. */
const AIMEE_RESPONSE_TIMEOUT_MS = 35_000;
/**
 * A streamed reply is bounded by time to its FIRST event, not by its length.
 *
 * The whole stream used to sit inside the 35s withTimeout above. An answer that
 * used a tool or two (each round is a full model call) ran past it, so a reply
 * that was working was aborted mid-sentence and the non-streaming fallback —
 * no tools, and a flat "requires PepTalk+" for free users — wrote a second,
 * worse answer under it. Now: nothing at all for 35s ⇒ fall back; otherwise
 * let it finish, with a hard ceiling so a wedged connection still ends.
 */
/**
 * Chat message id. `user-<ms>` alone collided whenever two messages landed in
 * the same millisecond (a chip tap plus its reply, a fast quick reply), and
 * chat_messages is keyed on it. Same prefix-time shape plus a random suffix.
 */
const msgId = (prefix: string): string => `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

const AIMEE_STREAM_FIRST_EVENT_MS = AIMEE_RESPONSE_TIMEOUT_MS;
const AIMEE_STREAM_HARD_CAP_MS = 180_000;

// isAllowedNavigationPath now lives in src/lib/aimeeNavAllowlist.ts so that
// `npm run verify:aimee` can evaluate the SAME function the app does. A copy of
// a security allowlist is a copy that drifts, and drift here fails silently in
// both directions: the app refusing a screen Aimee legitimately offered, or a
// check blessing a path the app rejects.
/* ─── Journal Toast Component ────────────────────────────────────── */

const JournalToast: React.FC = () => {
  const opacity = useSharedValue(0);

  useEffect(() => {
    opacity.value = withDelay(
      300,
      withTiming(1, { duration: 400, easing: Easing.out(Easing.ease) }),
    );
  }, [opacity]);

  const animStyle = useAnimatedStyle(() => ({
    opacity: opacity.value,
  }));

  const accent = useSectionAccent();
  return (
    <Animated.View style={[styles.journalToast, animStyle]}>
      <LinearGradient
        colors={[`${accent.deep}20`, `${accent.pastel}12`]}
        start={{ x: 0, y: 0 }}
        end={{ x: 1, y: 1 }}
        style={styles.journalToastBg}
      >
        <Ionicons name="journal-outline" size={14} color={accent.deep} />
        <Text style={[styles.journalToastText, { color: accent.deep }]}>Saved to journal</Text>
      </LinearGradient>
    </Animated.View>
  );
};

/* ─── Main Screen ────────────────────────────────────────────────── */

export default function PepTalkScreen() {
  const t = useTheme();
  const accent = useSectionAccent();
  const router = useRouter();
  // Drives the header status line — see the status block below for why AI
  // reachability alone was not enough.
  const isDeviceOnline = useIsOnline();
  const aimeeInputRef = useTourTarget('aimee_chat_input');
  const { prefill, message: prefillMessage, speak: speakFlag, src: prefillSrc } = useLocalSearchParams<{
    prefill?: string;
    message?: string;
    speak?: string;
    /** 'obs' = the message is an orb's observation line (useAimeeRouter). */
    src?: string;
  }>();
  const shouldSpeakNextReply = speakFlag === '1';
  // Split selectors — destructuring the full store subscribes to every change,
  // causing the chat screen to re-render on any store update. At ~200 messages
  // this turns into O(n) wasted work per keystroke. Select each slice we need.
  const messages = useChatStore((s) => s.messages);
  const isTyping = useChatStore((s) => s.isTyping);
  const addMessage = useChatStore((s) => s.addMessage);
  const updateMessage = useChatStore((s) => s.updateMessage);
  const removeMessage = useChatStore((s) => s.removeMessage);
  const setTyping = useChatStore((s) => s.setTyping);
  const profile = useOnboardingStore((s) => s.profile);
  const checkIns = useCheckinStore((s) => s.entries);
  const currentStack = useStackStore((s) => s.currentStack);
  const savedStacks = useStackStore((s) => s.savedStacks);
  const doses = useDoseLogStore((s) => s.doses);
  const protocols = useDoseLogStore((s) => s.protocols);
  const alerts = useDoseLogStore((s) => s.alerts);
  const healthProfile = useHealthProfileStore((s) => s.profile);
  const addJournalEntry = useJournalStore((s) => s.addEntry);
  // Aimee write-actions land in these local stores; sync-up to Supabase
  // is handled inside each store's existing add* method via syncRecord.
  const logDoseAction = useDoseLogStore((s) => s.logDose);
  const addMealAction = useMealStore((s) => s.addMeal);
  const logWaterAction = useMealStore((s) => s.logWater);
  const logAppetiteAction = useAppetiteLogStore((s) => s.logAppetite);
  const addPantryItemAction = usePantryStore((s) => s.addItem);
  const addPlannedWorkoutAction = useWorkoutStore((s) => s.addPlannedLog);
  const addMealTemplateAction = useMealStore((s) => s.addMealTemplate);
  // §17 — Aimee write-actions are Pro-gated. Free tier still gets
  // read-only Q&A from the FAB / Centerpiece / Persistent Chip; the
  // confirm-card flow upgrades to an upsell when a write would have
  // been required.
  const subTier = useSubscriptionStore((s) => s.tier);
  const isPro = subTier !== 'free';

  const [inputText, setInputText] = React.useState('');
  const [drawerOpen, setDrawerOpen] = React.useState(false);
  // "Keep it simple" — when on, Aimee replies in plain language with short
  // paragraphs and no headers/bullets. Tester request from Jamie.
  const [simpleMode, setSimpleMode] = React.useState(false);
  const prefillHandled = useRef(false);
  const messageHandled = useRef(false);
  const flatListRef = useRef<FlatList>(null);
  // Every Aimee turn still in flight. When the chat screen unmounts (user
  // navigates away mid-response) or the user logs out, each is cancelled and
  // its stream aborted, so late client_action events don't fire router.push /
  // store writes on a dead component — and the cancelled turn does not hand
  // over to the backup endpoint or the on-device bot either.
  //
  // One entry PER TURN. This used to be a single controller plus a single
  // "AI put something on screen" flag shared by every turn: sending a second
  // message while the first was still waiting aborted the first stream AND
  // reset the flag, so the first turn ran its fallbacks and the on-device bot
  // answered it, while the server saved the real answer nobody saw
  // (chat_messages 2026-12-01: bot reply at 12:38:54 quoting the first
  // message, the server's answers to both at :56 and :59).
  const activeTurnsRef = useRef(new Set<AimeeTurn>());
  // §voice — when a transcript arrived via `?speak=1`, we keep this ref
  // armed until the next bot reply finishes streaming, then speak it
  // once via expo-speech. Disarming after the first reply prevents
  // double-reads if the user types again on the same session.
  const speakArmedRef = useRef(false);
  const lastSpokenIdRef = useRef<string | null>(null);
  useEffect(() => {
    if (shouldSpeakNextReply) {
      speakArmedRef.current = true;
    }
  }, [shouldSpeakNextReply]);
  // Stop TTS if user leaves the chat surface.
  useEffect(() => {
    return () => {
      Speech.stop();
    };
  }, []);
  // Watch the last bot message: once it finishes streaming and we're
  // armed for voice, speak the plain-text version and disarm.
  useEffect(() => {
    if (!speakArmedRef.current) return;
    const lastBot = [...messages]
      .reverse()
      .find((m) => m.role === 'bot');
    if (!lastBot) return;
    if (lastBot.streaming) return;
    if (lastSpokenIdRef.current === lastBot.id) return;
    const content = (lastBot.content || '')
      .replace(/```[\s\S]*?```/g, '')
      .replace(/\*\*(.+?)\*\*/g, '$1')
      .replace(/[*_#`>]/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (content.length > 0) {
      Speech.stop();
      Speech.speak(content.slice(0, 600), { rate: 1.0, pitch: 1.0 });
      lastSpokenIdRef.current = lastBot.id;
    }
    speakArmedRef.current = false;
  }, [messages]);

  useEffect(() => {
    const turns = activeTurnsRef.current;
    return () => {
      for (const turn of turns) cancelAimeeTurn(turn);
      turns.clear();
    };
  }, []);

  // Pills only show on empty state — once any message exists, hide forever
  const showPills = messages.length === 0;

  // Handle prefill from topic screens ("Ask PepTalk" button)
  useEffect(() => {
    if (prefill && !prefillHandled.current) {
      prefillHandled.current = true;
      setInputText(prefill);
    }
  }, [prefill]);

  // Build enhanced context for the bot (includes dose data)
  const buildContext = useCallback((): EnhancedBotContext => {
    const fourteenDaysAgo = new Date();
    fourteenDaysAgo.setDate(fourteenDaysAgo.getDate() - 14);
    const cutoff = fourteenDaysAgo.toISOString().slice(0, 10);

    const activeProtos = (protocols ?? []).filter((p) => p.isActive);

    // Generate peptide ↔ Watch biometric correlations
    const insights = generateCorrelationInsights(
      activeProtos,
      checkIns ?? [],
      (id) => getPeptideById(id)?.name ?? id,
    );
    const correlationSummary = buildCorrelationSummaryForBot(insights);

    const ctx: EnhancedBotContext & { _correlationSummary?: string } = {
      userProfile: profile,
      recentCheckIns: (checkIns ?? []).slice(0, 14),
      currentStack,
      savedStackNames: (savedStacks ?? [])
        .filter((s) => !s.isCurated)
        .map((s) => s.name),
      // buildModelHistory (lib/aimeeHistory) picks the turns that fit; give it
      // enough to skip empty bubbles and on-device replies and still fill up.
      conversationHistory: (messages ?? []).slice(-MAX_HISTORY_TURNS * 2),
      recentDoses: (doses ?? []).filter((d) => d.date >= cutoff),
      activeProtocols: activeProtos,
      recentEffects: [],
      healthAlerts: (alerts ?? []).filter((a) => !a.dismissed),
      healthProfile: healthProfile.setupComplete ? healthProfile : null,
      simpleMode,
      _correlationSummary: correlationSummary,
    };

    return ctx;
  }, [
    profile,
    checkIns,
    currentStack,
    savedStacks,
    messages,
    doses,
    protocols,
    alerts,
    healthProfile,
    simpleMode,
  ]);

  // Determine if we should use AI or local bot
  const useAI = isAIAvailable() && canSendToCloud();

  // Auto-save journal entries from bot responses
  const handleBotResponse = useCallback(
    (response: ChatMessage) => {
      addMessage(response);
      if (response.journalEntry) {
        addJournalEntry({
          category: response.journalEntry.category,
          title: response.journalEntry.title,
          content: response.journalEntry.content,
          tags: response.journalEntry.tags,
          relatedPeptideIds: response.journalEntry.relatedPeptideIds,
          mood: response.journalEntry.mood,
        });
      }
    },
    [addMessage, addJournalEntry],
  );

  // ────────────────────────────────────────────────────────────────────
  // Aimee client_action appliers — invoked from the SSE stream when the
  // edge fn emits a {type:'client_action', action:{type, payload}}
  // event. Each one delegates to the matching local Zustand store so
  // the new row appears immediately in the dose/meal/workout UI; each
  // store handles the Supabase sync internally (syncRecord upsert).
  // ────────────────────────────────────────────────────────────────────

  const applyLogDoseAction = useCallback(
    (payload: Record<string, unknown>) => {
      // Canonicalize peptideId against the catalogue first (dose alerts
      // key off id, so a name-only payload still needs to resolve). The
      // pure sanitizer doesn't have catalogue context, so we do that
      // resolution here and pass the resolved id forward.
      const peptideName = typeof payload.peptideName === 'string' ? payload.peptideName : '';
      const rawPid = typeof payload.peptideId === 'string' ? payload.peptideId : '';
      const norm = (s: string) =>
        s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
      const canonical =
        PEPTIDES.find((p) => p.id === rawPid)?.id ??
        PEPTIDES.find((p) => norm(p.name) === norm(peptideName))?.id ??
        (rawPid || norm(peptideName));
      if (!canonical) return;

      const safe = sanitizeLogDose({ ...payload, peptideId: canonical });
      if (!safe) {
        if (__DEV__) console.warn('[aimee] log_dose rejected by sanitizer:', payload);
        return Promise.resolve(false);
      }

      /* Same guards the Tracker and Calculator run. The sanitizer only enforces
         ABSOLUTE caps (100 mg / 100,000 mcg), so Aimee could propose 50 mg of a
         compound whose range tops out at 1 mg and the card would ask the user to
         confirm it with no warning at all — and the pregnancy contraindication
         check never ran on this path either. A model-proposed dose is the one
         most likely to carry a wrong number, so it needs the guard more than a
         hand-typed one, not less. */
      return new Promise<boolean>((resolve) => {
        const warnings = checkDoseGuards({
          peptideIdOrName: canonical,
          amount: safe.amount,
          unit: safe.unit,
          pregnantOrNursing:
            useHealthProfileStore.getState().profile?.medical?.pregnantOrNursing === true,
        });
        const persist = () => {
          logDoseAction(safe as any);
          resolve(true);
        };
        if (warnings.length === 0) {
          persist();
          return;
        }
        confirmDoseGuards(warnings, persist, 'Log anyway', () => resolve(false));
      });
    },
    [logDoseAction],
  );

  const applyLogMealAction = useCallback(
    (payload: Record<string, unknown>) => {
      const safe = sanitizeLogMeal(payload);
      if (!safe) {
        if (__DEV__) console.warn('[aimee] log_meal rejected by sanitizer:', payload);
        return;
      }
      addMealAction(safe as any);
    },
    [addMealAction],
  );

  /** Aimee's drafted meal → a saved template in My Meals, same shape the app saves. */
  const saveAimeeMealTemplate = useCallback(
    (payload: Record<string, unknown>) => {
      const meal = sanitizeLogMeal(payload);
      if (!meal) return;
      const now = new Date().toISOString();
      const sum = (k: 'calories' | 'proteinGrams' | 'carbsGrams' | 'fatGrams') =>
        Math.round(meal.foods.reduce((n, f) => n + (Number(f[k]) || 0) * (Number(f.servings) || 1), 0));
      addMealTemplateAction({
        id: `aimee-tpl-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        name: typeof payload.title === 'string' && payload.title.trim() ? payload.title.trim().slice(0, 120) : 'Aimee meal',
        defaultMealType: meal.mealType,
        foods: meal.foods as never,
        totalCalories: sum('calories'),
        totalProteinGrams: sum('proteinGrams'),
        totalCarbsGrams: sum('carbsGrams'),
        totalFatGrams: sum('fatGrams'),
        createdAt: now,
        updatedAt: now,
      });
    },
    [addMealTemplateAction],
  );

  const applyScheduleWorkoutAction = useCallback(
    (payload: Record<string, unknown>) => {
      const safe = sanitizeScheduleWorkout(payload);
      if (!safe) {
        if (__DEV__) console.warn('[aimee] schedule_workout rejected by sanitizer:', payload);
        return;
      }
      // sets:[] / completedAt:undefined make this a planned workout
      addPlannedWorkoutAction({ ...safe, sets: [] } as any);
    },
    [addPlannedWorkoutAction],
  );

  const applyLogWaterAction = useCallback(
    (payload: Record<string, unknown>) => {
      const safe = sanitizeLogWater(payload);
      if (!safe) {
        if (__DEV__) console.warn('[aimee] log_water rejected by sanitizer:', payload);
        return;
      }
      logWaterAction(safe.date, safe.ounces);
    },
    [logWaterAction],
  );

  const applyLogAppetiteAction = useCallback(
    (payload: Record<string, unknown>) => {
      const safe = sanitizeLogAppetite(payload);
      if (!safe) {
        if (__DEV__) console.warn('[aimee] log_appetite rejected by sanitizer:', payload);
        return;
      }
      logAppetiteAction(safe.state as any, safe.notes);
    },
    [logAppetiteAction],
  );

  const applyAddToPantryAction = useCallback(
    (payload: Record<string, unknown>) => {
      const items = sanitizeAddToPantry(payload);
      for (const item of items) {
        addPantryItemAction(item as any);
      }
    },
    [addPantryItemAction],
  );

  /**
   * Stream an Aimee response from the Grok-backed endpoint.
   *
   * Flow:
   *   1. Insert an empty assistant bubble immediately (so the typing
   *      indicator gives way to a real bubble that fills with text).
   *   2. Iterate SSE events, patching the bubble with each delta.
   *   3. Tool calls and pending actions land on the bubble as structured
   *      `toolResults` / `pendingActions` so the renderer can show cards.
   *
   * Returns `true` on a successful stream (regardless of model output); the
   * caller can use that to decide whether to fall back to the legacy
   * non-streaming path or the local bot.
   */
  const streamAimeeResponse = useCallback(
    async (text: string, context: EnhancedBotContext, turn: AimeeTurn): Promise<boolean> => {
      const placeholderId = msgId('bot-stream');
      turn.output = false;
      const placeholder: ChatMessage = {
        id: placeholderId,
        role: 'bot',
        content: '',
        timestamp: new Date().toISOString(),
        streaming: true,
      };
      addMessage(placeholder);

      let accumulated = '';
      const toolResults: NonNullable<ChatMessage['toolResults']> = [];
      const pendingActions: NonNullable<ChatMessage['pendingActions']> = [];
      let sawAnyEvent = false;
      let stillStreaming = true;

      // This turn's own controller. An earlier turn still in flight keeps
      // its stream — a second message must not cost the first its answer.
      const controller = new AbortController();
      turn.controller = controller;
      activeTurnsRef.current.add(turn);
      // See AIMEE_STREAM_FIRST_EVENT_MS. Aborting makes the iterator end
      // quietly: with no event seen the caller falls back; with text on the
      // bubble it is kept.
      const firstEventTimer = setTimeout(() => {
        if (!sawAnyEvent) controller.abort();
      }, AIMEE_STREAM_FIRST_EVENT_MS);
      const hardCapTimer = setTimeout(() => controller.abort(), AIMEE_STREAM_HARD_CAP_MS);
      // Stash on globalThis so useAuthStore.logout() can abort
      // an in-flight stream even when the chat screen isn't
      // mounted (e.g. logout fired from the Profile tab). Without
      // this, late text_delta events would write into the chat
      // store post-logout. P1 from Wave 76.11 logout audit.
      try {
        const turns = activeTurnsRef.current;
        (globalThis as any).__peptalkActiveAimeeAbort = () => {
          for (const t of turns) cancelAimeeTurn(t);
          turns.clear();
        };
      } catch { /* ignore */ }

      try {
        for await (const ev of generateAIResponseStream(text, context, {
          signal: controller.signal,
          // The server saves the reply under this chat and this bubble's id, so
          // a history restore merges it instead of dropping (no chat id) or
          // duplicating it.
          conversationId: useChatStore.getState().activeChatId ?? undefined,
          assistantMessageId: placeholderId,
        })) {
          sawAnyEvent = true;
          if (
            (ev.type === 'text_delta' && ev.text) ||
            ev.type === 'tool_result' ||
            ev.type === 'pending_action' ||
            ev.type === 'client_action' ||
            ev.type === 'denied'
          ) {
            turn.output = true;
          }
          if (ev.type === 'text_delta' && ev.text) {
            accumulated += ev.text;
            updateMessage(placeholderId, { content: accumulated });
          } else if (ev.type === 'text_replace' && typeof ev.text === 'string' && ev.text.trim()) {
            // The server took a tool call the model wrote out as text out of
            // the reply; show the reply as it was saved.
            accumulated = ev.text;
            updateMessage(placeholderId, { content: accumulated });
          } else if (ev.type === 'tool_result' && ev.tool && ev.output) {
            const isPending =
              typeof (ev.output as any)?.pending_action_id === 'string' &&
              (ev.output as any)?.requires_confirm === true;
            toolResults.push({
              tool: ev.tool,
              output: ev.output as Record<string, unknown>,
              isPending,
            });
            updateMessage(placeholderId, { toolResults: [...toolResults] });
          } else if (
            ev.type === 'pending_action' &&
            ev.id &&
            ev.tool &&
            ev.preview
          ) {
            pendingActions.push({
              id: ev.id,
              tool: ev.tool,
              preview: ev.preview as Record<string, unknown>,
              status: 'pending',
            });
            updateMessage(placeholderId, {
              pendingActions: [...pendingActions],
            });
          } else if (ev.type === 'client_action' && ev.action) {
            // Aimee asked the client to do something concrete.
            //
            // navigate         → auto-execute (read-only, allowlist-gated)
            // log_dose         → REQUIRE user confirmation (writes to medical history)
            // log_meal         → REQUIRE user confirmation (writes to food log)
            // schedule_workout → REQUIRE user confirmation (writes to schedule)
            //
            // Audit 2026-05-16 (P0): write-actions previously auto-executed,
            // so a hallucinated tool call landed straight in the user's
            // local store and synced to Supabase with no opt-in. Routing
            // them through the same pendingActions[] queue that the
            // `pending_action` event uses means the user sees a confirm
            // card (AimeePendingActionCard) and taps Approve before any
            // write happens.
            const action = ev.action as {
              type: string;
              path?: string;
              payload?: Record<string, unknown>;
            };
            try {
              if (action.type === 'navigate' && typeof action.path === 'string') {
                // Read-only navigation — auto-execute behind the
                // allowlist guard (defense in depth against
                // prompt-injected paths to /admin or /dev).
                const safe = isAllowedNavigationPath(action.path);
                if (safe) {
                  router.push(action.path as any);
                } else if (__DEV__) {
                  console.warn('[aimee] navigate refused (not allowlisted):', action.path);
                }
              } else if (
                (action.type === 'log_dose' ||
                  action.type === 'log_meal' ||
                  action.type === 'draft_meal_template' ||
                  action.type === 'schedule_workout' ||
                  action.type === 'log_water' ||
                  action.type === 'log_appetite' ||
                  action.type === 'add_to_pantry') &&
                action.payload
              ) {
                // §17 — write actions are Pro-only. Free users see a
                // structured upsell in-thread instead of the confirm
                // card; nothing writes either way.
                if (!isPro) {
                  updateMessage(placeholderId, {
                    proUpsell: {
                      kind: action.type,
                      payload: action.payload as Record<string, unknown>,
                    },
                  });
                } else {
                  // Defer write — push into the pendingActions queue so
                  // the confirmation card renders inline in the chat.
                  // User taps Approve → AimeePendingActionCard runs the
                  // matching apply*Action helper. Tap Dismiss → nothing
                  // writes.
                  pendingActions.push({
                    id: `client-${action.type}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
                    tool: action.type,
                    preview: action.payload as Record<string, unknown>,
                    status: 'pending',
                  });
                  updateMessage(placeholderId, {
                    pendingActions: [...pendingActions],
                  });
                }
              }
            } catch (err) {
              if (__DEV__) console.warn('[aimee] client_action failed:', err, action);
            }
          } else if (ev.type === 'done') {
            stillStreaming = false;
            updateMessage(placeholderId, { streaming: false });
          } else if (ev.type === 'error') {
            /*
             * Nothing streamed yet: hand over to the fallbacks (legacy
             * endpoint, then the on-device bot) instead of ending on an error
             * line. Every network/5xx failure used to end here with "I had
             * trouble responding" — the fallback chain, which exists for
             * exactly these failures, never ran. The sign-in case still shows
             * its message: that one needs the user to act.
             */
            if (!accumulated && ev.message !== SIGN_IN_AGAIN) {
              clearTimeout(firstEventTimer);
              clearTimeout(hardCapTimer);
              removeMessage(placeholderId);
              return false;
            }
            if (!accumulated) {
              updateMessage(placeholderId, {
                content:
                  ev.message ?? 'I had trouble responding. Please try again.',
                streaming: false,
              });
            } else {
              updateMessage(placeholderId, { streaming: false });
            }
            stillStreaming = false;
            return true;
          } else if (ev.type === 'denied') {
            const upgrade = ev.upgrade === true;
            updateMessage(placeholderId, {
              content: ev.message ?? 'Aimee requires an upgrade.',
              streaming: false,
              quickReplies: upgrade ? ['View subscription plans'] : undefined,
              navAction: upgrade ? '/subscription' : undefined,
              actions: upgrade
                ? [
                    {
                      label: 'See plans',
                      route: '/subscription',
                      icon: 'sparkles-outline',
                    },
                  ]
                : undefined,
            });
            return true;
          }
        }
      } catch (err) {
        if (__DEV__) console.warn('[aimee] stream iterator threw:', err);
        if (!sawAnyEvent) {
          // Stream threw before yielding ANY event. Drop the empty
          // placeholder bubble so the legacy fallback (generateAIResponse)
          // doesn't append a SECOND bot bubble next to a stale empty one.
          removeMessage(placeholderId);
          return false;
        }
        // Stream dropped mid-response — the placeholder already has
        // partial text on screen. Append a small connection notice INTO
        // the same bubble (not a separate one) so the user knows the
        // truncation wasn't Aimee's choice and we don't render a dead
        // streaming caret. Audit P1.
        if (accumulated.length > 0) {
          updateMessage(placeholderId, {
            content: `${accumulated}\n\n⚠️ Connection dropped`,
            streaming: false,
          });
        } else {
          updateMessage(placeholderId, { streaming: false });
        }
        stillStreaming = false;
      }

      clearTimeout(firstEventTimer);
      clearTimeout(hardCapTimer);
      if (stillStreaming) {
        // Iterator closed without a 'done' event — finalize anyway.
        updateMessage(placeholderId, { streaming: false });
      }
      // If the model didn't emit any text or actions, treat as a failed run
      // so the local fallback runs. Drop the dead placeholder first.
      if (!sawAnyEvent || (accumulated.trim().length === 0 && toolResults.length === 0)) {
        removeMessage(placeholderId);
        return false;
      }
      return true;
    },
    // `` is intentionally narrowed to the key(s) listed above rather than
    // the whole object: the store returns a fresh reference on unrelated updates,
    // and depending on the object itself would re-run this every time.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      addMessage,
      updateMessage,
      removeMessage,
      router,
      isPro,
      applyLogDoseAction,
      applyLogMealAction,
      applyScheduleWorkoutAction,
    ],
  );

  // Handle pre-filled message: auto-send when a new prefill arrives.
  // §9.1 — Aimee FAB / Centerpiece / Persistent Chip route here with the
  // chosen intent as a message. The previous gate (`messages.length === 0`)
  // dropped the prompt when an existing thread already had history; now
  // we key on the prefill value so each new tap sends once.
  const lastHandledPrefill = useRef<string | null>(null);
  useEffect(() => {
    if (prefillMessage && lastHandledPrefill.current !== prefillMessage) {
      lastHandledPrefill.current = prefillMessage;
      messageHandled.current = true;
      // A tapped card caption ("118 doses across 3 peptides.") is not a
      // question the user typed: it shows as their bubble, but the model gets
      // it wrapped as context, and it is never saved as a typed chat row.
      const isObservation = prefillSrc === 'obs';
      const modelText = isObservation ? wrapObservation(prefillMessage) : prefillMessage;
      const userMsg: ChatMessage = {
        id: msgId('user'),
        role: 'user',
        content: prefillMessage,
        timestamp: new Date().toISOString(),
        ...(isObservation ? { source: 'observation' as const } : {}),
      };
      addMessage(userMsg);
      setTyping(true);
      const context = buildContext();
      setTyping(false);
      const turn = newAimeeTurn();
      void runAimeeTurn({
        aiAllowed: useAI,
        online: isDeviceOnline,
        stream: () => streamAimeeResponse(modelText, context, turn),
        aiProducedOutput: () => turn.output,
        cancelled: () => turn.cancelled,
        abortStream: () => turn.controller?.abort(),
        legacy: () => {
          setTyping(true);
          return generateAIResponse(modelText, context);
        },
        showAiReply: (m) => {
          handleBotResponse(m);
          setTyping(false);
        },
        local: () =>
          setTimeout(() => {
            try {
              const botResponse = generateLocalBotResponse(prefillMessage, {
                ...context,
                fromObservation: prefillSrc === 'obs',
              });
              handleBotResponse(botResponse);
            } catch (err) {
              if (__DEV__) console.warn('[aimee] prefill local fallback threw:', err);
            } finally {
              setTyping(false);
            }
          }, 400 + Math.random() * 600),
        streamCapMs: AIMEE_STREAM_HARD_CAP_MS + 5_000,
        legacyCapMs: AIMEE_RESPONSE_TIMEOUT_MS,
      }).finally(() => {
        activeTurnsRef.current.delete(turn);
        if (turn.output) setTyping(false);
      });
    }
  }, [
    prefillMessage,
    prefillSrc,
    messages.length,
    addMessage,
    setTyping,
    buildContext,
    useAI,
    streamAimeeResponse,
    handleBotResponse,
    isDeviceOnline,
  ]);

  // Scroll to bottom when messages change
  useEffect(() => {
    if (messages.length > 0) {
      setTimeout(() => {
        flatListRef.current?.scrollToEnd({ animated: true });
      }, 100);
    }
  }, [messages.length, isTyping]);

  const handleSend = useCallback(async () => {
    const text = inputText.trim();
    if (!text) return;

    // Add user message
    const userMsg: ChatMessage = {
      id: msgId('user'),
      role: 'user',
      content: text,
      timestamp: new Date().toISOString(),
    };
    addMessage(userMsg);
    setInputText('');
    setTyping(true);

    const context = buildContext();

    // runAimeeTurn: AI first; the on-device bot only when offline, without AI
    // consent, or when the stream and the backup both failed with nothing on
    // screen. Offline skips the network entirely — waiting out both timeouts
    // behind the offline banner is what Jamie screenshotted.
    setTyping(false);
    const turn = newAimeeTurn();
    await runAimeeTurn({
      aiAllowed: useAI,
      online: isDeviceOnline,
      stream: () => streamAimeeResponse(text, context, turn),
      aiProducedOutput: () => turn.output,
      cancelled: () => turn.cancelled,
      abortStream: () => turn.controller?.abort(),
      legacy: () => {
        setTyping(true);
        return generateAIResponse(text, context);
      },
      showAiReply: (m) => {
        handleBotResponse(m);
        setTyping(false);
      },
      local: () => {
        setTyping(true);
        setTimeout(() => {
          try {
            const botResponse = generateLocalBotResponse(text, context);
            handleBotResponse(botResponse);
          } catch (err) {
            if (__DEV__) console.warn('[aimee] local fallback threw:', err);
            handleBotResponse({
              id: msgId('bot'),
              role: 'bot',
              content: "I'm having trouble connecting right now. Please try again in a moment.",
              timestamp: new Date().toISOString(),
            });
          } finally {
            setTyping(false);
          }
        }, 400 + Math.random() * 600);
      },
      streamCapMs: AIMEE_STREAM_HARD_CAP_MS + 5_000,
      legacyCapMs: AIMEE_RESPONSE_TIMEOUT_MS,
    });
    activeTurnsRef.current.delete(turn);
    if (turn.output) setTyping(false);
  }, [
    inputText,
    addMessage,
    handleBotResponse,
    setTyping,
    buildContext,
    useAI,
    isDeviceOnline,
    streamAimeeResponse,
  ]);

  const handleQuickReply = useCallback(
    async (reply: string) => {
      setInputText(reply);
      setInputText('');

      const userMsg: ChatMessage = {
        id: msgId('user'),
        role: 'user',
        content: reply,
        timestamp: new Date().toISOString(),
      };
      addMessage(userMsg);
      setTyping(true);

      const context = buildContext();

      setTyping(false);
      const turn = newAimeeTurn();
      await runAimeeTurn({
        aiAllowed: useAI,
        online: isDeviceOnline,
        stream: () => streamAimeeResponse(reply, context, turn),
        aiProducedOutput: () => turn.output,
        cancelled: () => turn.cancelled,
        abortStream: () => turn.controller?.abort(),
        legacy: () => {
          setTyping(true);
          return generateAIResponse(reply, context);
        },
        showAiReply: (m) => {
          handleBotResponse(m);
          setTyping(false);
        },
        local: () => {
          setTyping(true);
          setTimeout(() => {
            try {
              const botResponse = generateLocalBotResponse(reply, context);
              handleBotResponse(botResponse);
            } catch (err) {
              if (__DEV__) console.warn('[aimee] quick-reply local threw:', err);
              handleBotResponse({
                id: msgId('bot'),
                role: 'bot',
                content: "I'm having trouble connecting right now. Please try again in a moment.",
                timestamp: new Date().toISOString(),
              });
            } finally {
              setTyping(false);
            }
          }, 400 + Math.random() * 600);
        },
        streamCapMs: AIMEE_STREAM_HARD_CAP_MS + 5_000,
        legacyCapMs: AIMEE_RESPONSE_TIMEOUT_MS,
      });
      activeTurnsRef.current.delete(turn);
      if (turn.output) setTyping(false);
    },
    [addMessage, setTyping, buildContext, useAI, isDeviceOnline, handleBotResponse, streamAimeeResponse],
  );

  // Get quick replies from the last bot message
  const lastBotMessage = [...messages].reverse().find((m) => m.role === 'bot');
  const quickReplies = lastBotMessage?.quickReplies || [];
  const botActions = lastBotMessage?.actions || [];
  const lastBotHasJournal = !!lastBotMessage?.journalEntry;

  const renderMessage = useCallback(
    ({ item }: { item: ChatMessage }) => {
      // Tool results + pending actions live BELOW the bubble so the chat
      // thread reads top-to-bottom: text → cards → next message.
      const hasCards =
        (item.toolResults && item.toolResults.length > 0) ||
        (item.pendingActions && item.pendingActions.length > 0) ||
        !!item.proUpsell;
      if (!hasCards) {
        return <ChatBubble message={item} />;
      }
      return (
        <View>
          <ChatBubble message={item} />
          <View style={{ marginLeft: 48, marginRight: 16 }}>
            {(item.toolResults ?? [])
              .filter((r) => !r.isPending)
              .map((r, i) => (
                <AimeeToolResultCard key={`tr-${item.id}-${i}`} result={r} />
              ))}
            {(item.pendingActions ?? []).map((a) => (
              <AimeePendingActionCard
                key={`pa-${a.id}`}
                action={a}
                onResolved={(decision) => {
                  // propose_log_field is written by aimee-action-confirm on the
                  // server; pull it into the check-in store so it shows now,
                  // not after the next app launch.
                  if (decision === 'confirm' && a.tool === 'propose_log_field') {
                    void useCheckinStore.getState().syncFromServer();
                  }
                }}
                onLocalConfirm={async (action) => {
                  // Client-side write actions deferred via the audit fix.
                  // The card already gated on tap-Confirm; here we run the
                  // matching apply handler with the payload Aimee proposed.
                  try {
                    if (action.tool === 'log_dose') {
                      // Awaited: the dose guards prompt, and declining one must
                      // not report the dose as saved when it was not written.
                      const logged = await applyLogDoseAction(action.preview);
                      if (!logged) {
                        return { ok: false, error: 'Not logged — safety check declined' };
                      }
                    } else if (action.tool === 'draft_meal_template') {
                      // Both, as designed: saved to My Meals (the template
                      // library) and logged as today's meal (meal store syncs it).
                      saveAimeeMealTemplate(action.preview);
                      applyLogMealAction(action.preview);
                    } else if (action.tool === 'log_meal') {
                      applyLogMealAction(action.preview);
                    } else if (action.tool === 'schedule_workout') {
                      applyScheduleWorkoutAction(action.preview);
                    } else if (action.tool === 'log_water') {
                      applyLogWaterAction(action.preview);
                    } else if (action.tool === 'log_appetite') {
                      applyLogAppetiteAction(action.preview);
                    } else if (action.tool === 'add_to_pantry') {
                      applyAddToPantryAction(action.preview);
                    } else {
                      return { ok: false, error: 'Unknown action type' };
                    }
                    return { ok: true };
                  } catch (err) {
                    return { ok: false, error: err instanceof Error ? err.message : 'Failed' };
                  }
                }}
              />
            ))}
            {item.proUpsell ? (
              <ProActionUpsell upsell={item.proUpsell} onUpgrade={() => router.push('/subscription' as any)} />
            ) : null}
          </View>
        </View>
      );
    },
    [
      applyLogDoseAction,
      applyLogMealAction,
      applyScheduleWorkoutAction,
      applyLogWaterAction,
      applyLogAppetiteAction,
      applyAddToPantryAction,
      saveAimeeMealTemplate,
      router,
    ],
  );

  const renderEmpty = useCallback(
    () => (
      <View style={styles.emptyContainer}>
        <View style={[styles.emptyAvatarRing, { borderColor: '#3E7CB130' }]}>
          <LinearGradient
            colors={['#3E7CB118', '#7FB3D810']}
            start={{ x: 0, y: 0 }}
            end={{ x: 1, y: 1 }}
            style={styles.emptyAvatarInner}
          >
            <AimeeSparkIcon size={72} color="#3E7CB1" />
          </LinearGradient>
        </View>
        <Text style={[styles.emptyTitle, { color: t.text }]}>Hi, I'm Aimee</Text>
        <View style={[styles.emptyAccentBar, { backgroundColor: accent.deep }]} />
        <Text style={[styles.emptySubtitle, { color: t.textSecondary }]}>
          Your personal health companion
        </Text>
        <Text style={[styles.emptyDesc, { color: t.textSecondary }]}>
          Ask me about peptides, check interactions, or get personalized insights from your tracking data.
        </Text>
        <View style={styles.emptyChips}>
          {/* Proactive contextual nudges — replaces 3 generic prompts.
              getAimeeNudges() reads check-in history, active protocols,
              cycle state, lab values, and goals to surface chips that
              reference the user's actual situation. Always falls back
              to a goal/evergreen prompt when no specific context fires. */}
          {getAimeeNudges().map((nudge) => (
            <AnimatedPress
              key={nudge.source + nudge.prompt}
              style={styles.starterChip}
              onPress={() => handleQuickReply(nudge.prompt)}
              scaleTo={0.97}
            >
              <View style={[styles.starterChipCard, { backgroundColor: t.surface, borderColor: t.cardBorder }]}>
                <View style={[styles.starterChipIconWrap, { backgroundColor: `${accent.deep}15` }]}>
                  <Ionicons
                    name={nudge.icon}
                    size={14}
                    color={accent.deep}
                  />
                </View>
                <Text style={[styles.starterChipText, { color: t.text }]}>{nudge.prompt}</Text>
                <Ionicons name="arrow-forward" size={14} color={t.textSecondary} />
              </View>
            </AnimatedPress>
          ))}
        </View>
      </View>
    ),
    [handleQuickReply, t, accent.deep],
  );

  // NOTE: do not wrap this entire tab in <PaywallGate>. Tabs can't pop
  // back, so a free-tier user dismissing the paywall would land on a blank
  // tab and be stuck. The local-bot fallback below already gracefully
  // degrades when the user lacks AI access (useAI flag).
  return (
    <SafeAreaView style={[styles.safe, { backgroundColor: t.bg }]}>
      <KeyboardAvoidingView
        style={styles.container}
        // Wave 76.51: was behavior={undefined} on Android, which is a
        // no-op — the keyboard would cover the text box. Set both
        // platforms to push content above the keyboard. iOS uses
        // 'padding' (smooth resize), Android uses 'height' (re-lays
        // out the container above the keyboard).
        behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
        keyboardVerticalOffset={Platform.OS === 'ios' ? 90 : 0}
      >
        {/* ── Header ─────────────────────────────────────────── */}
        <View style={[styles.header, { backgroundColor: t.bg, borderBottomColor: t.cardBorder }]}>
          {/* Left cluster: Home + chat-history drawer. The global HomeFab
              is hidden on the Aimee chat (bottom-left would sit under the
              text-input bar), so this header carries the only Home
              affordance — testers repeatedly reported no way back out of
              the Aimee tab (builds 56/59). */}
          <View style={styles.headerLeftBtns}>
            <TouchableOpacity
              onPress={() => router.push('/(tabs)' as never)}
              style={[styles.iconBtn, { backgroundColor: t.surface }]}
              activeOpacity={0.7}
              hitSlop={{ top: 6, bottom: 6, left: 6, right: 6 }}
              accessibilityRole="button"
              accessibilityLabel="Go to Home"
            >
              <Ionicons name="home-outline" size={19} color={t.text} />
            </TouchableOpacity>
            <TouchableOpacity
              onPress={() => setDrawerOpen(true)}
              style={[styles.iconBtn, { backgroundColor: t.surface }]}
              activeOpacity={0.7}
              hitSlop={{ top: 6, bottom: 6, left: 6, right: 6 }}
              accessibilityRole="button"
              accessibilityLabel="Open chat history"
            >
              <Ionicons name="menu" size={20} color={t.text} />
            </TouchableOpacity>
          </View>

          <View style={styles.headerLeft}>
            <View style={[styles.headerAvatar, { borderColor: '#3E7CB140' }]}>
              <LinearGradient
                colors={['#3E7CB120', '#7FB3D812']}
                style={styles.headerAvatarInner}
              >
                <AimeeSparkIcon size={22} color="#3E7CB1" />
              </LinearGradient>
            </View>
            <View>
              <Text style={[styles.headerTitle, { color: t.text }]}>Aimee</Text>
              {/* 2026-05-17 P1: previously the header was binary
                  Online/Offline based on (isAIAvailable && canSendToCloud).
                  Users who hadn't accepted AI consent in their health
                  profile saw "Offline" even though Supabase + Aimee
                  were perfectly reachable — Jamie's TestFlight feedback.
                  Now three states + a tappable hint for the consent
                  case so users know exactly what to do. */}
              {(() => {
                const aiReachable = isAIAvailable();
                const consented = canSendToCloud();
                // 2026-08-07: network state comes FIRST. isAIAvailable() only
                // reports whether the AI service is configured and consented —
                // it never pings the network. So a device with no connection
                // still read "Online", which is exactly what Jamie screenshotted:
                // the offline banner and a green "Online" dot on the same frame.
                if (!isDeviceOnline) {
                  return (
                    <View style={styles.headerSubRow}>
                      <View style={[styles.statusDot, { backgroundColor: t.textSecondary }]} />
                      <Text style={[styles.headerSub, { color: t.textSecondary }]}>
                        No connection
                      </Text>
                    </View>
                  );
                }
                if (aiReachable && consented) {
                  return (
                    <View style={styles.headerSubRow}>
                      <View style={[styles.statusDot, { backgroundColor: '#10b981' }]} />
                      <Text style={[styles.headerSub, { color: t.textSecondary }]}>Online</Text>
                    </View>
                  );
                }
                if (aiReachable && !consented) {
                  return (
                    <TouchableOpacity
                      onPress={() => router.push('/health-profile' as never)}
                      hitSlop={{ top: 6, bottom: 6, left: 6, right: 6 }}
                      accessibilityRole="button"
                      accessibilityLabel="Enable AI in health profile"
                    >
                      <View style={styles.headerSubRow}>
                        <View style={[styles.statusDot, { backgroundColor: '#f59e0b' }]} />
                        <Text style={[styles.headerSub, { color: '#b45309' }]}>
                          Tap to enable AI
                        </Text>
                      </View>
                    </TouchableOpacity>
                  );
                }
                return (
                  <View style={styles.headerSubRow}>
                    <View style={[styles.statusDot, { backgroundColor: t.textSecondary }]} />
                    <Text style={[styles.headerSub, { color: t.textSecondary }]}>Offline</Text>
                  </View>
                );
              })()}
            </View>
          </View>

          <TouchableOpacity
            onPress={() => setSimpleMode((v) => !v)}
            style={[
              styles.iconBtn,
              {
                backgroundColor: simpleMode ? `${accent.deep}22` : t.surface,
                borderWidth: simpleMode ? 1 : 0,
                borderColor: `${accent.deep}55`,
              },
            ]}
            activeOpacity={0.7}
            hitSlop={{ top: 6, bottom: 6, left: 6, right: 6 }}
            accessibilityRole="button"
            accessibilityLabel={simpleMode ? 'Disable simple mode' : 'Enable simple mode'}
            accessibilityHint="Tap to toggle plain-language replies from Aimee"
          >
            <Ionicons
              name={simpleMode ? 'sparkles' : 'sparkles-outline'}
              size={18}
              color={simpleMode ? accent.deep : t.text}
            />
          </TouchableOpacity>

          <TouchableOpacity
            onPress={() => useChatStore.getState().newChat()}
            style={[styles.iconBtn, { backgroundColor: t.surface }]}
            activeOpacity={0.7}
            hitSlop={{ top: 6, bottom: 6, left: 6, right: 6 }}
            accessibilityRole="button"
            accessibilityLabel="Start new chat"
          >
            <Ionicons name="create-outline" size={20} color={t.text} />
          </TouchableOpacity>
        </View>

        {messages.length === 0 && (
          <CoachMark
            id="first_aimee_visit"
            title="Ask anything about peptides, nutrition, or training"
            body="Aimee is not a doctor — she'll share research and redirect medical questions to your provider."
            icon="chatbubbles-outline"
          />
        )}

        {/* ── Messages ───────────────────────────────────────── */}
        <FlatList
          ref={flatListRef}
          data={messages}
          renderItem={renderMessage}
          keyExtractor={(item) => item.id}
          contentContainerStyle={[
            styles.messageList,
            messages.length === 0 && styles.messageListEmpty,
          ]}
          ListEmptyComponent={renderEmpty}
          ListFooterComponent={isTyping ? <TypingIndicator /> : null}
          showsVerticalScrollIndicator={false}
          keyboardDismissMode="interactive"
          onContentSizeChange={() =>
            flatListRef.current?.scrollToEnd({ animated: false })
          }
        />

        {/* ── Journal toast ──────────────────────────────────── */}
        {lastBotHasJournal && !isTyping && messages.length > 0 && (
          <JournalToast />
        )}

        {/* ── Quick Replies ──────────────────────────────────── */}
        {quickReplies.length > 0 && !isTyping && showPills && (
          <View style={styles.quickReplies}>
            {quickReplies.map((reply) => (
              <AnimatedPress
                key={reply}
                style={[styles.quickReplyChip, { borderColor: `${accent.deep}30` }]}
                onPress={() => handleQuickReply(reply)}
                scaleTo={0.95}
                accessibilityRole="button"
                accessibilityLabel={reply}
              >
                <LinearGradient
                  colors={[`${accent.deep}18`, `${accent.pastel}0A`]}
                  start={{ x: 0, y: 0 }}
                  end={{ x: 1, y: 1 }}
                  style={styles.quickReplyGradient}
                >
                  <Text style={[styles.quickReplyText, { color: accent.deep }]}>{reply}</Text>
                </LinearGradient>
              </AnimatedPress>
            ))}
          </View>
        )}

        {/* ── Action Buttons ──
            Render whenever the most-recent bot message exposed actions —
            previously gated on `showPills` (empty chat) which meant
            actions never rendered (lastBotMessage is undefined when there
            are no messages). Now: visible after any bot message that
            ships with actions, hidden while typing. */}
        {botActions.length > 0 && !isTyping && (
          <View style={styles.actionBtns}>
            {botActions.map((action, idx) => (
              <AnimatedPress
                key={`${action.route}-${idx}`}
                style={[styles.actionBtn, { borderColor: `${accent.deep}30` }]}
                onPress={() => {
                  tapMedium();
                  router.push(action.route as any);
                }}
                scaleTo={0.95}
                accessibilityRole="button"
                accessibilityLabel={action.label}
              >
                <LinearGradient
                  colors={[`${accent.deep}22`, `${accent.pastel}10`]}
                  start={{ x: 0, y: 0 }}
                  end={{ x: 1, y: 1 }}
                  style={styles.actionBtnGradient}
                >
                  {action.icon && (
                    <Ionicons
                      name={action.icon as any}
                      size={16}
                      color={accent.deep}
                      style={{ marginRight: 6 }}
                    />
                  )}
                  <Text style={[styles.actionBtnText, { color: accent.deep }]}>{action.label}</Text>
                  <Ionicons name="chevron-forward" size={14} color={`${accent.deep}99`} />
                </LinearGradient>
              </AnimatedPress>
            ))}
          </View>
        )}

        {/* ── Input Bar ──────────────────────────────────────── */}
        <View ref={aimeeInputRef} style={[styles.inputBarWrap, { backgroundColor: t.bg, borderTopColor: t.cardBorder }]}>
          <View style={styles.inputRow}>
            <View style={{ marginRight: 8 }}>
              <AimeeVoiceButton compact />
            </View>
            <View style={[styles.inputWrap, { backgroundColor: t.surface, borderColor: `${accent.deep}25` }]}>
              <TextInput
                style={[styles.input, { color: t.text }]}
                value={inputText}
                onChangeText={setInputText}
                placeholder="Ask Aimee anything..."
                placeholderTextColor={t.textSecondary}
                multiline
                maxLength={500}
                onSubmitEditing={handleSend}
                blurOnSubmit={false}
                returnKeyType="send"
                accessibilityLabel="Message to Aimee"
                accessibilityHint="Type a question about peptides, nutrition, or training. Tap send when ready."
              />
            </View>
            <AnimatedPress
              style={styles.sendBtnWrap}
              onPress={() => {
                tapMedium();
                handleSend();
              }}
              disabled={!inputText.trim()}
              scaleTo={0.88}
              accessibilityRole="button"
              accessibilityLabel="Send message"
              accessibilityState={{ disabled: !inputText.trim() }}
            >
              <LinearGradient
                colors={
                  inputText.trim()
                    ? [accent.deep, accent.darker]
                    : [t.card, t.card]
                }
                start={{ x: 0, y: 0 }}
                end={{ x: 1, y: 1 }}
                style={styles.sendBtn}
              >
                <Ionicons
                  name="send"
                  size={18}
                  color={
                    inputText.trim()
                      ? '#ffffff'
                      : t.textSecondary
                  }
                />
              </LinearGradient>
            </AnimatedPress>
          </View>
        </View>

        {/* ── Disclaimer ─────────────────────────────────────── */}
        <Text style={[styles.disclaimer, { color: t.textSecondary }]}>
          Aimee educates — always consult your doctor for medical decisions.
        </Text>
      </KeyboardAvoidingView>

      <ChatHistoryDrawer visible={drawerOpen} onClose={() => setDrawerOpen(false)} />
    </SafeAreaView>
  );
}

/* ─── Pro write-action upsell card ───────────────────────────────────
 *
 * §17 — Aimee proposes a write action (log_dose / log_meal /
 * schedule_workout) for a free user. Instead of executing, this card
 * lets the user know the action is Pro-gated and routes to subscription.
 * Nothing has been written; tapping is opt-in.
 */
function ProActionUpsell({
  upsell,
  onUpgrade,
}: {
  upsell: NonNullable<ChatMessage['proUpsell']>;
  onUpgrade: () => void;
}) {
  const t = useTheme();
  const action = (() => {
    if (upsell.kind === 'log_dose') return 'log a dose';
    if (upsell.kind === 'log_meal') return 'log a meal';
    if (upsell.kind === 'schedule_workout') return 'schedule a workout';
    return 'write to your data';
  })();
  return (
    <TouchableOpacity
      onPress={onUpgrade}
      activeOpacity={0.85}
      accessibilityRole="button"
      accessibilityLabel={`Upgrade to Pro to let Aimee ${action}`}
      style={{
        backgroundColor: t.card,
        borderColor: t.cardBorder,
        borderWidth: 1,
        borderRadius: 12,
        padding: 14,
        marginTop: 8,
      }}
    >
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
        <Ionicons name="sparkles-outline" size={18} color={t.text} />
        <Text
          style={{
            color: t.text,
            fontSize: 13,
            fontWeight: '700',
            flex: 1,
          }}
        >
          Upgrade to let Aimee {action}
        </Text>
        <Ionicons name="chevron-forward" size={16} color={t.textSecondary} />
      </View>
      <Text
        style={{
          color: t.textSecondary,
          fontSize: 11,
          lineHeight: 16,
          marginTop: 6,
        }}
      >
        I can show you the data and reasoning for free. Pro lets me
        write it for you with a one-tap confirm.
      </Text>
    </TouchableOpacity>
  );
}

/* ─── Styles ─────────────────────────────────────────────────────── */

const styles = StyleSheet.create({
  safe: {
    flex: 1,
    backgroundColor: Colors.darkBg,
  },
  container: {
    flex: 1,
  },

  /* ── Header ── */
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: Spacing.lg,
    paddingVertical: 14,
    borderBottomWidth: 1,
  },
  headerLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  headerLeftBtns: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  headerAvatar: {
    width: 44,
    height: 44,
    borderRadius: 22,
    borderWidth: 2,
    overflow: 'hidden',
  },
  headerAvatarInner: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  headerTitle: {
    fontSize: 26,
    fontFamily: 'Playfair-Black',
    letterSpacing: -0.5,
  },
  headerSubRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    marginTop: 2,
  },
  headerSub: {
    fontSize: 12,
    fontFamily: 'DMSans-Medium',
  },
  statusDot: {
    width: 7,
    height: 7,
    borderRadius: 3.5,
  },
  iconBtn: {
    width: 38,
    height: 38,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
  },

  /* ── Message list ── */
  messageList: {
    paddingVertical: Spacing.md,
  },
  messageListEmpty: {
    flexGrow: 1,
    justifyContent: 'center',
  },

  /* ── Empty state ── */
  emptyContainer: {
    alignItems: 'center',
    paddingHorizontal: 28,
  },
  emptyAvatarRing: {
    width: 128,
    height: 128,
    borderRadius: 64,
    borderWidth: 2,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 20,
    padding: 6,
  },
  emptyAvatarInner: {
    flex: 1,
    width: '100%',
    borderRadius: 58,
    alignItems: 'center',
    justifyContent: 'center',
  },
  emptyTitle: {
    fontSize: 36,
    fontFamily: 'Playfair-Black',
    letterSpacing: -0.5,
    marginBottom: 8,
  },
  emptyAccentBar: {
    width: 40,
    height: 3,
    borderRadius: 2,
    marginBottom: 14,
  },
  emptySubtitle: {
    fontSize: 15,
    fontFamily: 'DMSans-Medium',
    marginBottom: 10,
  },
  emptyDesc: {
    fontSize: 14,
    fontFamily: 'DMSans-Regular',
    textAlign: 'center',
    lineHeight: 21,
    marginBottom: 28,
    paddingHorizontal: 8,
  },
  emptyChips: {
    gap: 10,
    width: '100%',
  },
  starterChip: {
    width: '100%',
  },
  starterChipCard: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 14,
    paddingHorizontal: 14,
    borderRadius: 14,
    borderWidth: 1,
    gap: 12,
  },
  starterChipIconWrap: {
    width: 30,
    height: 30,
    borderRadius: 15,
    alignItems: 'center',
    justifyContent: 'center',
  },
  starterChipText: {
    fontSize: 14,
    fontFamily: 'DMSans-SemiBold',
    flex: 1,
  },

  /* ── Quick replies ── */
  quickReplies: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: Spacing.xs + 2,
    paddingHorizontal: Spacing.md,
    paddingBottom: Spacing.sm,
  },
  quickReplyChip: {
    borderRadius: BorderRadius.full,
    overflow: 'hidden',
    borderWidth: 1,
  },
  quickReplyGradient: {
    paddingVertical: 7,
    paddingHorizontal: 16,
    borderRadius: BorderRadius.full,
  },
  quickReplyText: {
    fontSize: FontSizes.sm,
    fontFamily: 'DMSans-SemiBold',
  },

  /* ── Action buttons ── */
  actionBtns: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
    paddingHorizontal: Spacing.md,
    paddingBottom: Spacing.xs,
  },
  actionBtn: {
    borderRadius: BorderRadius.md,
    overflow: 'hidden',
    borderWidth: 1,
  },
  actionBtnGradient: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 8,
    paddingHorizontal: 14,
    borderRadius: BorderRadius.md,
    gap: 2,
  },
  actionBtnText: {
    fontSize: FontSizes.sm,
    fontFamily: 'DMSans-SemiBold',
    marginRight: 4,
  },

  /* ── Journal toast ── */
  journalToast: {
    alignItems: 'center',
    paddingBottom: Spacing.xs,
  },
  journalToastBg: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingVertical: 6,
    paddingHorizontal: 14,
    borderRadius: BorderRadius.full,
  },
  journalToastText: {
    fontSize: FontSizes.xs,
    fontFamily: 'DMSans-Bold',
    letterSpacing: 0.3,
  },

  /* ── Input bar ── */
  inputBarWrap: {
    borderTopWidth: 1,
    paddingHorizontal: Spacing.md,
    paddingVertical: Spacing.sm + 2,
  },
  inputRow: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    gap: Spacing.sm,
  },
  inputWrap: {
    flex: 1,
    borderRadius: BorderRadius.xl,
    borderWidth: 1,
    overflow: 'hidden',
  },
  input: {
    paddingHorizontal: Spacing.md,
    paddingVertical: Platform.OS === 'ios' ? 12 : 8,
    color: Colors.darkText,
    fontSize: FontSizes.md,
    maxHeight: 100,
  },
  sendBtnWrap: {
    borderRadius: 22,
    overflow: 'hidden',
  },
  sendBtn: {
    width: 44,
    height: 44,
    borderRadius: 22,
    alignItems: 'center',
    justifyContent: 'center',
  },

  /* ── Disclaimer ── */
  disclaimer: {
    fontSize: FontSizes.xs,
    color: Colors.darkTextSecondary,
    textAlign: 'center',
    paddingBottom: 4,
    opacity: 0.5,
  },
});

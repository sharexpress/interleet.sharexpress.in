/*
 * Copyright 2026 Sharexpress Contributors
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import { useEffect, useRef, useState, useCallback } from "react";
import { useNavigate, useSearchParams, Link } from "react-router-dom";
import { AppShell } from "@/components/layout/AppShell";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import {
  Mic, MicOff, PhoneOff, ArrowLeft, MessageSquare,
  Send, Loader2, Volume2, VolumeX, AlertTriangle, CheckCircle2,
} from "lucide-react";
import { toast } from "sonner";
import { API } from "@/api/api";
import { useAppDispatch, useAppSelector } from "@/redux/hooks";
import {
  startInterview,
  submitAnswer,
  appendTranscript,
  clearSession,
} from "@/redux/slices/interviewsSlice";

// ─── Browser STT API ──────────────────────────────────────────────────────────
const SpeechRecognition =
  window.SpeechRecognition || window.webkitSpeechRecognition || null;

// ─── Module-level audio handles (prevent GC and allow global stop) ────────────
let _activeAudio = null;
let _activeUtterance = null;

// ─── Voice state machine phases ───────────────────────────────────────────────
// The single source of truth for what the interview audio pipeline is doing.
//
//   idle ──► speaking ──► listening ──► reviewing ──► submitting
//    ▲          │              │              │            │
//    └──────────┴──────────────┴──────────────┴────────────┘ (loop until completed)
//
const PHASE = {
  IDLE: "idle",       // No audio activity
  SPEAKING: "speaking",   // Alex TTS is playing
  LISTENING: "listening",  // STT active, waiting for candidate to speak
  REVIEWING: "reviewing",  // Speech detected, candidate is speaking / silence timer active
  SUBMITTING: "submitting", // Answer sent, waiting for AI response
  COMPLETED: "completed",  // Interview finished
};

// ─── TTS helpers ──────────────────────────────────────────────────────────────

// ─── Pre-warm Web Speech API Male Voices for Browser Fallback ────────────────
let _cachedMaleVoice = null;

function _loadMaleVoice() {
  if (typeof window === "undefined" || !window.speechSynthesis) return null;
  const voices = window.speechSynthesis.getVoices() || [];
  if (voices.length === 0) return _cachedMaleVoice;

  const male =
    voices.find(v => (v.name || "").toLowerCase().includes("male") && (v.lang || "").startsWith("en")) ||
    voices.find(v => /david|daniel|alex|george|rishi|neel|aaron|guy|oliver|arthur/i.test(v.name || "") && (v.lang || "").startsWith("en")) ||
    voices.find(v => (v.lang || "").startsWith("en-IN") || (v.lang || "").startsWith("en-GB") || (v.lang || "").startsWith("en-US")) ||
    voices[0];

  if (male) _cachedMaleVoice = male;
  return _cachedMaleVoice;
}

if (typeof window !== "undefined" && window.speechSynthesis) {
  _loadMaleVoice();
  window.speechSynthesis.onvoiceschanged = () => {
    _loadMaleVoice();
  };
}

function speakText(text, { baseUrl, onStart, onEnd, onTimeUpdate } = {}) {
  // Kill any active audio first
  _stopAllAudio();

  // Route to Sarvam Bulbul neural TTS engine with natural Indian conversational male voice
  const url = `${baseUrl}/interview/tts?text=${encodeURIComponent(text)}&voice=alex&pace=1.0&lang=en-IN`;
  const audio = new Audio(url);
  _activeAudio = audio;

  const cleanup = () => {
    if (_activeAudio === audio) _activeAudio = null;
  };

  audio.onplay = () => onStart?.();
  if (onTimeUpdate) {
    audio.ontimeupdate = () => {
      if (audio.duration && audio.duration > 0) {
        onTimeUpdate(audio.currentTime, audio.duration);
      }
    };
  }
  audio.onended = () => { cleanup(); onEnd?.(); };
  audio.onerror = () => { cleanup(); _browserSpeak(text, { onStart, onEnd }); };
  audio.play().catch(() => { cleanup(); _browserSpeak(text, { onStart, onEnd }); });
}

function _browserSpeak(text, { onStart, onEnd } = {}) {
  if (!window.speechSynthesis) { onEnd?.(); return; }
  window.speechSynthesis.cancel();

  const utter = new SpeechSynthesisUtterance(text);
  _activeUtterance = utter;

  utter.rate = 1.0;
  utter.pitch = 0.95; // Natural masculine pitch
  utter.volume = 1;

  const maleVoice = _loadMaleVoice() || _cachedMaleVoice;
  if (maleVoice) {
    utter.voice = maleVoice;
  }

  utter.onstart = () => onStart?.();
  utter.onend = () => { _activeUtterance = null; onEnd?.(); };
  utter.onerror = () => { _activeUtterance = null; onEnd?.(); };

  window.speechSynthesis.speak(utter);
}

function _stopAllAudio() {
  if (_activeAudio) {
    try { _activeAudio.pause(); } catch (_) { }
    _activeAudio = null;
  }
  if (_activeUtterance) {
    window.speechSynthesis?.cancel();
    _activeUtterance = null;
  }
}

// ─── AI Avatar ────────────────────────────────────────────────────────────────
function AIAvatar({ phase }) {
  const isSpeaking = phase === PHASE.SPEAKING;
  const isActive = phase === PHASE.LISTENING || phase === PHASE.REVIEWING;
  const isThinking = phase === PHASE.IDLE || phase === PHASE.SUBMITTING;

  return (
    <div className="relative flex items-center justify-center select-none">
      {/* Outer ring */}
      <span className="absolute rounded-full border border-primary/10 transition-all duration-700"
        style={{ width: isSpeaking ? 260 : 220, height: isSpeaking ? 260 : 220, opacity: isSpeaking ? 0.45 : 0.15 }} />
      {/* Middle ring */}
      <span className="absolute rounded-full border border-primary/20 transition-all duration-500"
        style={{ width: isSpeaking ? 210 : 180, height: isSpeaking ? 210 : 180, opacity: isSpeaking ? 0.6 : 0.2 }} />
      {/* Inner glow */}
      <span className="absolute rounded-full bg-primary/10 transition-all duration-300"
        style={{ width: isSpeaking ? 165 : 145, height: isSpeaking ? 165 : 145 }} />
      {/* Avatar */}
      <div className="relative z-10 flex h-28 w-28 items-center justify-center rounded-full bg-gradient-to-br from-zinc-900 via-primary to-orange-600 text-4xl font-bold text-white shadow-[0_0_40px_rgba(255,101,0,0.35)] border border-primary/40">
        A
      </div>
      {/* Status label */}
      <div className="absolute -bottom-8 flex items-center gap-1.5 text-xs font-medium">
        {isThinking ? (
          <><Loader2 className="h-3 w-3 animate-spin text-amber-400" /><span className="text-amber-400">Alex is thinking…</span></>
        ) : isSpeaking ? (
          <><span className="h-1.5 w-1.5 animate-pulse rounded-full bg-primary" /><span className="text-primary">Alex is speaking</span></>
        ) : phase === PHASE.LISTENING ? (
          <><span className="h-1.5 w-1.5 animate-pulse rounded-full bg-emerald-400" /><span className="text-emerald-400">Listening… speak naturally</span></>
        ) : phase === PHASE.REVIEWING ? (
          <><span className="h-1.5 w-1.5 rounded-full bg-amber-400 animate-pulse" /><span className="text-amber-400">Listening…</span></>
        ) : (
          <span className="text-zinc-500">Ready</span>
        )}
      </div>
    </div>
  );
}

// ─── Transcript Message ───────────────────────────────────────────────────────
function TranscriptMessage({ msg }) {
  const isAI = msg.from === "ai";
  return (
    <div className={`flex flex-col ${isAI ? "items-start" : "items-end"}`}>
      <div className="mb-1 flex items-center gap-2 text-[10px] text-muted-foreground">
        <span className="font-semibold text-zinc-300">{isAI ? "Alex" : "You"}</span>
        <span className="font-mono">{msg.timestamp}</span>
        {msg.topic && !isAI && (
          <Badge variant="outline" className="h-4 px-1 text-[9px] font-mono border-zinc-700 text-zinc-500">
            {msg.topic}
          </Badge>
        )}
      </div>
      <div className={`max-w-[92%] rounded-2xl px-3.5 py-2.5 text-sm leading-relaxed ${isAI
          ? "rounded-tl-sm bg-zinc-900/80 border border-zinc-800 text-zinc-100"
          : "rounded-tr-sm bg-primary/90 text-white"
        }`}>
        {msg.text}
      </div>
      {msg.evaluation && (
        <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[10px] font-medium">
          <span className="flex items-center gap-1 text-emerald-400">
            <CheckCircle2 className="h-3 w-3" />
            Score: {msg.evaluation.score ?? "—"}/10
          </span>
          {msg.evaluation.summary && (
            <span className="text-zinc-500">· {msg.evaluation.summary}</span>
          )}
        </div>
      )}
    </div>
  );
}

// ─── Audio Visualizer ─────────────────────────────────────────────────────────
function AudioVisualizer({ levels, active }) {
  return (
    <div className="flex items-end gap-[2px] h-4 px-1">
      {levels.map((level, i) =>
        active ? (
          <div key={i}
            className="w-1 rounded-full bg-gradient-to-t from-primary via-orange-500 to-amber-400 transition-all duration-75"
            style={{ height: `${Math.max(20, level)}%` }} />
        ) : (
          <div key={i} className="w-1 h-1.5 rounded-full bg-zinc-700/60" />
        )
      )}
    </div>
  );
}

// ─── Main Component ───────────────────────────────────────────────────────────
function LiveInterview() {
  const dispatch = useAppDispatch();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();

  const role = searchParams.get("role") || "Senior Backend Engineer";
  const difficulty = searchParams.get("difficulty") || "Intermediate";
  const baseUrl = import.meta.env?.VITE_BACKEND_URL || "https://interleet-backend.sharexpress.in";

  // ── Redux state ──────────────────────────────────────────────────────────────
  const {
    setupPayload, sessionId, currentQuestion, currentPreamble,
    currentTopic, answerGuidance, interviewPhase, transcript,
    isCompleted, closingMessage, isStarting, isSubmitting,
    sessionError, coveredTopics, remainingTopics,
    treeNodes, activeNodeId, thresholdScore, questionsAskedCount,
    maxQuestions, minQuestions, difficulty: currentLevel,
  } = useAppSelector(s => s.interviews);

  // ── Voice state machine ──────────────────────────────────────────────────────
  // voicePhaseRef is the authoritative gate used INSIDE all async callbacks.
  // voicePhase (state) drives the UI re-renders.
  const [voicePhase, _setVoicePhase] = useState(PHASE.IDLE);
  const voicePhaseRef = useRef(PHASE.IDLE);

  const setPhase = useCallback((p) => {
    voicePhaseRef.current = p;
    _setVoicePhase(p);
  }, []);

  // ── UI state ─────────────────────────────────────────────────────────────────
  const [isMuted, setIsMuted] = useState(false);
  const [ttsEnabled, setTtsEnabled] = useState(true);
  const [interimText, setInterimText] = useState("");
  const [textInput, setTextInput] = useState("");
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const [countdownPercent, setCountdownPercent] = useState(100);
  const [audioLevels, setAudioLevels] = useState([0, 0, 0, 0, 0]);
  const [interactionMode, setInteractionMode] = useState("auto"); // "auto" | "ptt" | "keyboard"
  const [hasSttSupport] = useState(() => !!SpeechRecognition);
  const [isTranscribing, setIsTranscribing] = useState(false);

  // ── Stable refs mirroring state (safe inside event handler closures) ─────────
  const isMutedRef = useRef(false);
  const ttsEnabledRef = useRef(true);
  const interactionModeRef = useRef("auto");
  const sessionIdRef = useRef(sessionId);
  const currentTopicRef = useRef(currentTopic);
  const textInputRef = useRef("");

  useEffect(() => { isMutedRef.current = isMuted; }, [isMuted]);
  useEffect(() => { ttsEnabledRef.current = ttsEnabled; }, [ttsEnabled]);
  useEffect(() => { interactionModeRef.current = interactionMode; }, [interactionMode]);
  useEffect(() => { sessionIdRef.current = sessionId; }, [sessionId]);
  useEffect(() => { currentTopicRef.current = currentTopic; }, [currentTopic]);
  useEffect(() => { textInputRef.current = textInput; }, [textInput]);

  // ── Component refs ───────────────────────────────────────────────────────────
  const transcriptRef = useRef(null);
  const recognitionRef = useRef(null);
  const timerRef = useRef(null);
  const lastMsgRef = useRef("");   // Deduplicate TTS triggers
  const sessionInitRef = useRef(false);

  // Silence timer
  const silenceTimerRef = useRef(null);
  const countdownIntervalRef = useRef(null);

  // Audio analyser & Sarvam MediaRecorder
  const audioCtxRef = useRef(null);
  const audioStreamRef = useRef(null);
  const audioAnalyserRef = useRef(null);
  const audioAnimRef = useRef(null);
  const mediaRecorderRef = useRef(null);
  const audioChunksRef = useRef([]);

  // Stable submit ref so silence timer always calls the latest version
  const submitRef = useRef(null);

  // Stable startSTT ref for internal async callbacks
  const startSTTRef = useRef(null);

  // ── Elapsed clock ────────────────────────────────────────────────────────────
  useEffect(() => {
    timerRef.current = setInterval(() => setElapsedSeconds(s => s + 1), 1000);
    return () => clearInterval(timerRef.current);
  }, []);

  const formatTime = s =>
    `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;

  // ── Auto-scroll transcript ───────────────────────────────────────────────────
  useEffect(() => {
    if (transcriptRef.current)
      transcriptRef.current.scrollTop = transcriptRef.current.scrollHeight;
  }, [transcript, interimText]);

  // ── Audio level analyser & Sarvam MediaRecorder ──────────────────────────────
  const startAnalyser = useCallback(async () => {
    if (audioCtxRef.current && mediaRecorderRef.current && mediaRecorderRef.current.state === "recording") return;
    try {
      let stream = audioStreamRef.current;
      if (!stream || !stream.active) {
        stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        audioStreamRef.current = stream;
      }

      // Initialize MediaRecorder for Sarvam Saaras AI Speech-to-Text
      if (typeof window !== "undefined" && window.MediaRecorder && (!mediaRecorderRef.current || mediaRecorderRef.current.state === "inactive")) {
        const mimeType = MediaRecorder.isTypeSupported("audio/webm;codecs=opus")
          ? "audio/webm;codecs=opus"
          : MediaRecorder.isTypeSupported("audio/webm")
          ? "audio/webm"
          : MediaRecorder.isTypeSupported("audio/mp4")
          ? "audio/mp4"
          : "";
        try {
          const rec = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
          audioChunksRef.current = [];
          rec.ondataavailable = (e) => {
            if (e.data && e.data.size > 0) audioChunksRef.current.push(e.data);
          };
          rec.start(250);
          mediaRecorderRef.current = rec;
        } catch (e) {
          console.warn("MediaRecorder start error:", e);
        }
      }

      if (!audioCtxRef.current) {
        const ctx = new (window.AudioContext || window.webkitAudioContext)();
        audioCtxRef.current = ctx;

        const analyser = ctx.createAnalyser();
        analyser.fftSize = 32;
        audioAnalyserRef.current = analyser;
        ctx.createMediaStreamSource(stream).connect(analyser);

        const data = new Uint8Array(analyser.frequencyBinCount);
        const tick = () => {
          if (!audioAnalyserRef.current) return;
          analyser.getByteFrequencyData(data);
          const step = Math.floor(data.length / 5) || 1;
          setAudioLevels(
            Array.from({ length: 5 }, (_, j) =>
              Math.min(100, Math.floor(((data[j * step] || 0) / 200) * 100))
            )
          );
          audioAnimRef.current = requestAnimationFrame(tick);
        };
        audioAnimRef.current = requestAnimationFrame(tick);
      }
    } catch (_) {
      // Mic permission already handled by setup page — silently skip
    }
  }, []);

  const stopAnalyser = useCallback(() => {
    if (audioAnimRef.current) { cancelAnimationFrame(audioAnimRef.current); audioAnimRef.current = null; }
    try {
      if (mediaRecorderRef.current && mediaRecorderRef.current.state !== "inactive") {
        mediaRecorderRef.current.stop();
      }
    } catch (_) { }
    mediaRecorderRef.current = null;
    audioStreamRef.current?.getTracks().forEach(t => t.stop());
    audioStreamRef.current = null;
    audioCtxRef.current?.close().catch(() => { });
    audioCtxRef.current = null;
    audioAnalyserRef.current = null;
    setAudioLevels([0, 0, 0, 0, 0]);
  }, []);

  // ── Silence timer ─────────────────────────────────────────────────────────────
  const clearSilence = useCallback(() => {
    if (silenceTimerRef.current) { clearTimeout(silenceTimerRef.current); silenceTimerRef.current = null; }
    if (countdownIntervalRef.current) { clearInterval(countdownIntervalRef.current); countdownIntervalRef.current = null; }
    setCountdownPercent(100);
  }, []);

  const startSilenceTimer = useCallback(() => {
    clearSilence();
    if (interactionModeRef.current !== "auto") return;

    const DURATION = 1400; // 1.4s natural conversational pause
    const t0 = Date.now();

    countdownIntervalRef.current = setInterval(() => {
      const pct = Math.max(0, ((DURATION - (Date.now() - t0)) / DURATION) * 100);
      setCountdownPercent(pct);
    }, 60);

    silenceTimerRef.current = setTimeout(() => {
      clearSilence();
      const text = textInputRef.current.trim();
      if ((text || (audioChunksRef.current && audioChunksRef.current.length > 0)) && submitRef.current) {
        submitRef.current(text);
      }
    }, DURATION);
  }, [clearSilence]);

  // ── Master Privacy & Audio Cleanup ──────────────────────────────────────────
  const stopAllPrivacyAndAudio = useCallback(() => {
    // 1. Stop SpeechRecognition
    try {
      if (recognitionRef.current) {
        recognitionRef.current.onstart = null;
        recognitionRef.current.onresult = null;
        recognitionRef.current.onerror = null;
        recognitionRef.current.onend = null;
        recognitionRef.current.abort();
        recognitionRef.current = null;
      }
    } catch (_) { }

    // 2. Stop MediaRecorder
    try {
      if (mediaRecorderRef.current && mediaRecorderRef.current.state !== "inactive") {
        mediaRecorderRef.current.stop();
      }
    } catch (_) { }
    mediaRecorderRef.current = null;

    // 3. Stop microphone media stream tracks (Hardware mic release)
    try {
      if (audioStreamRef.current) {
        audioStreamRef.current.getTracks().forEach((t) => {
          t.stop();
          t.enabled = false;
        });
        audioStreamRef.current = null;
      }
    } catch (_) { }

    // 3. Close Web AudioContext
    try {
      if (audioCtxRef.current) {
        audioCtxRef.current.close().catch(() => { });
        audioCtxRef.current = null;
      }
    } catch (_) { }

    // 4. Cancel animation frames & stop audio output
    if (audioAnimRef.current) {
      cancelAnimationFrame(audioAnimRef.current);
      audioAnimRef.current = null;
    }
    audioAnalyserRef.current = null;
    _stopAllAudio();
    clearSilence();
    setAudioLevels([0, 0, 0, 0, 0]);
    setInterimText("");
  }, [clearSilence]);

  // ── STT lifecycle & Privacy Cleanup ──────────────────────────────────────────
  const stopSTT = useCallback(() => {
    stopAllPrivacyAndAudio();
  }, [stopAllPrivacyAndAudio]);

  // startSTT activates microphone capture and continuous speech recognition
  const startSTT = useCallback(() => {
    const phase = voicePhaseRef.current;
    if (isMutedRef.current) return;
    if (interactionModeRef.current === "keyboard") return;
    if (phase !== PHASE.LISTENING && phase !== PHASE.REVIEWING) return;

    // Start microphone analyser & MediaRecorder buffer
    startAnalyser();

    // If browser supports native Web Speech, run concurrently for instant word preview
    if (hasSttSupport) {
      try { recognitionRef.current?.abort(); } catch (_) { }

      const rec = new SpeechRecognition();
      rec.continuous = true;
      rec.interimResults = true;
      rec.lang = "en-IN";
      rec.maxAlternatives = 1;
      recognitionRef.current = rec;

      rec.onstart = () => {};

      rec.onend = () => {
        setInterimText("");
        if (voicePhaseRef.current === PHASE.LISTENING || voicePhaseRef.current === PHASE.REVIEWING) {
          setTimeout(() => {
            if (voicePhaseRef.current === PHASE.LISTENING || voicePhaseRef.current === PHASE.REVIEWING) {
              startSTTRef.current?.();
            }
          }, 200);
        }
      };

      rec.onerror = (e) => {
        if (e.error === "not-allowed")
          toast.error("Microphone blocked. Please allow microphone access in your browser settings.");
        if (e.error !== "aborted" && e.error !== "no-speech")
          console.warn("Browser SpeechRecognition notice:", e.error);
        setInterimText("");
      };

      rec.onresult = (e) => {
        let interim = "";
        let final = "";
        for (let i = e.resultIndex; i < e.results.length; i++) {
          if (e.results[i].isFinal) final += e.results[i][0].transcript;
          else interim += e.results[i][0].transcript;
        }

        if (final.trim()) {
          setTextInput(prev => {
            const next = prev.trim() ? `${prev.trim()} ${final.trim()}` : final.trim();
            textInputRef.current = next;
            return next;
          });
          setPhase(PHASE.REVIEWING);
          startSilenceTimer();
        } else if (interim.trim()) {
          if (voicePhaseRef.current === PHASE.LISTENING) {
            setPhase(PHASE.REVIEWING);
          }
          // Candidate speaking: clear silence timer to avoid cutting off mid-word
          clearSilence();
        }
        setInterimText(interim.trim());
      };

      try { rec.start(); } catch (e) { console.warn("SpeechRecognition start notice:", e); }
    }
  }, [hasSttSupport, startAnalyser, startSilenceTimer, clearSilence, setPhase]);

  // Keep stable ref so callbacks (rec.onend, silence timer) always call the latest
  useEffect(() => { startSTTRef.current = startSTT; }, [startSTT]);

  // ── Mic mute toggle ───────────────────────────────────────────────────────────
  const toggleMic = useCallback(() => {
    setIsMuted(prev => {
      const next = !prev;
      isMutedRef.current = next;
      if (next) {
        // Muting: stop STT & silence timer
        stopSTT();
        clearSilence();
        if (voicePhaseRef.current === PHASE.LISTENING ||
          voicePhaseRef.current === PHASE.REVIEWING) {
          setPhase(PHASE.IDLE);
        }
      } else if (voicePhaseRef.current === PHASE.LISTENING) {
        // Unmuting while we should be listening: restart STT
        setTimeout(() => startSTTRef.current?.(), 150);
      }
      return next;
    });
  }, [stopSTT, clearSilence, setPhase]);

  // ── Submit answer (Real-time conversation pipeline) ───────────────────────────
  const handleSubmit = useCallback(async (textParam) => {
    const sid = sessionIdRef.current;
    if (!sid) return;

    let textToSubmit = (typeof textParam === "string" ? textParam : textInputRef.current || "").trim();

    // Check if we captured microphone audio
    let recordedBlob = null;
    if (mediaRecorderRef.current) {
      const mimeType = mediaRecorderRef.current.mimeType || "audio/webm";
      try {
        if (mediaRecorderRef.current.state !== "inactive") {
          mediaRecorderRef.current.stop();
        }
      } catch (_) { }
      if (audioChunksRef.current && audioChunksRef.current.length > 0) {
        recordedBlob = new Blob(audioChunksRef.current, { type: mimeType });
      }
    }
    audioChunksRef.current = [];

    // If native speech did not catch text, transcribe recorded blob via Sarvam STT
    if (!textToSubmit && recordedBlob && recordedBlob.size > 2000) {
      setIsTranscribing(true);
      setPhase(PHASE.SUBMITTING);
      try {
        const formData = new FormData();
        const ext = (recordedBlob.type || "").includes("mp4") ? "mp4" : "webm";
        formData.append("file", recordedBlob, `candidate_voice.${ext}`);
        formData.append("language_code", "en-IN");

        const res = await API.post("/interview/stt", formData, {
          headers: { "Content-Type": "multipart/form-data" },
        });

        const sarvamTranscript = res.data?.transcript?.trim();
        if (sarvamTranscript) {
          textToSubmit = sarvamTranscript;
        }
      } catch (sttErr) {
        console.warn("[Sarvam STT fallback]", sttErr);
      } finally {
        setIsTranscribing(false);
      }
    }

    if (!textToSubmit) {
      setPhase(PHASE.LISTENING);
      setInterimText("");
      return;
    }

    stopSTT();
    _stopAllAudio();
    clearSilence();
    setPhase(PHASE.SUBMITTING);

    // Clear input immediately (no stale text while AI thinks)
    setTextInput("");
    textInputRef.current = "";
    setInterimText("");

    dispatch(appendTranscript({
      from: "you",
      text: textToSubmit,
      topic: currentTopicRef.current,
    }));
    dispatch(submitAnswer({
      sessionId: sid,
      answer: textToSubmit,
      topic: currentTopicRef.current,
    }));
  }, [dispatch, stopSTT, clearSilence, setPhase]);

  // Keep submit ref stable for the silence timer closure
  useEffect(() => { submitRef.current = handleSubmit; }, [handleSubmit]);

  // ── Displayed Question Sync (Real-time Audio-Voice Cadence Sync) ───────────
  const [displayedPreamble, setDisplayedPreamble] = useState("");
  const [displayedQuestion, setDisplayedQuestion] = useState("");
  const typeStreamRef = useRef(null);

  const startWordSync = useCallback((fullPreamble, fullQuestion) => {
    if (typeStreamRef.current) {
      clearInterval(typeStreamRef.current);
      typeStreamRef.current = null;
    }
    setDisplayedPreamble(fullPreamble || "");
    setDisplayedQuestion("");

    if (!fullQuestion) return;
    const words = fullQuestion.split(" ");
    let idx = 0;

    // Stream words at natural speech cadence (~220ms per word)
    typeStreamRef.current = setInterval(() => {
      idx++;
      setDisplayedQuestion(words.slice(0, idx).join(" "));
      if (idx >= words.length) {
        clearInterval(typeStreamRef.current);
        typeStreamRef.current = null;
      }
    }, 220);
  }, []);

  const syncWithAudioTime = useCallback((currentTime, duration, fullQuestion) => {
    if (!fullQuestion || !duration || duration <= 0) return;
    const words = fullQuestion.split(" ");
    if (words.length === 0) return;

    // Synchronize words exactly to voice audio playback timestamp
    const ratio = Math.min(1, Math.max(0, currentTime / duration));
    const targetIdx = Math.min(words.length, Math.ceil(ratio * words.length));
    setDisplayedQuestion(words.slice(0, targetIdx).join(" "));
  }, []);

  const finishWordSync = useCallback((fullQuestion) => {
    if (typeStreamRef.current) {
      clearInterval(typeStreamRef.current);
      typeStreamRef.current = null;
    }
    if (fullQuestion) setDisplayedQuestion(fullQuestion);
  }, []);

  // ── Bootstrap session on first render ─────────────────────────────────────────
  useEffect(() => {
    if (sessionInitRef.current) return;
    sessionInitRef.current = true;

    const payload = setupPayload || buildFallbackPayload(role, difficulty);
    dispatch(startInterview(payload));

    return () => {
      if (typeStreamRef.current) clearInterval(typeStreamRef.current);
      stopAllPrivacyAndAudio();
      clearInterval(timerRef.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ── React to new question: Synchronized TTS → STT chain ────────────────────
  useEffect(() => {
    if (isCompleted) return;

    const msg = currentPreamble
      ? `${currentPreamble}. ${currentQuestion}`
      : currentQuestion;

    if (!msg || msg === lastMsgRef.current) return;
    lastMsgRef.current = msg;

    clearSilence();
    setTextInput("");
    textInputRef.current = "";
    setInterimText("");

    if (!ttsEnabledRef.current) {
      setDisplayedPreamble(currentPreamble);
      setDisplayedQuestion(currentQuestion);
      setPhase(PHASE.LISTENING);
      if (!isMutedRef.current && interactionModeRef.current !== "keyboard") {
        setTimeout(() => startSTTRef.current?.(), 100);
      }
      return;
    }

    // TTS Enabled: Buffering audio first, start word-by-word streaming when voice starts
    setPhase(PHASE.SPEAKING);
    speakText(msg, {
      baseUrl,
      onStart: () => {
        setPhase(PHASE.SPEAKING);
        startWordSync(currentPreamble, currentQuestion);
      },
      onTimeUpdate: (currentTime, duration) => {
        syncWithAudioTime(currentTime, duration, currentQuestion);
      },
      onEnd: () => {
        finishWordSync(currentQuestion);
        setPhase(PHASE.LISTENING);
        if (!isMutedRef.current && interactionModeRef.current !== "keyboard") {
          setTimeout(() => startSTTRef.current?.(), 250);
        }
      },
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentQuestion]);

  // ── Handle interview completion ────────────────────────────────────────────────
  useEffect(() => {
    if (!isCompleted || !sessionId) return;
    setPhase(PHASE.COMPLETED);
    stopAllPrivacyAndAudio();
    clearInterval(timerRef.current);

    if (ttsEnabled && closingMessage) {
      speakText(closingMessage, {
        baseUrl,
        onEnd: () => {
          stopAllPrivacyAndAudio();
          setTimeout(() => navigate(`/app/interviews/${sessionId}/report`), 1200);
        },
      });
    } else {
      setTimeout(() => navigate(`/app/interviews/${sessionId}/report`), 2500);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isCompleted, sessionId]);

  // ── Show API errors ──────────────────────────────────────────────────────────
  useEffect(() => {
    if (sessionError) toast.error(sessionError);
  }, [sessionError]);

  // ── Interaction mode switch ──────────────────────────────────────────────────
  useEffect(() => {
    if (interactionMode === "keyboard") {
      isMutedRef.current = true;
      setIsMuted(true);
      stopSTT();
    } else if (voicePhaseRef.current === PHASE.LISTENING) {
      isMutedRef.current = false;
      setIsMuted(false);
      setTimeout(() => startSTTRef.current?.(), 100);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [interactionMode]);

  // ── Manual end call (Total Privacy Release) ──────────────────────────────────
  const handleEndCall = async () => {
    stopAllPrivacyAndAudio();
    clearInterval(timerRef.current);
    if (sessionId) {
      try {
        await fetch(`${baseUrl}/interview/end`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ session_id: sessionId }),
        });
      } catch (_) { /* non-fatal */ }
      navigate(`/app/interviews/${sessionId}/report`);
    } else {
      dispatch(clearSession());
      navigate("/app/interviews");
    }
  };

  // ── Derived booleans for render ──────────────────────────────────────────────
  const isListening = voicePhase === PHASE.LISTENING || voicePhase === PHASE.REVIEWING;
  const isThinking = isStarting || isSubmitting;
  const displayPhase = isThinking ? PHASE.IDLE : voicePhase;

  const phaseLabel = {
    intro: "Introduction",
    adaptive_questions: "Technical Q&A",
    closing: "Closing",
  }[interviewPhase] || interviewPhase;

  // ─── Render ──────────────────────────────────────────────────────────────────
  return (
    <AppShell>
      {/* ── Top bar ── */}
      <div className="flex items-center justify-between border-b border-border px-4 py-3 md:px-6">
        <div className="flex items-center gap-3">
          <Button asChild variant="ghost" size="icon" className="h-8 w-8 text-muted-foreground hover:text-foreground">
            <Link to="/app/interviews"><ArrowLeft className="h-4 w-4" /></Link>
          </Button>
          <div>
            <p className="text-sm font-semibold text-foreground">
              {role} · <span className="text-zinc-400 font-normal">{difficulty}</span>
            </p>
            <p className="text-[11px] text-muted-foreground capitalize">{phaseLabel}</p>
          </div>
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          {treeNodes && treeNodes.length > 0 && (
            <Badge variant="outline" className="hidden sm:flex text-[10px] border-primary/40 bg-primary/10 text-primary font-mono gap-1">
              <span>🌿 Tree Node:</span>
              <span className="font-semibold">{currentTopic || "Self Intro"}</span>
            </Badge>
          )}
          <Badge variant="outline" className="text-[10px] border-amber-800/40 bg-amber-950/20 text-amber-300 capitalize font-mono">
            Level: {currentLevel || "easy"}
          </Badge>
          <Badge variant="outline" className="hidden md:flex text-[10px] border-zinc-800 text-zinc-400 font-mono">
            Q{questionsAskedCount || 1} (Bound: {minQuestions || 2}-{maxQuestions || 20})
          </Badge>
          <Badge variant="outline" className="hidden lg:flex text-[10px] border-orange-500/30 bg-orange-950/20 text-orange-400 font-mono gap-1.5 items-center">
            <span className="h-1.5 w-1.5 rounded-full bg-orange-400 animate-pulse" />
            <span>Sarvam AI Engine</span>
          </Badge>
          <Badge variant="outline" className="gap-1.5 text-emerald-400 border-emerald-800/40 bg-emerald-950/20">
            <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-emerald-400" /> Live
          </Badge>
          <Badge variant="outline" className="font-mono text-zinc-300 border-zinc-700">
            {formatTime(elapsedSeconds)}
          </Badge>
        </div>
      </div>

      {/* ── Main layout ── */}
      <div className="relative flex min-h-[calc(100vh-57px)] flex-col bg-[#050505] lg:flex-row">

        {/* ── Left: Stage ── */}
        <div className="relative flex flex-1 flex-col">
          <div className="flex flex-1 flex-col items-center justify-center gap-10 px-4 py-12">

            <AIAvatar phase={displayPhase} />

            {/* Question / status card */}
            <div className="w-full max-w-2xl space-y-2 mt-8">
              {isStarting ? (
                <div className="flex flex-col items-center gap-3 rounded-2xl border border-zinc-800/60 bg-zinc-900/40 px-6 py-8 text-center">
                  <Loader2 className="h-6 w-6 animate-spin text-primary" />
                  <p className="text-sm text-zinc-400">Connecting to Alex, your AI interviewer…</p>
                </div>
              ) : isCompleted ? (
                <div className="flex flex-col items-center gap-3 rounded-2xl border border-emerald-800/40 bg-emerald-950/20 px-6 py-8 text-center">
                  <CheckCircle2 className="h-8 w-8 text-emerald-400" />
                  <p className="text-base font-semibold text-emerald-300">Interview Complete!</p>
                  <p className="text-sm text-zinc-400">{closingMessage || "Generating your report…"}</p>
                  <Loader2 className="h-4 w-4 animate-spin text-zinc-500 mt-1" />
                </div>
              ) : (
                <>
                  {(displayedPreamble || currentPreamble) && (
                    <p className="text-center text-[11px] uppercase tracking-widest text-zinc-500 font-medium">
                      {displayedPreamble || currentPreamble}
                    </p>
                  )}
                  <div className="rounded-2xl border border-zinc-800/60 bg-zinc-900/50 px-6 py-5 backdrop-blur">
                    <p className="text-[10px] uppercase tracking-wider text-primary font-semibold mb-2">Alex is asking</p>
                    <p className="text-base text-zinc-100 leading-relaxed font-medium">
                      {displayedQuestion || currentQuestion || "Waiting for the next question…"}
                    </p>
                    {answerGuidance && (
                      <p className="mt-3 text-[11px] text-zinc-500 italic leading-relaxed border-t border-zinc-800 pt-3">
                        💡 {answerGuidance}
                      </p>
                    )}
                  </div>
                </>
              )}
            </div>

            {/* Speech preview / silence countdown */}
            {(interimText || (voicePhase === PHASE.REVIEWING && textInput.trim())) && (
              <div className="w-full max-w-2xl rounded-xl border border-zinc-800/40 bg-zinc-900/40 px-4 py-3 space-y-2">
                <div className="flex justify-between items-center">
                  <p className="text-[10px] uppercase tracking-wider text-zinc-400 font-semibold flex items-center gap-1.5">
                    <span className="h-1.5 w-1.5 rounded-full bg-emerald-400 animate-pulse" />
                    {interimText ? "Listening to your answer…" : "Voice Answer Captured"}
                  </p>
                  {interactionMode === "auto" && textInput.trim() && !isSubmitting && (
                    <span className="text-[10px] text-amber-500 font-medium">
                      Auto-sending in {((countdownPercent * 1.4) / 100).toFixed(1)}s
                    </span>
                  )}
                </div>
                <p className="text-sm text-zinc-100 font-medium leading-relaxed">
                  {[textInput.trim(), interimText.trim()].filter(Boolean).join(" ")}
                  {interimText && <span className="inline-block w-1.5 h-3.5 ml-1 bg-primary animate-pulse align-middle" />}
                </p>
                {interactionMode === "auto" && textInput.trim() && !isSubmitting && (
                  <div className="h-1 w-full bg-zinc-800 rounded-full overflow-hidden">
                    <div className="h-full bg-gradient-to-r from-amber-600 to-primary transition-all duration-75"
                      style={{ width: `${countdownPercent}%` }} />
                  </div>
                )}
              </div>
            )}

            {/* User presence tile */}
            <div className="flex w-full max-w-xs items-center gap-3 rounded-xl border border-zinc-800/50 bg-zinc-900/40 px-4 py-3">
              <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-zinc-800 text-sm font-bold text-zinc-300">
                You
              </div>
              <div className="flex-1 min-w-0">
                <p className="text-xs font-semibold text-zinc-200">You</p>
                <p className="text-[10px] text-muted-foreground truncate">
                  {voicePhase === PHASE.LISTENING ? "Listening… speak your answer"
                    : voicePhase === PHASE.REVIEWING ? "Got it — counting down"
                      : isMuted ? "Microphone muted"
                        : "Microphone ready"}
                </p>
              </div>
              <AudioVisualizer levels={audioLevels} active={isListening} />
              <div className="shrink-0 ml-1">
                {isMuted
                  ? <MicOff className="h-4 w-4 text-destructive" />
                  : isListening
                    ? <Mic className="h-4 w-4 text-emerald-400 animate-pulse" />
                    : <Mic className="h-4 w-4 text-zinc-500" />}
              </div>
            </div>
          </div>

          {/* ── Input area ── */}
          {!isCompleted && !isStarting && (
            <div className="border-t border-zinc-900 bg-zinc-950/80 px-4 py-4 space-y-3">
              {/* Mode toggles */}
              <div className="flex flex-wrap items-center justify-center gap-2 max-w-2xl mx-auto border-b border-zinc-900/60 pb-3">
                <span className="text-[10px] uppercase tracking-wider text-zinc-500 font-semibold mr-2">Mode:</span>
                {[
                  { id: "auto", label: "🎙️ Voice Auto-Submit" },
                  { id: "ptt", label: "🎯 Push to Talk" },
                  { id: "keyboard", label: "⌨️ Keyboard Only" },
                ].map(({ id, label }) => (
                  <button key={id} type="button" onClick={() => setInteractionMode(id)}
                    className={`px-3 py-1 rounded-full text-xs font-medium border transition-all ${interactionMode === id
                        ? "bg-primary/10 border-primary text-primary"
                        : "bg-zinc-900/40 border-zinc-800 text-zinc-400 hover:text-zinc-300"
                      }`}>
                    {label}
                  </button>
                ))}
              </div>

              <form
                onSubmit={e => { e.preventDefault(); if (textInput.trim()) handleSubmit(textInput.trim()); }}
                className="flex items-center gap-2 max-w-2xl mx-auto">
                <input
                  type="text"
                  value={textInput}
                  onChange={e => setTextInput(e.target.value)}
                  placeholder={
                    interactionMode === "keyboard" ? "Type your answer here…"
                      : isListening ? "Listening via mic… or type / edit here"
                        : "Mic paused — type here or unmute"
                  }
                  disabled={isSubmitting}
                  className="flex-1 rounded-lg border border-zinc-800 bg-zinc-900/60 px-4 py-2.5 text-sm text-zinc-100 placeholder:text-zinc-600 focus:outline-none focus:ring-1 focus:ring-primary/50 disabled:opacity-50"
                />
                <Button
                  type="submit"
                  disabled={!textInput.trim() || isSubmitting || !sessionId}
                  size="icon"
                  className="h-10 w-10 shrink-0 bg-primary hover:bg-orange-600 text-white">
                  {isSubmitting ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />}
                </Button>
              </form>
            </div>
          )}

          {/* ── Call controls ── */}
          <div className="flex items-center justify-center gap-5 border-t border-zinc-900 bg-zinc-950/90 py-5">
            {/* TTS toggle */}
            <button
              onClick={() => {
                const next = !ttsEnabled;
                setTtsEnabled(next);
                ttsEnabledRef.current = next;
                if (!next) _stopAllAudio();
                toast(next ? "Alex's voice enabled" : "Alex's voice muted");
              }}
              title={ttsEnabled ? "Mute Alex's voice" : "Enable Alex's voice"}
              className="flex h-12 w-12 items-center justify-center rounded-full border border-zinc-800 bg-zinc-900 text-zinc-400 transition-colors hover:bg-zinc-800 hover:text-white">
              {ttsEnabled ? <Volume2 className="h-5 w-5" /> : <VolumeX className="h-5 w-5" />}
            </button>

            {/* Mic toggle */}
            <button
              onClick={toggleMic}
              title={isMuted ? "Unmute mic" : "Mute mic"}
              className={`flex h-14 w-14 items-center justify-center rounded-full border transition-colors ${isMuted
                  ? "border-destructive/60 bg-destructive/15 text-destructive"
                  : isListening
                    ? "border-emerald-600/60 bg-emerald-950/40 text-emerald-400"
                    : "border-zinc-700 bg-zinc-900 text-zinc-300 hover:bg-zinc-800"
                }`}>
              {isMuted ? <MicOff className="h-5 w-5" /> : <Mic className="h-5 w-5" />}
            </button>

            {/* End call */}
            <button
              onClick={handleEndCall}
              title="End interview"
              className="flex h-14 w-20 items-center justify-center rounded-full bg-destructive text-white transition-colors hover:bg-red-700">
              <PhoneOff className="h-5 w-5" />
            </button>
          </div>
        </div>

        {/* ── Right: Transcript sidebar ── */}
        <aside className="flex w-full flex-col border-t border-zinc-900 bg-zinc-950/80 lg:w-[360px] lg:border-l lg:border-t-0">
          <div className="flex items-center gap-2 border-b border-zinc-900 px-4 py-3">
            <MessageSquare className="h-4 w-4 text-primary" />
            <p className="text-sm font-semibold text-zinc-100">Live Transcript</p>
            <Badge variant="outline" className="ml-auto text-[10px] border-emerald-500/30 text-emerald-400 bg-emerald-950/20 font-mono">Real-time Voice</Badge>
          </div>

          <div
            ref={transcriptRef}
            className="flex-1 space-y-4 overflow-auto px-4 py-4 scroll-smooth"
            style={{ maxHeight: "calc(100vh - 57px - 49px)" }}>

            {transcript.length === 0 && !isStarting && (
              <p className="text-center text-xs text-zinc-600 pt-8">Transcript will appear here…</p>
            )}
            {isStarting && (
              <div className="flex flex-col items-center gap-2 pt-8">
                <Loader2 className="h-5 w-5 animate-spin text-zinc-600" />
                <p className="text-xs text-zinc-600">Connecting…</p>
              </div>
            )}

            {transcript.map(msg => <TranscriptMessage key={msg.id} msg={msg} />)}

            {/* Live interim candidate preview in transcript */}
            {(interimText || (voicePhase === PHASE.REVIEWING && textInput.trim())) && (
              <div className="flex flex-col items-end">
                <div className="mb-1 text-[10px] text-muted-foreground font-semibold flex items-center gap-1.5">
                  <span className="h-1.5 w-1.5 rounded-full bg-emerald-400 animate-pulse" />
                  You (speaking live)
                </div>
                <div className="max-w-[92%] rounded-2xl rounded-tr-sm bg-primary/20 border border-primary/30 px-3.5 py-2.5 text-sm text-zinc-100 leading-relaxed">
                  {[textInput.trim(), interimText.trim()].filter(Boolean).join(" ")}
                  <span className="inline-block w-1.5 h-3 ml-1 bg-primary animate-pulse align-middle" />
                </div>
              </div>
            )}

            {/* AI thinking indicator */}
            {isSubmitting ? (
              <div className="flex items-center gap-2 text-xs text-zinc-400 pl-1">
                <Loader2 className="h-3 w-3 animate-spin text-primary" /> Alex is thinking…
              </div>
            ) : null}
          </div>

          {!hasSttSupport && (
            <div className="flex items-start gap-2 border-t border-zinc-900 px-4 py-3 text-[11px] text-zinc-400">
              <CheckCircle2 className="h-3.5 w-3.5 shrink-0 mt-0.5 text-primary" />
              <span>Microphone active. Speak clearly into your microphone and pause to submit.</span>
            </div>
          )}
        </aside>
      </div>
    </AppShell>
  );
}

// ─── Fallback payload when setup page didn't set Redux state ──────────────────
function buildFallbackPayload(role, difficulty) {
  const diffMap = { Easy: "easy", Intermediate: "medium", Hard: "hard" };
  return {
    mock_test: {
      role,
      interview_type: "technical",
      difficulty: diffMap[difficulty] || "medium",
      job_description: `We are looking for a ${role}. Please assess the candidate on their technical knowledge and problem-solving skills.`,
      topics: [],
      max_questions: 8,
      min_questions: 5,
    },
    parsed_resume: { summary: "", skills: [], technologies: [], experience: [], projects: [] },
  };
}

export default LiveInterview;

# Copyright 2026 Sharexpress Contributors
#
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#     http://www.apache.org/licenses/LICENSE-2.0
#
# Unless required by applicable law or agreed to in writing, software
# distributed under the License is distributed on an "AS IS" BASIS,
# WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
# See the License for the specific language governing permissions and
# limitations under the License.

"""
Sarvam AI Neural Audio Engine for Interleet AI Interviews.
Provides:
  - Text-to-Speech (TTS) via Sarvam Bulbul neural models (bulbul:v4-flash)
  - Speech-to-Text (STT) via Sarvam Saaras models (saaras:v4)
Optimized for natural Indian English and multilingual conversational cadence.
"""

import asyncio
import base64
import hashlib
import json
import logging
import os
from typing import Dict, List, Optional
import urllib.request
import urllib.error

try:
    import httpx
    HAS_HTTPX = True
except ImportError:
    httpx = None
    HAS_HTTPX = False

logger = logging.getLogger("interleet.sarvam")

# Speaker aliases for easy matching from frontend voices
SPEAKER_ALIASES: Dict[str, str] = {
    # Default Male interviewer voices (Alex / Shubh)
    "alex": "shubh_enhi_companion",
    "shubh": "shubh_enhi_companion",
    "male": "shubh_enhi_companion",
    "interviewer": "shubh_enhi_companion",
    "default": "shubh_enhi_companion",
    "dev": "dev_en_conversational",
    "deven": "deven_en_conversation",
    # Alternative voices
    "sara": "simran_en_conversation",
    "simran": "simran_en_conversation",
    "female": "simran_en_conversation",
    "aparna": "aparna_en_edtech",
    "sophia": "sophia_en_conversational",
    "ishita": "ishita_en_customer",
}

AVAILABLE_SPEAKERS: List[Dict[str, str]] = [
    {"id": "shubh_enhi_companion", "name": "Alex / Shubh (Conversational Male)", "gender": "male", "lang": "en-IN"},
    {"id": "dev_en_conversational", "name": "Dev (Conversational Male)", "gender": "male", "lang": "en-IN"},
    {"id": "simran_en_conversation", "name": "Sara (Conversational Female)", "gender": "female", "lang": "en-IN"},
    {"id": "aparna_en_edtech", "name": "Aparna (Academic / Technical)", "gender": "female", "lang": "en-IN"},
]


class SarvamVoiceService:
    """Enterprise wrapper for Sarvam AI Audio Infrastructure (TTS & STT)."""

    TTS_ENDPOINT = "https://api.sarvam.ai/text-to-speech"
    STT_ENDPOINT = "https://api.sarvam.ai/speech-to-text"

    def __init__(
        self,
        api_key: Optional[str] = None,
        tts_model: str = "bulbul:v4-flash",
        stt_model: str = "saaras:v4",
        default_speaker: str = "shubh_enhi_companion",
        default_lang: str = "en-IN",
    ):
        self.api_key = api_key or os.getenv("SARVAM_API_KEY", "")
        self.tts_model = tts_model or os.getenv("SARVAM_TTS_MODEL", "bulbul:v4-flash")
        self.stt_model = stt_model or os.getenv("SARVAM_STT_MODEL", "saaras:v4")
        self.default_speaker = default_speaker or os.getenv("SARVAM_TTS_SPEAKER", "shubh_enhi_companion")
        self.default_lang = default_lang
        # In-memory LRU-like audio cache: key -> bytes
        self._cache: Dict[str, bytes] = {}
        self._max_cache_entries = 200

    def is_configured(self) -> bool:
        return bool(self.api_key and self.api_key.strip())

    def resolve_speaker(self, voice_name: Optional[str]) -> str:
        """Resolve frontend voice names (e.g. 'shimmer', 'sara') to valid Sarvam speaker IDs."""
        if not voice_name:
            return self.default_speaker
        cleaned = voice_name.strip().lower()
        if cleaned in SPEAKER_ALIASES:
            return SPEAKER_ALIASES[cleaned]
        return voice_name.strip()

    def _cache_key(self, text: str, speaker: str, pace: float, lang: str) -> str:
        raw = f"{text}_{speaker}_{pace}_{lang}_{self.tts_model}"
        return hashlib.sha256(raw.encode("utf-8")).hexdigest()

    async def synthesize_speech(
        self,
        text: str,
        speaker: Optional[str] = None,
        target_language_code: Optional[str] = None,
        pace: float = 1.0,
        speech_sample_rate: int = 24000,
    ) -> bytes:
        """
        Synthesize text into natural voice audio (MP3) using Sarvam Bulbul.
        Returns decoded MP3 bytes.
        """
        if not self.is_configured():
            raise ValueError("SARVAM_API_KEY is not configured in environment.")

        text_clean = text.strip()
        if not text_clean:
            raise ValueError("Text to synthesize cannot be empty.")

        # Sarvam Bulbul character limit is 2500 per request
        if len(text_clean) > 2400:
            text_clean = text_clean[:2400]

        resolved_speaker = self.resolve_speaker(speaker)
        lang = target_language_code or self.default_lang
        clamped_pace = max(0.5, min(2.0, round(pace, 2)))

        cache_k = self._cache_key(text_clean, resolved_speaker, clamped_pace, lang)
        if cache_k in self._cache:
            logger.debug(f"[Sarvam TTS] Cache hit for text hash {cache_k[:8]}")
            return self._cache[cache_k]

        headers = {
            "api-subscription-key": self.api_key,
            "Content-Type": "application/json",
        }
        payload = {
            "text": text_clean,
            "target_language_code": lang,
            "speaker": resolved_speaker,
            "model": self.tts_model,
            "pace": clamped_pace,
            "speech_sample_rate": speech_sample_rate,
            "output_audio_codec": "mp3",
        }

        if HAS_HTTPX:
            async with httpx.AsyncClient(timeout=30.0) as client:
                resp = await client.post(self.TTS_ENDPOINT, json=payload, headers=headers)
                if resp.status_code != 200:
                    err_text = resp.text
                    logger.error(f"[Sarvam TTS Error] HTTP {resp.status_code}: {err_text}")
                    raise RuntimeError(f"Sarvam TTS failed ({resp.status_code}): {err_text}")
                data = resp.json()
        else:
            def _sync_req():
                req = urllib.request.Request(
                    self.TTS_ENDPOINT,
                    data=json.dumps(payload).encode("utf-8"),
                    headers=headers,
                )
                with urllib.request.urlopen(req, timeout=30) as r:
                    return json.loads(r.read().decode("utf-8"))

            data = await asyncio.to_thread(_sync_req)

        audios = data.get("audios", [])
        if not audios:
            raise RuntimeError("Sarvam TTS returned empty audio payload.")

        audio_bytes = base64.b64decode(audios[0])

        # Manage cache
        if len(self._cache) >= self._max_cache_entries:
            oldest_k = next(iter(self._cache))
            del self._cache[oldest_k]
        self._cache[cache_k] = audio_bytes

        return audio_bytes

    async def transcribe_audio(
        self,
        audio_bytes: bytes,
        filename: str = "recording.webm",
        content_type: str = "audio/webm",
        language_code: Optional[str] = "en-IN",
    ) -> Dict[str, Optional[str]]:
        """
        Transcribe speech audio into high-accuracy text using Sarvam Saaras (saaras:v4).
        Accepts any standard browser audio format (webm, mp4, wav, ogg, mp3).
        """
        if not self.is_configured():
            raise ValueError("SARVAM_API_KEY is not configured in environment.")

        if not audio_bytes:
            raise ValueError("Audio data is empty.")

        ext = filename.split(".")[-1].lower() if "." in filename else "webm"
        mime = content_type or f"audio/{ext}"

        if HAS_HTTPX:
            headers = {"api-subscription-key": self.api_key}
            files = {"file": (filename, audio_bytes, mime)}
            data = {"model": self.stt_model}
            if language_code:
                data["language_code"] = language_code

            async with httpx.AsyncClient(timeout=45.0) as client:
                resp = await client.post(self.STT_ENDPOINT, files=files, data=data, headers=headers)
                if resp.status_code != 200:
                    err_text = resp.text
                    logger.error(f"[Sarvam STT Error] HTTP {resp.status_code}: {err_text}")
                    raise RuntimeError(f"Sarvam STT failed ({resp.status_code}): {err_text}")
                res = resp.json()
        else:
            def _sync_multipart():
                boundary = "----WebKitFormBoundaryInterleetSarvam"
                body = bytearray()

                # File
                body.extend(f"--{boundary}\r\n".encode("utf-8"))
                body.extend(f'Content-Disposition: form-data; name="file"; filename="{filename}"\r\n'.encode("utf-8"))
                body.extend(f"Content-Type: {mime}\r\n\r\n".encode("utf-8"))
                body.extend(audio_bytes)
                body.extend(b"\r\n")

                # Model
                body.extend(f"--{boundary}\r\n".encode("utf-8"))
                body.extend(b'Content-Disposition: form-data; name="model"\r\n\r\n')
                body.extend(f"{self.stt_model}\r\n".encode("utf-8"))

                # Language Code
                if language_code:
                    body.extend(f"--{boundary}\r\n".encode("utf-8"))
                    body.extend(b'Content-Disposition: form-data; name="language_code"\r\n\r\n')
                    body.extend(f"{language_code}\r\n".encode("utf-8"))

                body.extend(f"--{boundary}--\r\n".encode("utf-8"))

                req = urllib.request.Request(
                    self.STT_ENDPOINT,
                    data=bytes(body),
                    headers={
                        "api-subscription-key": self.api_key,
                        "Content-Type": f"multipart/form-data; boundary={boundary}",
                    },
                )
                with urllib.request.urlopen(req, timeout=45) as r:
                    return json.loads(r.read().decode("utf-8"))

            res = await asyncio.to_thread(_sync_multipart)

        transcript = res.get("transcript", "").strip()
        detected_lang = res.get("language_code", language_code)

        return {
            "transcript": transcript,
            "language_code": detected_lang,
            "request_id": res.get("request_id"),
        }


# Global singleton instance
_sarvam_instance: Optional[SarvamVoiceService] = None


def get_sarvam_service() -> SarvamVoiceService:
    global _sarvam_instance
    if _sarvam_instance is None:
        _sarvam_instance = SarvamVoiceService()
    return _sarvam_instance

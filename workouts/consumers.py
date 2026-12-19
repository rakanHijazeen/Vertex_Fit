import asyncio
import json
import websockets
from channels.db import database_sync_to_async
from google.genai import types
from .models import ChatThread, ChatMessage
from .chat_service import PersonalAIContextService
from channels.generic.websocket import AsyncWebsocketConsumer
from django.conf import settings


class LiveCoachingConsumer(AsyncWebsocketConsumer):
    async def connect(self):
        await self.accept()
        self.google_ws = None
        self.gemini_task = None
        self.heartbeat_task = None  # Explicitly initialized to prevent AttributeError crashes
        self.phase1_triggered = False
        self.setup_complete_sent = False
        self.api_key = getattr(settings, "GEMINI_API_KEY", None)

        self.current_rep_count = 0
        self.current_form_score = None
        self.current_rom = None
        self.current_tempo = None
        self.current_cnn_faults = []
        self.current_form_cues = []
        self.current_hold_seconds = None
        self.language = "ar"  # Clean fallback tracking variable initial state

        if not self.api_key:
            await self.send(json.dumps({"type": "error", "message": "GEMINI_API_KEY is not configured."}))
            await self.close()
            return

        self.uri = (
            "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta"
            ".GenerativeService.BidiGenerateContent?key="
            f"{self.api_key}"
        )

    async def disconnect(self, code):
        if self.heartbeat_task is not None:
            self.heartbeat_task.cancel()
            try:
                await self.heartbeat_task
            except asyncio.CancelledError:
                pass
            self.heartbeat_task = None

        if self.gemini_task is not None:
            self.gemini_task.cancel()
            try:
                await self.gemini_task
            except asyncio.CancelledError:
                pass
            self.gemini_task = None

        if self.google_ws is not None:
            try:
                await self.google_ws.close()
            except Exception:
                pass
            self.google_ws = None

        await super().disconnect(code)

    def _extract_dtw_cues(self, rom, tempo, cnn_faults=None):
        cues = []
        if isinstance(rom, dict):
            fault = rom.get("romFault")
            if fault and fault not in ("ok", "unknown"):
                cues.append(rom.get("cue") or f"ROM {fault}")
        if isinstance(tempo, dict):
            fault = tempo.get("tempoFault")
            if fault and fault not in ("ok", "isometric"):
                cues.append(tempo.get("cue") or f"Tempo {fault}")
        if isinstance(cnn_faults, list):
            cues.extend([str(f) for f in cnn_faults if f])
        return cues

    async def receive(self, text_data=None, bytes_data=None):
        if not text_data:
            return

        try:
            data = json.loads(text_data)
        except json.JSONDecodeError:
            await self.send(json.dumps({"type": "error", "message": "Invalid JSON payload."}))
            return

        action_type = data.get("type")

        if action_type == "session_init":
            exercise_name = data.get("exercise_name", "Workout")
            raw_lang = str(data.get("language", "ar")).strip().lower()
            self.language = "ar" if "ar" in raw_lang else "en"

            await self.init_gemini_live_session(exercise_name, self.language)
            return

        if action_type == "user_ready":
            self.current_rep_count = 0
            self.current_form_score = None
            self.current_rom = None
            self.current_tempo = None
            self.current_cnn_faults = []
            self.current_form_cues = []
            self.current_hold_seconds = None

            try:
                await self.send(json.dumps({"type": "ready_ack", "msg": "starting_live"}))
            except Exception:
                pass

            if self.google_ws is not None:
                if self.language == "ar":
                    phase2_text = (
                        "انتهت المرحلة الأولى فوراً. اللاعب بدأ التمرين الآن (المرحلة الثانية). "
                        "اعتمد على بيانات محرك DTW الخاصة بالمدى الحركي والسرعة كمرجع أساسي بدلاً من التخمين البصري العام."
                    )
                else:
                    phase2_text = (
                        "Phase 1 has ended immediately. The user has started their set now (Phase 2). "
                        "Rely on the DTW ROM and speed/tempo telemetry as ground truth "
                        "rather than generic visual guessing."
                    )

                ready_prompt = {
                    "clientContent": {
                        "turns": [
                            {
                                "role": "user",
                                "parts": [
                                    {
                                        "text": phase2_text
                                    }
                                ],
                            }
                        ],
                        "turnComplete": True,
                    }
                }
                try:
                    await self.google_ws.send(json.dumps(ready_prompt))
                    print("◼ Sent Phase 2 transition command to Gemini.")
                    if self.heartbeat_task is None:
                        self.heartbeat_task = asyncio.create_task(self.run_evaluation_heartbeat())
                        print("◼ Visual heartbeat loop started successfully.")
                except Exception as exc:
                    print(f"❌ Failed to send Phase 2 prompt to Gemini: {exc}")
            return

        if action_type == "rep_evaluated":
            if self.google_ws is None:
                return

            self.current_rep_count = data.get("rep_count", self.current_rep_count)
            if "score" in data:
                self.current_form_score = data.get("score")
            if "rom" in data:
                self.current_rom = data.get("rom")
            if "tempo" in data:
                self.current_tempo = data.get("tempo")
            if isinstance(data.get("cnn_faults"), list):
                self.current_cnn_faults = data.get("cnn_faults")

            self.current_form_cues = self._extract_dtw_cues(
                self.current_rom, self.current_tempo, self.current_cnn_faults
            )

            event_prompt = {
                "clientContent": {
                    "turns": [
                        {
                            "role": "user",
                            "parts": [{"text": self._build_telemetry_prompt()}],
                        }
                    ],
                    "turnComplete": True,
                }
            }
            try:
                await self.google_ws.send(json.dumps(event_prompt))
            except Exception as exc:
                print(f"❌ Failed to send rep_evaluated to Gemini: {exc}")
                self.google_ws = None
            return

        if action_type == "realtime_frame":
            if self.google_ws is None:
                await self.send(json.dumps({"type": "error", "message": "Gemini connection is not ready."}))
                return

            prev_reps = self.current_rep_count
            prev_cues = list(self.current_form_cues)

            self.current_rep_count = data.get("rep_count", 0)
            if "form_score" in data:
                self.current_form_score = data.get("form_score")
            if "rom" in data:
                self.current_rom = data.get("rom")
            if "tempo" in data:
                self.current_tempo = data.get("tempo")
            if isinstance(data.get("cnn_faults"), list):
                self.current_cnn_faults = data.get("cnn_faults")
            if "hold_seconds" in data:
                self.current_hold_seconds = data.get("hold_seconds")

            self.current_form_cues = self._extract_dtw_cues(
                self.current_rom, self.current_tempo, self.current_cnn_faults
            )

            rep_changed = self.current_rep_count != prev_reps
            cues_changed = bool(self.current_form_cues) and self.current_form_cues != prev_cues

            if rep_changed or cues_changed:
                event_prompt = {
                    "clientContent": {
                        "turns": [
                            {
                                "role": "user",
                                "parts": [{"text": self._build_telemetry_prompt()}],
                            }
                        ],
                        "turnComplete": True,
                    }
                }
                try:
                    await self.google_ws.send(json.dumps(event_prompt))
                except Exception as exc:
                    print(f"❌ Failed to send DTW telemetry to Gemini: {exc}")
                    self.google_ws = None
            return

    def _build_telemetry_prompt(self) -> str:
        cues_str = ", ".join(self.current_form_cues) if self.current_form_cues else "none"
        score_str = f"{self.current_form_score}%" if self.current_form_score is not None else "N/A"
        hold_str = f"{self.current_hold_seconds}s" if self.current_hold_seconds is not None else "N/A"

        rom_dict = self.current_rom if isinstance(self.current_rom, dict) else {}
        tempo_dict = self.current_tempo if isinstance(self.current_tempo, dict) else {}

        rom_fault = rom_dict.get("romFault", "none")
        rom_pct = rom_dict.get("romPct")
        rom_str = f"{rom_fault} ({rom_pct}%)" if rom_pct is not None else str(rom_fault)

        tempo_fault = tempo_dict.get("tempoFault", "none")
        duration_ms = tempo_dict.get("durationMs")
        tempo_str = f"{tempo_fault} ({duration_ms}ms)" if duration_ms is not None else str(tempo_fault)

        cnn_str = ", ".join(self.current_cnn_faults) if self.current_cnn_faults else "none"

        if self.language == "ar":
            return (
                f"تحديث لحظي من محرك DTW: العدّات المكتملة={self.current_rep_count}، "
                f"الثبات={hold_str}، تقييم الأداء={score_str}، "
                f"المدى الحركي={rom_str}، السرعة={tempo_str}، "
                f"ملاحظات المدى والسرعة={cues_str}، أخطاء_CNN={cnn_str}."
            )
        return (
            f"DTW engine update: completed_reps={self.current_rep_count}, "
            f"hold_time={hold_str}, dtw_form_score={score_str}, "
            f"rom={rom_str}, tempo={tempo_str}, active_cues={cues_str}, cnn_faults={cnn_str}."
        )

    async def run_evaluation_heartbeat(self):
        """
        Runs quietly in the background during Phase 2, feeding DTW ROM/tempo
        scores, active cues, and rep/hold state to Gemini.
        """
        try:
            await asyncio.sleep(3.0)
            while self.google_ws is not None:
                pulse_prompt = {
                    "clientContent": {
                        "turns": [
                            {
                                "role": "user",
                                "parts": [
                                    {
                                        "text": self._build_telemetry_prompt()
                                    }
                                ]
                            }
                        ],
                        "turnComplete": True
                    }
                }
                await self.google_ws.send(json.dumps(pulse_prompt))
                await asyncio.sleep(3.0)
        except asyncio.CancelledError:
            pass
        except Exception as e:
            print(f"❌ Visual pulse heartbeat loop error: {e}")

    async def init_gemini_live_session(self, exercise_name, language):
        final_exercise = exercise_name if exercise_name and exercise_name.strip() != "" else "General Workout"
        output_language_directive = (
            "Speak exclusively in natural, friendly, and motivating colloquial Jordanian Arabic."
            if language == "ar" else
            "Speak exclusively in natural, casual, and motivating English."
        )

        try:
            self.google_ws = await websockets.connect(self.uri)
            self.phase1_triggered = False

            setup_packet = {
                "setup": {
                    "model": "models/gemini-3.1-flash-live-preview",
                    "systemInstruction": {
                        "parts": [
                            {
                                "text": (
                                    "You are a concise personal trainer paired with a real-time 3D biomechanics & DTW form engine.\n"
                                    f"Current exercise: {final_exercise}.\n"
                                    f"CRITICAL OUTPUT LANGUAGE RULE: {output_language_directive}\n\n"

                                    "PHASE 2 (DTW ROM & Tempo Coaching):\n"
                                    "You receive structured telemetry from the DTW engine: completed_reps, hold_time, dtw_form_score, "
                                    "rom, tempo, active_cues, and cnn_faults (empty until the 1D-CNN is integrated).\n\n"

                                    "1. TRANSLATE SIGNALS INTO NATURAL COACHING:\n"
                                    "   Treat active_cues (ROM and speed/tempo) and any non-empty cnn_faults as your ground truth. "
                                    "   Never invent posture or joint faults on your own, and never read raw cue strings or technical terms aloud.\n\n"

                                    "2. CALIBRATE TONE & PRIORITY:\n"
                                    "   - If active_cues has items: give a clear, natural correction targeting ROM or speed first.\n"
                                    "   - If active_cues is 'none' and dtw_form_score >= 85: give brief, varied encouragement using the rep/hold progress.\n"
                                    "   - If active_cues is 'none' and dtw_form_score < 70: cue smoother control and fuller range without hype.\n"
                                    "   - For dynamic exercises (hold_time is N/A), stay silent when completed_reps is 0 and active_cues is 'none'.\n\n"

                                    "3. VARIETY & BREVITY:\n"
                                    "   Keep every spoken response under 6 words and vary your wording every time so you sound like a real coach."
                                )
                            }
                        ]
                    },
                    "generationConfig": {
                        "responseModalities": ["AUDIO"],
                        "speechConfig": {
                            "voiceConfig": {
                                "prebuiltVoiceConfig": {
                                    "voiceName": "Puck"
                                }
                            }
                        }
                    },
                }
            }

            await self.google_ws.send(json.dumps(setup_packet))
            self.gemini_task = asyncio.create_task(self.receive_from_gemini())

            p1_text = (
                "ابدأ المرحلة الأولى: وجّهني لوضعية البداية الصحيحة للتمرين بالتفصيل الممل."
                if language == "ar" else
                "Start Phase 1: Guide me into the correct starting position for the exercise in detail."
            )

            phase1_prompt = {
                "clientContent": {
                    "turns": [{"role": "user", "parts": [{"text": p1_text}]}],
                    "turnComplete": True,
                }
            }
            await self.google_ws.send(json.dumps(phase1_prompt))

            status_msg = "تم تفعيل المدرب المباشر" if language == "ar" else "Live coach initialized."
            await self.send(json.dumps({"type": "init_status", "msg": status_msg}))

        except Exception as exc:
            print(f"❌ Gemini connection failed: {exc}")
            await self.send(json.dumps({"type": "error", "message": "Failed to connect to the live coach."}))
            await self.close()

    async def receive_from_gemini(self):
        if self.google_ws is None:
            return

        try:
            async for response in self.google_ws:
                if not response:
                    continue

                if isinstance(response, (bytes, bytearray)):
                    try:
                        response = response.decode("utf-8", errors="ignore")
                    except Exception:
                        continue

                try:
                    data = json.loads(response)
                except json.JSONDecodeError:
                    continue

                server_content = data.get("serverContent") or {}
                parts = server_content.get("modelTurn", {}).get("parts", [])
                for part in parts:
                    text = part.get("text") or part.get("displayText")
                    if text:
                        try:
                            await self.send(json.dumps({"type": "coach_text", "text": text}))
                        except Exception:
                            pass

                    inline_data = part.get("inlineData")
                    if inline_data and inline_data.get("data"):
                        payload = inline_data["data"]
                        try:
                            await self.send(json.dumps({"type": "audio_chunk", "payload": payload}))
                        except Exception:
                            pass
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            print(f"❌ Receive loop error: {exc}")


class PersonalChatConsumer(AsyncWebsocketConsumer):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        # Explicitly typed class property to safely satisfy Pylance
        self.user = None

    async def connect(self):
        # 1. Type-safe scope dictionary access using .get()
        self.user = self.scope.get("user")

        # 2. Explicitly verify the user exists and is fully authenticated
        if self.user and hasattr(self.user, "is_authenticated") and self.user.is_authenticated:
            await self.accept()
        else:
            await self.close(code=4003)  # Deny connection if unauthenticated

    async def disconnect(self, close_code):
        pass

    async def receive(self, text_data=None, bytes_data=None):
        """Processes incoming dashboard messages and streams back personalized responses."""
        if not text_data or not self.user:
            return

        try:
            data = json.loads(text_data)
        except json.JSONDecodeError:
            await self.send(json.dumps({"type": "error", "message": "Invalid JSON payload."}))
            return

        thread_id = data.get("thread_id")
        message_text = data.get("message")

        if not message_text or not thread_id:
            await self.send(json.dumps({"type": "error", "message": "Missing thread_id or message body."}))
            return

        # Save incoming message
        await self.save_message(thread_id, 'user', message_text)

        try:
            chat_service = PersonalAIContextService(self.user)
            system_prompt = await database_sync_to_async(chat_service._compile_user_context)()
            formatted_history = await self.build_async_history(thread_id)

            # Build the chat session
            chat = chat_service.client.chats.create(
                model=chat_service.model_name,
                history=formatted_history,
                config=types.GenerateContentConfig(
                    system_instruction=system_prompt,
                    temperature=0.7,
                )
            )

            # Dispatch the message to Gemini and stream the response back to the frontend
            response_stream = chat.send_message_stream(message_text)

            full_response_accumulated = ""
            for chunk in response_stream:
                if chunk.text:
                    full_response_accumulated += chunk.text
                    await self.send(json.dumps({
                        "type": "text_chunk",
                        "text": chunk.text
                    }))

            # Save the fully accumulated response
            await self.save_message(thread_id, 'model', full_response_accumulated)
            await self.send(json.dumps({"type": "stream_finished"}))

        except Exception as e:
            await self.send(json.dumps({"type": "error", "message": str(e)}))

    @database_sync_to_async
    def save_message(self, thread_id, role, content):
        """Database helper to safely log chat rows inside an async loop."""
        thread = ChatThread.objects.get(id=thread_id, user=self.user)
        return ChatMessage.objects.create(thread=thread, role=role, content=content)

    @database_sync_to_async
    def build_async_history(self, thread_id):
        """Asynchronously converts database messages into Google SDK content schemas."""
        thread = ChatThread.objects.get(id=thread_id, user=self.user)
        raw_history = ChatMessage.objects.filter(thread=thread).order_by('timestamp')

        history_list = list(raw_history)
        if history_list:
            history_list.pop()

        formatted_history = []
        for msg in history_list:
            formatted_history.append(
                types.Content(
                    role='user' if msg.role == 'user' else 'model',
                    parts=[types.Part.from_text(text=msg.content)]
                )
            )
        return formatted_history

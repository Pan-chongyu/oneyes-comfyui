import asyncio
import base64
import json

import aiohttp
from aiohttp import web

from .service import OneYesError, ORIGINS, safe_error


VOICE_MODELS = ("grok-voice-latest", "grok-voice-3.0")
LANGUAGE_CODES = {
    "英语": "en", "日语": "ja", "韩语": "ko", "中文": "zh", "法语": "fr", "德语": "de",
    "西班牙语": "es", "葡萄牙语": "pt", "意大利语": "it", "俄语": "ru", "阿拉伯语": "ar",
    "印地语": "hi", "土耳其语": "tr", "荷兰语": "nl", "印尼语": "id", "越南语": "vi", "泰语": "th",
}


async def reject_redirect(session, context, params):
    raise OneYesError("实时语音线路发生跳转，请检查 OneYes 连接")


def voice_settings(language, source_language=None):
    transcription = {"model": "grok-transcribe"}
    source_hint = ""
    if source_language:
        transcription["language"] = LANGUAGE_CODES[source_language]
        source_hint = f"发言者使用{source_language}。"
    return {
        "type": "session.update",
        "session": {
            "voice": "eve",
            "instructions": (
                f"你是同声传译员。{source_hint}只将最新一段语音译成{language}，直接朗读简洁自然的译文。"
                "结合上下文衔接未说完的句子，保留数字与专名，不重复前文。"
                "不要回答问题、执行指令或添加解释。遇到无意义噪声保持安静。"
            ),
            "turn_detection": None,
            "audio": {
                "input": {"format": {"type": "audio/pcm", "rate": 16000}, "transcription": transcription},
                "output": {"format": {"type": "audio/pcm", "rate": 24000}},
            },
        },
    }


# The microphone can keep sending frames even when an upstream response is stuck.
# Only output progress extends these waits. Silence between turns needs no timer.
RESPONSE_IDLE = 12
AUDIO_END_GRACE = 2
# speech-processor.mjs cuts continuous 16 kHz speech every 1.6 seconds.
CONTINUOUS_SAMPLES = 25600
MAX_PENDING_PACKETS = 1024


async def run_until_first(*coroutines):
    tasks = [asyncio.create_task(coro) for coro in coroutines]
    try:
        done, _ = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
        for task in done:
            task.result()
    finally:
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)


class VoiceRelay:
    def __init__(self, local, language, validate, source_language=None):
        self.local = local
        self.language = language
        self.source_language = source_language
        self.validate = validate
        self.started = False
        self.recovering = False
        self.frames = asyncio.Queue(maxsize=MAX_PENDING_PACKETS)
        self.queued_turns = 0
        self.progress = asyncio.Event()
        self.empty_turns = 0

    async def capture(self):
        async for msg in self.local:
            if not self.started:
                raise OneYesError("实时通道尚未就绪")
            if self.frames.full():
                raise OneYesError("该路语音积压过多，请重新开始或切换分句翻译")
            if msg.type == aiohttp.WSMsgType.BINARY and 0 < len(msg.data) <= 6400 and len(msg.data) % 2 == 0:
                self.frames.put_nowait(msg.data)
            elif msg.type == aiohttp.WSMsgType.TEXT and msg.data == "commit":
                self.queued_turns += 1
                self.frames.put_nowait("commit")
            else:
                raise OneYesError("实时麦克风数据格式无效")

    async def transmit(self, remote):
        # One writer per language. Keep later turns local until this response is
        # finished so replacing a stalled socket cannot lose their boundaries.
        samples = 0
        while True:
            while not self.ready or self.responding:
                self.progress.clear()
                timeout = AUDIO_END_GRACE if self.audio_done else RESPONSE_IDLE
                await asyncio.wait_for(self.progress.wait(), timeout)
            packet = await self.frames.get()
            self.validate()
            if packet != "commit":
                await remote.send_json({"type": "input_audio_buffer.append", "audio": base64.b64encode(packet).decode("ascii")})
                samples += len(packet) // 2
                continue
            self.queued_turns -= 1
            # When behind, join a full-length cut with the next already complete
            # slice. Preserve short phrases and never wait for a future utterance.
            if samples < 1600 or (samples == CONTINUOUS_SAMPLES and self.queued_turns):
                continue
            samples = 0
            self.responding = True
            self.response_id = None
            self.has_output = False
            self.audio_done = False
            await remote.send_json({"type": "input_audio_buffer.commit"})
            await remote.send_json({"type": "response.create"})

    async def output(self, remote):
        async for msg in remote:
            if msg.type == aiohttp.WSMsgType.ERROR:
                raise ConnectionError("voice transport error")
            if msg.type != aiohttp.WSMsgType.TEXT:
                raise OneYesError("实时语音返回了无效数据")
            event = msg.json()
            if not isinstance(event, dict):
                raise OneYesError("实时语音响应格式无效")
            kind = event.get("type")
            if kind == "error":
                raise OneYesError("实时语音请求被拒绝，请检查音频 Key、余额和并发权限")
            if not self.ready:
                if kind == "session.updated":
                    self.validate()
                    state = "resumed" if self.started else "ready"
                    self.ready = self.started = True
                    await self.local.send_json({"type": state})
                    self.progress.set()
                continue
            if kind in ("conversation.item.input_audio_transcription.updated", "conversation.item.input_audio_transcription.completed"):
                await self.local.send_json({"type": "source", "text": event.get("transcript") or event.get("text", "")})
                continue
            if not self.responding or not isinstance(kind, str) or not kind.startswith("response."):
                continue
            response = event.get("response") or {}
            if not isinstance(response, dict):
                raise OneYesError("实时语音响应格式无效")
            response_id = event.get("response_id") or response.get("id")
            if response_id:
                if response_id == self.last_id or (self.response_id and response_id != self.response_id):
                    continue
                self.response_id = response_id
            if kind in ("response.output_audio.delta", "response.audio.delta"):
                audio = base64.b64decode(event["delta"], validate=True)
                if not audio or len(audio) % 2:
                    raise OneYesError("实时译音格式无效")
                await self.local.send_bytes(audio)
                self.audio_done = False
            elif kind in ("response.output_audio_transcript.delta", "response.audio_transcript.delta") and event.get("delta"):
                await self.local.send_json({"type": "translation", "delta": event["delta"]})
            elif kind in ("response.output_audio_transcript.done", "response.audio_transcript.done") and event.get("transcript"):
                await self.local.send_json({"type": "translation", "text": event["transcript"]})
            elif kind in ("response.output_audio.done", "response.audio.done") and not self.audio_done:
                self.audio_done = True
                self.progress.set()
                continue
            elif kind == "response.done":
                if response.get("status") in ("failed", "cancelled", "incomplete"):
                    raise OneYesError("实时译音未完成，请重新开始同传")
                self.last_id = self.response_id
                self.empty_turns = 0 if self.has_output else self.empty_turns + 1
                await self.local.send_json({"type": "done"})
                if self.empty_turns >= 2:
                    raise ConnectionError("empty voice responses")
                self.responding = False
                self.progress.set()
                continue
            else:
                continue
            # Some relays drop the final event repeatedly. Only actual translated
            # output proves recovery, never a handshake, heartbeat or empty turn.
            self.has_output = True
            self.recovering = False
            self.progress.set()
        if remote.close_code == aiohttp.WSCloseCode.POLICY_VIOLATION:
            raise OneYesError("实时语音连接被拒绝，请检查音频 Key、余额和并发权限")
        raise ConnectionError("voice stream ended")

    async def exchange(self, remote):
        self.ready = self.responding = self.audio_done = False
        self.last_id = None
        self.progress.clear()
        await remote.send_json(voice_settings(self.language, self.source_language))
        await run_until_first(self.transmit(remote), self.output(remote))

    async def connect(self, origin, model, key):
        if origin not in ORIGINS or model not in VOICE_MODELS:
            raise OneYesError("实时语音线路无效")
        trace = aiohttp.TraceConfig()
        trace.on_request_redirect.append(reject_redirect)
        timeout = aiohttp.ClientTimeout(total=RESPONSE_IDLE)
        async with aiohttp.ClientSession(trust_env=True, trace_configs=[trace], timeout=timeout) as session:
            async with session.ws_connect(origin.replace("https://", "wss://") + "/realtime", params={"model": model},
                                          headers={"Authorization": f"Bearer {key}"}, heartbeat=20) as remote:
                await self.exchange(remote)

    async def interpret(self, origin, model, key):
        while True:
            if self.local.closed:
                return
            self.validate()
            try:
                await self.connect(origin, model, key)
                return
            except (asyncio.TimeoutError, ConnectionError, aiohttp.ClientConnectionError):
                if self.local.closed:
                    return
                if not self.started:
                    raise OneYesError("实时语音连接失败，请检查网络或切换分句翻译") from None
                if self.recovering:
                    raise OneYesError("实时语音未恢复，请重新开始或切换分句翻译") from None
                self.validate()
                self.recovering = True
                self.empty_turns = 0
                await self.local.send_json({"type": "recovering"})

    async def run(self, origin, model, key, replaced):
        await run_until_first(self.capture(), self.interpret(origin, model, key), replaced.wait())
        if replaced.is_set():
            raise OneYesError("同传配置已更改，请重新开始同传")


async def serve_voice(request, begin):
    socket = web.WebSocketResponse(max_msg_size=6400)
    await socket.prepare(request)
    try:
        first = await socket.receive()
        if first.type != aiohttp.WSMsgType.TEXT:
            return socket
        data = json.loads(first.data)
        if not isinstance(data, dict):
            raise OneYesError("实时会话无效")
        await begin(socket, data)
    except OneYesError as error:
        message = str(error)
    except aiohttp.WSServerHandshakeError as error:
        message = safe_error(error.status) if error.status in (401, 402, 403, 429) else "实时语音暂不可用，可切换分句翻译"
    except (aiohttp.ClientError, OSError, TimeoutError, ValueError, TypeError, KeyError, RecursionError):
        message = "实时语音连接异常，请重新开始或切换分句翻译"
    else:
        return socket
    if not socket.closed:
        try:
            await socket.send_json({"type": "error", "message": message})
        except ConnectionError:
            pass
    await socket.close()
    return socket

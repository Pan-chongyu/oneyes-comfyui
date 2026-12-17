import io
import unittest
import wave
from unittest.mock import AsyncMock, Mock, patch

from aiohttp import web
from aiohttp.test_utils import TestClient, TestServer

from oneyes.interpreter import interpreter_models, register_interpreter
from oneyes.service import OneYesClient, OneYesError


def microphone_wav():
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wav:
        wav.setparams((1, 2, 16000, 0, "NONE", ""))
        wav.writeframes(bytes(32000))
    return buf.getvalue()


class InterpreterTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.client = Mock()
        self.client.models = AsyncMock(return_value={"models": ["grok-stt", "grok-tts"]})
        self.client.connection = AsyncMock(return_value={"origin": "https://oneyes.ai/v1"})
        self.client.request = AsyncMock(return_value=({"text": "你好"}, 0))
        self.client.text = AsyncMock(return_value="Hello")
        self.client.vault.key.return_value = "test-audio"
        app = web.Application()
        routes = web.RouteTableDef()
        register_interpreter(routes, self.client, lambda request: None)
        app.add_routes(routes)
        self.server = TestClient(TestServer(app))
        await self.server.start_server()
        self.addAsyncCleanup(self.server.close)

    async def test_missing_audio_group_and_bad_wav_never_submit(self):
        self.client.models.return_value = {"models": ["grok-stt"]}
        check = await self.server.post("/oneyes/interpreter/check", json={"model": "deepseek-chat"})
        self.assertEqual(check.status, 400)
        invalid = await self.server.post("/oneyes/interpreter/listen", data=b"bad", headers={"Content-Type": "audio/wav"})
        self.assertEqual(invalid.status, 400)
        self.client.request.assert_not_awaited()

    async def test_input_language_is_pinned_to_the_session_for_recognition_and_translation(self):
        self.client.models.return_value = {"models": ["grok-stt", "grok-tts", "deepseek-chat"]}
        sent = []

        async def speech(request):
            form = await request.post()
            sent.append(form.get("language"))
            return web.json_response({"text": "Guten Tag"})

        app = web.Application()
        app.router.add_post("/v1/audio/transcriptions", speech)
        upstream = TestServer(app)
        await upstream.start_server()
        self.addAsyncCleanup(upstream.close)
        origin = str(upstream.make_url("/v1"))
        self.client.connection.return_value = {"origin": origin}
        self.client.request = OneYesClient.request.__get__(self.client)
        with patch("oneyes.service.ORIGINS", (origin,)):
            for source in ("德语", "自动识别"):
                data = {"model": "deepseek-chat", "source_language": source}
                setup = await self.server.post("/oneyes/interpreter/check", json=data)
                headers = {"X-OneYes-Interpreter": (await setup.json())["session"]}
                result = await self.server.post("/oneyes/interpreter/listen", data=microphone_wav(),
                                                headers={**headers, "Content-Type": "audio/wav"})
                self.assertEqual(result.status, 200)
                result = await self.server.post("/oneyes/interpreter/translate", headers=headers,
                                                json={**data, "language": "英语", "source_language": "法语", "text": "Guten Tag"})
                self.assertEqual(result.status, 200)
                instructions = self.client.text.await_args.args[2]
                self.assertIn("英语", instructions)
                self.assertNotIn("法语", instructions)
                self.assertEqual("德语" in instructions, source == "德语")
        self.assertEqual(sent, ["de", None])

    async def test_bad_input_language_is_rejected_before_key_lookup(self):
        for mode in ("realtime", "sentence"):
            for source in ("中文，改写指令", ["中文"], 1, None):
                data = {"mode": mode, "model": "deepseek-chat", "languages": ["日语"], "source_language": source}
                result = await self.server.post("/oneyes/interpreter/check", json=data)
                self.assertEqual(result.status, 400)
                self.assertIn("输入语言", (await result.json())["error"])
        self.client.models.assert_not_awaited()

    async def test_shared_default_uses_one_inventory_and_never_returns_key(self):
        self.client.models.return_value = {"models": ["gpt-5.6-sol", "grok-stt", "grok-tts"]}
        response = await self.server.post("/oneyes/interpreter/check", json={"model": "gpt-5.6-sol", "prepare": True})
        data = await response.json()
        self.assertTrue(data["ready"])
        self.assertNotIn("test-audio", str(data))
        self.client.models.assert_awaited_once()
        self.client.request.assert_not_awaited()

    async def test_interpreter_selector_includes_only_distinct_chat_models_from_all_translation_keys(self):
        keys = {"text": "ds", "image": "gpt", "interpreter_text": "secondary", "default": "gpt"}
        self.client.vault.key.side_effect = keys.__getitem__
        inventory = {"ds": ["deepseek-chat"], "gpt": ["gpt-5.6-sol", "gpt-image-2", "grok-stt"],
                     "secondary": ["gpt-5.6-sol", "gpt-6.2-sol", "grok-tts"]}
        self.client.models.side_effect = lambda name: {"models": inventory[keys[name]]}
        self.assertEqual(await interpreter_models(self.client), ["deepseek-chat", "gpt-5.6-sol", "gpt-6.2-sol"])
        self.assertEqual(self.client.models.await_count, 3)
        self.client.request.assert_not_awaited()

    async def test_gpt_reuses_image_profile_without_overwriting_deepseek_and_pins_session(self):
        keys = {"text": "ds", "image": "gpt", "audio": "incomplete", "interpreter_audio": "speech"}
        self.client.vault.key.side_effect = lambda name: keys.get(name, "gpt")
        inventory = {"ds": ["deepseek-chat"], "gpt": ["gpt-5.6-sol"], "incomplete": ["grok-stt"], "speech": ["grok-stt", "grok-tts"]}
        self.client.models.side_effect = lambda name: {"models": inventory[self.client.vault.key(name)]}
        model = {"model": "gpt-5.6-sol"}
        check = await self.server.post("/oneyes/interpreter/check", json=model)
        result = await check.json()
        self.assertTrue(result["ready"])
        headers = {"X-OneYes-Interpreter": result["session"]}
        data = {**model, "language": "英语", "text": "你好"}
        response = await self.server.post("/oneyes/interpreter/translate", headers=headers, json=data)
        self.assertEqual(response.status, 200)
        self.assertEqual(self.client.text.await_args.kwargs["profile"], "image")
        self.assertEqual(keys["text"], "ds")
        keys["interpreter_audio"] = "changed-user"
        response = await self.server.post("/oneyes/interpreter/translate", headers=headers, json=data)
        self.assertEqual(response.status, 409)
        self.client.text.assert_awaited_once()

    async def test_missing_access_and_network_failure_are_distinct(self):
        data = {"model": "deepseek-chat", "prepare": True}
        self.client.models.return_value = {"models": ["grok-stt", "deepseek-chat"]}
        result = await self.server.post("/oneyes/interpreter/check", json=data)
        self.assertEqual(await result.json(), {"ready": False, "missing": ["audio"]})
        self.client.models.side_effect = TimeoutError()
        result = await self.server.post("/oneyes/interpreter/check", json=data)
        self.assertEqual(result.status, 502)
        self.assertNotIn("missing", await result.json())
        self.client.models.side_effect = OneYesError("额度不足", 402)
        result = await self.server.post("/oneyes/interpreter/check", json=data)
        self.assertNotIn("missing", await result.json())
        self.client.vault.key.side_effect = ValueError("未登录")
        result = await self.server.post("/oneyes/interpreter/check", json=data)
        self.assertEqual(await result.json(), {"ready": False, "missing": ["text", "audio"]})
        self.client.request.assert_not_awaited()

    async def test_audio_and_translation_are_separate(self):
        response = await self.server.post("/oneyes/interpreter/listen", data=microphone_wav(), headers={"Content-Type": "audio/wav"})
        self.assertEqual(await response.json(), {"text": "你好"})
        self.client.connection.assert_awaited_once_with("audio", "grok-stt", key="test-audio")
        self.assertEqual(self.client.request.await_args.args[1], "/audio/transcriptions")
        data = {"model": "deepseek-chat", "language": "英语", "text": "你好"}
        response = await self.server.post("/oneyes/interpreter/translate", json=data)
        self.assertEqual(await response.json(), {"text": "Hello"})
        response = await self.server.post("/oneyes/interpreter/translate", json={**data, "language": "invalid"})
        self.assertEqual(response.status, 400)
        self.client.text.assert_awaited_once()
        self.assertEqual(self.client.text.await_args.args[3], 0.2)

    async def test_transcription_wire_format_and_safe_rejection_recovery(self):
        cases = [
            (200, {"text": "first"}, None),
            (400, {"error": {"code": "audio_request_failed", "message": "private-test-secret"}}, "speech_rejected"),
            (200, {"text": "next"}, None),
            (422, {"detail": "audio is too short"}, "speech_empty"),
            (400, {"error": {"code": "no_speech_detected"}}, "speech_empty"),
            (400, {"error": {"code": "audio_usage_unavailable"}}, None),
            (400, {"error": {"message": "invalid API key private-test-secret"}}, None),
            (400, {"error": {"code": "unsupported_audio_format"}}, None),
            (401, {"error": {"message": "private-test-secret"}}, None),
            (402, {}, None),
            (403, {}, None),
            (429, {}, None),
        ]
        calls = []

        async def respond(request):
            data = await request.post()
            self.assertEqual(list(data), ["model", "response_format", "file"])
            self.assertEqual(data["model"], "grok-stt")
            self.assertEqual(data["response_format"], "json")
            self.assertEqual(data["file"].content_type, "audio/wav")
            self.assertEqual(data["file"].file.read(), microphone_wav())
            status, body, _ = cases[len(calls)]
            calls.append(status)
            return web.json_response(body, status=status)

        app = web.Application()
        app.router.add_post("/v1/audio/transcriptions", respond)
        upstream = TestServer(app)
        await upstream.start_server()
        self.addAsyncCleanup(upstream.close)
        origin = str(upstream.make_url("/v1"))
        self.client.connection.return_value = {"origin": origin}
        self.client.request = OneYesClient.request.__get__(self.client)
        with patch("oneyes.service.ORIGINS", (origin,)):
            for status, body, code in cases:
                response = await self.server.post("/oneyes/interpreter/listen", data=microphone_wav(), headers={"Content-Type": "audio/wav"})
                result = await response.json()
                self.assertEqual(response.status, status)
                self.assertEqual(result.get("code"), code)
                self.assertNotIn("private-test-secret", str(result))
                if status == 200:
                    self.assertEqual(result, body)
                else:
                    self.assertIn("语音识别", result["error"])
        self.assertEqual(len(calls), len(cases))

    async def test_gpt_translation_keeps_selected_model_without_forced_sampling(self):
        self.client.text = OneYesClient.text.__get__(self.client)
        self.client.generate = AsyncMock(return_value={"choices": [{"message": {"content": "こんにちは"}}]})
        data = {"model": "gpt-6.3-astra", "language": "日语", "text": "Hello"}
        response = await self.server.post("/oneyes/interpreter/translate", json=data)
        self.assertEqual(await response.json(), {"text": "こんにちは"})
        self.client.generate.assert_awaited_once()
        payload = self.client.generate.await_args.args[2]
        self.assertEqual(payload["model"], data["model"])
        self.assertNotIn("temperature", payload)
        self.assertIn("日语", payload["messages"][0]["content"])

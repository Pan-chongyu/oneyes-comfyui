import io
import unittest
import wave
from unittest.mock import AsyncMock, Mock

from aiohttp import web
from aiohttp.test_utils import TestClient, TestServer

from oneyes.interpreter import register_interpreter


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

    async def test_audio_and_translation_are_separate(self):
        buf = io.BytesIO()
        with wave.open(buf, "wb") as wav:
            wav.setparams((1, 2, 16000, 0, "NONE", ""))
            wav.writeframes(bytes(32000))
        response = await self.server.post("/oneyes/interpreter/listen", data=buf.getvalue(), headers={"Content-Type": "audio/wav"})
        self.assertEqual(await response.json(), {"text": "你好"})
        self.client.connection.assert_awaited_once_with("audio", "grok-stt", key="test-audio")
        self.assertEqual(self.client.request.await_args.args[1], "/stt")
        data = {"model": "deepseek-chat", "language": "英语", "text": "你好"}
        response = await self.server.post("/oneyes/interpreter/translate", json=data)
        self.assertEqual(await response.json(), {"text": "Hello"})
        response = await self.server.post("/oneyes/interpreter/translate", json={**data, "language": "invalid"})
        self.assertEqual(response.status, 400)
        self.client.text.assert_awaited_once()

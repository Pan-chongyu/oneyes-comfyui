import asyncio
import base64
import unittest
from unittest.mock import AsyncMock, Mock, patch

from aiohttp import WSServerHandshakeError, web
from aiohttp.test_utils import TestClient, TestServer

from oneyes.interpreter import register_interpreter
from oneyes.service import OneYesError


class RealtimeTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.events = asyncio.Queue()
        self.remotes = asyncio.Queue()
        self.disconnected = asyncio.Event()
        self.key = "private-test-audio"
        self.auth = {"X-OneYes-Session": "test-app"}

        async def upstream(request):
            self.assertEqual(request.headers["Authorization"], "Bearer private-test-audio")
            self.assertEqual(request.query, {"model": "grok-voice-3.0"})
            remote = web.WebSocketResponse()
            await remote.prepare(request)
            await self.remotes.put(remote)
            try:
                async for msg in remote:
                    data = msg.json()
                    await self.events.put(data)
                    if data["type"] == "session.update":
                        await remote.send_json({"type": "session.updated"})
            finally:
                self.disconnected.set()
            return remote

        app = web.Application()
        app.router.add_get("/v1/realtime", upstream)
        self.upstream = TestServer(app)
        await self.upstream.start_server()
        self.addAsyncCleanup(self.upstream.close)
        self.origin = str(self.upstream.make_url("/v1"))
        self.enterContext(patch("oneyes.realtime.ORIGINS", (self.origin,)))
        self.client = Mock()
        self.client.vault.key.side_effect = lambda _: self.key
        self.client.models = AsyncMock(return_value={"models": ["grok-voice-3.0"], "origin": self.origin})

        def authorize(request):
            if request.headers.get("X-OneYes-Session") != "test-app":
                raise web.HTTPForbidden()

        local = web.Application()
        routes = web.RouteTableDef()
        register_interpreter(routes, self.client, authorize)
        local.add_routes(routes)
        self.server = TestClient(TestServer(local), headers=self.auth)
        await self.server.start_server()
        self.addAsyncCleanup(self.server.close)
        self.params = {"mode": "realtime", "languages": ["日语", "英语"], "prepare": True}

    async def check(self):
        result = await self.server.post("/oneyes/interpreter/check", json=self.params)
        data = await result.json()
        self.assertNotIn(self.key, str(data))
        return data

    async def connect(self, session, language="日语"):
        ws = await self.server.ws_connect("/oneyes/interpreter/realtime")
        await ws.send_json({"session": session, "language": language})
        return ws

    async def start(self):
        session = (await self.check())["session"]
        ws = await self.connect(session)
        self.assertEqual(await ws.receive_json(timeout=3), {"type": "ready"})
        remote = await asyncio.wait_for(self.remotes.get(), 3)
        event = await self.event("session.update")
        self.assertIn("日语", event["session"]["instructions"])
        self.assertIsNone(event["session"]["turn_detection"])
        return ws, remote, session

    async def event(self, kind):
        data = await asyncio.wait_for(self.events.get(), 3)
        self.assertEqual(data["type"], kind)
        return data

    async def test_overlap_resumes_pending_audio_without_resending_and_stops_on_close(self):
        ws, remote, _ = await self.start()
        first, second = b"ab" * 1600, b"cd" * 1600
        await ws.send_bytes(first)
        await ws.send_str("commit")
        self.assertEqual(base64.b64decode((await self.event("input_audio_buffer.append"))["audio"]), first)
        await self.event("input_audio_buffer.commit")
        await self.event("response.create")
        await remote.send_json({"type": "conversation.item.input_audio_transcription.updated", "transcript": "Hello"})
        await remote.send_json({"type": "response.output_audio_transcript.delta", "delta": "こんにちは"})
        await remote.send_json({"type": "response.output_audio.delta", "delta": "AQACAA=="})
        self.assertEqual((await ws.receive_json(timeout=3))["text"], "Hello")
        self.assertEqual((await ws.receive_json(timeout=3))["delta"], "こんにちは")
        self.assertEqual(await ws.receive_bytes(timeout=3), bytes([1, 0, 2, 0]))
        await ws.send_bytes(second)
        await ws.send_str("commit")
        self.assertEqual(base64.b64decode((await self.event("input_audio_buffer.append"))["audio"]), second)
        await remote.send_json({"type": "response.done", "response": {"status": "completed"}})
        self.assertEqual(await ws.receive_json(timeout=3), {"type": "done"})
        await self.event("input_audio_buffer.commit")
        await self.event("response.create")
        await ws.close()
        await asyncio.wait_for(self.disconnected.wait(), 3)
        self.assertTrue(self.events.empty())

    async def test_only_one_connection_per_selected_language_and_current_local_session(self):
        with self.assertRaises(WSServerHandshakeError) as error:
            await self.server.ws_connect("/oneyes/interpreter/realtime", headers={"X-OneYes-Session": "wrong"})
        self.assertEqual(error.exception.status, 403)
        ws, _, session = await self.start()
        for identifier, lang in [("bad", "日语"), (session, "中文"), (session, "日语")]:
            duplicate = await self.connect(identifier, lang)
            self.assertEqual((await duplicate.receive_json(timeout=3))["type"], "error")
            await duplicate.close()
        self.assertTrue(self.remotes.empty())
        second = await self.connect(session, "英语")
        self.assertEqual(await second.receive_json(timeout=3), {"type": "ready"})
        self.assertNotEqual((await self.check())["session"], session)
        for socket in (ws, second):
            self.assertEqual((await socket.receive_json(timeout=3))["type"], "error")
            await socket.close()

    async def test_late_check_cannot_replace_a_restarted_session(self):
        started, resume = asyncio.Event(), asyncio.Event()

        async def lookup(profile):
            if not started.is_set():
                started.set()
                await resume.wait()
            return {"models": ["grok-voice-3.0", "grok-stt", "grok-tts", "deepseek-chat"], "origin": self.origin}

        self.client.models.side_effect = lookup
        for earlier in (self.params, {"mode": "sentence", "model": "deepseek-chat"}):
            started.clear()
            resume.clear()
            old = asyncio.create_task(self.server.post("/oneyes/interpreter/check", json=earlier))
            try:
                await asyncio.wait_for(started.wait(), 3)
                session = (await self.check())["session"]
            finally:
                resume.set()
            self.assertEqual((await old).status, 409)
            ws = await self.connect(session)
            self.assertEqual(await ws.receive_json(timeout=3), {"type": "ready"})
            await ws.close()

    async def test_one_source_for_two_outputs_and_switch_back_to_automatic(self):
        for source in ("中文", "自动识别"):
            self.params["source_language"] = source
            session = (await self.check())["session"]
            for target in ("日语", "英语"):
                ws = await self.connect(session, target)
                self.assertEqual(await ws.receive_json(timeout=3), {"type": "ready"})
                settings = (await self.event("session.update"))["session"]
                recognizer = settings["audio"]["input"]["transcription"]
                self.assertIn(target, settings["instructions"])
                if source == "中文":
                    self.assertEqual(recognizer["language"], "zh")
                    self.assertIn("中文", settings["instructions"])
                else:
                    self.assertNotIn("language", recognizer)
                    self.assertNotIn("中文", settings["instructions"])
                await ws.close()

    async def test_key_change_and_upstream_errors_never_leak_or_resubmit(self):
        ws, _, _ = await self.start()
        self.key = "different"
        await ws.send_bytes(bytes(3200))
        error = await ws.receive_json(timeout=3)
        self.assertIn("已更改", error["message"])
        self.assertNotIn("different", str(error))
        await ws.close()
        self.assertTrue(self.events.empty())
        self.key = "private-test-audio"
        ws, remote, _ = await self.start()
        await remote.send_json({"type": "error", "error": {"message": self.key}})
        error = await ws.receive_json(timeout=3)
        self.assertEqual(error["type"], "error")
        self.assertNotIn(self.key, str(error))
        await ws.close()
        self.assertTrue(self.events.empty())

    async def test_missing_voice_only_requests_audio_and_temporary_errors_never_create_keys(self):
        self.client.models.return_value["models"] = ["grok-stt", "grok-tts"]
        self.assertEqual(await self.check(), {"ready": False, "missing": ["audio"]})
        self.client.models.side_effect = OneYesError("连接失败", 502)
        self.assertEqual(await self.check(), {"error": "连接失败"})
        self.params["languages"] = ["日语", "日语"]
        self.assertIn("不同", (await self.check())["error"])

import asyncio
import base64
import unittest
from unittest.mock import AsyncMock, Mock, patch

from aiohttp import WSMsgType, WSServerHandshakeError, web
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
        ws = await self.server.ws_connect("/oneyes/interpreter/realtime", autoping=False)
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

    async def speak(self, ws, number):
        await ws.send_bytes(bytes([number, 0]) * 1600)
        await ws.send_str("commit")

    async def sent(self, number):
        packet = await self.event("input_audio_buffer.append")
        self.assertEqual(base64.b64decode(packet["audio"]), bytes([number, 0]) * 1600)
        await self.event("input_audio_buffer.commit")
        await self.event("response.create")

    async def reply(self, remote, ws, number):
        response_id = f"answer-{number}"
        await remote.send_json({"type": "response.created", "response": {"id": response_id}})
        await remote.send_json({"type": "response.output_audio_transcript.delta", "response_id": response_id, "delta": str(number)})
        await remote.send_json({"type": "response.output_audio.delta", "response_id": response_id, "delta": "AQACAA=="})
        await remote.send_json({"type": "response.output_audio.done", "response_id": response_id})
        await remote.send_json({"type": "response.done", "response": {"id": response_id, "status": "completed"}})
        self.assertEqual(await ws.receive_json(timeout=3), {"type": "translation", "delta": str(number)})
        self.assertEqual(await ws.receive_bytes(timeout=3), bytes([1, 0, 2, 0]))
        self.assertEqual(await ws.receive_json(timeout=3), {"type": "done"})

    async def resumed(self, ws):
        self.assertEqual((await ws.receive_json(timeout=3))["type"], "recovering")
        remote = await asyncio.wait_for(self.remotes.get(), 3)
        settings = (await self.event("session.update"))["session"]
        self.assertIn("日语", settings["instructions"])
        self.assertEqual(await ws.receive_json(timeout=3), {"type": "resumed"})
        return remote

    async def test_missing_final_event_keeps_each_of_the_next_eight_turns_exactly_once(self):
        self.enterContext(patch("oneyes.realtime.AUDIO_END_GRACE", 0.15))
        self.params["source_language"] = "中文"
        ws, remote, _ = await self.start()
        for n in (1, 2):
            await self.speak(ws, n)
            await self.sent(n)
            await self.reply(remote, ws, n)
        await self.speak(ws, 3)
        await self.sent(3)
        await remote.send_json({"type": "response.output_audio.delta", "delta": "AQACAA=="})
        await remote.send_json({"type": "response.output_audio.done"})
        self.assertEqual(await ws.receive_bytes(timeout=3), bytes([1, 0, 2, 0]))
        for n in range(4, 12):
            await self.speak(ws, n)
        remote = await self.resumed(ws)
        for n in range(4, 12):
            await self.sent(n)
            await self.reply(remote, ws, n)
        await ws.close()
        self.assertTrue(self.events.empty())
        self.assertTrue(self.remotes.empty())

    async def test_slow_voice_catches_up_on_full_continuous_slices_without_losing_pcm(self):
        ws, remote, _ = await self.start()
        await self.speak(ws, 1)
        await self.sent(1)
        for n in (2, 3, 4):
            for _ in range(20):
                await ws.send_bytes(bytes([n, 0]) * 1280)
            await ws.send_str("commit")
        # Pong confirms capture has read all three boundaries before the reply.
        await ws.ping()
        self.assertEqual((await ws.receive(timeout=3)).type, WSMsgType.PONG)
        await self.reply(remote, ws, 1)
        for group in ((2, 3), (4,)):
            for n in group:
                for _ in range(20):
                    packet = await self.event("input_audio_buffer.append")
                    self.assertEqual(base64.b64decode(packet["audio"]), bytes([n, 0]) * 1280)
            await self.event("input_audio_buffer.commit")
            await self.event("response.create")
            await self.reply(remote, ws, group[-1])
        await ws.close()
        self.assertTrue(self.events.empty())

    async def test_overloaded_language_fails_explicitly_without_sending_queued_audio(self):
        self.enterContext(patch("oneyes.realtime.MAX_PENDING_PACKETS", 4))
        ws, _, _ = await self.start()
        await self.speak(ws, 1)
        await self.sent(1)
        await self.speak(ws, 2)
        await self.speak(ws, 3)
        await ws.send_bytes(bytes(3200))
        self.assertIn("积压", (await ws.receive_json(timeout=3))["message"])
        await ws.close()
        self.assertTrue(self.remotes.empty())
        self.assertTrue(self.events.empty())

    async def test_stalled_channel_recovers_independently_and_does_not_replay_a_paid_turn(self):
        self.enterContext(patch("oneyes.realtime.RESPONSE_IDLE", 0.6))
        ws, remote, session = await self.start()
        second = await self.connect(session, "英语")
        self.assertEqual(await second.receive_json(timeout=3), {"type": "ready"})
        english = await asyncio.wait_for(self.remotes.get(), 3)
        await self.event("session.update")
        await self.speak(ws, 1)
        await self.sent(1)
        await self.speak(ws, 2)
        for n in (1, 2):
            await remote.send_json({"type": "rate_limits.updated"})
            await self.speak(second, n)
            await self.sent(n)
            await self.reply(english, second, n)
        replacement = await self.resumed(ws)
        await self.sent(2)
        await self.reply(replacement, ws, 2)
        await self.speak(second, 3)
        await self.sent(3)
        await self.reply(english, second, 3)
        await second.close()
        await ws.close()
        self.assertTrue(self.events.empty())

    async def test_repeated_missing_final_is_recoverable_after_useful_audio(self):
        self.enterContext(patch("oneyes.realtime.AUDIO_END_GRACE", 0.12))
        ws, remote, _ = await self.start()
        for n in range(1, 4):
            await self.speak(ws, n)
            await self.sent(n)
            await remote.send_json({"type": "response.audio.delta", "delta": "AQACAA=="})
            await remote.send_json({"type": "response.audio.done"})
            self.assertEqual(await ws.receive_bytes(timeout=3), bytes([1, 0, 2, 0]))
            remote = await self.resumed(ws)
        await self.speak(ws, 4)
        await self.sent(4)
        await self.reply(remote, ws, 4)
        await ws.close()
        self.assertTrue(self.events.empty())

    async def test_disconnect_recovers_once_but_policy_rejection_stops_the_channel(self):
        ws, remote, _ = await self.start()
        await self.speak(ws, 1)
        await self.sent(1)
        await self.speak(ws, 2)
        await remote.close()
        replacement = await self.resumed(ws)
        await self.sent(2)
        await self.reply(replacement, ws, 2)
        await replacement.close(code=1008, message=b"private policy reason")
        error = await ws.receive_json(timeout=3)
        self.assertEqual(error["type"], "error")
        self.assertIn("拒绝", error["message"])
        self.assertNotIn("private", error["message"])
        await ws.close()
        self.assertTrue(self.remotes.empty())
        self.assertTrue(self.events.empty())

    async def test_check_key_again_before_forwarding_a_queued_turn(self):
        ws, remote, _ = await self.start()
        await self.speak(ws, 1)
        await self.sent(1)
        await self.speak(ws, 2)
        self.key = "different"
        await self.reply(remote, ws, 1)
        self.assertIn("已更改", (await ws.receive_json(timeout=3))["message"])
        await ws.close()
        self.assertTrue(self.events.empty())
        self.assertTrue(self.remotes.empty())

    async def test_idle_listener_never_restarts_and_repeated_empty_responses_are_bounded(self):
        self.enterContext(patch("oneyes.realtime.RESPONSE_IDLE", 0.3))
        ws, remote, _ = await self.start()
        await asyncio.sleep(0.4)
        self.assertTrue(self.remotes.empty())
        for n in range(1, 5):
            await self.speak(ws, n)
            await self.sent(n)
            await remote.send_json({"type": "response.done", "response": {"status": "completed"}})
            self.assertEqual((await ws.receive_json(timeout=3))["type"], "done")
            if n == 2:
                remote = await self.resumed(ws)
        self.assertEqual((await ws.receive_json(timeout=3))["type"], "error")
        await ws.close()
        self.assertTrue(self.remotes.empty())

    async def test_late_duplicate_completion_does_not_advance_another_turn(self):
        ws, remote, _ = await self.start()
        for n in (1, 2, 3):
            await self.speak(ws, n)
        await self.sent(1)
        await self.reply(remote, ws, 1)
        await self.sent(2)
        await remote.send_json({"type": "response.done", "response": {"id": "answer-1", "status": "completed"}})
        await self.reply(remote, ws, 2)
        await self.sent(3)
        await self.reply(remote, ws, 3)
        await ws.close()
        self.assertTrue(self.events.empty())

    async def test_closing_or_switching_credentials_drops_local_backlog(self):
        ws, remote, _ = await self.start()
        await self.speak(ws, 1)
        await self.sent(1)
        await self.speak(ws, 2)
        await ws.close()
        await asyncio.wait_for(self.disconnected.wait(), 3)
        self.assertTrue(self.events.empty())
        ws, remote, _ = await self.start()
        await self.speak(ws, 3)
        await self.sent(3)
        await self.speak(ws, 4)
        self.key = "different"
        await remote.close()
        self.assertEqual((await ws.receive_json(timeout=3))["type"], "error")
        await ws.close()
        self.assertTrue(self.events.empty())
        self.assertTrue(self.remotes.empty())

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
        await remote.send_json({"type": "response.done", "response": {"status": "completed"}})
        self.assertEqual(await ws.receive_json(timeout=3), {"type": "done"})
        self.assertEqual(base64.b64decode((await self.event("input_audio_buffer.append"))["audio"]), second)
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

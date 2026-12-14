import asyncio
import base64
from io import BytesIO
import json
from pathlib import Path
import socket
import tempfile
import unittest
from unittest.mock import patch

import aiohttp
from PIL import Image

from oneyes.service import OneYesClient, OneYesError, ORIGINS, PublicResolver, public_url
from oneyes.storage import Vault, write_json


class ServiceTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.client = OneYesClient(self.temp.name)
        self.client.vault.save({"default": "test-private-key"})
        buffer = BytesIO(); Image.new("RGB", (17, 23), "blue").save(buffer, "PNG")
        self.png = buffer.getvalue()
        self.calls = []

    async def reply(self, origin, path, key, payload=None, multipart=None):
        self.calls.append((origin, path, key, payload, multipart))
        if path == "/models":
            return {"data": [{"id": "example-image"}]}, 1
        if path.endswith("/async"):
            return {"task_id": "remote-original", "status": "processing"}, 1
        return {"id": "remote-original", "status": "completed", "result": {"data": [{"b64_json": base64.b64encode(self.png).decode()}]}}, 1

    async def test_manual_model_ids_reject_wrong_modality_without_requests(self):
        self.client.request = self.reply
        for model in ["jev-latest", "grok-tts", "doubao-seedance-2.0 [480p-4k]", "gpt-image-2.6-flare", "gemini-nano-banana-2.1", "qwen-image", "grok-voice-3.0"]:
            with self.assertRaisesRegex(OneYesError, "不适用于文字"):
                await self.client.text(model, "test", "", 0.5)
        for model in ["jev-latest", "gpt-6.3-astra", "wan3.0-video", "grok-stt"]:
            with self.assertRaisesRegex(OneYesError, "不适用于图片"):
                await self.client.image(model, "test", "auto", "auto", 5)
        self.assertEqual(self.calls, [])
        self.assertEqual(self.client.records(), [])

    async def test_reopened_model_cache_populates_inputs_but_never_grants_permission(self):
        self.client.request = self.reply
        await self.client.models("image")
        reopened = OneYesClient(self.temp.name)
        self.assertEqual(reopened.cached_models("image"), ["example-image"])
        reopened.vault.save({"text": "other-group"})
        self.assertEqual(reopened.cached_models("text"), [])
        async def revoked(origin, path, key, payload=None, multipart=None):
            self.assertEqual(path, "/models")
            return {"data": []}, 1
        reopened.request = revoked
        with self.assertRaisesRegex(OneYesError, "未提交"):
            await reopened.image("example-image", "prompt", "auto", "auto", 42)
        self.assertEqual(reopened.records(), [])
        self.assertEqual(reopened.cached_models("image"), [])

    async def test_catalog_miss_refreshes_once_preserving_full_id_and_profile(self):
        self.client.vault.save({"jev": "decision-only"})
        model = "jev-latest"
        async def reply(origin, path, key, payload=None, multipart=None):
            self.assertEqual(key, "decision-only")
            self.calls.append(path)
            if path == "/models":
                return {"data": [] if len(self.calls) == 1 else [{"id": model}, {"id": model}, {"id": None}]}, 1
            self.assertEqual(payload["model"], model)
            return {"ok": True}, 1
        self.client.request = reply
        await self.client.models("jev")
        await self.client.generate("jev", "/systemone", {"model": model})
        self.assertEqual(self.calls, ["/models", "/models", "/systemone"])
        self.assertEqual(self.client.cached_models("jev"), [model])

    async def test_changed_key_during_lookup_stops_before_submission(self):
        async def changed(origin, path, key, payload=None, multipart=None):
            self.assertEqual(path, "/models")
            self.client.vault.save({"text": "another-group"})
            return {"data": [{"id": "deepseek-chat"}]}, 1
        self.client.request = changed
        with self.assertRaisesRegex(OneYesError, "Key 已变更"):
            await self.client.text("deepseek-chat", "test", "", 0.7)
        self.assertFalse(self.client.catalog)

    async def test_invalid_catalog_and_unauthorized_workflows_never_submit(self):
        for response in [None, {}, {"data": [None, {"id": "  "}]}, {"data": []}]:
            async def denied(origin, path, key, payload=None, multipart=None):
                self.assertEqual(path, "/models")
                return response, 1
            self.client.request = denied
            with self.assertRaises(OneYesError):
                await self.client.video({"model": "grok-imagine-video"})
            with self.assertRaises(OneYesError):
                await self.client.text("deepseek-chat", "test", "", 0.7)
        self.assertEqual(self.client.records(), [])

    async def test_reopen_resumes_original_receipt_and_preserves_image_size(self):
        self.client.request = self.reply
        images, job = await self.client.image("example-image", "prompt", "auto", "auto", 8)
        self.assertEqual(images[0].size, (17, 23))
        self.assertEqual(sum(path.endswith("/async") for _, path, *_ in self.calls), 1)
        reopened = OneYesClient(self.temp.name); reopened.request = self.reply
        self.calls.clear()
        images, restored = await reopened.image("example-image", "prompt", "auto", "auto", 8)
        self.assertEqual(restored, job)
        self.assertEqual(images[0].size, (17, 23))
        self.assertEqual(self.calls, [])
        self.assertNotIn("test-private-key", json.dumps(reopened.records()))

    async def test_recover_pending_uses_get_after_restart(self):
        self.client.request = self.reply
        await self.client.image("example-image", "prompt", "auto", "auto", 7)
        record = self.client.records()[0]; path = self.client.record_path(record["id"])
        stored = json.loads(path.read_text()); stored.pop("sources"); stored["status"] = "processing"; write_json(path, stored)
        self.calls.clear()
        reopened = OneYesClient(self.temp.name); reopened.request = self.reply
        images, _ = await reopened.recover(record["id"])
        self.assertEqual(len(images), 1)
        self.assertEqual([item[1] for item in self.calls], ["/images/tasks/remote-original"])

    async def test_fake_ip_dns_keeps_hostname_for_https_and_blocks_internal_addresses(self):
        resolver = PublicResolver()
        for address in ["198.18.0.1", "198.19.255.254", "93.184.215.14"]:
            with patch.object(asyncio.get_running_loop(), "getaddrinfo", return_value=[(socket.AF_INET, socket.SOCK_STREAM, socket.IPPROTO_TCP, "", (address, 443))]):
                result = await resolver.resolve("images.example.com", 443)
            self.assertEqual(result[0]["hostname"], "images.example.com")
            self.assertEqual(result[0]["host"], address)
        for address in ["127.0.0.1", "192.168.1.3", "10.0.0.2", "169.254.169.254", "::1", "fe80::1"]:
            with patch.object(asyncio.get_running_loop(), "getaddrinfo", return_value=[(socket.AF_INET, socket.SOCK_STREAM, socket.IPPROTO_TCP, "", (address, 443))]):
                with self.assertRaisesRegex(OneYesError, "内网地址"):
                    await resolver.resolve("images.example.com", 443)
        for url in ["https://198.18.0.1/x", "https://198.19.255.254/x"]:
            with self.assertRaises(OneYesError):
                public_url(url)

    async def test_completed_url_result_can_be_retrieved_after_download_failure_without_resubmission(self):
        async def reply(origin, path, key, payload=None, multipart=None):
            if path.startswith("/images/tasks/"):
                self.calls.append((origin, path, key, payload, multipart))
                return {"id": "remote-original", "status": "completed", "result": {"data": [{"url": "https://images.example.com/original.png"}]}}, 1
            return await self.reply(origin, path, key, payload, multipart)
        async def failed_download(url):
            raise OneYesError("素材下载地址无效")
        self.client.request = reply
        self.client.download = failed_download
        with self.assertRaisesRegex(OneYesError, "素材下载地址无效"):
            await self.client.image("example-image", "prompt", "auto", "auto", 14)
        record = self.client.records()[0]
        self.assertEqual(record["status"], "completed")
        self.calls.clear()
        reopened = OneYesClient(self.temp.name)
        reopened.request = reply
        async def download(url):
            self.assertEqual(url, "https://images.example.com/original.png")
            return self.png
        reopened.download = download
        images, job = await reopened.recover(record["id"])
        self.assertEqual(images[0].size, (17, 23))
        self.assertEqual(job, record["id"])
        self.assertEqual(self.calls, [], "Completed results must not make another paid request or poll")

    async def test_lost_submission_does_not_repeat_paid_request(self):
        async def disconnected(origin, path, key, payload=None, multipart=None):
            if path == "/models": return await self.reply(origin, path, key)
            self.calls.append((origin, path, key, payload, multipart))
            raise aiohttp.ClientConnectionError("lost reply")
        self.client.request = disconnected
        with self.assertRaisesRegex(OneYesError, "不会自动重复"):
            await self.client.image("example-image", "prompt", "auto", "auto", 1)
        with self.assertRaisesRegex(OneYesError, "不会重复"):
            await self.client.image("example-image", "prompt", "auto", "auto", 1)
        self.assertEqual(sum(path.endswith("/async") for _, path, *_ in self.calls), 1)

    async def test_all_reference_images_are_binary_multipart(self):
        self.client.request = self.reply
        await self.client.image("example-image", "prompt", "1024x1536", "high", 2, [self.png] * 3)
        _, path, _, payload, form = next(item for item in self.calls if item[1].endswith("/async"))
        self.assertEqual(path, "/images/edits/async"); self.assertIsNone(payload)
        images = [value for details, headers, value in form._fields if details["name"] == "image[]"]
        self.assertEqual(images, [self.png] * 3)

    async def test_native_image_options_mask_and_alpha_survive_reopen(self):
        stream = BytesIO(); Image.new("RGBA", (31, 19), (30, 50, 80, 27)).save(stream, "PNG")
        self.png = stream.getvalue()
        self.client.request = self.reply
        options = {"n": 3, "background": "transparent", "complexity": "high"}
        result, job = await self.client.image("example-image", "prompt", "4096x3072", "high", 11, [self.png], options=options, mask=self.png)
        form = next(item[4] for item in self.calls if item[1].endswith("/async"))
        fields = {details["name"]: value for details, headers, value in form._fields}
        self.assertEqual(fields["n"], "3"); self.assertEqual(fields["background"], "transparent")
        self.assertEqual(fields["complexity"], "high"); self.assertEqual(fields["size"], "4096x3072")
        self.assertEqual(fields["mask"], self.png)
        self.assertEqual(result[0].mode, "RGBA"); self.assertEqual(result[0].getpixel((0, 0))[3], 27)
        reopened = OneYesClient(self.temp.name)
        restored, _ = await reopened.recover(job)
        self.assertEqual(restored[0].getpixel((0, 0))[3], 27)
        _, different = await self.client.image("example-image", "prompt", "4096x3072", "high", 11, [self.png], options={**options, "n": 4}, mask=self.png)
        self.assertNotEqual(different, job)

    async def test_native_protocols_use_separate_keys_and_fixed_origins(self):
        self.client.vault.save({"image": "openai-key", "claude": "claude-key", "gemini": "gemini-key"})
        async def reply(origin, path, key, payload=None, multipart=None):
            self.calls.append((origin, path, key, payload))
            if path == "/models": return {"data": [{"id": "model"}]}, 1
            return {"ok": True}, 1
        self.client.request = reply
        await self.client.generate("image", "/responses", {"model": "model", "input": "test"})
        await self.client.generate("claude", "/messages", {"model": "model", "messages": []})
        await self.client.generate("gemini", "/models/model:generateContent", {"contents": []}, gemini=True, model="model")
        self.assertEqual([(origin, path, key) for origin, path, key, payload in self.calls if payload is not None], [(ORIGINS[0], "/responses", "openai-key"), (ORIGINS[0], "/messages", "claude-key"), ("https://oneyes.ai/v1beta", "/models/model:generateContent", "gemini-key")])
        with self.assertRaisesRegex(OneYesError, "无此模型"):
            await self.client.generate("image", "/responses", {"model": "not-in-this-group"})

    async def test_video_receipt_and_local_result_survive_restart_without_reposting(self):
        self.client.vault.save({"video": "video-key", "grok": "image-only-key"})
        async def reply(origin, path, key, payload=None, multipart=None):
            self.assertEqual(key, "video-key")
            self.calls.append(path)
            if path == "/models": return {"data": [{"id": "grok-imagine-video"}]}, 1
            if payload: return {"request_id": "original-video"}, 1
            return {"status": "done", "video": {"url": "https://example.com/video.mp4"}}, 1
        async def download(url, target):
            target.write_bytes(b"isolated-video-test")
        self.client.request = reply; self.client.download = download
        payload = {"model": "grok-imagine-video", "prompt": "test", "duration": 5, "seed": 1}
        result = await self.client.video(payload)
        self.assertEqual(result.read_bytes(), b"isolated-video-test")
        self.assertEqual(self.calls, ["/models", "/videos/generations", "/videos/original-video"])
        self.calls.clear()
        reopened = OneYesClient(self.temp.name); reopened.request = reply
        self.assertEqual(await reopened.video(payload), result)
        self.assertEqual(self.calls, [])
        job = reopened.records()[0]
        with self.assertRaisesRegex(OneYesError, "这是视频任务"):
            await reopened.recover(job["id"])
        record = reopened.read_record(job["id"]); record.pop("url"); record["status"] = "processing"; write_json(reopened.record_path(job["id"]), record)
        self.assertEqual(await reopened.video(payload), result)
        self.assertEqual(self.calls, ["/videos/original-video"])

    async def test_uncertain_video_submission_is_not_replayed(self):
        async def reply(origin, path, key, payload=None, multipart=None):
            self.calls.append(path)
            if path == "/models": return {"data": [{"id": "grok-imagine-video"}]}, 1
            raise aiohttp.ClientConnectionError("lost response")
        self.client.request = reply
        payload = {"model": "grok-imagine-video", "prompt": "private", "seed": 2}
        for _ in range(2):
            with self.assertRaisesRegex(OneYesError, "不会.*重复提交"):
                await self.client.video(payload)
        self.assertEqual(self.calls.count("/videos/generations"), 1)
        self.assertNotIn("private", json.dumps(self.client.records()))

    async def test_changed_key_cannot_retrieve_another_keys_task(self):
        self.client.request = self.reply
        _, job = await self.client.image("example-image", "prompt", "auto", "auto", 3)
        self.client.vault.save({"default": "different-key"})
        with self.assertRaisesRegex(OneYesError, "原来的 API Key"):
            await self.client.recover(job)

    async def test_direct_route_preferred_and_post_never_fails_over(self):
        self.client.request = self.reply
        await self.client.models("default")
        self.assertEqual(self.calls[0][0], ORIGINS[0])
        async def fail(origin, path, key, payload=None, multipart=None):
            self.calls.append((origin, path, key, payload, multipart))
            if origin == ORIGINS[0]: raise aiohttp.ClientConnectionError()
            return {"data": [{"id": "model"}]}, 1
        self.client.request = fail; self.calls.clear()
        self.assertEqual((await self.client.models("default"))["origin"], ORIGINS[1])
        self.assertEqual(len(self.calls), 2)

    async def test_network_error_messages_do_not_contain_key_or_prompt(self):
        self.client.request = self.reply
        with self.assertRaises(OneYesError):
            self.client.record_path("../../secret")
        for url in ["http://example.com/image", "https://127.0.0.1/x", "https://192.168.1.3/x", "https://user:pass@example.com/x", "https://localhost/x", "https://[::1]/x"]:
            with self.assertRaises(OneYesError): public_url(url)
        self.assertEqual(public_url("https://example.com/image.png"), "https://example.com/image.png")


class StorageTests(unittest.TestCase):
    def test_manual_key_replacement_removes_account_ownership(self):
        with tempfile.TemporaryDirectory() as directory:
            vault = Vault(directory)
            with patch.object(vault, "read", return_value={"image": "account-key", "_owners": {"image": 17}}):
                vault.save({"image": "manual-key"})
            self.assertEqual(vault.key("image"), "manual-key")
            self.assertEqual(vault.read()["_owners"], {})

    def test_keys_are_encrypted_and_profile_falls_back(self):
        with tempfile.TemporaryDirectory() as directory:
            vault = Vault(directory); vault.save({"default": "secret-default", "image": "secret-image"})
            self.assertEqual(vault.key("text"), "secret-default")
            self.assertEqual(vault.key("image"), "secret-image")
            self.assertNotIn("secret-default", (Path(directory) / "vault.json").read_text())
            vault.save({"image": ""})
            self.assertEqual(vault.key("image"), "secret-default")


if __name__ == "__main__": unittest.main()

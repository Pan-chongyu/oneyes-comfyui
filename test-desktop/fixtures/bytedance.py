import asyncio
import base64
from io import BytesIO
from pathlib import Path
import traceback

import aiohttp
from aiohttp import web
from PIL import Image
import torch

import folder_paths
import nodes
from comfy_api.latest import Types
from comfy_api_nodes import nodes_bytedance as original
from oneyes import native
from oneyes.routes import client
from oneyes.service import OneYesError, ORIGINS
from server import PromptServer


@PromptServer.instance.routes.get('/oneyes-test/bytedance')
async def check_bytedance(request):
    original_request, original_download, original_relay = client.request, client.download, client.download_video
    calls = []
    fast = 'doubao-seedance-2.0-fast [480p/720p 4-15s ¥0.231/秒起]'
    mini = 'doubao-seedance-2.0-mini'
    flash = 'doubao-seedance-2.5-flash'
    models = ['doubao-seedance-2.0', 'doubao-seedance-2.5', 'doubao-seedance-2.0 [480p-4k 4-15s ¥13.2/百万Token起]', 'grok-imagine-video', fast, mini, flash]
    video_buffer = BytesIO()
    nodes.NODE_CLASS_MAPPINGS['CreateVideo'].execute(torch.zeros((3, 16, 16, 3)), 3)[0].save_to(video_buffer, format=Types.VideoContainer.MP4, codec=Types.VideoCodec.H264)
    video_bytes = video_buffer.getvalue()

    async def reply(origin, path, key, payload=None, multipart=None):
        assert origin in ORIGINS
        assert key == 'test-only-do-not-call'
        if multipart is not None:
            assert path == '/videos' and payload is None
            payload = {details['name']: value for details, _, value in multipart._fields}
        calls.append((path, payload))
        if path == '/models':
            return {'data': [{'id': model} for model in models]}, 1
        if path == '/videos':
            assert payload['model'] in models
            assert not any(key in payload for key in ('images', 'reference_images', 'image', 'camera_fixed'))
            if payload['model'] in (fast, mini, flash):
                assert 'watermark' not in payload and 'seed' not in payload
                assert payload['output_format'] == 'mp4' and payload['resolution'] == '720p'
                assert payload['ratio'] == ('adaptive' if multipart is not None and payload['model'] == flash else '16:9')
                if multipart is None:
                    assert payload['generate_audio'] is False and 'first_frame' not in payload
                else:
                    assert payload['generate_audio'] == 'true'
                    assert Image.open(BytesIO(payload['first_frame'])).size == (17, 23)
                    if 'last_frame' in payload:
                        assert payload['model'] == flash and Image.open(BytesIO(payload['last_frame'])).size == (3073, 2049)
            else:
                assert multipart is None
                assert isinstance(payload['generate_audio'], bool) and isinstance(payload['watermark'], bool)
                assert payload['duration'] == 5 and payload['resolution'] == '1080p'
                if 'first_frame' in payload:
                    assert payload['ratio'] == 'adaptive'
                    assert Image.open(BytesIO(base64.b64decode(payload['first_frame'].split(',')[1]))).size == (3073, 2049)
                else:
                    assert payload['ratio'] == '16:9'
                if 'last_frame' in payload:
                    assert 'first_frame' in payload
                    assert Image.open(BytesIO(base64.b64decode(payload['last_frame'].split(',')[1]))).size == (17, 23)
            return {'code': 0, 'data': {'id': f'seedance-{len(calls)}'}}, 1
        assert path.startswith('/videos/seedance-')
        return {'code': 0, 'data': {'id': path.split('/')[-1], 'status': 'completed', 'url': f'/v1{path}/content'}}, 1

    async def relay(record, key, target):
        assert key == 'test-only-do-not-call'
        assert record['url'] == f"/videos/{record['remote_id']}/content"
        target.write_bytes(video_bytes)

    client.request, client.download_video = reply, relay
    client.catalog.clear()
    try:
        first, last = torch.zeros((1, 2049, 3073, 3)), torch.ones((1, 23, 17, 3))
        await client.models('video')
        adapters = [
            (native.ByteDanceTextToVideo, original.ByteDanceTextToVideoNode),
            (native.ByteDanceImageToVideo, original.ByteDanceImageToVideoNode),
            (native.ByteDanceFirstLastFrame, original.ByteDanceFirstLastFrameNode),
        ]
        for adapter, upstream in adapters:
            schema, expected = adapter.GET_SCHEMA(), upstream.GET_SCHEMA()
            assert nodes.NODE_CLASS_MAPPINGS[expected.node_id] is adapter
            assert schema.node_id == expected.node_id
            assert [(item.id, item.get_io_type()) for item in schema.inputs] == [(item.id, item.get_io_type()) for item in expected.inputs]
            assert [item.get_io_type() for item in schema.outputs] == ['VIDEO']
            assert schema.is_api_node is False and schema.is_deprecated is False
            assert not any(item in (native.io.Hidden.auth_token_comfy_org, native.io.Hidden.api_key_comfy_org) for item in schema.hidden or [])
            choices = next(item for item in adapter.define_schema().inputs if item.id == 'model')
            assert choices.default == 'doubao-seedance-2.0'
            assert all(model in choices.options for model in models[:3])
            assert flash in choices.options
            for value in (fast, mini):
                assert (value in choices.options) == (adapter is not native.ByteDanceFirstLastFrame)
            assert 'grok-imagine-video' not in choices.options
            assert next(item for item in schema.inputs if item.id == 'duration').max == 30
            assert '4k' in next(item for item in schema.inputs if item.id == 'resolution').options
            assert 'seedance-1-5-pro-251215' in choices.options, 'Saved model values must remain valid during workflow import'
        node = native.ByteDanceFirstLastFrame
        for model in models[:3]:
            result = await node.execute(model, 'first-last test', first, last, '1080p', 'adaptive', 5, 812, True, False, True)
            assert tuple(result[0].get_components().images.shape) == (3, 16, 16, 3)
            result[0].save_to(str(Path(folder_paths.get_output_directory()) / 'native-seedance-result.mp4'), format=Types.VideoContainer.MP4, codec=Types.VideoCodec.H264)
            sent = [payload for path, payload in calls if path == '/videos'][-1]
            assert sent['model'] == model and sent['seed'] == 812
            assert sent['generate_audio'] is True and sent['watermark'] is False
            assert sent['prompt'].endswith('镜头固定，保持机位不移动。')
            before = len(calls)
            await node.execute(model, 'first-last test', first, last, '1080p', 'adaptive', 5, 812, True, False, True)
            assert len(calls) == before, 'Rerun must use the saved video, never create a new paid task'
        for model in (fast, mini, flash):
            await native.ByteDanceTextToVideo.execute(model, 'text test', '720p', '16:9', 15)
            assert calls[-2][1]['model'] == model and calls[-2][1]['duration'] == 15
            ratio = 'adaptive' if model == flash else '16:9'
            await native.ByteDanceImageToVideo.execute(model, 'single image', last, '720p', ratio, 4, generate_audio=True)
            assert calls[-2][1]['model'] == model and 'last_frame' not in calls[-2][1]
        await node.execute(flash, 'binary frames', last, first, '720p', 'adaptive', 30, generate_audio=True)
        assert calls[-2][1]['duration'] == '30' and 'last_frame' in calls[-2][1]
        before = len(calls)
        await node.execute(flash, 'binary frames', last, first, '720p', 'adaptive', 30, generate_audio=True)
        assert len(calls) == before
        for model in ['seedance-1-5-pro-251215', 'seedance-1-0-pro-250528', 'doubao-seedance-unknown', 'grok-imagine-video', fast, mini]:
            try:
                await node.execute(model, 'not submitted', first, last, '1080p', 'adaptive', 5)
                raise AssertionError('An unavailable model was submitted or silently replaced')
            except OneYesError as error:
                assert '选择 OneYes 模型' in str(error)
        assert all(path == '/models' for path, _ in calls[before:]), 'No writes for unavailable models'
        before = len(calls)
        for model, resolution, ratio, duration, watermark in [
            (mini, '720p', 'adaptive', 5, False), (fast, '720p', '16:9', 16, False), (flash, '1080p', 'adaptive', 5, False),
            (flash, '720p', 'adaptive', 5, True), (models[1], '4k', 'adaptive', 5, False), (models[1], '720p', '16:9', 5, False),
        ]:
            try:
                await native.ByteDanceImageToVideo.execute(model, 'not submitted', last, resolution, ratio, duration, watermark=watermark)
                raise AssertionError('Unsupported settings must not be silently changed or submitted')
            except OneYesError as error:
                assert '未提交生成' in str(error)
        try:
            await node.execute(models[0], 'not submitted', last.repeat(2, 1, 1, 1), last, '1080p', 'adaptive', 5)
            raise AssertionError('The first-frame batch was silently truncated')
        except OneYesError as error:
            assert '首帧需要一张' in str(error)
        assert len(calls) == before
        Image.open(BytesIO(native.references(first)[0])).save(Path(folder_paths.get_input_directory()) / 'seedance-first.png')
        Image.open(BytesIO(native.references(last)[0])).save(Path(folder_paths.get_input_directory()) / 'seedance-last.png')
        defaults = {'model': models[0], 'prompt': 'queued workflow', 'resolution': '1080p', 'duration': 5, 'seed': 913, 'watermark': False, 'generate_audio': True}
        def save_video(source, name):
            return {'class_type': 'SaveVideo', 'inputs': {'video': [source, 0], 'filename_prefix': 'native-seedance-' + name, 'format': 'mp4', 'format.codec': 'h264', 'format.codec.encoding': 'auto'}}

        prompt = {
            '1': {'class_type': 'LoadImage', 'inputs': {'image': 'seedance-first.png'}},
            '2': {'class_type': 'LoadImage', 'inputs': {'image': 'seedance-last.png'}},
            '3': {'class_type': 'ByteDanceFirstLastFrameNode', 'inputs': {**defaults, 'first_frame': ['1', 0], 'last_frame': ['2', 0], 'aspect_ratio': 'adaptive'}},
            '4': save_video('3', 'queued'),
            '5': {'class_type': 'ByteDanceTextToVideoNode', 'inputs': {**defaults, 'aspect_ratio': '16:9'}},
            '6': save_video('5', 'text'),
            '7': {'class_type': 'ByteDanceImageToVideoNode', 'inputs': {**defaults, 'image': ['1', 0], 'aspect_ratio': 'adaptive'}},
            '8': save_video('7', 'image'),
        }
        async with aiohttp.ClientSession() as session:
            origin = f'http://127.0.0.1:{request.url.port}'
            async with session.post(origin + '/prompt', json={'prompt': prompt}) as response:
                submitted = await response.json()
                assert response.status == 200, submitted
            while True:
                async with session.get(origin + '/history/' + submitted['prompt_id']) as response:
                    history = await response.json()
                if submitted['prompt_id'] in history:
                    assert history[submitted['prompt_id']]['status']['status_str'] == 'success', history
                    break
                await asyncio.sleep(.25)
        submitted = [payload for path, payload in calls[before:] if path == '/videos']
        assert sorted(('first_frame' in p, 'last_frame' in p) for p in submitted) == [(False, False), (True, False), (True, True)]
        for name in ['queued', 'text', 'image', 'result']:
            assert list(Path(folder_paths.get_output_directory()).glob(f'native-seedance-{name}*.mp4'))
        return web.json_response({'registered': [adapter.GET_SCHEMA().node_id for adapter, _ in adapters], 'contract': True, 'exactModelIds': True, 'originalResolution': True, 'queuedWorkflow': True, 'localVideoSaved': True, 'noResubmission': True, 'noPaidRequests': True})
    except Exception:
        raise web.HTTPInternalServerError(text=traceback.format_exc())
    finally:
        client.request, client.download, client.download_video = original_request, original_download, original_relay
        client.catalog.clear()

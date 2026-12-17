import hmac
import os
from functools import cache

import aiohttp
from aiohttp import web
from server import PromptServer

from .service import OneYesClient, OneYesError, model_kind
from .storage import PROFILES
from .interpreter import interpreter_models, register_interpreter


client = OneYesClient()


def authorize(request):
    if request.remote not in ("127.0.0.1", "::1") or request.host not in (f"127.0.0.1:{request.url.port}", f"localhost:{request.url.port}", f"[::1]:{request.url.port}"):
        raise web.HTTPForbidden(text="OneYes settings are local-only")
    origin = request.headers.get("Origin")
    if origin and origin != f"{request.scheme}://{request.host}":
        raise web.HTTPForbidden()
    if request.headers.get("Sec-Fetch-Site") == "cross-site":
        raise web.HTTPForbidden()
    token = os.environ.get("ONEYES_LOCAL_TOKEN")
    if token and not hmac.compare_digest(request.headers.get("X-OneYes-Session", ""), token):
        raise web.HTTPForbidden()


register_interpreter(PromptServer.instance.routes, client, authorize)


@PromptServer.instance.routes.get("/oneyes/settings")
async def settings(request):
    authorize(request)
    return web.json_response({"configured": client.vault.status()}, headers={"Cache-Control": "no-store"})


@PromptServer.instance.routes.put("/oneyes/settings")
async def save_settings(request):
    authorize(request)
    if request.content_type != "application/json":
        raise web.HTTPUnsupportedMediaType()
    data = await request.json()
    if not isinstance(data, dict) or set(data) - set(PROFILES) or any(not isinstance(value, str) for value in data.values()):
        raise web.HTTPBadRequest()
    client.vault.save(data)
    return web.json_response({"configured": client.vault.status()})


@cache
def model_nodes():
    # The adapters import this module's client, so build the index after registration.
    from .native import NATIVE_NODES, NativeNode, GPTImage

    nodes = {node.define_schema().node_id: (node.profile, node.supports_model) for node in NATIVE_NODES if issubclass(node, NativeNode)}
    nodes.update({
        "OneYesImage": ("image", GPTImage.supports_model),
        "OneYesImageEdit": ("image", GPTImage.supports_model),
        "OneYesInterpreter": ("text", lambda value: model_kind(value) == "chat"),
        "OneYesText": ("text", lambda value: model_kind(value) == "chat"),
        "OneYesDecision": ("jev", lambda value: model_kind(value) == "decision"),
    })
    return nodes


@PromptServer.instance.routes.get("/oneyes/models/{profile}")
async def models(request):
    authorize(request)
    profile = request.match_info["profile"]
    if profile not in PROFILES:
        raise web.HTTPBadRequest()
    try:
        node_id = request.query.get("node")
        nodes = model_nodes()
        if node_id and (node_id not in nodes or nodes[node_id][0] != profile):
            raise web.HTTPBadRequest()
        if node_id == "OneYesInterpreter":
            return web.json_response({"models": await interpreter_models(client)}, headers={"Cache-Control": "no-store"})
        result = await client.models(profile)
        if node_id:
            matches = nodes[node_id][1]
            result = {**result, "models": [model for model in result["models"] if matches(model)]}
        else:
            # Keep the complete upstream inventory, including models with no local adapter.
            supported = {model: [name for name, (role, matches) in nodes.items() if (profile == "default" or role == profile) and matches(model)] for model in result["models"]}
            if profile in ("audio", "default"):
                for name in ("grok-stt", "grok-tts"):
                    if name in supported:
                        supported[name].append("OneYesInterpreter")
            result = {**result, "nodes": supported}
        return web.json_response(result, headers={"Cache-Control": "no-store"})
    except (OneYesError, ValueError) as error:
        return web.json_response({"error": str(error)}, status=400)
    except (aiohttp.ClientError, OSError, TimeoutError):
        return web.json_response({"error": "模型列表连接失败，请检查网络或代理后重试"}, status=502)


@PromptServer.instance.routes.get("/oneyes/tasks")
async def tasks(request):
    authorize(request)
    return web.json_response({"tasks": client.records()}, headers={"Cache-Control": "no-store"})


@PromptServer.instance.routes.get("/oneyes/native-nodes")
async def native_nodes(request):
    authorize(request)
    from .elevenlabs import UNAVAILABLE_NODES, UNAVAILABLE_REASON
    metadata = {name: {"profile": role} for name, (role, _) in model_nodes().items()}
    metadata.update({node.define_schema().node_id: {"unavailable": UNAVAILABLE_REASON} for node in UNAVAILABLE_NODES})
    return web.json_response(metadata)

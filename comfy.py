"""
comfy.py — OpenAI images API in front of a local ComfyUI.

Excalidraw's AI layer only speaks the OpenAI images shape, so this translates:

    POST {base}/images/generations   {model, prompt, size, n}
    POST {base}/images/edits         multipart: image, mask?, prompt, size, n
    POST {base}/images/variations    multipart: image, size, n
        -> {"data": [{"b64_json": ..., "revised_prompt": ...}]}

ComfyUI has no such endpoint — it takes a node graph on /prompt, runs it
asynchronously, and you poll /history/{id} then fetch bytes from /view. The graphs
below are built in "API format" (flat dict of node-id -> {class_type, inputs}).

Why the three graphs differ:
  * generations  -> EmptyLatentImage, pure txt2img.
  * variations   -> VAEEncode + denoise<1, i.e. img2img with no prompt change.
  * edits        -> the mask path. Excalidraw sends a mask where the region to
    REPLACE is opaque red and everything else is transparent (see createMask() in
    ExcaliAI). OpenAI's convention is the opposite: transparent = replace. We invert
    to ComfyUI's convention (white = replace) in _mask_to_alpha below.
"""

from __future__ import annotations

import asyncio
import base64
import io
import json
import os
import random
import time as _t
import urllib.parse
import urllib.request
from typing import Any

COMFY_URL = os.environ.get("CLAUDE_BRIDGE_COMFY_URL", "http://127.0.0.1:8188").rstrip("/")
CHECKPOINT = os.environ.get("CLAUDE_BRIDGE_COMFY_CKPT", "flux1-dev-fp8.safetensors")
# FLUX is a guidance-distilled model: it wants CFG 1.0 and its own FluxGuidance node.
# Feeding it SD-style CFG 7 produces burnt, oversaturated output.
FLUX_GUIDANCE = float(os.environ.get("CLAUDE_BRIDGE_FLUX_GUIDANCE", "3.5"))
# 20 steps on the "simple" scheduler renders FLUX line art as soft grey mush.
# "beta" at 30 steps produces crisp black strokes — verified side by side.
STEPS = int(os.environ.get("CLAUDE_BRIDGE_COMFY_STEPS", "30"))
SCHEDULER = os.environ.get("CLAUDE_BRIDGE_COMFY_SCHEDULER", "beta")
SAMPLER = os.environ.get("CLAUDE_BRIDGE_COMFY_SAMPLER", "euler")
POLL_INTERVAL = 0.6


class ComfyError(RuntimeError):
    pass


def parse_size(size: str | None) -> tuple[int, int]:
    """OpenAI sizes are WxH strings. ComfyUI needs multiples of 8 (16 for FLUX)."""
    if not size or size == "auto":
        return 1024, 1024
    try:
        w, h = (int(v) for v in str(size).lower().split("x", 1))
    except (ValueError, TypeError):
        return 1024, 1024
    clamp = lambda v: max(256, min(2048, (v // 16) * 16))
    return clamp(w), clamp(h)


# ---------------------------------------------------------------- graphs


def _base_nodes(prompt: str) -> dict:
    return {
        "ckpt": {"class_type": "CheckpointLoaderSimple",
                 "inputs": {"ckpt_name": CHECKPOINT}},
        "pos": {"class_type": "CLIPTextEncode",
                "inputs": {"text": prompt, "clip": ["ckpt", 1]}},
        "neg": {"class_type": "CLIPTextEncode",
                "inputs": {"text": "", "clip": ["ckpt", 1]}},
        "guide": {"class_type": "FluxGuidance",
                  "inputs": {"guidance": FLUX_GUIDANCE, "conditioning": ["pos", 0]}},
    }


def _sampler(latent_ref: list, denoise: float, seed: int) -> dict:
    return {
        "class_type": "KSampler",
        "inputs": {
            "seed": seed, "steps": STEPS, "cfg": 1.0,
            "sampler_name": SAMPLER, "scheduler": SCHEDULER, "denoise": denoise,
            "model": ["ckpt", 0], "positive": ["guide", 0], "negative": ["neg", 0],
            "latent_image": latent_ref,
        },
    }


def _tail() -> dict:
    return {
        "decode": {"class_type": "VAEDecode",
                   "inputs": {"samples": ["sampler", 0], "vae": ["ckpt", 2]}},
        "save": {"class_type": "SaveImage",
                 "inputs": {"filename_prefix": "bridge", "images": ["decode", 0]}},
    }


def graph_txt2img(prompt: str, width: int, height: int, seed: int) -> dict:
    g = _base_nodes(prompt)
    g["latent"] = {"class_type": "EmptyLatentImage",
                   "inputs": {"width": width, "height": height, "batch_size": 1}}
    g["sampler"] = _sampler(["latent", 0], 1.0, seed)
    g.update(_tail())
    return g


def graph_img2img(prompt: str, image_name: str, denoise: float, seed: int) -> dict:
    g = _base_nodes(prompt)
    g["load"] = {"class_type": "LoadImage", "inputs": {"image": image_name}}
    g["encode"] = {"class_type": "VAEEncode",
                   "inputs": {"pixels": ["load", 0], "vae": ["ckpt", 2]}}
    g["sampler"] = _sampler(["encode", 0], denoise, seed)
    g.update(_tail())
    return g


def graph_inpaint(prompt: str, image_name: str, mask_name: str, seed: int) -> dict:
    """Masked edit. grow_mask_by softens the seam so the patch blends."""
    g = _base_nodes(prompt)
    g["load"] = {"class_type": "LoadImage", "inputs": {"image": image_name}}
    g["loadmask"] = {"class_type": "LoadImage", "inputs": {"image": mask_name}}
    # The uploaded mask is greyscale-in-RGB; take one channel as the mask.
    g["tomask"] = {"class_type": "ImageToMask",
                   "inputs": {"image": ["loadmask", 0], "channel": "red"}}
    g["encode"] = {"class_type": "VAEEncodeForInpaint",
                   "inputs": {"pixels": ["load", 0], "vae": ["ckpt", 2],
                              "mask": ["tomask", 0], "grow_mask_by": 6}}
    g["sampler"] = _sampler(["encode", 0], 1.0, seed)
    g.update(_tail())
    return g


# ---------------------------------------------------------------- comfy client


def _post_json(path: str, payload: dict, timeout: float) -> dict:
    req = urllib.request.Request(
        f"{COMFY_URL}{path}", data=json.dumps(payload).encode(),
        headers={"Content-Type": "application/json"}, method="POST")
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read())


def _get_json(path: str, timeout: float) -> dict:
    with urllib.request.urlopen(f"{COMFY_URL}{path}", timeout=timeout) as r:
        return json.loads(r.read())


def _upload_image(raw: bytes, filename: str, timeout: float) -> str:
    """POST /upload/image as multipart; returns the name ComfyUI stored it under."""
    boundary = f"----bridge{random.randint(10**9, 10**10)}"
    body = io.BytesIO()
    body.write(f"--{boundary}\r\n".encode())
    body.write(f'Content-Disposition: form-data; name="image"; filename="{filename}"\r\n'.encode())
    body.write(b"Content-Type: image/png\r\n\r\n")
    body.write(raw)
    body.write(f"\r\n--{boundary}\r\n".encode())
    body.write(b'Content-Disposition: form-data; name="overwrite"\r\n\r\ntrue\r\n')
    body.write(f"--{boundary}--\r\n".encode())
    req = urllib.request.Request(
        f"{COMFY_URL}/upload/image", data=body.getvalue(),
        headers={"Content-Type": f"multipart/form-data; boundary={boundary}"}, method="POST")
    with urllib.request.urlopen(req, timeout=timeout) as r:
        info = json.loads(r.read())
    sub = info.get("subfolder") or ""
    return f"{sub}/{info['name']}" if sub else info["name"]


def _fetch_output(meta: dict, timeout: float) -> bytes:
    q = urllib.parse.urlencode({
        "filename": meta["filename"],
        "subfolder": meta.get("subfolder", ""),
        "type": meta.get("type", "output"),
    })
    with urllib.request.urlopen(f"{COMFY_URL}/view?{q}", timeout=timeout) as r:
        return r.read()


def _run_sync(graph: dict, timeout: float) -> list[bytes]:
    prompt_id = _post_json("/prompt", {"prompt": graph}, 30).get("prompt_id")
    if not prompt_id:
        raise ComfyError("ComfyUI did not return a prompt_id")

    end = _t.monotonic() + timeout
    while _t.monotonic() < end:
        hist = _get_json(f"/history/{prompt_id}", 30)
        entry = hist.get(prompt_id)
        if entry:
            status = entry.get("status", {})
            if status.get("status_str") == "error" or status.get("completed") is False and status.get("messages"):
                for kind, payload in status.get("messages", []):
                    if kind == "execution_error":
                        raise ComfyError(payload.get("exception_message", "ComfyUI execution error"))
            images = [img for out in entry.get("outputs", {}).values()
                      for img in out.get("images", [])]
            if images:
                return [_fetch_output(m, 120) for m in images]
            if status.get("completed"):
                raise ComfyError("ComfyUI finished but produced no image")
        _t.sleep(POLL_INTERVAL)
    raise ComfyError(f"ComfyUI did not finish within {timeout:.0f}s")


async def run_graph(graph: dict, timeout: float) -> list[bytes]:
    """ComfyUI's client is blocking urllib, so keep it off the event loop."""
    return await asyncio.to_thread(_run_sync, graph, timeout)


async def upload(raw: bytes, filename: str) -> str:
    return await asyncio.to_thread(_upload_image, raw, filename, 120)


async def health() -> dict:
    def _h() -> dict:
        stats = _get_json("/system_stats", 10)
        objs = _get_json("/object_info/CheckpointLoaderSimple", 10)
        ckpts = (objs.get("CheckpointLoaderSimple", {})
                     .get("input", {}).get("required", {}).get("ckpt_name", [[]])[0])
        return {"ok": True, "checkpoints": ckpts, "configured": CHECKPOINT,
                "checkpoint_present": CHECKPOINT in ckpts,
                "devices": [d.get("name") for d in stats.get("devices", [])]}
    return await asyncio.to_thread(_h)


# ---------------------------------------------------------------- mask handling


def mask_to_comfy(raw: bytes) -> bytes:
    """Convert an OpenAI/Excalidraw-style mask into ComfyUI's convention.

    Excalidraw builds its mask by taking the drawn shapes and making them
    TRANSPARENT while everything else becomes opaque red (ExcaliAI createMask).
    OpenAI reads transparent as "replace this". ComfyUI's ImageToMask reads a
    bright channel value as "replace this". So: alpha==0 -> white, else black.
    """
    try:
        from PIL import Image
    except ImportError as e:
        raise ComfyError("Pillow is required to translate masks (pip install pillow)") from e

    src = Image.open(io.BytesIO(raw)).convert("RGBA")
    alpha = src.getchannel("A")
    # transparent (alpha 0) becomes 255 = the region to regenerate
    inverted = alpha.point(lambda a: 255 if a == 0 else 0)
    out = Image.merge("RGB", (inverted, inverted, inverted))
    buf = io.BytesIO()
    out.save(buf, format="PNG")
    return buf.getvalue()


def b64(raw: bytes) -> str:
    return base64.b64encode(raw).decode()

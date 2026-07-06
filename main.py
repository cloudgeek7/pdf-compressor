"""
PDF Tools — FastAPI backend.

Endpoints:
  GET  /                   → serve UI
  GET  /api/presets        → list compression presets
  POST /api/compress       → compress a PDF (background job)
  POST /api/convert        → images → PDF (background job)
  GET  /api/status/{id}    → poll job status + progress
  GET  /api/download/{id}  → download result PDF
  DELETE /api/job/{id}     → cleanup job files
"""

from __future__ import annotations

import json
import shutil
import threading
import time
import uuid
from pathlib import Path
from typing import List, Optional

from fastapi import BackgroundTasks, FastAPI, File, Form, HTTPException, UploadFile
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles

from processor import PRESETS, compress_pdf_file, images_to_pdf_file

# ---------------------------------------------------------------------------
# Config
# ---------------------------------------------------------------------------

WORK_DIR = Path("workdir")
WORK_DIR.mkdir(parents=True, exist_ok=True)

MAX_PDF_SIZE = 500 * 1024 * 1024   # 500 MB
MAX_IMAGE_SIZE = 500 * 1024 * 1024  # 500 MB total across all images
MAX_IMAGE_COUNT = 300
JOB_TTL = 3600  # seconds before job files are cleaned up

ALLOWED_IMAGE_EXTS = {
    ".jpg", ".jpeg", ".png", ".webp",
    ".bmp", ".tiff", ".tif", ".gif",
}

# ---------------------------------------------------------------------------
# App + job store
# ---------------------------------------------------------------------------

app = FastAPI(title="PDF Tools")

jobs: dict = {}
jobs_lock = threading.Lock()

app.mount("/static", StaticFiles(directory="static"), name="static")


# ---------------------------------------------------------------------------
# Startup: background cleaner
# ---------------------------------------------------------------------------

@app.on_event("startup")
async def _start_cleaner() -> None:
    import asyncio

    async def _cleaner() -> None:
        while True:
            await asyncio.sleep(300)
            now = time.time()
            with jobs_lock:
                expired = [jid for jid, j in jobs.items() if now - j["created_at"] > JOB_TTL]
            for jid in expired:
                _cleanup(jid)

    asyncio.create_task(_cleaner())


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

def _cleanup(job_id: str) -> None:
    d = WORK_DIR / job_id
    if d.exists():
        shutil.rmtree(d, ignore_errors=True)
    with jobs_lock:
        jobs.pop(job_id, None)


def _new_job(job_id: str, input_size: int, total: int) -> None:
    with jobs_lock:
        jobs[job_id] = {
            "status": "processing",
            "progress": 0,
            "total": total,
            "input_size": input_size,
            "output_size": None,
            "pages": None,
            "error": None,
            "created_at": time.time(),
        }


def _update_job(job_id: str, **kw) -> None:
    with jobs_lock:
        if job_id in jobs:
            jobs[job_id].update(kw)


def _progress_cb(job_id: str):
    def _cb(current: int, total: int) -> None:
        _update_job(job_id, progress=current, total=total)
    return _cb


# ---------------------------------------------------------------------------
# Routes
# ---------------------------------------------------------------------------

@app.get("/")
async def index():
    return FileResponse("static/index.html")


@app.get("/api/presets")
async def get_presets():
    return PRESETS


@app.post("/api/compress")
async def compress_endpoint(
    background_tasks: BackgroundTasks,
    file: UploadFile = File(...),
    preset: str = Form(default="balanced"),
    custom_width: Optional[int] = Form(default=None),
    custom_quality: Optional[int] = Form(default=None),
    custom_mode: Optional[str] = Form(default=None),
):
    if not file.filename.lower().endswith(".pdf"):
        raise HTTPException(400, "Only PDF files are accepted.")

    content = await file.read()
    if len(content) > MAX_PDF_SIZE:
        raise HTTPException(413, "File too large (max 500 MB).")
    if len(content) < 8:
        raise HTTPException(400, "File appears to be empty or corrupt.")

    # Validate it's a real PDF
    if not content.startswith(b"%PDF"):
        raise HTTPException(400, "File does not appear to be a valid PDF.")

    job_id = str(uuid.uuid4())
    job_dir = WORK_DIR / job_id
    job_dir.mkdir()

    input_path = job_dir / "input.pdf"
    input_path.write_bytes(content)

    # Resolve compression parameters
    if preset == "custom":
        width = max(200, min(3000, custom_width or 900))
        quality = max(10, min(95, custom_quality or 60))
        mode = custom_mode if custom_mode in ("image_replace", "render") else "image_replace"
        dpi = 96
    else:
        p = PRESETS.get(preset, PRESETS["balanced"])
        width = p["width"] or 900
        quality = p["quality"] or 60
        mode = p.get("mode", "image_replace")
        dpi = p.get("dpi", 72)

    output_path = job_dir / "output.pdf"
    _new_job(job_id, len(content), 0)

    def run() -> None:
        try:
            result = compress_pdf_file(
                input_path=input_path,
                output_path=output_path,
                target_width=width,
                jpeg_quality=quality,
                mode=mode,
                dpi=dpi,
                progress_callback=_progress_cb(job_id),
            )
            _update_job(job_id, status="done", output_size=result["output_size"], pages=result["pages"])
        except Exception as exc:
            _update_job(job_id, status="error", error=str(exc))

    background_tasks.add_task(run)
    return {"job_id": job_id}


@app.post("/api/convert")
async def convert_endpoint(
    background_tasks: BackgroundTasks,
    files: List[UploadFile] = File(...),
    quality: int = Form(default=85),
    max_width: int = Form(default=2000),
    order: Optional[str] = Form(default=None),
):
    if len(files) == 0:
        raise HTTPException(400, "No files provided.")
    if len(files) > MAX_IMAGE_COUNT:
        raise HTTPException(400, f"Maximum {MAX_IMAGE_COUNT} images per request.")

    # Validate extensions
    for f in files:
        ext = Path(f.filename).suffix.lower()
        if ext not in ALLOWED_IMAGE_EXTS:
            raise HTTPException(400, f"Unsupported format: {f.filename}. Allowed: JPG, PNG, WEBP, BMP, TIFF, GIF.")

    job_id = str(uuid.uuid4())
    job_dir = WORK_DIR / job_id
    job_dir.mkdir()

    # Save files with collision-safe names
    saved: dict[str, Path] = {}
    total_bytes = 0
    for i, f in enumerate(files):
        content = await f.read()
        total_bytes += len(content)
        if total_bytes > MAX_IMAGE_SIZE:
            shutil.rmtree(job_dir, ignore_errors=True)
            raise HTTPException(413, "Total upload size too large (max 500 MB).")
        ext = Path(f.filename).suffix.lower()
        safe_name = f"{i:04d}_{f.filename}"
        p = job_dir / safe_name
        p.write_bytes(content)
        saved[f.filename] = p

    # Respect user-supplied order
    if order:
        try:
            ordered = json.loads(order)
            image_paths = [saved[n] for n in ordered if n in saved]
            # Append any files not in the order list (shouldn't happen, but be safe)
            missing = [p for n, p in saved.items() if n not in ordered]
            image_paths.extend(missing)
        except Exception:
            image_paths = list(saved.values())
    else:
        image_paths = list(saved.values())

    output_path = job_dir / "output.pdf"
    _new_job(job_id, total_bytes, len(image_paths))

    def run() -> None:
        try:
            result = images_to_pdf_file(
                image_paths=image_paths,
                output_path=output_path,
                jpeg_quality=quality,
                max_width=max_width,
                progress_callback=_progress_cb(job_id),
            )
            _update_job(job_id, status="done", output_size=result["output_size"], pages=result["pages"])
        except Exception as exc:
            _update_job(job_id, status="error", error=str(exc))

    background_tasks.add_task(run)
    return {"job_id": job_id}


@app.get("/api/status/{job_id}")
async def job_status(job_id: str):
    with jobs_lock:
        job = jobs.get(job_id)
    if not job:
        raise HTTPException(404, "Job not found.")
    return job


@app.get("/api/download/{job_id}")
async def download(job_id: str, name: str = "output.pdf"):
    output_path = WORK_DIR / job_id / "output.pdf"
    if not output_path.exists():
        raise HTTPException(404, "File not found. It may have expired.")
    safe_name = name if name.endswith(".pdf") else "output.pdf"
    return FileResponse(
        str(output_path),
        media_type="application/pdf",
        filename=safe_name,
        headers={"Content-Disposition": f'attachment; filename="{safe_name}"'},
    )


@app.delete("/api/job/{job_id}")
async def delete_job(job_id: str):
    _cleanup(job_id)
    return {"deleted": True}

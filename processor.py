"""
PDF processing: compression and image-to-PDF conversion.

Two compression modes
  image_replace — replace image XObjects in-place; text/vector layers preserved.
  render        — rasterise every page at target DPI; works on any PDF, text becomes pixels.
"""

from __future__ import annotations

import io
from pathlib import Path
from typing import Callable, List, Optional

import fitz  # PyMuPDF ≥ 1.24
from PIL import Image, ImageOps

# ---------------------------------------------------------------------------
# Presets
# ---------------------------------------------------------------------------

PRESETS: dict = {
    "extreme": {
        "label": "Extreme",
        "description": "Smallest file. Pages rendered at 72 dpi — text becomes pixels.",
        "width": 600,
        "quality": 40,
        "mode": "render",
        "dpi": 72,
        "badge": "~95% smaller",
    },
    "high": {
        "label": "High",
        "description": "Heavy image compression. Text layers preserved.",
        "width": 700,
        "quality": 50,
        "mode": "image_replace",
        "badge": "~90% smaller",
    },
    "balanced": {
        "label": "Balanced",
        "description": "Great size / quality tradeoff. Recommended for most PDFs.",
        "width": 900,
        "quality": 60,
        "mode": "image_replace",
        "badge": "~85% smaller",
    },
    "quality": {
        "label": "Quality",
        "description": "Mild compression. Clear images, text fully preserved.",
        "width": 1200,
        "quality": 72,
        "mode": "image_replace",
        "badge": "~70% smaller",
    },
    "custom": {
        "label": "Custom",
        "description": "Set your own width and JPEG quality.",
        "width": None,
        "quality": None,
        "mode": "image_replace",
        "badge": "you decide",
    },
}

SUPPORTED_IMAGE_EXTENSIONS = {
    ".jpg", ".jpeg", ".png", ".webp",
    ".bmp", ".tiff", ".tif", ".gif",
}

ProgressCb = Optional[Callable[[int, int], None]]

# ---------------------------------------------------------------------------
# Internal helpers
# ---------------------------------------------------------------------------


def _to_jpeg(img: Image.Image, max_width: int, quality: int) -> bytes:
    """Normalise mode, EXIF-rotate, downscale to max_width, JPEG-compress."""
    # Flatten transparency onto white background
    if img.mode in ("RGBA", "LA", "P"):
        bg = Image.new("RGB", img.size, (255, 255, 255))
        if img.mode == "P":
            img = img.convert("RGBA")
        if "A" in img.mode:
            bg.paste(img, mask=img.split()[-1])
        img = bg
    elif img.mode != "RGB":
        img = img.convert("RGB")

    # Apply EXIF orientation tag before any resizing
    img = ImageOps.exif_transpose(img)

    # Downscale only — never upscale
    if img.width > max_width:
        h = int(img.height * max_width / img.width)
        img = img.resize((max_width, h), Image.LANCZOS)

    buf = io.BytesIO()
    img.save(buf, "JPEG", quality=quality, optimize=True, progressive=True)
    return buf.getvalue()


# ---------------------------------------------------------------------------
# Public API
# ---------------------------------------------------------------------------


def compress_pdf_file(
    input_path: Path,
    output_path: Path,
    target_width: int = 900,
    jpeg_quality: int = 60,
    mode: str = "image_replace",
    dpi: int = 72,
    progress_callback: ProgressCb = None,
) -> dict:
    """
    Compress a PDF.

    Returns a dict with keys: pages, input_size, output_size.
    """
    doc = fitz.open(str(input_path))
    n = len(doc)

    if mode == "render":
        result = _render_mode(doc, output_path, jpeg_quality, dpi, n, progress_callback)
    else:
        result = _image_replace_mode(doc, output_path, target_width, jpeg_quality, n, progress_callback)

    result["input_size"] = input_path.stat().st_size
    return result


def images_to_pdf_file(
    image_paths: List[Path],
    output_path: Path,
    jpeg_quality: int = 85,
    max_width: int = 2000,
    progress_callback: ProgressCb = None,
) -> dict:
    """
    Combine a list of images into a single PDF.

    Each image becomes one page, fitted inside A4 proportionally (never upscaled).
    Returns: pages, output_size.
    """
    doc = fitz.open()
    n = len(image_paths)

    for idx, p in enumerate(image_paths):
        try:
            pil = Image.open(str(p))
        except Exception as exc:
            raise ValueError(f"Cannot open image '{p.name}': {exc}") from exc

        jpeg_bytes = _to_jpeg(pil, max_width, jpeg_quality)

        # Measure actual pixel dims after compression
        w, h = Image.open(io.BytesIO(jpeg_bytes)).size

        # Fit within A4 (595 × 842 pt at 72 dpi) — never upscale
        scale = min(595.0 / w, 842.0 / h, 1.0)
        page = doc.new_page(width=w * scale, height=h * scale)
        page.insert_image(page.rect, stream=jpeg_bytes)

        if progress_callback:
            progress_callback(idx + 1, n)

    doc.save(str(output_path), garbage=4, deflate=True, clean=True)
    doc.close()
    return {"pages": n, "output_size": output_path.stat().st_size}


# ---------------------------------------------------------------------------
# Compression back-ends
# ---------------------------------------------------------------------------


def _image_replace_mode(
    doc: fitz.Document,
    output_path: Path,
    target_width: int,
    jpeg_quality: int,
    n: int,
    cb: ProgressCb,
) -> dict:
    """
    Replace image XObjects inside the PDF with compressed versions.
    Text, vectors, and annotations are left untouched.
    """
    replaced: set[int] = set()

    for i in range(n):
        page = doc[i]
        for img_info in page.get_images(full=True):
            xref = img_info[0]
            if xref in replaced:
                continue
            replaced.add(xref)
            try:
                raw = doc.extract_image(xref)
                pil = Image.open(io.BytesIO(raw["image"]))

                # Skip tiny images (icons, logos) — compressing would hurt quality
                if pil.width < 100 and pil.height < 100:
                    continue

                # Skip if already ≤ target width AND already JPEG
                if pil.width <= target_width and raw.get("ext") in ("jpeg", "jpg"):
                    continue

                compressed = _to_jpeg(pil, target_width, jpeg_quality)
                page.replace_image(xref, stream=compressed)
            except Exception:
                # Non-critical — leave this image as-is and continue
                pass

        if cb:
            cb(i + 1, n)

    doc.save(str(output_path), garbage=4, deflate=True, clean=True)
    doc.close()
    return {"pages": n, "output_size": output_path.stat().st_size}


def _render_mode(
    doc: fitz.Document,
    output_path: Path,
    jpeg_quality: int,
    dpi: int,
    n: int,
    cb: ProgressCb,
) -> dict:
    """
    Rasterise every page at the given DPI and store as JPEG.
    Text becomes pixels, but size reduction is very aggressive.
    """
    new_doc = fitz.open()
    mat = fitz.Matrix(dpi / 72.0, dpi / 72.0)

    for i in range(n):
        page = doc[i]
        pix = page.get_pixmap(matrix=mat, alpha=False)
        img_bytes = pix.tobytes("jpeg", jpg_quality=jpeg_quality)

        new_page = new_doc.new_page(width=page.rect.width, height=page.rect.height)
        new_page.insert_image(new_page.rect, stream=img_bytes)

        if cb:
            cb(i + 1, n)

    new_doc.save(str(output_path), garbage=4, deflate=True, clean=True)
    new_doc.close()
    doc.close()
    return {"pages": n, "output_size": output_path.stat().st_size}

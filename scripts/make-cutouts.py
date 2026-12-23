"""
PotatoDesk 감자 누끼(배경 제거) 에셋 생성 스크립트.

장면 사진(배경 포함) 4장에서 감자만 잘라내 투명 PNG로 만든다. 모든 처리는 로컬에서 수행된다.

    pip install rembg onnxruntime pillow numpy scipy
    python scripts/make-cutouts.py assets/potato/originals assets/potato resources

- 가장 큰 덩어리(감자)만 남기고 컵·신문 등 소품은 제거한다.
- 4계절 이미지를 같은 캔버스(공통 경계 상자)로 잘라 계절을 바꿔도 감자 위치가 흔들리지 않는다.
- 털 가장자리에 남는 배경색 번짐(헤일로)을 안쪽 색으로 덮어 어떤 바탕화면 위에서도 깔끔하게 보이게 한다.
"""
import sys
from pathlib import Path

import numpy as np
from PIL import Image
from rembg import new_session, remove
from scipy import ndimage

SEASONS = ["spring", "summer", "autumn", "winter"]
OUT_WIDTH = 600  # 위젯 표시 폭 140px 기준 4배 이상 (HiDPI 여유)
PAD = 18  # 원본 픽셀 기준 여백
MODEL = "isnet-general-use"


def matte(rgb: Image.Image, session) -> np.ndarray:
    """0..1 알파 매트. 가장 큰 연결 요소(감자)만 남긴다."""
    mask = np.asarray(remove(rgb, session=session, only_mask=True)).astype(np.float32) / 255.0
    solid = mask > 0.5
    labels, n = ndimage.label(solid)
    if n == 0:
        raise RuntimeError("피사체를 찾지 못했습니다")
    sizes = ndimage.sum(solid, labels, range(1, n + 1))
    keep = labels == (int(np.argmax(sizes)) + 1)
    keep = ndimage.binary_fill_holes(keep)
    near = ndimage.binary_dilation(keep, iterations=10)
    alpha = mask * near
    # 반투명 가장자리를 살짝 조여 배경이 비치는 띠를 줄인다.
    return np.clip((alpha - 0.12) / 0.80, 0.0, 1.0)


def decontaminate(rgb: np.ndarray, alpha: np.ndarray) -> np.ndarray:
    """가장자리 픽셀의 색을 불투명한 안쪽 색으로 대체해 배경색 번짐을 제거."""
    inner = (alpha > 0.92).astype(np.float32)
    weight = ndimage.gaussian_filter(inner, sigma=5) + 1e-6
    spread = np.dstack(
        [ndimage.gaussian_filter(rgb[..., c].astype(np.float32) * inner, sigma=5) / weight for c in range(3)]
    )
    have = (weight > 0.02)[..., None]
    t = np.clip((alpha - 0.55) / 0.40, 0.0, 1.0)[..., None]  # 0 = 전부 안쪽 색, 1 = 원래 색
    mixed = np.where(have, rgb * t + spread * (1.0 - t), rgb)
    return np.clip(mixed, 0, 255).astype(np.uint8)


def main() -> None:
    src_dir, out_dir, res_dir = (Path(p) for p in sys.argv[1:4])
    out_dir.mkdir(parents=True, exist_ok=True)
    (res_dir / "tray").mkdir(parents=True, exist_ok=True)

    session = new_session(MODEL)
    layers: dict[str, np.ndarray] = {}
    boxes = []
    for season in SEASONS:
        rgb = Image.open(src_dir / f"{season}.png").convert("RGB")
        alpha = matte(rgb, session)
        color = decontaminate(np.asarray(rgb), alpha)
        layers[season] = np.dstack([color, (alpha * 255).round().astype(np.uint8)])
        ys, xs = np.where(alpha > 0.04)
        boxes.append((xs.min(), ys.min(), xs.max(), ys.max()))
        print(f"{season}: bbox {boxes[-1]}")

    h, w = next(iter(layers.values())).shape[:2]
    x0 = max(0, min(b[0] for b in boxes) - PAD)
    y0 = max(0, min(b[1] for b in boxes) - PAD)
    x1 = min(w, max(b[2] for b in boxes) + PAD)
    y1 = min(h, max(b[3] for b in boxes) + PAD)
    out_h = round(OUT_WIDTH * (y1 - y0) / (x1 - x0))
    print(f"공통 캔버스: x {x0}..{x1}, y {y0}..{y1} -> {OUT_WIDTH}x{out_h}")

    for season, rgba in layers.items():
        full = Image.fromarray(rgba, "RGBA")
        full.crop((x0, y0, x1, y1)).resize((OUT_WIDTH, out_h), Image.LANCZOS).save(
            out_dir / f"{season}.png", optimize=True
        )
        # 트레이/앱 아이콘: 얼굴과 모자가 들어오는 정사각형 영역
        side = round((x1 - x0) * 0.74)
        cx = x0 + round((x1 - x0) * 0.50)
        top = max(0, y0 - round(side * 0.02))
        left = max(0, cx - side // 2)
        face = full.crop((left, top, left + side, top + side))
        face.resize((64, 64), Image.LANCZOS).save(res_dir / "tray" / f"{season}.png", optimize=True)
        if season == "autumn":
            face.resize((512, 512), Image.LANCZOS).save(res_dir / "icon.png", optimize=True)
    print("완료")


if __name__ == "__main__":
    main()

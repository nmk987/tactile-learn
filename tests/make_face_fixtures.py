"""Makes the fake-camera videos used by e2e_face_login.py from the six group photos that ship in the npm package
@vladmandic/face-api (demo/sample1..6.jpg, MIT). Each video is a short .mjpeg of ONE person, centred, with tiny shifts and brightness
changes between frames like a real camera. Usage: python tests/make_face_fixtures.py <folder with sample1.jpg..sample6.jpg> <output folder>
Outputs: personA.mjpeg personB.mjpeg personC.mjpeg group.mjpeg noface.mjpeg"""
import io
import random
import sys
from pathlib import Path

from PIL import Image, ImageEnhance

# (photo, face box x, y, w, h) found with the bundled TinyFaceDetector at inputSize 608
PEOPLE = {"personA": (3, 1015, 237, 302, 282), "personB": (6, 201, 536, 282, 258), "personC": (1, 1419, 208, 284, 268)}


def jpeg(image):
    out = io.BytesIO(); image.save(out, "JPEG", quality=88); return out.getvalue()


def person_frames(photo, box, count=8, seed=1):
    rng = random.Random(seed)
    x, y, w, h = box
    cx, cy = x + w / 2, y + h / 2
    crop_w = w * 3.2; crop_h = crop_w * 0.75
    frames = []
    for _ in range(count):
        dx, dy, scale = rng.uniform(-6, 6), rng.uniform(-6, 6), rng.uniform(0.985, 1.015)
        cw, ch = crop_w * scale, crop_h * scale
        region = photo.crop((int(cx - cw / 2 + dx), int(cy - ch / 2 + dy), int(cx + cw / 2 + dx), int(cy + ch / 2 + dy))).resize((640, 480))
        frames.append(jpeg(ImageEnhance.Brightness(region).enhance(rng.uniform(0.97, 1.03))))
    return frames


def main(src, dst):
    src, dst = Path(src), Path(dst); dst.mkdir(parents=True, exist_ok=True)
    for name, (number, *box) in PEOPLE.items():
        photo = Image.open(src / f"sample{number}.jpg").convert("RGB")
        (dst / f"{name}.mjpeg").write_bytes(b"".join(person_frames(photo, box)))
    group = Image.open(src / "sample3.jpg").convert("RGB").resize((640, 480))
    (dst / "group.mjpeg").write_bytes(jpeg(group) * 4)
    (dst / "noface.mjpeg").write_bytes(jpeg(Image.new("RGB", (640, 480), (118, 124, 130))) * 4)
    print("fixtures written to", dst)


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2])

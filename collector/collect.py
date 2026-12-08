"""Fetch Swiss webcams from the Windy API, classify the sky, and write the static site data."""
import argparse
import datetime as dt
import io
import json
import os
import sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import requests
from astral import Observer
from astral.sun import elevation
from PIL import Image
from pyproj import Transformer

API = "https://api.windy.com/webcams/api/v3/webcams"
HEIGHT_API = "https://api3.geo.admin.ch/rest/services/height"
PAGE_SIZE = 50
MAX_OFFSET = 1000
STALE_AFTER = dt.timedelta(hours=3)
MODEL, PRETRAINED = "ViT-B-32", "openai"
WGS84_TO_LV95 = Transformer.from_crs("EPSG:4326", "EPSG:2056")

SITE = Path(__file__).resolve().parent.parent / "site"
DATA = SITE / "data"
THUMBS = SITE / "thumbs"

# label -> (CLIP text prompt, map icon, sun visible)
LABELS = {
    "sunny": ("a photo of a clear blue sky with bright sun", "☀️", True),
    "partly cloudy": ("a photo of a sky with sun and clouds", "⛅", True),
    "overcast": ("a photo of a uniformly grey overcast sky", "☁️", False),
    "fog": ("a photo of a hazy white sky with fog or mist", "🌫️", False),
}
NIGHT = ("night", "🌙", False)
UNKNOWN = ("unknown", "❔", False)
UNSURE_BELOW = 0.6


CANTONS = [
    "AG", "AI", "AR", "BE", "BL", "BS", "FR", "GE", "GL", "GR", "JU", "LU", "NE",
    "NW", "OW", "SG", "SH", "SO", "SZ", "TG", "TI", "UR", "VD", "VS", "ZG", "ZH",
]


def fetch_cameras(api_key, max_cams):
    """The API caps offset at 1000, so query each canton separately and de-duplicate."""
    headers = {"x-windy-api-key": api_key}
    seen, cams = set(), []
    for canton in CANTONS:
        offset = 0
        while offset <= MAX_OFFSET:
            params = {
                "countries": "CH",
                "regions": f"CH.{canton}",
                "include": "location,images",
                "limit": PAGE_SIZE,
                "offset": offset,
            }
            r = requests.get(API, headers=headers, params=params, timeout=30)
            r.raise_for_status()
            body = r.json()
            batch = body.get("webcams", [])
            if not batch:
                break
            for cam in batch:
                if cam.get("status") != "active" or cam["webcamId"] in seen:
                    continue
                if cam.get("location", {}).get("country_code") != "CH":
                    continue
                seen.add(cam["webcamId"])
                cams.append(cam)
            offset += PAGE_SIZE
            if offset >= body.get("total", 0):
                break
        print(f"canton {canton}: {len(cams)} cameras so far", file=sys.stderr)
    return cams[:max_cams] if max_cams else cams


def download_image(url):
    r = requests.get(url, timeout=30)
    r.raise_for_status()
    return Image.open(io.BytesIO(r.content)).convert("RGB")


class SkyClassifier:
    """Zero-shot CLIP classifier over the LABELS prompts."""

    def __init__(self):
        import open_clip
        import torch

        self.torch = torch
        self.model, _, self.preprocess = open_clip.create_model_and_transforms(MODEL, pretrained=PRETRAINED)
        self.model.eval()
        tokenizer = open_clip.get_tokenizer(MODEL)
        self.names = list(LABELS)
        with torch.no_grad():
            text = self.model.encode_text(tokenizer([LABELS[n][0] for n in self.names]))
            self.text = text / text.norm(dim=-1, keepdim=True)

    def __call__(self, img):
        with self.torch.no_grad():
            feats = self.model.encode_image(self.preprocess(img).unsqueeze(0))
            feats = feats / feats.norm(dim=-1, keepdim=True)
            probs = (100.0 * feats @ self.text.T).softmax(dim=-1)[0]
        i = int(probs.argmax())
        return self.names[i], float(probs[i])


def is_night(lat, lon, when):
    return elevation(Observer(lat, lon), when) < 0


def fetch_altitude(lat, lon):
    easting, northing = WGS84_TO_LV95.transform(lat, lon)
    r = requests.get(HEIGHT_API, params={"easting": easting, "northing": northing}, timeout=30)
    r.raise_for_status()
    return float(r.json()["height"])


def fetch_altitudes(cams):
    def safe(cam):
        loc = cam["location"]
        try:
            return str(cam["webcamId"]), fetch_altitude(loc["latitude"], loc["longitude"])
        except Exception as exc:
            print(f"altitude failed for {cam['webcamId']}: {exc}", file=sys.stderr)
            return str(cam["webcamId"]), None

    with ThreadPoolExecutor(max_workers=8) as pool:
        return dict(pool.map(safe, cams))


def build_record(cam, classifier, now, altitude):
    loc = cam["location"]
    lat, lon = loc["latitude"], loc["longitude"]
    cam_id = str(cam["webcamId"])
    captured = dt.datetime.fromisoformat(cam["lastUpdatedOn"].replace("Z", "+00:00"))
    stale = now - captured > STALE_AFTER

    record = {
        "id": cam_id,
        "name": cam["title"],
        "lat": lat,
        "lon": lon,
        "altitude": altitude,
        "region": loc.get("region"),
        "captured_at": captured.isoformat(),
        "stale": stale,
        "thumb": None,
        "url": f"https://www.windy.com/webcams/{cam_id}",
    }

    try:
        img = download_image(cam["images"]["current"]["preview"])
        THUMBS.mkdir(parents=True, exist_ok=True)
        img.save(THUMBS / f"{cam_id}.jpg", "JPEG", quality=80)
        record["thumb"] = f"thumbs/{cam_id}.jpg"
    except Exception as exc:
        print(f"image failed for {cam_id}: {exc}", file=sys.stderr)
        record.update(label=UNKNOWN[0], icon=UNKNOWN[1], sun=False, confidence=0.0)
        return record

    if is_night(lat, lon, now):
        label, icon, sun = NIGHT
        confidence = 1.0
    else:
        label, confidence = classifier(img)
        if confidence < UNSURE_BELOW:
            label, icon, sun = "unsure", UNKNOWN[1], False
        else:
            _, icon, sun = LABELS[label]

    record.update(label=label, icon=icon, sun=sun, confidence=round(confidence, 2))
    return record


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--limit", type=int, default=None, help="max cameras to process (default: all)")
    args = parser.parse_args()

    api_key = os.environ["WINDY_API_KEY"]
    now = dt.datetime.now(dt.timezone.utc)

    cams = fetch_cameras(api_key, args.limit)
    print(f"fetched {len(cams)} active Swiss cameras", file=sys.stderr)

    classifier = SkyClassifier()
    altitudes = fetch_altitudes(cams)
    print(f"fetched altitudes for {sum(v is not None for v in altitudes.values())} cameras", file=sys.stderr)
    records = []
    for cam in cams:
        try:
            records.append(build_record(cam, classifier, now, altitudes.get(str(cam["webcamId"]))))
        except Exception as exc:
            print(f"skipping camera {cam.get('webcamId')}: {exc}", file=sys.stderr)

    DATA.mkdir(parents=True, exist_ok=True)
    status = {"generated_at": now.isoformat(), "count": len(records), "cameras": records}
    (DATA / "status.json").write_text(json.dumps(status, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"wrote {len(records)} cameras to {DATA / 'status.json'}", file=sys.stderr)


if __name__ == "__main__":
    main()

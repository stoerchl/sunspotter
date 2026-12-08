# SunSpotter

Shows which Swiss webcams currently see sun, cloud, fog, rain, or snow.

## How it works

- `collector/collect.py` fetches all active Swiss cameras from the Windy Webcams API (one query per canton, since the API caps offsets at 1000), downloads each camera's current preview image, classifies the sky with zero-shot CLIP, and writes `site/data/status.json` and `site/thumbs/*.jpg`.
- Cameras are marked as night when the sun is below the horizon, and as stale when the image is older than 3 hours. Each camera's altitude comes from the swisstopo height API.
- `site/` is a static Leaflet page: a marker per camera, a popup with the thumbnail, and a "Nearest sun" search that geocodes an address via the swisstopo API. It also estimates the fog ceiling from nearby cameras (sunny/partly cloudy above, fog/overcast below), saves favourites in localStorage, and shows a banner when the data is more than 1 hour old.
- `.github/workflows/collect-and-deploy.yml` runs the collector hourly at minute 17, only between 06:17 and 20:17 Europe/Zurich time (nights are skipped since the images are dark), and deploys `site/` to GitHub Pages. Pushes to `main` always deploy.

## Setup

1. Create a Windy API key and add it as the repository secret `WINDY_API_KEY`.
2. In repository settings, set Pages to deploy from GitHub Actions.
3. Run the workflow manually once, or wait for the schedule.

## Local run

```powershell
cd collector
python -m venv .venv
.\.venv\Scripts\pip install torch --index-url https://download.pytorch.org/whl/cpu
.\.venv\Scripts\pip install -r requirements.txt
$env:WINDY_API_KEY = "<your key>"
.\.venv\Scripts\python collect.py
```

Then serve `site/` with any static server, e.g. `python -m http.server -d site`.

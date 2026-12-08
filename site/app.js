const isPhone = window.matchMedia("(max-width: 600px)").matches;
const map = L.map("map").setView([46.8, 8.2], isPhone ? 8 : 9);
L.tileLayer(
  "https://wmts.geo.admin.ch/1.0.0/ch.swisstopo.pixelkarte-grau/default/current/3857/{z}/{x}/{y}.jpeg",
  { attribution: "© swisstopo", maxZoom: 18 }
).addTo(map);

map.on("popupopen", (e) => {
  setTimeout(() => {
    const popup = e.popup.getElement();
    if (!popup) return;
    const popupTop = popup.getBoundingClientRect().top;
    const mapTop = map.getContainer().getBoundingClientRect().top;
    if (popupTop < mapTop + 8) map.panBy([0, popupTop - mapTop - 8]);
  }, 400);
});

const cluster = L.markerClusterGroup({ showCoverageOnHover: false });
map.addLayer(cluster);

const statusEl = document.getElementById("status");
const markersByCamId = new Map();
const entries = [];
let cameras = [];
let addressMarker = null;
let favouritesOnly = false;
let listMode = false;
let searchOrigin = null;
let userLocation = null;
let defaultStatus = "";
const listEl = document.getElementById("list-view");
const mapEl = document.getElementById("map");
const FAVOURITES_KEY = "sunspotter.favourites";
const favourites = new Set(JSON.parse(localStorage.getItem(FAVOURITES_KEY) || "[]"));
const CLOUDY = new Set(["overcast", "fog"]);
const CLEAR = new Set(["sunny", "partly cloudy"]);
const STALE_DATA_MS = 3 * 60 * 60 * 1000;

function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[c]);
}

function cameraHtml(cam) {
  const time = new Date(cam.captured_at).toLocaleString("en-GB", { timeZone: "Europe/Zurich" });
  const image = cam.thumb
    ? `<img src="${escapeHtml(cam.thumb)}" alt="${escapeHtml(cam.name)}" width="400">`
    : "<em>No image available</em>";
  const stale = cam.stale ? ` <span class="stale">(stale)</span>` : "";
  return `
    <div class="cam">
      <strong>${escapeHtml(cam.name)}</strong><br>
      ${image}
      ${escapeHtml(cam.icon)} ${escapeHtml(cam.label)}${stale}<br>
      Captured: ${escapeHtml(time)}<br>
      <button type="button" class="fav" data-id="${escapeHtml(cam.id)}">${favourites.has(cam.id) ? "★ Saved" : "☆ Save"}</button>
      <a href="${escapeHtml(cam.url)}" target="_blank" rel="noopener">View on Windy</a>
    </div>`;
}

function popupHtml(group) {
  return `<div class="popup">${group.map(cameraHtml).join("<hr>")}</div>`;
}

function iconFor(group) {
  const best = group.find((c) => c.sun && !c.stale) || group[0];
  const badge = group.length > 1 ? `<span class="badge">${group.length}</span>` : "";
  return L.divIcon({
    html: `<span class="marker">${escapeHtml(best.icon)}</span>${badge}`,
    className: "",
    iconSize: [32, 32],
    iconAnchor: [16, 16],
  });
}

function groupByLocation(list) {
  // Cameras within 100 m share one marker; this prevents the cluster from zooming endlessly.
  const groups = [];
  for (const cam of list) {
    const group = groups.find((g) => distanceKm(g[0].lat, g[0].lon, cam.lat, cam.lon) < 0.1);
    if (group) group.push(cam);
    else groups.push([cam]);
  }
  return groups;
}

function distanceKm(lat1, lon1, lat2, lon2) {
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 6371 * 2 * Math.asin(Math.sqrt(a));
}

function renderCameras(data) {
  cameras = data.cameras;
  for (const group of groupByLocation(cameras)) {
    const lat = group.reduce((sum, c) => sum + c.lat, 0) / group.length;
    const lon = group.reduce((sum, c) => sum + c.lon, 0) / group.length;
    const marker = L.marker([lat, lon], { icon: iconFor(group) }).bindPopup(popupHtml(group), {
      autoPanPaddingTopLeft: [16, 110],
      autoPanPaddingBottomRight: [16, 16],
    });
    for (const cam of group) markersByCamId.set(cam.id, marker);
    entries.push({ marker, group });
  }
  applyFilter();

  const sunny = cameras.filter((c) => c.sun && !c.stale).length;
  const generated = new Date(data.generated_at);
  const updated = generated.toLocaleString("en-GB", { timeZone: "Europe/Zurich" });
  defaultStatus = `${cameras.length} cameras, ${sunny} showing sun. Updated ${updated}.`;
  statusEl.textContent = defaultStatus;
  if (Date.now() - generated.getTime() > STALE_DATA_MS) {
    document.getElementById("stale-banner").hidden = false;
  }
}

function applyFilter() {
  cluster.clearLayers();
  for (const { marker, group } of entries) {
    if (!favouritesOnly || group.some((c) => favourites.has(c.id))) cluster.addLayer(marker);
  }
}

function toggleFavourite(button) {
  const id = button.dataset.id;
  if (favourites.has(id)) favourites.delete(id);
  else favourites.add(id);
  localStorage.setItem(FAVOURITES_KEY, JSON.stringify([...favourites]));
  button.textContent = favourites.has(id) ? "★ Saved" : "☆ Save";
}

function fogCeilingEstimate(lat, lon) {
  const points = cameras
    .filter((c) => c.altitude != null && !c.stale && distanceKm(lat, lon, c.lat, c.lon) <= 25)
    .filter((c) => CLOUDY.has(c.label) || CLEAR.has(c.label))
    .map((c) => ({ alt: c.altitude, clear: CLEAR.has(c.label) }));
  if (points.filter((p) => p.clear).length < 2 || points.filter((p) => !p.clear).length < 2) return null;

  // Find the altitude threshold that best separates clear cameras (above) from cloudy ones (below).
  const altitudes = [...new Set(points.map((p) => p.alt))].sort((a, b) => a - b);
  let best = { threshold: null, correct: -1 };
  for (const threshold of altitudes) {
    const correct = points.filter((p) => (p.alt >= threshold) === p.clear).length;
    if (correct > best.correct) best = { threshold, correct };
  }
  const agreement = best.correct / points.length;
  const edge = best.threshold === altitudes[0] || best.threshold === altitudes[altitudes.length - 1];
  if (edge || agreement < 0.7) return null;
  // The true boundary lies between the highest cloudy camera and the lowest clear one.
  const index = altitudes.indexOf(best.threshold);
  const midpoint = (altitudes[index - 1] + best.threshold) / 2;
  return { ceiling: Math.round(midpoint / 50) * 50, count: points.length };
}

async function findNearestSun(event) {
  event.preventDefault();
  const query = document.getElementById("address").value.trim();
  if (!query) return;

  statusEl.textContent = "Looking up address…";
  const url = "https://api3.geo.admin.ch/rest/services/api/SearchServer?" +
    new URLSearchParams({ searchText: query, type: "locations", origins: "address", sr: "4326", limit: "1" });
  const hit = (await (await fetch(url)).json()).results?.[0];
  if (!hit) {
    statusEl.textContent = "Address not found in Switzerland.";
    return;
  }
  const { lat, lon } = hit.attrs;
  searchOrigin = { lat, lon, label: query };
  if (listMode) await setListMode(false);

  if (addressMarker) map.removeLayer(addressMarker);
  addressMarker = L.marker([lat, lon], {
    icon: L.divIcon({ html: '<span class="marker">📍</span>', className: "", iconSize: [32, 32], iconAnchor: [16, 32] }),
  }).addTo(map);

  const fog = fogCeilingEstimate(lat, lon);
  const fogText = fog
    ? `Estimated fog ceiling nearby: ~${fog.ceiling} m (from ${fog.count} cameras).`
    : "Not enough data for a fog-ceiling estimate nearby.";

  const sunny = cameras.filter((c) => c.sun && !c.stale);
  if (sunny.length === 0) {
    map.setView([lat, lon], 12);
    statusEl.textContent = `No camera currently shows sun. Showing cameras around this address. ${fogText}`;
    return;
  }
  const nearest = sunny.reduce((best, c) =>
    distanceKm(lat, lon, c.lat, c.lon) < distanceKm(lat, lon, best.lat, best.lon) ? c : best
  );
  const km = distanceKm(lat, lon, nearest.lat, nearest.lon).toFixed(1);

  const marker = markersByCamId.get(nearest.id);
  map.setView([nearest.lat, nearest.lon], 12);
  cluster.zoomToShowLayer(marker, () => marker.openPopup());
  statusEl.textContent = `Nearest sunny camera: ${nearest.name} (${km} km away). ${fogText}`;
}

document.getElementById("search-form").addEventListener("submit", findNearestSun);

document.getElementById("fav-filter").addEventListener("click", (event) => {
  favouritesOnly = !favouritesOnly;
  event.currentTarget.classList.toggle("active", favouritesOnly);
  applyFilter();
});

function distanceLabel(km) {
  return km < 1 ? `${Math.round(km * 1000)} m` : `${km.toFixed(1)} km`;
}

function locate() {
  return new Promise((resolve) => {
    if (!navigator.geolocation) return resolve(null);
    navigator.geolocation.getCurrentPosition(
      (pos) => resolve({ lat: pos.coords.latitude, lon: pos.coords.longitude, label: "your location" }),
      () => resolve(null),
      { timeout: 8000, maximumAge: 600000 }
    );
  });
}

async function listOrigin() {
  if (searchOrigin) return searchOrigin;
  if (!userLocation) userLocation = await locate();
  if (userLocation) return userLocation;
  const center = map.getCenter();
  return { lat: center.lat, lon: center.lng, label: "map centre" };
}

function renderSunnyList(origin) {
  const sunny = origin
    ? cameras
      .filter((c) => c.sun && !c.stale)
      .map((cam) => ({ cam, km: distanceKm(origin.lat, origin.lon, cam.lat, cam.lon) }))
      .sort((a, b) => a.km - b.km)
      .slice(0, 50)
    : [];

  listEl.innerHTML = sunny.length
    ? `<ul>${sunny.map(({ cam, km }) => `
        <li><button type="button" class="sunny-item" data-id="${escapeHtml(cam.id)}">
          <span class="icon">${escapeHtml(cam.icon)}</span>
          <span><strong>${escapeHtml(cam.name)}</strong><br>
          <small>${escapeHtml(distanceLabel(km))} from ${escapeHtml(origin.label)}</small></span>
        </button></li>`).join("")}</ul>`
    : `<p class="empty">No camera shows sun right now.</p>`;
  statusEl.textContent = sunny.length
    ? `${sunny.length} sunny cameras (nearest 50), sorted by distance from ${origin.label}.`
    : "No camera shows sun right now.";
}

async function setListMode(on) {
  listMode = on;
  document.getElementById("sunny-view").classList.toggle("active", on);
  listEl.hidden = !on;
  mapEl.hidden = on;
  if (on) {
    const hasSunny = cameras.some((c) => c.sun && !c.stale);
    renderSunnyList(hasSunny ? await listOrigin() : null);
  } else {
    statusEl.textContent = defaultStatus;
    map.invalidateSize();
  }
}

document.getElementById("sunny-view").addEventListener("click", () => setListMode(!listMode));

listEl.addEventListener("click", (event) => {
  const item = event.target.closest(".sunny-item");
  if (!item) return;
  const cam = cameras.find((c) => c.id === item.dataset.id);
  if (favouritesOnly) {
    favouritesOnly = false;
    document.getElementById("fav-filter").classList.remove("active");
    applyFilter();
  }
  setListMode(false);
  const marker = markersByCamId.get(cam.id);
  map.setView([cam.lat, cam.lon], 14);
  cluster.zoomToShowLayer(marker, () => marker.openPopup());
});

document.addEventListener("click", (event) => {
  const button = event.target.closest(".fav");
  if (button) toggleFavourite(button);
});

fetch("data/status.json")
  .then((r) => {
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return r.json();
  })
  .then(renderCameras)
  .catch((err) => {
    statusEl.textContent = `Could not load camera data (${err.message}).`;
  });

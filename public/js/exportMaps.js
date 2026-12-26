/**
 * Walkish — 1-Click Export to Google Maps (.kml) & Multi-Stop Walking Routes
 * - Generates valid KML 2.2 files for Google My Maps / Apple Maps / Organic Maps
 * - Separate folders for "Where You're Staying" and each chronological Day
 * - Builds multi-stop Google Maps walking direction URLs (up to 9 stops per day)
 */

import { showToast } from "./state.js";

export function escapeXml(str) {
  return String(str ?? "")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function hasValidCoords(p) {
  if (!p || p.approx_location || p.coord_outlier) return false;
  const lat = Number(p.lat);
  const lon = Number(p.lon);
  return Number.isFinite(lat) && Number.isFinite(lon) && !(Math.abs(lat) < 1e-5 && Math.abs(lon) < 1e-5);
}

function slugifyFilename(str) {
  return String(str || "trip")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "") || "trip";
}

function getStyleUrlForPlace(place) {
  if (place.category === "hotel" || place.customCategory === "stay") return "#walkishStay";
  if (place.category === "restaurant" || place.category === "dining") return "#walkishDining";
  return "#walkishSight";
}

function formatStopDescription(place, { slot = "", note = "", nights = null } = {}) {
  const lines = [];
  if (slot) lines.push(`Time Slot: ${slot}`);
  if (nights !== null) {
    const rate = Number(place.est_cost_usd || 0);
    lines.push(`Stay: ${nights} ${nights === 1 ? "night" : "nights"}${rate > 0 ? ` (~$${rate}/nt · $${(rate * nights).toLocaleString()} est.)` : ""}`);
  } else {
    const cost = Number(place.est_cost_usd || 0);
    if (place.cuisine_or_type) lines.push(`Type: ${place.cuisine_or_type}`);
    lines.push(`Est. Spend: ${cost > 0 ? `$${Math.round(cost)}` : "Free"}`);
  }
  if (place.address) lines.push(`Address: ${place.address}`);
  if (note) lines.push(`Note: ${note}`);
  const socialUrl = place.social?.top_mentions?.[0]?.url;
  const linkUrl = socialUrl || place.url;
  if (linkUrl && /^https?:\/\//i.test(linkUrl)) {
    lines.push(`Link: ${linkUrl}`);
  }
  return lines.join("\n");
}

function buildPlacemarkXml(place, descText, namePrefix = "") {
  const lon = Number(place.lon).toFixed(6);
  const lat = Number(place.lat).toFixed(6);
  const fullName = namePrefix ? `${namePrefix}${place.name}` : place.name;
  return `      <Placemark>
        <name>${escapeXml(fullName)}</name>
        <description>${escapeXml(descText)}</description>
        <styleUrl>${getStyleUrlForPlace(place)}</styleUrl>
        <Point>
          <coordinates>${lon},${lat},0</coordinates>
        </Point>
      </Placemark>`;
}

export function buildWalklistKml({ title, citySlug, stays = [], days = [], getDayStops, getStayNights }) {
  let exportedCount = 0;
  let skippedCount = 0;

  const folders = [];

  // 1. "Where You're Staying" Folder
  const stayPlacemarks = [];
  for (const stay of stays) {
    if (!hasValidCoords(stay)) {
      skippedCount++;
      continue;
    }
    const nts = typeof getStayNights === "function" ? getStayNights(stay.id) : 1;
    const desc = formatStopDescription(stay, { nights: nts });
    stayPlacemarks.push(buildPlacemarkXml(stay, desc));
    exportedCount++;
  }
  if (stayPlacemarks.length) {
    folders.push(`    <Folder>
      <name>Where You&apos;re Staying</name>
${stayPlacemarks.join("\n")}
    </Folder>`);
  }

  // 2. Chronological Day Folders (Day 1..N)
  for (const day of days) {
    const orderedStops = typeof getDayStops === "function" ? getDayStops(day) : [];
    const dayPlacemarks = [];
    let stopNum = 0;
    for (const { place, meta, slot } of orderedStops) {
      if (!hasValidCoords(place)) {
        skippedCount++;
        continue;
      }
      stopNum++;
      const desc = formatStopDescription(place, { slot, note: meta?.note || "" });
      dayPlacemarks.push(buildPlacemarkXml(place, desc, `${stopNum}. `));
      exportedCount++;
    }
    if (dayPlacemarks.length) {
      const folderName = day.theme ? `${day.label} — ${day.theme}` : day.label;
      folders.push(`    <Folder>
      <name>${escapeXml(folderName)}</name>
${dayPlacemarks.join("\n")}
    </Folder>`);
    }
  }

  const docName = title || "Walkish Trip";
  const kml = `<?xml version="1.0" encoding="UTF-8"?>
<kml xmlns="http://www.opengis.net/kml/2.2">
  <Document>
    <name>${escapeXml(docName)}</name>
    <description>${escapeXml("Exported from Walkish — Map every city worth walking.")}</description>
    <Style id="walkishStay">
      <IconStyle><color>ff404d1e</color><scale>1.1</scale></IconStyle>
    </Style>
    <Style id="walkishDining">
      <IconStyle><color>ff336ae8</color><scale>1.05</scale></IconStyle>
    </Style>
    <Style id="walkishSight">
      <IconStyle><color>ffb85825</color><scale>1.05</scale></IconStyle>
    </Style>
${folders.join("\n")}
  </Document>
</kml>
`;

  const slug = slugifyFilename(citySlug || docName.split(",")[0] || "trip");
  const filename = `walkish-${slug}-trip.kml`;
  return { kml, filename, exportedCount, skippedCount };
}

export function downloadWalklistKml(args) {
  const { kml, filename, exportedCount, skippedCount } = buildWalklistKml(args);
  if (exportedCount === 0) {
    showToast("Add at least one geocoded stay or stop to export a KML map.");
    return { kml, filename, exportedCount, skippedCount };
  }

  const blob = new Blob([kml], { type: "application/vnd.google-earth.kml+xml;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1500);

  const skipNote = skippedCount > 0 ? ` (${skippedCount} without GPS skipped)` : "";
  showToast(`Exported ${exportedCount} ${exportedCount === 1 ? "stop" : "stops"} to ${filename}${skipNote}`);
  return { kml, filename, exportedCount, skippedCount };
}

/**
 * Build a multi-stop Google Maps walking route URL (up to 9 stops: optional Stay Anchor + Day stops).
 */
export function buildDayGoogleMapsUrl(day, stays = [], getDayStops) {
  const points = [];
  const primaryStay = (stays || []).find(hasValidCoords);
  if (primaryStay) {
    points.push({ lat: Number(primaryStay.lat), lon: Number(primaryStay.lon), name: primaryStay.name });
  }

  const ordered = typeof getDayStops === "function" ? getDayStops(day) : [];
  for (const item of ordered) {
    if (points.length >= 9) break;
    if (hasValidCoords(item.place)) {
      points.push({ lat: Number(item.place.lat), lon: Number(item.place.lon), name: item.place.name });
    }
  }

  if (points.length === 0) {
    return { url: "", count: 0 };
  }
  if (points.length === 1) {
    return {
      url: `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(`${points[0].lat},${points[0].lon}`)}`,
      count: 1
    };
  }

  const origin = `${points[0].lat},${points[0].lon}`;
  const destination = `${points[points.length - 1].lat},${points[points.length - 1].lon}`;
  const mid = points.slice(1, -1).map((pt) => `${pt.lat},${pt.lon}`);
  let url = `https://www.google.com/maps/dir/?api=1&origin=${encodeURIComponent(origin)}&destination=${encodeURIComponent(destination)}&travelmode=walking`;
  if (mid.length) {
    url += `&waypoints=${encodeURIComponent(mid.join("|"))}`;
  }
  return { url, count: points.length };
}

export function openDayInGoogleMaps(day, stays, getDayStops) {
  const { url, count } = buildDayGoogleMapsUrl(day, stays, getDayStops);
  if (!url) {
    showToast(`Add geocoded stops to ${day?.label || "this day"} to open a walking route.`);
    return null;
  }
  window.open(url, "_blank", "noopener,noreferrer");
  return url;
}

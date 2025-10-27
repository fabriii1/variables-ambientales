// js/todos.js — Panel combinado (Firestore + opción en vivo Open-Meteo)

import { db } from './firebase-init.js';
import {
  collection,
  query,
  orderBy,
  where,
  limit,
  getDocs,
  Timestamp,       // ⬅️ usamos Timestamp para comparar correctamente en Firestore
} from "https://www.gstatic.com/firebasejs/9.22.1/firebase-firestore.js";

// Utilidades de Open-Meteo (en vivo por geolocalización / provincias)
import { fetchOpenMeteoRange, PROVINCES } from './openmeteo_live.js';

let tempChart, humChart, uvChart;
const LIVE_SENSOR_ID = "__geo_live__"; // opción especial: datos en vivo

// ---------- helpers UI / formato ----------
const $ = (id) => document.getElementById(id);
const pad2 = (n) => String(n).padStart(2, "0");
const fmtYMD = (d) => `${d.getFullYear()}-${pad2(d.getMonth()+1)}-${pad2(d.getDate())}`;

const toLocalHM = (d) => d.toLocaleString("es-CR", { hour12: false, hour: "2-digit", minute: "2-digit" });

const mean = (arr) => {
  const v = arr.map(Number).filter((x) => Number.isFinite(x));
  return v.length ? v.reduce((a,b)=>a+b,0) / v.length : NaN;
};

function destroyChart(chart) { if (chart) chart.destroy(); }

// Un set básico de opciones para que se vean bien en dark/light
function buildLineChart(canvasId, labels, data, label) {
  const el = $(canvasId);
  if (!el || !window.Chart) return null;

  return new Chart(el.getContext("2d"), {
    type: "line",
    data: {
      labels,
      datasets: [{
        label,
        data,
        fill: false,
        tension: 0.25,
        pointRadius: 2,
        borderWidth: 2
      }]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      interaction: { mode: 'index', intersect: false },
      scales: {
        x: { ticks: { maxRotation: 0, autoSkip: true } },
        y: { beginAtZero: false }
      },
      plugins: {
        legend: { display: true },
        tooltip: { callbacks: { label: (ctx) => `${ctx.dataset.label}: ${ctx.parsed.y}` } }
      }
    }
  });
}

// ---------- URL params (sensor / fechas) ----------
function getUrlParams() {
  const u = new URLSearchParams(location.search);
  return {
    sensor: u.get('sensor') || '',
    from:   u.get('from')   || '',
    to:     u.get('to')     || ''
  };
}

// ---------- Sensores ----------
async function fillSensors() {
  const sel = $("sensorSel");
  sel.innerHTML = "";

  // 1) Opción en vivo
  const optLive = document.createElement("option");
  optLive.value = LIVE_SENSOR_ID;
  optLive.textContent = "Ubicación precisa (en vivo)";
  sel.appendChild(optLive);

  // 2) Sensores (colecciones) en Firestore
  const sensorsSnap = await getDocs(collection(db, "envReadings"));
  const sensors = sensorsSnap.docs.map((d) => ({ id: d.id, ...(d.data()||{}) }));
  sensors.sort((a,b) => (a.name||a.id).localeCompare(b.name||b.id));

  sensors.forEach((s) => {
    const opt = document.createElement("option");
    opt.value = s.id;
    opt.textContent = s.name ? `${s.name} (${s.id})` : s.id;
    sel.appendChild(opt);
  });

  // fallback mínimo
  if (!sensors.length) {
    const opt = document.createElement("option");
    opt.value = "sensor_001";
    opt.textContent = "sensor_001";
    sel.appendChild(opt);
  }

  return [LIVE_SENSOR_ID, ...sensors.map(s => s.id)];
}

// ---------- Rango por defecto ----------
async function getMinMax(sensorId) {
  const colRef = collection(db, "envReadings", sensorId, "readings");
  const qMin = query(colRef, orderBy("timestamp", "asc"),  limit(1));
  const qMax = query(colRef, orderBy("timestamp", "desc"), limit(1));

  const [sMin, sMax] = await Promise.all([getDocs(qMin), getDocs(qMax)]);
  const minDoc = sMin.docs[0], maxDoc = sMax.docs[0];
  if (!minDoc || !maxDoc) return null;

  const min = minDoc.data().timestamp?.toDate?.() ?? new Date(minDoc.data().timestamp);
  const max = maxDoc.data().timestamp?.toDate?.() ?? new Date(maxDoc.data().timestamp);
  return { min, max };
}

function setDefaultDatesLast7() {
  const today = new Date();
  const d7 = new Date(); d7.setDate(today.getDate() - 6);
  $("from").value = fmtYMD(d7);
  $("to").value   = fmtYMD(today);
}

async function setDefaultRangeForSensor(sensorId) {
  if (sensorId === LIVE_SENSOR_ID) {
    setDefaultDatesLast7();
    return;
  }
  const mm = await getMinMax(sensorId);
  if (mm) {
    const { max } = mm;
    const d7 = new Date(max); d7.setDate(max.getDate() - 6);
    $("from").value = fmtYMD(d7);
    $("to").value   = fmtYMD(max);
  } else {
    setDefaultDatesLast7();
  }
}

// ---------- Lectura Firestore ----------
async function fetchRange(sensorId, fromYMD, toYMD) {
  // ⬇️ Usar Timestamp en los filtros evita desajustes con campos Timestamp en Firestore
  const from = Timestamp.fromDate(new Date(`${fromYMD}T00:00:00`));
  const to   = Timestamp.fromDate(new Date(`${toYMD}T23:59:59`));

  const colRef = collection(db, "envReadings", sensorId, "readings");
  const qy = query(
    colRef,
    orderBy("timestamp", "asc"),      // mismo campo que los rangos
    where("timestamp", ">=", from),
    where("timestamp", "<=", to)
  );
  const snap = await getDocs(qy);

  const rows = [];
  snap.forEach((doc) => {
    const x = doc.data();
    rows.push({
      ts: x.timestamp?.toDate ? x.timestamp.toDate() : new Date(x.timestamp),
      temperature_c: Number(x.temperature_c),
      humidity_rel:  Number(x.humidity_rel),
      uv_index:      Number(x.uv_index)
    });
  });
  return rows;
}

// ---------- Render común (charts + promedios) ----------
function renderAll(rows) {
  const labels = rows.map(r => toLocalHM(r.ts));
  const temps  = rows.map(r => r.temperature_c);
  const hums   = rows.map(r => r.humidity_rel);
  const uvs    = rows.map(r => r.uv_index);

  destroyChart(tempChart); destroyChart(humChart); destroyChart(uvChart);

  tempChart = buildLineChart("chartTemp", labels, temps, "Temperatura (°C)");
  humChart  = buildLineChart("chartHum",  labels, hums,  "Humedad relativa (%)");
  uvChart   = buildLineChart("chartUV",   labels, uvs,   "Índice UV");

  $("tAvg").textContent = Number.isFinite(mean(temps)) ? mean(temps).toFixed(2) : "--";
  $("hAvg").textContent = Number.isFinite(mean(hums))  ? mean(hums).toFixed(2)  : "--";
  $("uAvg").textContent = Number.isFinite(mean(uvs))   ? mean(uvs).toFixed(2)   : "--";
}

// ---------- Cargas ----------
async function loadFromFirestore() {
  const sensorId = $("sensorSel").value || "sensor_001";
  const fromYMD  = $("from").value;
  const toYMD    = $("to").value;

  const rows = await fetchRange(sensorId, fromYMD, toYMD);
  if (!rows.length) {
    alert("Sin datos en el rango seleccionado. Ajusta las fechas.");
    return;
  }
  renderAll(rows);
}

async function loadFromLive() {
  const fromYMD = $("from").value;
  const toYMD   = $("to").value;

  const fetchFor = (lat, lon) => fetchOpenMeteoRange({ lat, lon, from: fromYMD, to: toYMD });

  const rows = await new Promise((resolve) => {
    if (!navigator.geolocation) {
      const sj = PROVINCES[0]; // fallback San José
      fetchFor(sj.lat, sj.lon).then(resolve);
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (pos) => fetchFor(pos.coords.latitude, pos.coords.longitude).then(resolve),
      (err) => { console.warn("Geo error:", err); const sj = PROVINCES[0]; fetchFor(sj.lat, sj.lon).then(resolve); },
      { enableHighAccuracy: true, timeout: 10000, maximumAge: 300000 }
    );
  });

  if (!rows.length) {
    alert("Open-Meteo: sin datos para ese rango.");
    return;
  }
  renderAll(rows);
}

// ---------- INIT ----------
async function init() {
  const params = getUrlParams();
  const ids = await fillSensors();            // ['__geo_live__', ...idsFirestore]

  // Preferimos Firestore por defecto:
  // 1) Si ?sensor= y existe -> úsalo
  // 2) Si hay sensores en Firestore -> el primero
  // 3) Si no hay -> en vivo
  if (params.sensor && ids.includes(params.sensor)) {
    $("sensorSel").value = params.sensor;
  } else if (ids.length > 1) {
    $("sensorSel").value = ids[1];           // primer sensor real
  } else {
    $("sensorSel").value = LIVE_SENSOR_ID;
  }

  // Fechas iniciales
  if (params.from && params.to) {
    $("from").value = params.from;
    $("to").value   = params.to;
  } else {
    await setDefaultRangeForSensor($("sensorSel").value);
  }

  // Eventos
  $("btnLoad").addEventListener("click", async () => {
    if ($("sensorSel").value === LIVE_SENSOR_ID) await loadFromLive();
    else await loadFromFirestore();
  });

  $("sensorSel").addEventListener("change", async () => {
    const id = $("sensorSel").value;
    await setDefaultRangeForSensor(id);
    if (id === LIVE_SENSOR_ID) await loadFromLive();
    else await loadFromFirestore();
  });

  // Primera carga según selección actual
  if ($("sensorSel").value === LIVE_SENSOR_ID) await loadFromLive();
  else await loadFromFirestore();
}

window.addEventListener("DOMContentLoaded", init);

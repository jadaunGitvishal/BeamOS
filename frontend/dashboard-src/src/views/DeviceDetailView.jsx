import { useCallback, useEffect, useState } from "react";
import { useParams } from "react-router-dom";
import { useApi } from "../hooks/useApi";
import { usePeriod } from "../hooks/usePeriod";
import { useBreadcrumb } from "../hooks/useBreadcrumb";
import { useToast } from "../hooks/useToast";
import { useSession } from "../hooks/useSession";
import { can } from "../lib/permissions"; // Ref 38: rendering switch gate (advisory; server re-checks)
import { apiFetch, UnauthenticatedError, unauthenticated } from "../lib/api";
import { n0, periodWindow, periodLabel, isoDateOnly, fmtCoords, fmtDate, osmUrl, timeAgo } from "../lib/format";
import { isWeakSignal } from "../lib/risk";
import { buildStatusStrip } from "../lib/transmissionStrip";
import StatTile from "../components/StatTile";
import StatusTag from "../components/StatusTag";
import TransmissionStrip from "../components/TransmissionStrip";
import { DetailScreenshot } from "../components/DeviceScreenshot";
import AuditTrail from "../components/AuditTrail";
import StatusHeatmap from "../components/StatusHeatmap";
import FieldVisits from "../components/FieldVisits";
import TelemetryHistory from "../components/TelemetryHistory";
import NetworkUsageHistory from "../components/NetworkUsageHistory";

// Ref 50: remote Screen off / Screen on via POST /api/devices/:id/command (REST, so
// the dashboard needs no Socket.IO client). The server write-gates it (viewers get
// 403) and, if the device is offline, holds the command in a short-lived queue.
const COMMAND_LABELS = { screen_off: "Screen off", screen_on: "Screen on", clear_cache: "Clear cache" };

async function sendDeviceCommand(deviceId, type) {
  const resp = await fetch(`/api/devices/${encodeURIComponent(deviceId)}/command`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${localStorage.getItem("token")}`,
    },
    body: JSON.stringify({ type }),
  });
  if (resp.status === 401) throw await unauthenticated(resp);
  const json = await resp.json().catch(() => ({}));
  if (!resp.ok) throw new Error(json.error || `POST -> ${resp.status}`);
  return json;
}

function ScreenControls({ d }) {
  const { toast } = useToast();
  const [sending, setSending] = useState(null);

  async function send(type) {
    const label = COMMAND_LABELS[type];
    if (type === "clear_cache" && !window.confirm(`Delete the stored files that ${d.name}'s playlists don't need? Playback goes on.`)) return;
    setSending(type);
    try {
      const r = await sendDeviceCommand(d.id, type);
      if (r.delivered) toast(`${label} sent to ${d.name}`);
      else if (r.queued)
        toast(`${d.name} is offline — ${label} queued; it applies only if the device reconnects within ${r.queue_ttl_seconds}s`);
      else toast(`${d.name} is offline — ${label} was not delivered`);
    } catch (err) {
      toast(`${label} failed: ${err.message || "could not reach the server"}`);
    } finally {
      setSending(null);
    }
  }

  return (
    <div style={{ display: "flex", gap: 8 }}>
      {Object.entries(COMMAND_LABELS)
        // Ref 53: only the Android app stores files it can clear.
        .filter(([type]) => type !== "clear_cache" || (d.android_version && !/^(Web\/|Tizen)/.test(d.android_version)))
        .map(([type, label]) => (
        <button key={type} className="btn" disabled={sending !== null} onClick={() => send(type)}>
          {sending === type ? "Sending…" : label}
        </button>
      ))}
    </div>
  );
}

// Ref 38: Android rendering mode via PUT /api/devices/:id/render-mode. Workspace admins
// only (the server checks and audits every change). Stored on the device row and sent in
// the playlist payload, so an offline screen applies it when it next connects.
async function setRenderMode(deviceId, mode) {
  const resp = await fetch(`/api/devices/${encodeURIComponent(deviceId)}/render-mode`, {
    method: "PUT",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${localStorage.getItem("token")}`,
    },
    body: JSON.stringify({ render_mode: mode }),
  });
  if (resp.status === 401) throw await unauthenticated(resp);
  const json = await resp.json().catch(() => ({}));
  if (!resp.ok) throw new Error(json.error || `PUT -> ${resp.status}`);
  return json;
}

const RENDER_LABELS = { legacy: "Legacy", auto: "Auto (4K rendering)" };

function RenderModeControl({ d }) {
  const { toast } = useToast();
  const [mode, setMode] = useState(d.render_mode === "auto" ? "auto" : "legacy");
  const [saving, setSaving] = useState(false);

  async function change(next) {
    if (next === mode) return;
    const question = next === "auto"
      ? "Switch this screen to the new 4K rendering? It is developed but not yet tested on hardware. The player restarts once to apply it."
      : "Switch this screen back to legacy rendering? The player restarts once to apply it.";
    if (!window.confirm(question)) return;
    setSaving(true);
    try {
      const r = await setRenderMode(d.id, next);
      setMode(r.render_mode);
      toast(r.delivered
        ? `Rendering set to ${RENDER_LABELS[next]}. ${d.name} is restarting its player to apply it.`
        : `Rendering set to ${RENDER_LABELS[next]}. ${d.name} applies it the next time it connects.`);
    } catch (err) {
      toast(`Changing the rendering failed: ${err.message || "could not reach the server"}`);
    } finally {
      setSaving(false);
    }
  }

  return (
    <label
      style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 13 }}
      title="Auto uses the new 4K rendering on Android. It is developed but not yet tested on hardware. Requires workspace admin."
    >
      Rendering
      <select value={mode} disabled={saving} onChange={(e) => change(e.target.value)}>
        {Object.entries(RENDER_LABELS).map(([value, label]) => (
          <option key={value} value={value}>{label}</option>
        ))}
      </select>
    </label>
  );
}

// Ref 46: how full-screen images and videos fit this screen, via PUT /api/devices/:id.
// Applied live on an online screen; an offline one applies it when it next connects.
const FIT_LABELS = { contain: "Whole image", cover: "Fill and crop", fill: "Stretch" };

function FitModeControl({ d }) {
  const { toast } = useToast();
  const [fit, setFit] = useState(FIT_LABELS[d.fit_mode] ? d.fit_mode : "contain");
  const [saving, setSaving] = useState(false);

  async function change(next) {
    setSaving(true);
    try {
      const resp = await fetch(`/api/devices/${encodeURIComponent(d.id)}`, {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${localStorage.getItem("token")}`,
        },
        body: JSON.stringify({ fit_mode: next }),
      });
      if (resp.status === 401) throw await unauthenticated(resp);
      const json = await resp.json().catch(() => ({}));
      if (!resp.ok) throw new Error(json.error || `PUT -> ${resp.status}`);
      setFit(json.fit_mode);
      toast(`Fit set to ${FIT_LABELS[json.fit_mode]}.`);
    } catch (err) {
      toast(`Changing the fit failed: ${err.message || "could not reach the server"}`);
    } finally {
      setSaving(false);
    }
  }

  return (
    <label
      style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 13 }}
      title="How full-screen images and videos fit the screen, on Android and web players. A layout's zones and video walls use their own fit."
    >
      Fit
      <select value={fit} disabled={saving} onChange={(e) => change(e.target.value)}>
        {Object.entries(FIT_LABELS).map(([value, label]) => (
          <option key={value} value={value}>{label}</option>
        ))}
      </select>
    </label>
  );
}

// Ref 31: render one captured hardware field. The device deliberately sends an
// honest marker string ("unavailable (requires Device Owner)", "no SIM hardware",
// …) rather than a blank, so we only dim those and the never-captured (null) case
// — a real value shows normally.
function hwCell(value) {
  if (value === null || value === undefined || value === "") {
    return <dd className="hw-na">Not captured yet</dd>;
  }
  const s = String(value);
  const isMarker = /^(unavailable|no SIM|NO_TELEPHONY|UNKNOWN$)/i.test(s);
  return <dd className={isMarker ? "hw-na" : undefined}>{s}</dd>;
}

function HardwareCard({ d }) {
  const anyCaptured =
    d.hardware_captured_at ||
    [d.manufacturer, d.model, d.mac_address, d.serial_number, d.sim_provider, d.sim_network_status].some(
      (v) => v !== null && v !== undefined && v !== "",
    );
  return (
    <div className="card mt16">
      <div className="ch">
        <h2>Hardware</h2>
        <span className="hint">
          {d.hardware_captured_at
            ? "captured " + timeAgo(d.hardware_captured_at)
            : anyCaptured
              ? "reported by the device"
              : "not reported — device predates this, or hasn’t re-registered"}
        </span>
      </div>
      <dl className="hw-kv">
        <dt>Make</dt>
        {hwCell(d.manufacturer)}
        <dt>Model</dt>
        {hwCell(d.model)}
        <dt>Display size</dt>
        {d.display_size_inches ? <dd>{d.display_size_inches}″ diagonal</dd> : <dd className="hw-na">Unavailable</dd>}
        <dt>Resolution</dt>
        {d.screen_width && d.screen_height ? (
          <dd>
            {d.screen_width}×{d.screen_height}
            {d.render_width && d.render_height && (d.render_width !== d.screen_width || d.render_height !== d.screen_height)
              ? ` (rendering ${d.render_width}×${d.render_height})`
              : ""}
          </dd>
        ) : (
          <dd className="hw-na">Not captured yet</dd>
        )}
        <dt>MAC address</dt>
        {hwCell(d.mac_address)}
        <dt>Serial number</dt>
        {hwCell(d.serial_number)}
        {/* PMI's requirement names "Dongle serial" - this platform treats the
            Android box as the one and only display device, and many signage
            setups colloquially call that box a "streaming dongle", so this
            surfaces the SAME serial_number under that label rather than
            inventing a speculative second hardware-tracking system (no new
            column, no new capture path). Deliberately shares hwCell's exact
            "unavailable"/"Not captured yet" behavior with Serial number above
            - it's the same underlying value, so it must never diverge. If PMI's
            real deployment turns out to have a genuinely separate physical
            dongle, this can be revisited once that's confirmed. */}
        <dt>Dongle serial</dt>
        {hwCell(d.serial_number)}
        <dt>SIM status</dt>
        {hwCell(d.sim_network_status)}
        <dt>SIM provider</dt>
        {hwCell(d.sim_provider)}
        <dt>SIM ICCID</dt>
        {hwCell(d.sim_iccid)}
        <dt>Installed</dt>
        {d.installed_at ? <dd>{fmtDate(d.installed_at)}</dd> : <dd className="hw-na">—</dd>}
        <dt>Warranty expiry</dt>
        {d.warranty_expiry_date ? <dd>{fmtDate(d.warranty_expiry_date)}</dd> : <dd className="hw-na">—</dd>}
      </dl>
    </div>
  );
}

export default function DeviceDetailView() {
  const { id } = useParams();
  const { me } = useSession();
  const { period } = usePeriod();
  const { setDeviceCrumbName } = useBreadcrumb();

  useEffect(() => {
    setDeviceCrumbName(null); // reset to the "Device" placeholder on every id/nav change
  }, [id, setDeviceCrumbName]);

  const fetcher = useCallback(
    async ({ signal }) => {
      const { start, end } = periodWindow(period);
      const startISO = start.toISOString(),
        endISO = end.toISOString();
      // Phase 2 Stage C: the audit trail + heatmap must degrade to null on a 403
      // (or any non-auth failure) so the rest of the detail page still renders.
      const softFail = (e) => {
        if (e instanceof UnauthenticatedError || e.name === "AbortError") throw e;
        return null;
      };
      // devices first — the field-visit list route is keyed by the device's
      // workspace_id, which only the /api/dashboard/devices row carries.
      const devices = await apiFetch("/api/dashboard/devices", { signal });
      const wsId = devices.find((x) => x.id === id)?.workspace_id;
      const [history, uptimeRows, availRows, trail, heatmap, telemetryHistory, networkUsageHistory, visits] = await Promise.all([
        apiFetch(`/api/dashboard/devices/${encodeURIComponent(id)}/status-history?start=${encodeURIComponent(startISO)}&end=${encodeURIComponent(endISO)}`, {
          signal,
        }),
        apiFetch(`/api/dashboard/reports/uptime?device_id=${encodeURIComponent(id)}&start=${encodeURIComponent(startISO)}&end=${encodeURIComponent(isoDateOnly(end))}`, {
          signal,
        }),
        apiFetch(`/api/dashboard/reports/availability?start=${isoDateOnly(start)}&end=${isoDateOnly(end)}`, { signal }),
        apiFetch(`/api/dashboard/devices/${encodeURIComponent(id)}/audit-trail?limit=60`, { signal }).catch(softFail),
        apiFetch(`/api/dashboard/devices/${encodeURIComponent(id)}/status-heatmap?days=7`, { signal }).catch(softFail),
        // Ref 45 Stage B: RAM/CPU/battery-temperature trend charts. Soft-fail like
        // the audit trail/heatmap above so an unexpected error never blanks the
        // rest of the page.
        apiFetch(`/api/dashboard/devices/${encodeURIComponent(id)}/telemetry-history?hours=24`, { signal }).catch(softFail),
        // Ref 44: daily SIM/network data-usage trend. Same soft-fail discipline.
        apiFetch(`/api/dashboard/devices/${encodeURIComponent(id)}/network-usage-history?days=30`, { signal }).catch(softFail),
        // Ref 43 Stage C: field-visit history. Any workspace member can read
        // (Stage A GET routes are canAccessWorkspace-scoped); soft-fail so an
        // unexpected error never blanks the rest of the page.
        wsId
          ? apiFetch(`/api/workspaces/${encodeURIComponent(wsId)}/field-visits?device_id=${encodeURIComponent(id)}`, { signal }).catch(softFail)
          : Promise.resolve(null),
      ]);
      return { devices, history, uptimeRows, availRows, trail, heatmap, telemetryHistory, networkUsageHistory, visits, wsId, start, end };
    },
    [period, id],
  );

  const { data, error } = useApi(fetcher, { pollMs: 15000, deps: [period, id] });

  const device = data?.devices.find((x) => x.id === id);

  useEffect(() => {
    if (device) setDeviceCrumbName(device.name);
  }, [device, setDeviceCrumbName]);

  if (error) {
    return (
      <div className="card">
        <h2>Something went wrong</h2>
        <p style={{ margin: "6px 0 0", fontSize: 12.5, color: "var(--ink2)" }}>{error.message}</p>
      </div>
    );
  }
  if (!data) return <p className="sub">Loading…</p>;
  if (!device) return <h1>Device not found</h1>;

  const d = device;
  // Ref 38: Android screens only (the web player has no rendering modes).
  const showRenderControl = can(me, "devices.render_mode") && !!d.android_version && !String(d.android_version).startsWith("Web/");
  const { history, uptimeRows, availRows, trail, heatmap, telemetryHistory, networkUsageHistory, visits, wsId, start, end } = data;
  const uptimeRow = uptimeRows[0];
  const availRow = availRows.find((a) => a.device_id === id);
  const segs = buildStatusStrip(history, start.getTime(), end.getTime());

  return (
    <>
      <div className="pt">
        <div>
          <h1>{d.name}</h1>
          <p className="sub" style={{ margin: "2px 0 0" }}>
            Device ID <span className="mono">{d.id}</span>
          </p>
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
          <ScreenControls d={d} />
          {can(me, "devices.edit") && <FitModeControl key={d.id} d={d} />}
          {showRenderControl && <RenderModeControl d={d} />}
          <StatusTag status={d.status} />
        </div>
      </div>

      {d.screenshot_path ? (
        <div className="card mt22">
          <div className="ch">
            <h2>Latest screenshot</h2>
            <span className="hint">{d.screenshot_at ? "captured " + new Date(d.screenshot_at * 1000).toLocaleString() : ""}</span>
          </div>
          <DetailScreenshot deviceId={d.id} />
        </div>
      ) : null}

      <div className="grid g4 mt16">
        <StatTile
          label="Battery"
          value={d.battery_level !== null && d.battery_level !== undefined ? d.battery_level + "%" + (d.battery_charging ? " ⚡" : "") : "—"}
          card
        />
        <StatTile
          label="Storage free"
          value={d.storage_free_mb !== null && d.storage_free_mb !== undefined ? n0(d.storage_free_mb) + " MB" : "—"}
          sub={d.storage_total_mb ? "of " + n0(d.storage_total_mb) + " MB" : null}
          card
        />
        {/* Ref 53: older apps, web and Tizen players don't report it. */}
        <StatTile
          label="BeamOS content"
          value={d.content_cache_mb !== null && d.content_cache_mb !== undefined ? n0(d.content_cache_mb) + " MB" : "Unknown"}
          sub="stored on the display"
          card
        />
        <StatTile
          label="RAM free"
          value={d.ram_free_mb !== null && d.ram_free_mb !== undefined ? n0(d.ram_free_mb) + " MB" : "—"}
          sub={d.ram_total_mb ? "of " + n0(d.ram_total_mb) + " MB" : null}
          card
        />
        <StatTile
          label="CPU usage"
          value={d.cpu_usage !== null && d.cpu_usage !== undefined ? Number(d.cpu_usage).toFixed(1) + "%" : "—"}
          card
        />
        {/* Ref 45 Stage A: labeled specifically as battery temperature, not "CPU
            temperature" or a generic "internal temperature" - Android exposes no
            generic SoC thermal sensor via public API, so battery temp (the one real
            signal the player can read) is what this honestly is. */}
        <StatTile
          label="Battery temperature"
          value={
            d.battery_temperature_c !== null && d.battery_temperature_c !== undefined
              ? Number(d.battery_temperature_c).toFixed(1) + "°C"
              : "—"
          }
          card
        />
        <StatTile
          label="Wi-Fi signal"
          value={d.wifi_rssi !== null && d.wifi_rssi !== undefined ? d.wifi_rssi + " dBm" : "—"}
          sub={isWeakSignal(d) ? "weak" : d.wifi_ssid || null}
          card
        />
        <StatTile
          label="Location"
          value={
            fmtCoords(d.latitude, d.longitude) ? (
              <a href={osmUrl(d.latitude, d.longitude)} target="_blank" rel="noopener noreferrer">
                {fmtCoords(d.latitude, d.longitude)}
              </a>
            ) : (
              "—"
            )
          }
          card
        />
        {/* App / Android version are peers (app updates vs OS move
            independently), so two tiles rather than one combined — matching the
            one-metric-per-tile pattern of the tiles above. */}
        <StatTile label="App version" value={d.app_version || "—"} card />
        <StatTile label="Android version" value={d.android_version || "—"} card />
      </div>

      <div className="sec">
        <h2>RAM, CPU &amp; temperature — last 24 hours</h2>
        <TelemetryHistory rows={telemetryHistory} />
      </div>

      <div className="sec">
        <h2>SIM / network data usage — last 30 days</h2>
        <NetworkUsageHistory rows={networkUsageHistory} isDeviceOwner={!!d.is_device_owner} />
      </div>

      <HardwareCard d={d} />

      <div className="card mt16">
        <div className="ch">
          <h2>Status history — {periodLabel(period)}</h2>
          <div className="leg">
            <span>
              <i style={{ background: "var(--on)" }}></i>Online
            </span>
            <span>
              <i style={{ background: "var(--off)" }}></i>Offline
            </span>
            <span>
              <i style={{ background: "var(--line-soft)" }}></i>No data
            </span>
          </div>
        </div>
        <TransmissionStrip segments={segs} />
        <div className="axis">
          <span>{start.toLocaleString()}</span>
          <span>now</span>
        </div>
      </div>

      <div className="card mt16">
        <div className="ch">
          <h2>Online / offline heatmap — last 7 days</h2>
          <span className="hint">hour-by-hour, from the status log</span>
        </div>
        <StatusHeatmap heatmap={heatmap} />
      </div>

      <div className="grid g2 mt16">
        <div className="card">
          <div className="ch">
            <h2>Reliability</h2>
            <span className="hint">two independent estimates</span>
          </div>
          <StatTile
            label="Heartbeat uptime"
            value={uptimeRow ? uptimeRow.estimated_uptime_pct + "%" : "no data"}
            sub={uptimeRow ? `${n0(uptimeRow.heartbeat_count)} heartbeats` : null}
          />
          <div className="mt16">
            <StatTile
              label="Daily-rollup availability"
              value={availRow ? availRow.avg_availability_pct + "%" : "no data"}
              sub={availRow ? `${availRow.days_counted} day(s) counted` : null}
            />
          </div>
        </div>
        <div className="card">
          <div className="ch">
            <h2>Audit trail</h2>
            <span className="hint">{trail ? `${trail.length} recent` : "unavailable"}</span>
          </div>
          <AuditTrail trail={trail} />
        </div>
      </div>

      <div className="card mt16">
        <div className="ch">
          <h2>Field visits</h2>
          <span className="hint">{visits ? `${visits.length} recorded` : "unavailable"}</span>
        </div>
        <FieldVisits visits={visits} workspaceId={wsId || d.workspace_id} />
      </div>
    </>
  );
}

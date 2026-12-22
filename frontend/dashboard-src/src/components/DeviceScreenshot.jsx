import { useEffect, useState } from "react";
import { apiObjectUrl } from "../lib/api";

// GET /api/devices/:id/screenshot needs authentication, and an <img> tag can't
// set an Authorization header. Same approach as the field-visit photos: fetch the
// bytes with the normal Authorization header and show a blob: URL, so no
// credential ever goes into a URL. Returns { url, failed }; url is null while
// loading. The blob URL is revoked when the device changes or the image unmounts.
function useScreenshotUrl(deviceId) {
  const [state, setState] = useState({ url: null, failed: false });
  useEffect(() => {
    let cancelled = false;
    let created = null;
    setState({ url: null, failed: false });
    apiObjectUrl(`/api/devices/${encodeURIComponent(deviceId)}/screenshot`)
      .then((u) => {
        if (cancelled) { URL.revokeObjectURL(u); return; }
        created = u;
        setState({ url: u, failed: false });
      })
      .catch(() => { if (!cancelled) setState({ url: null, failed: true }); });
    return () => {
      cancelled = true;
      if (created) URL.revokeObjectURL(created);
    };
  }, [deviceId]);
  return state;
}

// Tile thumbnail: on load failure, replaced with plain text (matches the
// vanilla tile's inline onerror="this.replaceWith(textNode('unavailable'))").
export function TileScreenshot({ deviceId }) {
  const { url, failed } = useScreenshotUrl(deviceId);
  if (failed) return "unavailable";
  if (!url) return null;
  return <img src={url} alt="" />;
}

// Device-detail screenshot: on load failure, just hidden (matches the
// vanilla onerror="this.style.display='none'").
export function DetailScreenshot({ deviceId }) {
  const { url, failed } = useScreenshotUrl(deviceId);
  if (failed || !url) return null;
  return <img className="shot" src={url} alt="" />;
}

// The check every design goes through before the Designer uses it: loaded files, AI
// answers, and the values a user types. Only known element types and fields come out, each
// with a value of the expected kind. No imports, so tests can run it on its own.

export const FONTS = ['Arial', 'Helvetica', 'Georgia', 'Impact', 'Verdana', 'Trebuchet MS', 'Courier New', 'Times New Roman'];
export const MAX_ELEMENTS = 200;
export const MAX_FILE_BYTES = 16 * 1024 * 1024;
// The server refuses a request over 12 MB, so a bigger image could not be published.
const MAX_IMAGE_CHARS = 12 * 1024 * 1024;

const COLOR_NAMES = new Set(`transparent aliceblue antiquewhite aqua aquamarine azure beige bisque black
  blanchedalmond blue blueviolet brown burlywood cadetblue chartreuse chocolate coral cornflowerblue
  cornsilk crimson cyan darkblue darkcyan darkgoldenrod darkgray darkgreen darkgrey darkkhaki
  darkmagenta darkolivegreen darkorange darkorchid darkred darksalmon darkseagreen darkslateblue
  darkslategray darkslategrey darkturquoise darkviolet deeppink deepskyblue dimgray dimgrey dodgerblue
  firebrick floralwhite forestgreen fuchsia gainsboro ghostwhite gold goldenrod gray green greenyellow
  grey honeydew hotpink indianred indigo ivory khaki lavender lavenderblush lawngreen lemonchiffon
  lightblue lightcoral lightcyan lightgoldenrodyellow lightgray lightgreen lightgrey lightpink
  lightsalmon lightseagreen lightskyblue lightslategray lightslategrey lightsteelblue lightyellow lime
  limegreen linen magenta maroon mediumaquamarine mediumblue mediumorchid mediumpurple mediumseagreen
  mediumslateblue mediumspringgreen mediumturquoise mediumvioletred midnightblue mintcream mistyrose
  moccasin navajowhite navy oldlace olive olivedrab orange orangered orchid palegoldenrod palegreen
  paleturquoise palevioletred papayawhip peachpuff peru pink plum powderblue purple rebeccapurple red
  rosybrown royalblue saddlebrown salmon sandybrown seagreen seashell sienna silver skyblue slateblue
  slategray slategrey snow springgreen steelblue tan teal thistle tomato turquoise violet wheat white
  whitesmoke yellow yellowgreen`.split(/\s+/));
const HEX_COLOR = /^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
// rgb(1, 2, 3), rgba(1,2,3,0.5), hsl(120, 50%, 50%)
const FUNCTION_COLOR = /^(?:rgb|hsl)a?\( ?\d{1,3}(?:\.\d{1,4})?%?(?: ?, ?\d{1,3}(?:\.\d{1,4})?%?){2}(?: ?, ?(?:\d{1,3}|\d{0,3}\.\d{1,4})%?)? ?\)$/i;
const GRADIENT = /^linear-gradient\(\d{1,3}deg(?:, ?#[0-9a-f]{6}(?: \d{1,3}%)?){2,8}\)$/i;
const CONTENT_PATH = /^\/(?:api\/content\/[\w-]+\/(?:file|thumbnail)|uploads\/content\/[\w-][\w.-]*)$/;
const IMAGE_DATA = /^data:image\/(?:png|jpeg|webp|gif);base64,/;
const DATE = /^(\d{4})-(\d{2})-(\d{2})(?:[T ]([01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})?)?$/;

// Each check answers true or false for one value.
const number = (min, max) => (v) => typeof v === 'number' && v >= min && v <= max; // NaN fails
const oneOf = (...allowed) => (v) => allowed.includes(v);
const bool = (v) => typeof v === 'boolean';
const text = (max) => (v) => {
  if (typeof v !== 'string' || v.length > max) return false;
  try { encodeURIComponent(v); return true; } catch { return false; } // half of a character pair
};
const color = (v) => typeof v === 'string' && v.length <= 80
  && (HEX_COLOR.test(v) || FUNCTION_COLOR.test(v) || COLOR_NAMES.has(v.toLowerCase()));
const background = (v) => color(v) || (typeof v === 'string' && v.length <= 300 && GRADIENT.test(v));
const date = (v) => {
  const m = typeof v === 'string' && DATE.exec(v);
  if (!m || Number.isNaN(new Date(v).getTime())) return false;
  const day = new Date(Date.UTC(m[1], m[2] - 1, m[3])); // 31 February becomes another day
  return day.getUTCMonth() === m[2] - 1 && day.getUTCDate() === Number(m[3]);
};
// http, https, or the path of a BeamOS content file. Never javascript:, data: or //host.
const address = (v) => {
  if (!text(2048)(v)) return false;
  if (CONTENT_PATH.test(v)) return true;
  if (!/^https?:\/\//i.test(v)) return false;
  try { return /^https?:$/.test(new URL(v).protocol); } catch { return false; }
};
export const isImageAddress = (v) => {
  if (typeof v !== 'string') return false;
  const prefix = IMAGE_DATA.exec(v);
  if (!prefix) return address(v);
  const data = v.slice(prefix[0].length);
  return v.length <= MAX_IMAGE_CHARS && data.length > 0 && !/[^A-Za-z0-9+/=]/.test(data);
};

// field: [check, value used when the field is missing]. Without a second entry the field is
// required.
const place = { x: [number(-100, 200)], y: [number(-100, 200)] };
const box = { ...place, width: [number(0, 500)], height: [number(0, 500)] };
const fontSize = [number(1, 500)];
const white = [color, '#FFFFFF'];
const font = [oneOf(...FONTS), 'Arial'];
const off = [bool, false];
const TYPES = {
  text: { ...place, text: [text(2000)], fontSize, fontFamily: font, color: white, bold: off, shadow: off },
  clock: { ...place, fontSize, fontFamily: font, color: white, format: [oneOf('12h', '24h'), '12h'], showSeconds: off, shadow: off },
  date: { ...place, fontSize, fontFamily: font, color: white, shadow: off },
  image: { ...box, src: [isImageAddress] },
  video: { ...box, src: [address], muted: [bool, true], loop: [bool, true] },
  shape: { ...box, color: [color, '#3b82f6'], opacity: [number(0, 1), 1], radius: [number(0, 1000), 0], shape: [oneOf('rect', 'circle'), 'rect'] },
  weather: { ...place, fontSize, color: white, location: [text(200)], units: [oneOf('imperial', 'metric'), 'imperial'] },
  ticker: { ...box, feedUrl: [address], speed: [number(1, 3600), 30], fontSize, color: white, bgColor: [color, 'transparent'] },
  qr: { ...place, size: [number(0, 500)], data: [text(2000)], fgColor: white, bgColor: [color, '#000000'] },
  countdown: { ...place, fontSize, color: white, targetDate: [date], label: [text(200), ''] },
  webpage: { ...box, url: [address] },
};
const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const fieldsOf = (type) => (typeof type === 'string' && Object.hasOwn(TYPES, type) ? TYPES[type] : null);

// May this field of this element type hold this value?
export function isFieldValid(type, name, value) {
  const fields = fieldsOf(type);
  return !!fields && Object.hasOwn(fields, name) && fields[name][0](value);
}

// A copy with only the known fields, or null when the type or a value is not valid.
export function cleanElement(raw) {
  const fields = isObject(raw) && fieldsOf(raw.type);
  if (!fields) return null;
  const clean = { type: raw.type };
  for (const [name, [check, fallback]] of Object.entries(fields)) {
    const value = raw[name] ?? fallback;
    if (!check(value)) return null;
    clean[name] = value;
  }
  return clean;
}

// raw is { elements, bgValue, bgImageDataUrl }, the shape of a design file. Returns null
// when it isn't a design, or when nothing in it is usable.
export function cleanDesign(raw) {
  if (!isObject(raw) || !Array.isArray(raw.elements)) return null;
  const elements = raw.elements.slice(0, MAX_ELEMENTS).map(cleanElement).filter(Boolean);
  if (raw.elements.length && !elements.length) return null;
  const colorOk = !raw.bgValue || background(raw.bgValue);
  const imageOk = !raw.bgImageDataUrl || isImageAddress(raw.bgImageDataUrl);
  return {
    elements,
    bgValue: (colorOk && raw.bgValue) || '#000000',
    bgImageDataUrl: (imageOk && raw.bgImageDataUrl) || null,
    dropped: raw.elements.length - elements.length,
    backgroundDropped: !colorOk || !imageOk,
  };
}

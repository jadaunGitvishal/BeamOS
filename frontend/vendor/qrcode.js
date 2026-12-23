function Jt(r) {
  return r && r.__esModule && Object.prototype.hasOwnProperty.call(r, "default") ? r.default : r;
}
var G = {}, q = {}, Ct;
function F() {
  if (Ct) return q;
  Ct = 1;
  let r;
  const o = [
    0,
    // Not used
    26,
    44,
    70,
    100,
    134,
    172,
    196,
    242,
    292,
    346,
    404,
    466,
    532,
    581,
    655,
    733,
    815,
    901,
    991,
    1085,
    1156,
    1258,
    1364,
    1474,
    1588,
    1706,
    1828,
    1921,
    2051,
    2185,
    2323,
    2465,
    2611,
    2761,
    2876,
    3034,
    3196,
    3362,
    3532,
    3706
  ];
  return q.getSymbolSize = function(e) {
    if (!e) throw new Error('"version" cannot be null or undefined');
    if (e < 1 || e > 40) throw new Error('"version" should be in range from 1 to 40');
    return e * 4 + 17;
  }, q.getSymbolTotalCodewords = function(e) {
    return o[e];
  }, q.getBCHDigit = function(i) {
    let e = 0;
    for (; i !== 0; )
      e++, i >>>= 1;
    return e;
  }, q.setToSJISFunction = function(e) {
    if (typeof e != "function")
      throw new Error('"toSJISFunc" is not a valid function.');
    r = e;
  }, q.isKanjiModeEnabled = function() {
    return typeof r < "u";
  }, q.toSJIS = function(e) {
    return r(e);
  }, q;
}
var Q = {}, yt;
function ht() {
  return yt || (yt = 1, (function(r) {
    r.L = { bit: 1 }, r.M = { bit: 0 }, r.Q = { bit: 3 }, r.H = { bit: 2 };
    function o(i) {
      if (typeof i != "string")
        throw new Error("Param is not a string");
      switch (i.toLowerCase()) {
        case "l":
        case "low":
          return r.L;
        case "m":
        case "medium":
          return r.M;
        case "q":
        case "quartile":
          return r.Q;
        case "h":
        case "high":
          return r.H;
        default:
          throw new Error("Unknown EC Level: " + i);
      }
    }
    r.isValid = function(e) {
      return e && typeof e.bit < "u" && e.bit >= 0 && e.bit < 4;
    }, r.from = function(e, t) {
      if (r.isValid(e))
        return e;
      try {
        return o(e);
      } catch {
        return t;
      }
    };
  })(Q)), Q;
}
var $, Bt;
function Zt() {
  if (Bt) return $;
  Bt = 1;
  function r() {
    this.buffer = [], this.length = 0;
  }
  return r.prototype = {
    get: function(o) {
      const i = Math.floor(o / 8);
      return (this.buffer[i] >>> 7 - o % 8 & 1) === 1;
    },
    put: function(o, i) {
      for (let e = 0; e < i; e++)
        this.putBit((o >>> i - e - 1 & 1) === 1);
    },
    getLengthInBits: function() {
      return this.length;
    },
    putBit: function(o) {
      const i = Math.floor(this.length / 8);
      this.buffer.length <= i && this.buffer.push(0), o && (this.buffer[i] |= 128 >>> this.length % 8), this.length++;
    }
  }, $ = r, $;
}
var Z, pt;
function Wt() {
  if (pt) return Z;
  pt = 1;
  function r(o) {
    if (!o || o < 1)
      throw new Error("BitMatrix size must be defined and greater than 0");
    this.size = o, this.data = new Uint8Array(o * o), this.reservedBit = new Uint8Array(o * o);
  }
  return r.prototype.set = function(o, i, e, t) {
    const n = o * this.size + i;
    this.data[n] = e, t && (this.reservedBit[n] = !0);
  }, r.prototype.get = function(o, i) {
    return this.data[o * this.size + i];
  }, r.prototype.xor = function(o, i, e) {
    this.data[o * this.size + i] ^= e;
  }, r.prototype.isReserved = function(o, i) {
    return this.reservedBit[o * this.size + i];
  }, Z = r, Z;
}
var W = {}, At;
function Xt() {
  return At || (At = 1, (function(r) {
    const o = F().getSymbolSize;
    r.getRowColCoords = function(e) {
      if (e === 1) return [];
      const t = Math.floor(e / 7) + 2, n = o(e), u = n === 145 ? 26 : Math.ceil((n - 13) / (2 * t - 2)) * 2, s = [n - 7];
      for (let a = 1; a < t - 1; a++)
        s[a] = s[a - 1] - u;
      return s.push(6), s.reverse();
    }, r.getPositions = function(e) {
      const t = [], n = r.getRowColCoords(e), u = n.length;
      for (let s = 0; s < u; s++)
        for (let a = 0; a < u; a++)
          s === 0 && a === 0 || // top-left
          s === 0 && a === u - 1 || // bottom-left
          s === u - 1 && a === 0 || t.push([n[s], n[a]]);
      return t;
    };
  })(W)), W;
}
var X = {}, Mt;
function xt() {
  if (Mt) return X;
  Mt = 1;
  const r = F().getSymbolSize, o = 7;
  return X.getPositions = function(e) {
    const t = r(e);
    return [
      // top-left
      [0, 0],
      // top-right
      [t - o, 0],
      // bottom-left
      [0, t - o]
    ];
  }, X;
}
var x = {}, Nt;
function te() {
  return Nt || (Nt = 1, (function(r) {
    r.Patterns = {
      PATTERN000: 0,
      PATTERN001: 1,
      PATTERN010: 2,
      PATTERN011: 3,
      PATTERN100: 4,
      PATTERN101: 5,
      PATTERN110: 6,
      PATTERN111: 7
    };
    const o = {
      N1: 3,
      N2: 3,
      N3: 40,
      N4: 10
    };
    r.isValid = function(t) {
      return t != null && t !== "" && !isNaN(t) && t >= 0 && t <= 7;
    }, r.from = function(t) {
      return r.isValid(t) ? parseInt(t, 10) : void 0;
    }, r.getPenaltyN1 = function(t) {
      const n = t.size;
      let u = 0, s = 0, a = 0, w = null, C = null;
      for (let S = 0; S < n; S++) {
        s = a = 0, w = C = null;
        for (let p = 0; p < n; p++) {
          let f = t.get(S, p);
          f === w ? s++ : (s >= 5 && (u += o.N1 + (s - 5)), w = f, s = 1), f = t.get(p, S), f === C ? a++ : (a >= 5 && (u += o.N1 + (a - 5)), C = f, a = 1);
        }
        s >= 5 && (u += o.N1 + (s - 5)), a >= 5 && (u += o.N1 + (a - 5));
      }
      return u;
    }, r.getPenaltyN2 = function(t) {
      const n = t.size;
      let u = 0;
      for (let s = 0; s < n - 1; s++)
        for (let a = 0; a < n - 1; a++) {
          const w = t.get(s, a) + t.get(s, a + 1) + t.get(s + 1, a) + t.get(s + 1, a + 1);
          (w === 4 || w === 0) && u++;
        }
      return u * o.N2;
    }, r.getPenaltyN3 = function(t) {
      const n = t.size;
      let u = 0, s = 0, a = 0;
      for (let w = 0; w < n; w++) {
        s = a = 0;
        for (let C = 0; C < n; C++)
          s = s << 1 & 2047 | t.get(w, C), C >= 10 && (s === 1488 || s === 93) && u++, a = a << 1 & 2047 | t.get(C, w), C >= 10 && (a === 1488 || a === 93) && u++;
      }
      return u * o.N3;
    }, r.getPenaltyN4 = function(t) {
      let n = 0;
      const u = t.data.length;
      for (let a = 0; a < u; a++) n += t.data[a];
      return Math.abs(Math.ceil(n * 100 / u / 5) - 10) * o.N4;
    };
    function i(e, t, n) {
      switch (e) {
        case r.Patterns.PATTERN000:
          return (t + n) % 2 === 0;
        case r.Patterns.PATTERN001:
          return t % 2 === 0;
        case r.Patterns.PATTERN010:
          return n % 3 === 0;
        case r.Patterns.PATTERN011:
          return (t + n) % 3 === 0;
        case r.Patterns.PATTERN100:
          return (Math.floor(t / 2) + Math.floor(n / 3)) % 2 === 0;
        case r.Patterns.PATTERN101:
          return t * n % 2 + t * n % 3 === 0;
        case r.Patterns.PATTERN110:
          return (t * n % 2 + t * n % 3) % 2 === 0;
        case r.Patterns.PATTERN111:
          return (t * n % 3 + (t + n) % 2) % 2 === 0;
        default:
          throw new Error("bad maskPattern:" + e);
      }
    }
    r.applyMask = function(t, n) {
      const u = n.size;
      for (let s = 0; s < u; s++)
        for (let a = 0; a < u; a++)
          n.isReserved(a, s) || n.xor(a, s, i(t, a, s));
    }, r.getBestMask = function(t, n) {
      const u = Object.keys(r.Patterns).length;
      let s = 0, a = 1 / 0;
      for (let w = 0; w < u; w++) {
        n(w), r.applyMask(w, t);
        const C = r.getPenaltyN1(t) + r.getPenaltyN2(t) + r.getPenaltyN3(t) + r.getPenaltyN4(t);
        r.applyMask(w, t), C < a && (a = C, s = w);
      }
      return s;
    };
  })(x)), x;
}
var H = {}, Rt;
function jt() {
  if (Rt) return H;
  Rt = 1;
  const r = ht(), o = [
    // L  M  Q  H
    1,
    1,
    1,
    1,
    1,
    1,
    1,
    1,
    1,
    1,
    2,
    2,
    1,
    2,
    2,
    4,
    1,
    2,
    4,
    4,
    2,
    4,
    4,
    4,
    2,
    4,
    6,
    5,
    2,
    4,
    6,
    6,
    2,
    5,
    8,
    8,
    4,
    5,
    8,
    8,
    4,
    5,
    8,
    11,
    4,
    8,
    10,
    11,
    4,
    9,
    12,
    16,
    4,
    9,
    16,
    16,
    6,
    10,
    12,
    18,
    6,
    10,
    17,
    16,
    6,
    11,
    16,
    19,
    6,
    13,
    18,
    21,
    7,
    14,
    21,
    25,
    8,
    16,
    20,
    25,
    8,
    17,
    23,
    25,
    9,
    17,
    23,
    34,
    9,
    18,
    25,
    30,
    10,
    20,
    27,
    32,
    12,
    21,
    29,
    35,
    12,
    23,
    34,
    37,
    12,
    25,
    34,
    40,
    13,
    26,
    35,
    42,
    14,
    28,
    38,
    45,
    15,
    29,
    40,
    48,
    16,
    31,
    43,
    51,
    17,
    33,
    45,
    54,
    18,
    35,
    48,
    57,
    19,
    37,
    51,
    60,
    19,
    38,
    53,
    63,
    20,
    40,
    56,
    66,
    21,
    43,
    59,
    70,
    22,
    45,
    62,
    74,
    24,
    47,
    65,
    77,
    25,
    49,
    68,
    81
  ], i = [
    // L  M  Q  H
    7,
    10,
    13,
    17,
    10,
    16,
    22,
    28,
    15,
    26,
    36,
    44,
    20,
    36,
    52,
    64,
    26,
    48,
    72,
    88,
    36,
    64,
    96,
    112,
    40,
    72,
    108,
    130,
    48,
    88,
    132,
    156,
    60,
    110,
    160,
    192,
    72,
    130,
    192,
    224,
    80,
    150,
    224,
    264,
    96,
    176,
    260,
    308,
    104,
    198,
    288,
    352,
    120,
    216,
    320,
    384,
    132,
    240,
    360,
    432,
    144,
    280,
    408,
    480,
    168,
    308,
    448,
    532,
    180,
    338,
    504,
    588,
    196,
    364,
    546,
    650,
    224,
    416,
    600,
    700,
    224,
    442,
    644,
    750,
    252,
    476,
    690,
    816,
    270,
    504,
    750,
    900,
    300,
    560,
    810,
    960,
    312,
    588,
    870,
    1050,
    336,
    644,
    952,
    1110,
    360,
    700,
    1020,
    1200,
    390,
    728,
    1050,
    1260,
    420,
    784,
    1140,
    1350,
    450,
    812,
    1200,
    1440,
    480,
    868,
    1290,
    1530,
    510,
    924,
    1350,
    1620,
    540,
    980,
    1440,
    1710,
    570,
    1036,
    1530,
    1800,
    570,
    1064,
    1590,
    1890,
    600,
    1120,
    1680,
    1980,
    630,
    1204,
    1770,
    2100,
    660,
    1260,
    1860,
    2220,
    720,
    1316,
    1950,
    2310,
    750,
    1372,
    2040,
    2430
  ];
  return H.getBlocksCount = function(t, n) {
    switch (n) {
      case r.L:
        return o[(t - 1) * 4 + 0];
      case r.M:
        return o[(t - 1) * 4 + 1];
      case r.Q:
        return o[(t - 1) * 4 + 2];
      case r.H:
        return o[(t - 1) * 4 + 3];
      default:
        return;
    }
  }, H.getTotalCodewordsCount = function(t, n) {
    switch (n) {
      case r.L:
        return i[(t - 1) * 4 + 0];
      case r.M:
        return i[(t - 1) * 4 + 1];
      case r.Q:
        return i[(t - 1) * 4 + 2];
      case r.H:
        return i[(t - 1) * 4 + 3];
      default:
        return;
    }
  }, H;
}
var tt = {}, V = {}, Tt;
function ee() {
  if (Tt) return V;
  Tt = 1;
  const r = new Uint8Array(512), o = new Uint8Array(256);
  return (function() {
    let e = 1;
    for (let t = 0; t < 255; t++)
      r[t] = e, o[e] = t, e <<= 1, e & 256 && (e ^= 285);
    for (let t = 255; t < 512; t++)
      r[t] = r[t - 255];
  })(), V.log = function(e) {
    if (e < 1) throw new Error("log(" + e + ")");
    return o[e];
  }, V.exp = function(e) {
    return r[e];
  }, V.mul = function(e, t) {
    return e === 0 || t === 0 ? 0 : r[o[e] + o[t]];
  }, V;
}
var It;
function ne() {
  return It || (It = 1, (function(r) {
    const o = ee();
    r.mul = function(e, t) {
      const n = new Uint8Array(e.length + t.length - 1);
      for (let u = 0; u < e.length; u++)
        for (let s = 0; s < t.length; s++)
          n[u + s] ^= o.mul(e[u], t[s]);
      return n;
    }, r.mod = function(e, t) {
      let n = new Uint8Array(e);
      for (; n.length - t.length >= 0; ) {
        const u = n[0];
        for (let a = 0; a < t.length; a++)
          n[a] ^= o.mul(t[a], u);
        let s = 0;
        for (; s < n.length && n[s] === 0; ) s++;
        n = n.slice(s);
      }
      return n;
    }, r.generateECPolynomial = function(e) {
      let t = new Uint8Array([1]);
      for (let n = 0; n < e; n++)
        t = r.mul(t, new Uint8Array([1, o.exp(n)]));
      return t;
    };
  })(tt)), tt;
}
var et, St;
function re() {
  if (St) return et;
  St = 1;
  const r = ne();
  function o(i) {
    this.genPoly = void 0, this.degree = i, this.degree && this.initialize(this.degree);
  }
  return o.prototype.initialize = function(e) {
    this.degree = e, this.genPoly = r.generateECPolynomial(this.degree);
  }, o.prototype.encode = function(e) {
    if (!this.genPoly)
      throw new Error("Encoder not initialized");
    const t = new Uint8Array(e.length + this.degree);
    t.set(e);
    const n = r.mod(t, this.genPoly), u = this.degree - n.length;
    if (u > 0) {
      const s = new Uint8Array(this.degree);
      return s.set(n, u), s;
    }
    return n;
  }, et = o, et;
}
var nt = {}, rt = {}, ot = {}, Pt;
function Yt() {
  return Pt || (Pt = 1, ot.isValid = function(o) {
    return !isNaN(o) && o >= 1 && o <= 40;
  }), ot;
}
var v = {}, bt;
function Ot() {
  if (bt) return v;
  bt = 1;
  const r = "[0-9]+", o = "[A-Z $%*+\\-./:]+";
  let i = "(?:[u3000-u303F]|[u3040-u309F]|[u30A0-u30FF]|[uFF00-uFFEF]|[u4E00-u9FAF]|[u2605-u2606]|[u2190-u2195]|u203B|[u2010u2015u2018u2019u2025u2026u201Cu201Du2225u2260]|[u0391-u0451]|[u00A7u00A8u00B1u00B4u00D7u00F7])+";
  i = i.replace(/u/g, "\\u");
  const e = "(?:(?![A-Z0-9 $%*+\\-./:]|" + i + `)(?:.|[\r
]))+`;
  v.KANJI = new RegExp(i, "g"), v.BYTE_KANJI = new RegExp("[^A-Z0-9 $%*+\\-./:]+", "g"), v.BYTE = new RegExp(e, "g"), v.NUMERIC = new RegExp(r, "g"), v.ALPHANUMERIC = new RegExp(o, "g");
  const t = new RegExp("^" + i + "$"), n = new RegExp("^" + r + "$"), u = new RegExp("^[A-Z0-9 $%*+\\-./:]+$");
  return v.testKanji = function(a) {
    return t.test(a);
  }, v.testNumeric = function(a) {
    return n.test(a);
  }, v.testAlphanumeric = function(a) {
    return u.test(a);
  }, v;
}
var vt;
function U() {
  return vt || (vt = 1, (function(r) {
    const o = Yt(), i = Ot();
    r.NUMERIC = {
      id: "Numeric",
      bit: 1,
      ccBits: [10, 12, 14]
    }, r.ALPHANUMERIC = {
      id: "Alphanumeric",
      bit: 2,
      ccBits: [9, 11, 13]
    }, r.BYTE = {
      id: "Byte",
      bit: 4,
      ccBits: [8, 16, 16]
    }, r.KANJI = {
      id: "Kanji",
      bit: 8,
      ccBits: [8, 10, 12]
    }, r.MIXED = {
      bit: -1
    }, r.getCharCountIndicator = function(n, u) {
      if (!n.ccBits) throw new Error("Invalid mode: " + n);
      if (!o.isValid(u))
        throw new Error("Invalid version: " + u);
      return u >= 1 && u < 10 ? n.ccBits[0] : u < 27 ? n.ccBits[1] : n.ccBits[2];
    }, r.getBestModeForData = function(n) {
      return i.testNumeric(n) ? r.NUMERIC : i.testAlphanumeric(n) ? r.ALPHANUMERIC : i.testKanji(n) ? r.KANJI : r.BYTE;
    }, r.toString = function(n) {
      if (n && n.id) return n.id;
      throw new Error("Invalid mode");
    }, r.isValid = function(n) {
      return n && n.bit && n.ccBits;
    };
    function e(t) {
      if (typeof t != "string")
        throw new Error("Param is not a string");
      switch (t.toLowerCase()) {
        case "numeric":
          return r.NUMERIC;
        case "alphanumeric":
          return r.ALPHANUMERIC;
        case "kanji":
          return r.KANJI;
        case "byte":
          return r.BYTE;
        default:
          throw new Error("Unknown mode: " + t);
      }
    }
    r.from = function(n, u) {
      if (r.isValid(n))
        return n;
      try {
        return e(n);
      } catch {
        return u;
      }
    };
  })(rt)), rt;
}
var Lt;
function oe() {
  return Lt || (Lt = 1, (function(r) {
    const o = F(), i = jt(), e = ht(), t = U(), n = Yt(), u = 7973, s = o.getBCHDigit(u);
    function a(p, f, R) {
      for (let I = 1; I <= 40; I++)
        if (f <= r.getCapacity(I, R, p))
          return I;
    }
    function w(p, f) {
      return t.getCharCountIndicator(p, f) + 4;
    }
    function C(p, f) {
      let R = 0;
      return p.forEach(function(I) {
        const P = w(I.mode, f);
        R += P + I.getBitsLength();
      }), R;
    }
    function S(p, f) {
      for (let R = 1; R <= 40; R++)
        if (C(p, R) <= r.getCapacity(R, f, t.MIXED))
          return R;
    }
    r.from = function(f, R) {
      return n.isValid(f) ? parseInt(f, 10) : R;
    }, r.getCapacity = function(f, R, I) {
      if (!n.isValid(f))
        throw new Error("Invalid QR Code version");
      typeof I > "u" && (I = t.BYTE);
      const P = o.getSymbolTotalCodewords(f), A = i.getTotalCodewordsCount(f, R), T = (P - A) * 8;
      if (I === t.MIXED) return T;
      const M = T - w(I, f);
      switch (I) {
        case t.NUMERIC:
          return Math.floor(M / 10 * 3);
        case t.ALPHANUMERIC:
          return Math.floor(M / 11 * 2);
        case t.KANJI:
          return Math.floor(M / 13);
        case t.BYTE:
        default:
          return Math.floor(M / 8);
      }
    }, r.getBestVersionForData = function(f, R) {
      let I;
      const P = e.from(R, e.M);
      if (Array.isArray(f)) {
        if (f.length > 1)
          return S(f, P);
        if (f.length === 0)
          return 1;
        I = f[0];
      } else
        I = f;
      return a(I.mode, I.getLength(), P);
    }, r.getEncodedBits = function(f) {
      if (!n.isValid(f) || f < 7)
        throw new Error("Invalid QR Code version");
      let R = f << 12;
      for (; o.getBCHDigit(R) - s >= 0; )
        R ^= u << o.getBCHDigit(R) - s;
      return f << 12 | R;
    };
  })(nt)), nt;
}
var it = {}, Dt;
function ie() {
  if (Dt) return it;
  Dt = 1;
  const r = F(), o = 1335, i = 21522, e = r.getBCHDigit(o);
  return it.getEncodedBits = function(n, u) {
    const s = n.bit << 3 | u;
    let a = s << 10;
    for (; r.getBCHDigit(a) - e >= 0; )
      a ^= o << r.getBCHDigit(a) - e;
    return (s << 10 | a) ^ i;
  }, it;
}
var st = {}, ut, _t;
function se() {
  if (_t) return ut;
  _t = 1;
  const r = U();
  function o(i) {
    this.mode = r.NUMERIC, this.data = i.toString();
  }
  return o.getBitsLength = function(e) {
    return 10 * Math.floor(e / 3) + (e % 3 ? e % 3 * 3 + 1 : 0);
  }, o.prototype.getLength = function() {
    return this.data.length;
  }, o.prototype.getBitsLength = function() {
    return o.getBitsLength(this.data.length);
  }, o.prototype.write = function(e) {
    let t, n, u;
    for (t = 0; t + 3 <= this.data.length; t += 3)
      n = this.data.substr(t, 3), u = parseInt(n, 10), e.put(u, 10);
    const s = this.data.length - t;
    s > 0 && (n = this.data.substr(t), u = parseInt(n, 10), e.put(u, s * 3 + 1));
  }, ut = o, ut;
}
var at, qt;
function ue() {
  if (qt) return at;
  qt = 1;
  const r = U(), o = [
    "0",
    "1",
    "2",
    "3",
    "4",
    "5",
    "6",
    "7",
    "8",
    "9",
    "A",
    "B",
    "C",
    "D",
    "E",
    "F",
    "G",
    "H",
    "I",
    "J",
    "K",
    "L",
    "M",
    "N",
    "O",
    "P",
    "Q",
    "R",
    "S",
    "T",
    "U",
    "V",
    "W",
    "X",
    "Y",
    "Z",
    " ",
    "$",
    "%",
    "*",
    "+",
    "-",
    ".",
    "/",
    ":"
  ];
  function i(e) {
    this.mode = r.ALPHANUMERIC, this.data = e;
  }
  return i.getBitsLength = function(t) {
    return 11 * Math.floor(t / 2) + 6 * (t % 2);
  }, i.prototype.getLength = function() {
    return this.data.length;
  }, i.prototype.getBitsLength = function() {
    return i.getBitsLength(this.data.length);
  }, i.prototype.write = function(t) {
    let n;
    for (n = 0; n + 2 <= this.data.length; n += 2) {
      let u = o.indexOf(this.data[n]) * 45;
      u += o.indexOf(this.data[n + 1]), t.put(u, 11);
    }
    this.data.length % 2 && t.put(o.indexOf(this.data[n]), 6);
  }, at = i, at;
}
var ct, Ft;
function ae() {
  if (Ft) return ct;
  Ft = 1;
  const r = U();
  function o(i) {
    this.mode = r.BYTE, typeof i == "string" ? this.data = new TextEncoder().encode(i) : this.data = new Uint8Array(i);
  }
  return o.getBitsLength = function(e) {
    return e * 8;
  }, o.prototype.getLength = function() {
    return this.data.length;
  }, o.prototype.getBitsLength = function() {
    return o.getBitsLength(this.data.length);
  }, o.prototype.write = function(i) {
    for (let e = 0, t = this.data.length; e < t; e++)
      i.put(this.data[e], 8);
  }, ct = o, ct;
}
var lt, Ut;
function ce() {
  if (Ut) return lt;
  Ut = 1;
  const r = U(), o = F();
  function i(e) {
    this.mode = r.KANJI, this.data = e;
  }
  return i.getBitsLength = function(t) {
    return t * 13;
  }, i.prototype.getLength = function() {
    return this.data.length;
  }, i.prototype.getBitsLength = function() {
    return i.getBitsLength(this.data.length);
  }, i.prototype.write = function(e) {
    let t;
    for (t = 0; t < this.data.length; t++) {
      let n = o.toSJIS(this.data[t]);
      if (n >= 33088 && n <= 40956)
        n -= 33088;
      else if (n >= 57408 && n <= 60351)
        n -= 49472;
      else
        throw new Error(
          "Invalid SJIS character: " + this.data[t] + `
Make sure your charset is UTF-8`
        );
      n = (n >>> 8 & 255) * 192 + (n & 255), e.put(n, 13);
    }
  }, lt = i, lt;
}
var ft = { exports: {} }, kt;
function le() {
  return kt || (kt = 1, (function(r) {
    var o = {
      single_source_shortest_paths: function(i, e, t) {
        var n = {}, u = {};
        u[e] = 0;
        var s = o.PriorityQueue.make();
        s.push(e, 0);
        for (var a, w, C, S, p, f, R, I, P; !s.empty(); ) {
          a = s.pop(), w = a.value, S = a.cost, p = i[w] || {};
          for (C in p)
            p.hasOwnProperty(C) && (f = p[C], R = S + f, I = u[C], P = typeof u[C] > "u", (P || I > R) && (u[C] = R, s.push(C, R), n[C] = w));
        }
        if (typeof t < "u" && typeof u[t] > "u") {
          var A = ["Could not find a path from ", e, " to ", t, "."].join("");
          throw new Error(A);
        }
        return n;
      },
      extract_shortest_path_from_predecessor_list: function(i, e) {
        for (var t = [], n = e; n; )
          t.push(n), i[n], n = i[n];
        return t.reverse(), t;
      },
      find_path: function(i, e, t) {
        var n = o.single_source_shortest_paths(i, e, t);
        return o.extract_shortest_path_from_predecessor_list(
          n,
          t
        );
      },
      /**
       * A very naive priority queue implementation.
       */
      PriorityQueue: {
        make: function(i) {
          var e = o.PriorityQueue, t = {}, n;
          i = i || {};
          for (n in e)
            e.hasOwnProperty(n) && (t[n] = e[n]);
          return t.queue = [], t.sorter = i.sorter || e.default_sorter, t;
        },
        default_sorter: function(i, e) {
          return i.cost - e.cost;
        },
        /**
         * Add a new item to the queue and ensure the highest priority element
         * is at the front of the queue.
         */
        push: function(i, e) {
          var t = { value: i, cost: e };
          this.queue.push(t), this.queue.sort(this.sorter);
        },
        /**
         * Return the highest priority element in the queue.
         */
        pop: function() {
          return this.queue.shift();
        },
        empty: function() {
          return this.queue.length === 0;
        }
      }
    };
    r.exports = o;
  })(ft)), ft.exports;
}
var zt;
function fe() {
  return zt || (zt = 1, (function(r) {
    const o = U(), i = se(), e = ue(), t = ae(), n = ce(), u = Ot(), s = F(), a = le();
    function w(A) {
      return unescape(encodeURIComponent(A)).length;
    }
    function C(A, T, M) {
      const y = [];
      let b;
      for (; (b = A.exec(M)) !== null; )
        y.push({
          data: b[0],
          index: b.index,
          mode: T,
          length: b[0].length
        });
      return y;
    }
    function S(A) {
      const T = C(u.NUMERIC, o.NUMERIC, A), M = C(u.ALPHANUMERIC, o.ALPHANUMERIC, A);
      let y, b;
      return s.isKanjiModeEnabled() ? (y = C(u.BYTE, o.BYTE, A), b = C(u.KANJI, o.KANJI, A)) : (y = C(u.BYTE_KANJI, o.BYTE, A), b = []), T.concat(M, y, b).sort(function(m, h) {
        return m.index - h.index;
      }).map(function(m) {
        return {
          data: m.data,
          mode: m.mode,
          length: m.length
        };
      });
    }
    function p(A, T) {
      switch (T) {
        case o.NUMERIC:
          return i.getBitsLength(A);
        case o.ALPHANUMERIC:
          return e.getBitsLength(A);
        case o.KANJI:
          return n.getBitsLength(A);
        case o.BYTE:
          return t.getBitsLength(A);
      }
    }
    function f(A) {
      return A.reduce(function(T, M) {
        const y = T.length - 1 >= 0 ? T[T.length - 1] : null;
        return y && y.mode === M.mode ? (T[T.length - 1].data += M.data, T) : (T.push(M), T);
      }, []);
    }
    function R(A) {
      const T = [];
      for (let M = 0; M < A.length; M++) {
        const y = A[M];
        switch (y.mode) {
          case o.NUMERIC:
            T.push([
              y,
              { data: y.data, mode: o.ALPHANUMERIC, length: y.length },
              { data: y.data, mode: o.BYTE, length: y.length }
            ]);
            break;
          case o.ALPHANUMERIC:
            T.push([
              y,
              { data: y.data, mode: o.BYTE, length: y.length }
            ]);
            break;
          case o.KANJI:
            T.push([
              y,
              { data: y.data, mode: o.BYTE, length: w(y.data) }
            ]);
            break;
          case o.BYTE:
            T.push([
              { data: y.data, mode: o.BYTE, length: w(y.data) }
            ]);
        }
      }
      return T;
    }
    function I(A, T) {
      const M = {}, y = { start: {} };
      let b = ["start"];
      for (let l = 0; l < A.length; l++) {
        const m = A[l], h = [];
        for (let c = 0; c < m.length; c++) {
          const B = m[c], d = "" + l + c;
          h.push(d), M[d] = { node: B, lastCount: 0 }, y[d] = {};
          for (let E = 0; E < b.length; E++) {
            const g = b[E];
            M[g] && M[g].node.mode === B.mode ? (y[g][d] = p(M[g].lastCount + B.length, B.mode) - p(M[g].lastCount, B.mode), M[g].lastCount += B.length) : (M[g] && (M[g].lastCount = B.length), y[g][d] = p(B.length, B.mode) + 4 + o.getCharCountIndicator(B.mode, T));
          }
        }
        b = h;
      }
      for (let l = 0; l < b.length; l++)
        y[b[l]].end = 0;
      return { map: y, table: M };
    }
    function P(A, T) {
      let M;
      const y = o.getBestModeForData(A);
      if (M = o.from(T, y), M !== o.BYTE && M.bit < y.bit)
        throw new Error('"' + A + '" cannot be encoded with mode ' + o.toString(M) + `.
 Suggested mode is: ` + o.toString(y));
      switch (M === o.KANJI && !s.isKanjiModeEnabled() && (M = o.BYTE), M) {
        case o.NUMERIC:
          return new i(A);
        case o.ALPHANUMERIC:
          return new e(A);
        case o.KANJI:
          return new n(A);
        case o.BYTE:
          return new t(A);
      }
    }
    r.fromArray = function(T) {
      return T.reduce(function(M, y) {
        return typeof y == "string" ? M.push(P(y, null)) : y.data && M.push(P(y.data, y.mode)), M;
      }, []);
    }, r.fromString = function(T, M) {
      const y = S(T, s.isKanjiModeEnabled()), b = R(y), l = I(b, M), m = a.find_path(l.map, "start", "end"), h = [];
      for (let c = 1; c < m.length - 1; c++)
        h.push(l.table[m[c]].node);
      return r.fromArray(f(h));
    }, r.rawSplit = function(T) {
      return r.fromArray(
        S(T, s.isKanjiModeEnabled())
      );
    };
  })(st)), st;
}
var Vt;
function de() {
  if (Vt) return G;
  Vt = 1;
  const r = F(), o = ht(), i = Zt(), e = Wt(), t = Xt(), n = xt(), u = te(), s = jt(), a = re(), w = oe(), C = ie(), S = U(), p = fe();
  function f(l, m) {
    const h = l.size, c = n.getPositions(m);
    for (let B = 0; B < c.length; B++) {
      const d = c[B][0], E = c[B][1];
      for (let g = -1; g <= 7; g++)
        if (!(d + g <= -1 || h <= d + g))
          for (let N = -1; N <= 7; N++)
            E + N <= -1 || h <= E + N || (g >= 0 && g <= 6 && (N === 0 || N === 6) || N >= 0 && N <= 6 && (g === 0 || g === 6) || g >= 2 && g <= 4 && N >= 2 && N <= 4 ? l.set(d + g, E + N, !0, !0) : l.set(d + g, E + N, !1, !0));
    }
  }
  function R(l) {
    const m = l.size;
    for (let h = 8; h < m - 8; h++) {
      const c = h % 2 === 0;
      l.set(h, 6, c, !0), l.set(6, h, c, !0);
    }
  }
  function I(l, m) {
    const h = t.getPositions(m);
    for (let c = 0; c < h.length; c++) {
      const B = h[c][0], d = h[c][1];
      for (let E = -2; E <= 2; E++)
        for (let g = -2; g <= 2; g++)
          E === -2 || E === 2 || g === -2 || g === 2 || E === 0 && g === 0 ? l.set(B + E, d + g, !0, !0) : l.set(B + E, d + g, !1, !0);
    }
  }
  function P(l, m) {
    const h = l.size, c = w.getEncodedBits(m);
    let B, d, E;
    for (let g = 0; g < 18; g++)
      B = Math.floor(g / 3), d = g % 3 + h - 8 - 3, E = (c >> g & 1) === 1, l.set(B, d, E, !0), l.set(d, B, E, !0);
  }
  function A(l, m, h) {
    const c = l.size, B = C.getEncodedBits(m, h);
    let d, E;
    for (d = 0; d < 15; d++)
      E = (B >> d & 1) === 1, d < 6 ? l.set(d, 8, E, !0) : d < 8 ? l.set(d + 1, 8, E, !0) : l.set(c - 15 + d, 8, E, !0), d < 8 ? l.set(8, c - d - 1, E, !0) : d < 9 ? l.set(8, 15 - d - 1 + 1, E, !0) : l.set(8, 15 - d - 1, E, !0);
    l.set(c - 8, 8, 1, !0);
  }
  function T(l, m) {
    const h = l.size;
    let c = -1, B = h - 1, d = 7, E = 0;
    for (let g = h - 1; g > 0; g -= 2)
      for (g === 6 && g--; ; ) {
        for (let N = 0; N < 2; N++)
          if (!l.isReserved(B, g - N)) {
            let _ = !1;
            E < m.length && (_ = (m[E] >>> d & 1) === 1), l.set(B, g - N, _), d--, d === -1 && (E++, d = 7);
          }
        if (B += c, B < 0 || h <= B) {
          B -= c, c = -c;
          break;
        }
      }
  }
  function M(l, m, h) {
    const c = new i();
    h.forEach(function(N) {
      c.put(N.mode.bit, 4), c.put(N.getLength(), S.getCharCountIndicator(N.mode, l)), N.write(c);
    });
    const B = r.getSymbolTotalCodewords(l), d = s.getTotalCodewordsCount(l, m), E = (B - d) * 8;
    for (c.getLengthInBits() + 4 <= E && c.put(0, 4); c.getLengthInBits() % 8 !== 0; )
      c.putBit(0);
    const g = (E - c.getLengthInBits()) / 8;
    for (let N = 0; N < g; N++)
      c.put(N % 2 ? 17 : 236, 8);
    return y(c, l, m);
  }
  function y(l, m, h) {
    const c = r.getSymbolTotalCodewords(m), B = s.getTotalCodewordsCount(m, h), d = c - B, E = s.getBlocksCount(m, h), g = c % E, N = E - g, _ = Math.floor(c / E), z = Math.floor(d / E), Gt = z + 1, wt = _ - z, Qt = new a(wt);
    let J = 0;
    const K = new Array(E), mt = new Array(E);
    let j = 0;
    const $t = new Uint8Array(l.buffer);
    for (let k = 0; k < E; k++) {
      const O = k < N ? z : Gt;
      K[k] = $t.slice(J, J + O), mt[k] = Qt.encode(K[k]), J += O, j = Math.max(j, O);
    }
    const Y = new Uint8Array(c);
    let Et = 0, L, D;
    for (L = 0; L < j; L++)
      for (D = 0; D < E; D++)
        L < K[D].length && (Y[Et++] = K[D][L]);
    for (L = 0; L < wt; L++)
      for (D = 0; D < E; D++)
        Y[Et++] = mt[D][L];
    return Y;
  }
  function b(l, m, h, c) {
    let B;
    if (Array.isArray(l))
      B = p.fromArray(l);
    else if (typeof l == "string") {
      let _ = m;
      if (!_) {
        const z = p.rawSplit(l);
        _ = w.getBestVersionForData(z, h);
      }
      B = p.fromString(l, _ || 40);
    } else
      throw new Error("Invalid data");
    const d = w.getBestVersionForData(B, h);
    if (!d)
      throw new Error("The amount of data is too big to be stored in a QR Code");
    if (!m)
      m = d;
    else if (m < d)
      throw new Error(
        `
The chosen QR Code version cannot contain this amount of data.
Minimum version required to store current data is: ` + d + `.
`
      );
    const E = M(m, h, B), g = r.getSymbolSize(m), N = new e(g);
    return f(N, m), R(N), I(N, m), A(N, h, 0), m >= 7 && P(N, m), T(N, E), isNaN(c) && (c = u.getBestMask(
      N,
      A.bind(null, N, h)
    )), u.applyMask(c, N), A(N, h, c), {
      modules: N,
      version: m,
      errorCorrectionLevel: h,
      maskPattern: c,
      segments: B
    };
  }
  return G.create = function(m, h) {
    if (typeof m > "u" || m === "")
      throw new Error("No input text");
    let c = o.M, B, d;
    return typeof h < "u" && (c = o.from(h.errorCorrectionLevel, o.M), B = w.from(h.version), d = u.from(h.maskPattern), h.toSJISFunc && r.setToSJISFunction(h.toSJISFunc)), b(m, B, c, d);
  }, G;
}
var ge = de();
const he = /* @__PURE__ */ Jt(ge);
var dt = {}, gt = {}, Kt;
function we() {
  return Kt || (Kt = 1, (function(r) {
    function o(i) {
      if (typeof i == "number" && (i = i.toString()), typeof i != "string")
        throw new Error("Color should be defined as hex string");
      let e = i.slice().replace("#", "").split("");
      if (e.length < 3 || e.length === 5 || e.length > 8)
        throw new Error("Invalid hex color: " + i);
      (e.length === 3 || e.length === 4) && (e = Array.prototype.concat.apply([], e.map(function(n) {
        return [n, n];
      }))), e.length === 6 && e.push("F", "F");
      const t = parseInt(e.join(""), 16);
      return {
        r: t >> 24 & 255,
        g: t >> 16 & 255,
        b: t >> 8 & 255,
        a: t & 255,
        hex: "#" + e.slice(0, 6).join("")
      };
    }
    r.getOptions = function(e) {
      e || (e = {}), e.color || (e.color = {});
      const t = typeof e.margin > "u" || e.margin === null || e.margin < 0 ? 4 : e.margin, n = e.width && e.width >= 21 ? e.width : void 0, u = e.scale || 4;
      return {
        width: n,
        scale: n ? 4 : u,
        margin: t,
        color: {
          dark: o(e.color.dark || "#000000ff"),
          light: o(e.color.light || "#ffffffff")
        },
        type: e.type,
        rendererOpts: e.rendererOpts || {}
      };
    }, r.getScale = function(e, t) {
      return t.width && t.width >= e + t.margin * 2 ? t.width / (e + t.margin * 2) : t.scale;
    }, r.getImageWidth = function(e, t) {
      const n = r.getScale(e, t);
      return Math.floor((e + t.margin * 2) * n);
    }, r.qrToImageData = function(e, t, n) {
      const u = t.modules.size, s = t.modules.data, a = r.getScale(u, n), w = Math.floor((u + n.margin * 2) * a), C = n.margin * a, S = [n.color.light, n.color.dark];
      for (let p = 0; p < w; p++)
        for (let f = 0; f < w; f++) {
          let R = (p * w + f) * 4, I = n.color.light;
          if (p >= C && f >= C && p < w - C && f < w - C) {
            const P = Math.floor((p - C) / a), A = Math.floor((f - C) / a);
            I = S[s[P * u + A] ? 1 : 0];
          }
          e[R++] = I.r, e[R++] = I.g, e[R++] = I.b, e[R] = I.a;
        }
    };
  })(gt)), gt;
}
var Ht;
function me() {
  if (Ht) return dt;
  Ht = 1;
  const r = we();
  function o(t, n) {
    const u = t.a / 255, s = n + '="' + t.hex + '"';
    return u < 1 ? s + " " + n + '-opacity="' + u.toFixed(2).slice(1) + '"' : s;
  }
  function i(t, n, u) {
    let s = t + n;
    return typeof u < "u" && (s += " " + u), s;
  }
  function e(t, n, u) {
    let s = "", a = 0, w = !1, C = 0;
    for (let S = 0; S < t.length; S++) {
      const p = Math.floor(S % n), f = Math.floor(S / n);
      !p && !w && (w = !0), t[S] ? (C++, S > 0 && p > 0 && t[S - 1] || (s += w ? i("M", p + u, 0.5 + f + u) : i("m", a, 0), a = 0, w = !1), p + 1 < n && t[S + 1] || (s += i("h", C), C = 0)) : a++;
    }
    return s;
  }
  return dt.render = function(n, u, s) {
    const a = r.getOptions(u), w = n.modules.size, C = n.modules.data, S = w + a.margin * 2, p = a.color.light.a ? "<path " + o(a.color.light, "fill") + ' d="M0 0h' + S + "v" + S + 'H0z"/>' : "", f = "<path " + o(a.color.dark, "stroke") + ' d="' + e(C, w, a.margin) + '"/>', R = 'viewBox="0 0 ' + S + " " + S + '"', P = '<svg xmlns="http://www.w3.org/2000/svg" ' + (a.width ? 'width="' + a.width + '" height="' + a.width + '" ' : "") + R + ' shape-rendering="crispEdges">' + p + f + `</svg>
`;
    return typeof s == "function" && s(null, P), P;
  }, dt;
}
var Ee = me();
const Ce = /* @__PURE__ */ Jt(Ee);
function ye(r, o = {}) {
  return Ce.render(he.create(r, o), o);
}
export {
  ye as toSvg
};

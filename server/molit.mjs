/**
 * 국토교통부 실거래가 Open API 연동 — 아파트 / 연립·다세대 / 오피스텔 매매.
 *
 *   MOLIT_SERVICE_KEY=<공공데이터포털 일반인증키(Decoding)> node server/fetch-auctions.mjs ...
 *
 * 키가 없으면 아무 것도 하지 않는다(기존 흐름 그대로).
 * 키가 있으면 **전유면적**이 비슷한(±12%) 최근 실거래를 모아 평균 거래금액을
 * `estimatedMarketWon` · `estimatedMarketNote` 로 붙인다.
 *
 *  - 아파트:   /1613000/RTMSDataSvcAptTradeDev/getRTMSDataSvcAptTradeDev
 *  - 연립다세대: /1613000/RTMSDataSvcRHTradeDev/getRTMSDataSvcRHTradeDev
 *  - 오피스텔:  /1613000/RTMSDataSvcOffiTradeDev/getRTMSDataSvcOffiTradeDev
 *  (개발계정 경로가 없으면 운영계정 경로 …Dev 없이 한 번 더 시도한다.)
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REGION_FILE = resolve(HERE, 'molit-regions.json');
const MOLIT_BASE = 'https://apis.data.go.kr/1613000';

/** 유형별 매매 실거래가 operation 후보(개발용 → 운영용). */
export const MOLIT_TYPES = {
  APARTMENT: {
    ops: ['RTMSDataSvcAptTradeDev/getRTMSDataSvcAptTradeDev', 'RTMSDataSvcAptTrade/getRTMSDataSvcAptTrade'],
    nameKeys: ['aptNm', 'complexNm'],
  },
  VILLA: {
    ops: ['RTMSDataSvcRHTradeDev/getRTMSDataSvcRHTradeDev', 'RTMSDataSvcRHTrade/getRTMSDataSvcRHTrade'],
    nameKeys: ['mhouseNm', 'houseNm', 'aptNm'],
  },
  OFFICETEL: {
    ops: ['RTMSDataSvcOffiTradeDev/getRTMSDataSvcOffiTradeDev', 'RTMSDataSvcOffiTrade/getRTMSDataSvcOffiTrade'],
    nameKeys: ['offiNm', 'houseNm'],
  },
};

let regionCache = null;

/** 시군구 코드표(2026-10-25 법정동 기준) — molit-regions.json */
export function loadRegions(file = REGION_FILE) {
  if (!regionCache || file !== REGION_FILE) {
    regionCache = JSON.parse(readFileSync(file, 'utf8'));
  }
  return regionCache;
}

/** 2026 개편으로 이름이 바뀐 시·도·시군구 별칭. */
const SIDO_ALIAS = {
  광주광역시: '전남광주통합특별시',
  전라남도: '전남광주통합특별시',
  강원도: '강원특별자치도',
  전라북도: '전북특별자치도',
};
const DISTRICT_ALIAS = {
  '인천광역시 중구': '인천광역시 제물포구',
  '인천광역시 동구': '인천광역시 제물포구',
  '인천광역시 서구': '인천광역시 서해구',
};

/**
 * 주소·지역 문자열에서 5자리 시군구 코드(LAWD_CD)를 찾는다.
 * "서울특별시 강남구" → ["11680"], "경기도 수원시 팔달구" → ["41115"],
 * 구가 생략된 "경기도 수원시" → 수원시 산하 구 코드들.
 */
export function lawdCodesOf(text) {
  const table = loadRegions();
  const districts = table.districts ?? {};
  const groups = table.groups ?? {};
  const tokens = String(text ?? '').trim().split(/\s+/).filter(Boolean);
  if (tokens.length < 2) {
    // "세종특별자치시" 처럼 한 낱말인 경우
    if (tokens.length === 1) {
      const hit = Object.entries(districts).find(([name]) => name.startsWith(tokens[0]));
      if (hit) return [hit[1]];
    }
    return [];
  }
  const sido = tokens[0];
  const rest1 = tokens[1];
  const rest2 = tokens.length >= 3 ? `${tokens[1]} ${tokens[2]}` : '';
  const sidos = [sido, SIDO_ALIAS[sido]].filter(Boolean);

  const tryKey = (key) => {
    const alias = DISTRICT_ALIAS[key];
    if (alias && districts[alias]) return [districts[alias]];
    // 구가 있는 시("경기도 수원시")는 산하 구 코드들을 먼저 쓴다 — 대표 코드 41110 은 실거래 API 에서 비어 있다.
    if (groups[key]) return [...groups[key]];
    if (districts[key]) return [districts[key]];
    return null;
  };

  for (const sd of sidos) {
    if (rest2) {
      const hit = tryKey(`${sd} ${rest2}`);
      if (hit) return hit;
    }
    const hit1 = tryKey(`${sd} ${rest1}`);
    if (hit1) return hit1;
  }

  // 이름이 조금 다른 경우 — 같은 시·도 안에서 시군구 이름만 맞춰 본다.
  for (const sd of sidos) {
    const found = Object.entries(districts).find(([name]) => name.startsWith(`${sd} `) && name.endsWith(` ${rest1}`));
    if (found) return [found[1]];
    const foundGroup = Object.entries(groups).find(([name]) => name.startsWith(`${sd} `) && name.endsWith(` ${rest1}`));
    if (foundGroup) return [...foundGroup[1]];
  }
  return [];
}

function decodeKey(key) {
  const trimmed = String(key ?? '').trim();
  return trimmed.includes('%') ? decodeURIComponent(trimmed) : trimmed;
}

function pick(obj, keys) {
  for (const key of keys) {
    const value = obj?.[key];
    if (value !== undefined && value !== null && String(value).trim() !== '') return value;
  }
  return '';
}

/** XML 응답에서 <item> 블록을 꺼낸다. */
export function parseMolitXml(xml) {
  const blocks = String(xml ?? '').match(/<item>[\s\S]*?<\/item>/g) ?? [];
  return blocks.map((block) => {
    const get = (tag) => {
      const m = block.match(new RegExp(`<${tag}>([\\s\\S]*?)<\\/${tag}>`));
      return m ? m[1].replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').trim() : '';
    };
    return {
      dealAmount: get('dealAmount'),
      excluUseAr: get('excluUseAr'),
      umdNm: get('umdNm'),
      aptNm: get('aptNm') || get('mhouseNm') || get('offiNm') || get('houseNm'),
      jibun: get('jibun'),
      floor: get('floor'),
      dealYear: get('dealYear'),
      dealMonth: get('dealMonth'),
      dealDay: get('dealDay'),
      buildYear: get('buildYear'),
    };
  });
}

/** JSON·XML 어느 쪽으로 오든 실거래 목록을 같은 모양으로 돌려준다. */
export function parseMolitResponse(text) {
  const raw = String(text ?? '');
  // 1) JSON 이면
  try {
    const payload = JSON.parse(raw);
    if (payload?.OpenAPI_ServiceResponse) {
      const header = payload.OpenAPI_ServiceResponse.cmmMsgHeader ?? {};
      throw new Error(`국토부 인증 오류: ${header.returnAuthMsg ?? header.errMsg ?? 'UNKNOWN'}`);
    }
    const body = payload?.response?.body ?? payload?.body ?? {};
    const items = body?.items?.item ?? body?.items ?? [];
    const list = Array.isArray(items) ? items : [items];
    if (list.length > 0) return list;
    if (headerCode(payload) === '00') return [];
  } catch (error) {
    if (String(error.message).startsWith('국토부 인증 오류')) throw error;
    // JSON 이 아니면 XML 로 읽는다.
  }
  // 2) XML
  const code = raw.match(/<resultCode>([^<]*)<\/resultCode>/)?.[1]?.trim();
  if (code && code !== '00' && code !== '000') {
    const msg = raw.match(/<resultMsg>([^<]*)<\/resultMsg>/)?.[1]?.trim() ?? '';
    throw new Error(`국토부 실거래 오류: ${code} ${msg}`);
  }
  return parseMolitXml(raw);
}

function headerCode(payload) {
  const header = payload?.response?.header ?? payload?.header ?? {};
  return String(header.resultCode ?? '').trim();
}

/** 한 달치 매매 실거래 원본 목록. 실패하면 Error. */
export async function fetchMolitTrades({ serviceKey, kind, lawdCd, yearMonth, fetchImpl = fetch }) {
  const type = MOLIT_TYPES[kind];
  if (!type) throw new Error(`지원하지 않는 실거래 종류: ${kind}`);
  const key = decodeKey(serviceKey);
  let lastError = null;
  for (const op of type.ops) {
    const url = `${MOLIT_BASE}/${op}?serviceKey=${encodeURIComponent(key)}`
      + `&LAWD_CD=${encodeURIComponent(lawdCd)}&DEAL_YMD=${encodeURIComponent(yearMonth)}`
      + '&pageNo=1&numOfRows=100&resultType=json';
    const response = await fetchImpl(url, { headers: { Accept: 'application/json, application/xml, text/xml, */*' } });
    const text = await response.text();
    if (response.status === 404 || /NO_OPENAPI_SERVICE_ERROR|해당 오픈API 서비스가 없거나/i.test(text)) {
      lastError = new Error(`operation 없음: ${op}`);
      continue;
    }
    if (response.status >= 400) {
      lastError = new Error(`국토부 실거래 HTTP ${response.status}`);
      continue;
    }
    try {
      return parseMolitResponse(text);
    } catch (error) {
      lastError = error;
      if (/인증 오류|SERVICE_KEY|키/.test(error.message)) throw error;
    }
  }
  throw lastError ?? new Error('국토부 실거래를 받지 못했습니다');
}

function normalizeName(text) {
  return String(text ?? '')
    .replace(/\([^)]*\)/g, '')
    .replace(/(아파트|아파트단지|주상복합|오피스텔)$/g, '')
    .replace(/\s+/g, '')
    .toLowerCase();
}

/** 원본 줄 하나 → 계산에 쓰는 모양. */
export function normalizeTrade(raw) {
  if (!raw) return null;
  const amountText = String(pick(raw, ['dealAmount', 'dealAmountText', '거래금액'])).replace(/[^0-9]/g, '');
  const amount = Number(amountText);
  const area = Number(String(pick(raw, ['excluUseAr', 'excluUseArText', '전용면적'])).replace(/,/g, ''));
  const priceWon = Number.isFinite(amount) && amount > 0 ? amount * 10_000 : 0;
  const areaSqm = Number.isFinite(area) && area > 0 ? area : 0;
  if (!priceWon || !areaSqm) return null;
  const dong = String(pick(raw, ['umdNm', '법정동'])).trim();
  const name = String(pick(raw, ['aptNm', 'mhouseNm', 'offiNm', 'houseNm', '단지명', '아파트'])).trim();
  const year = String(pick(raw, ['dealYear', '년'])).trim() || '0';
  const month = String(pick(raw, ['dealMonth', '월'])).trim().padStart(2, '0');
  const day = String(pick(raw, ['dealDay', '일'])).trim().padStart(2, '0');
  return {
    priceWon,
    areaSqm,
    umdNm: dong,
    name,
    floor: String(pick(raw, ['floor', '층'])).trim(),
    dealDate: `${year}-${month}-${day}`,
  };
}

/**
 * 실거래 목록에서 이 물건의 예상 시세를 계산한다.
 *  - 전유면적이 비슷한 거래만(±12%, 최소 ±3.3㎡)
 *  - 같은 동 → 같은 단지 이름 순으로 좁혀 가고, 없으면 전체로 되돌아간다
 *  - 가장 최근 거래 최대 12건 평균 → 만원 단위 반올림
 */
export function estimateFromTrades(trades, { areaSqm, umdNm = '', buildingName = '', limit = 12 } = {}) {
  if (!Array.isArray(trades) || trades.length === 0 || !(Number(areaSqm) > 0)) return null;
  const target = Number(areaSqm);
  const normalized = trades.map(normalizeTrade).filter(Boolean);
  const tolerance = Math.max(3.3, target * 0.12);
  let pool = normalized.filter((t) => Math.abs(t.areaSqm - target) <= tolerance);
  if (pool.length === 0) return null;

  const dong = String(umdNm ?? '').trim().replace(/(동|가|읍|면)$/, '');
  if (dong) {
    const sameDong = pool.filter((t) => t.umdNm && t.umdNm.replace(/(동|가|읍|면)$/, '') === dong);
    if (sameDong.length > 0) pool = sameDong;
  }
  const key = normalizeName(buildingName);
  if (key && key.length >= 2) {
    const named = pool.filter((t) => {
      const n = normalizeName(t.name);
      return n.length >= 2 && (n.includes(key) || key.includes(n));
    });
    if (named.length > 0) pool = named;
  }
  pool = [...pool].sort((a, b) => String(b.dealDate).localeCompare(String(a.dealDate)));
  const recent = pool.slice(0, limit);
  if (recent.length === 0) return null;
  const avg = recent.reduce((acc, t) => acc + t.priceWon, 0) / recent.length;
  const priceWon = Math.round(avg / 10_000) * 10_000;
  const months = [...new Set(recent.map((t) => t.dealDate.slice(0, 7)).filter((m) => m && m !== '0-'))].sort();
  return {
    priceWon,
    count: recent.length,
    areaSqm: Math.round(target * 100) / 100,
    period: months.length ? `${months[0]}~${months[months.length - 1]}` : '',
  };
}

function formatArea(value) {
  const rounded = Math.round(Number(value) * 100) / 100;
  return Number.isInteger(rounded) ? String(rounded) : String(rounded);
}

/** 주소에서 법정동 이름("대치동")을 꺼낸다. */
export function extractDong(address) {
  const tokens = String(address ?? '').split(/\s+/).filter(Boolean);
  const hit = tokens.find((t) => /^[가-힣0-9]+(동|읍|면|가)$/.test(t));
  return hit ?? '';
}

/** 물건 이름에서 단지·건물 이름을 꺼낸다 — 주소·번지·동·호수를 뺀 나머지. */
export function extractBuildingName(name) {
  const tokens = String(name ?? '').split(/\s+/).filter(Boolean);
  const keep = tokens.filter((t) => {
    if (/^\d+(-\d+)?$/.test(t)) return false;
    if (/^(서울|부산|대구|인천|광주|대전|울산|세종|경기|강원|충북|충남|전북|전남|경북|경남|제주)/.test(t)) return false;
    if (/[시군구]$/.test(t)) return false;
    if (/^(동|가|읍|면)$/.test(t)) return false;
    if (/(동|가|읍|면)$/.test(t) && t.length <= 4) return false;
    if (/\d+\s*(동|층)?\s*\d*\s*호(실)?$/.test(t)) return false;
    if (/\d+동$/.test(t)) return false;
    return true;
  });
  return keep.join(' ').replace(/아파트$/, '').trim();
}

/** 최근 monthsBack 개월의 YYYYMM (KST 기준). */
export function recentMonths(today = new Date(), monthsBack = 3) {
  const kst = new Date(today.getTime() + 9 * 3600 * 1000);
  const months = [];
  for (let i = 0; i < monthsBack; i++) {
    const d = new Date(Date.UTC(kst.getUTCFullYear(), kst.getUTCMonth() - i, 1));
    months.push(`${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}`);
  }
  return months;
}

/**
 * 물건 목록에 실거래 기반 예상 시세(estimatedMarketWon)를 붙인다.
 * 키가 없거나 실패하면 조용히 건너뛰고 기존 흐름을 막지 않는다.
 */
export async function applyMolitEstimates(items, {
  serviceKey = process.env.MOLIT_SERVICE_KEY ?? '',
  today = new Date(),
  monthsBack = 3,
  delayMs = 250,
  maxRequests = 800,
  fetchImpl = fetch,
  log = () => {},
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
} = {}) {
  const key = String(serviceKey ?? '').trim();
  const stats = { applied: 0, requests: 0, skipped: null, errors: [] };
  if (!key) {
    stats.skipped = 'MOLIT_SERVICE_KEY 없음';
    return stats;
  }
  const months = recentMonths(today, monthsBack);
  const cache = new Map();
  const apiErrors = new Set();

  for (const item of items) {
    const kind = item?.category;
    if (!MOLIT_TYPES[kind]) continue;
    const areaSqm = Number(item.buildingAreaSqm) > 0 ? Number(item.buildingAreaSqm) : 0;
    if (!(areaSqm > 0)) continue;
    const codes = lawdCodesOf(item.region || item.address || item.name);
    if (codes.length === 0) continue;
    const lawdCd = codes[0];
    const umdNm = extractDong(item.address || item.name);
    const buildingName = extractBuildingName(item.name);

    let best = null;
    for (const month of months) {
      const cacheKey = `${kind}|${lawdCd}|${month}`;
      if (!cache.has(cacheKey)) {
        if (stats.requests >= maxRequests) {
          cache.set(cacheKey, []);
          continue;
        }
        if (stats.requests > 0 && delayMs > 0) await sleep(delayMs);
        stats.requests++;
        try {
          const raw = await fetchMolitTrades({ serviceKey: key, kind, lawdCd, yearMonth: month, fetchImpl });
          cache.set(cacheKey, raw);
        } catch (error) {
          cache.set(cacheKey, []);
          if (apiErrors.size < 3 && !apiErrors.has(error.message)) {
            apiErrors.add(error.message);
            stats.errors.push(error.message);
            log(`실거래 조회 실패 ${kind} ${lawdCd} ${month}: ${error.message}`);
          }
          // 인증키 오류면 더 시도하지 않는다.
          if (/인증 오류|SERVICE_KEY/.test(error.message)) {
            stats.skipped = error.message;
            return stats;
          }
        }
      }
      const trades = cache.get(cacheKey);
      const estimate = estimateFromTrades(trades, { areaSqm, umdNm, buildingName });
      if (estimate && (!best || estimate.count > best.count)) best = estimate;
    }
    if (best) {
      item.estimatedMarketWon = best.priceWon;
      item.estimatedMarketCount = best.count;
      item.estimatedMarketNote = `국토부 실거래 ${best.count}건 평균${best.period ? ` · ${best.period}` : ''} · 전용 ${formatArea(best.areaSqm)}㎡`;
      stats.applied++;
    }
  }
  return stats;
}

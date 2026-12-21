#!/usr/bin/env node
/**
 * 경매픽 물건 수집기 — 하루 한 번, 저속으로 모아 정적 JSON 으로 남긴다.
 *
 *   node server/fetch-auctions.mjs --out data
 *
 * 왜 앱이 직접 부르지 않는가
 *  - 법원경매정보(courtauction.go.kr)는 공식 Open API가 없고, 빠르게 연속 호출하면
 *    **IP 를 약 1시간 차단**한다(응답은 HTTP 200 이지만 `data.ipcheck === false`).
 *  - 온비드 공공데이터 API는 하루 호출 한도가 있어 설치자 수만큼 나눠 쓰게 된다.
 *  그래서 이 스크립트가 하루 한 번만, 요청 사이 1.2초 이상 쉬며 모아 두고
 *  앱은 결과 JSON 한 장만 받는다.
 *
 * 소스
 *  1) 법원경매정보 — 매각공고 목록 → 공고 상세(사건·물건)
 *     POST /pgj/pgjComm/selectCortOfcCdLst.on        법원 코드
 *     POST /pgj/pgj143/selectRletDspslPbanc.on       매각공고 목록
 *     POST /pgj/pgj143/selectRletDspslPbancDtl.on    공고 상세(사건/물건)
 *  2) 온비드 — 부동산·동산 물건목록 Open API (data.go.kr 15157207 · 15157232)
 *
 * 환경변수
 *  ONBID_SERVICE_KEY   공공데이터포털 일반인증키(디코딩 값). 없으면 온비드는 건너뛴다.
 *  MOLIT_SERVICE_KEY   국토교통부 실거래가 Open API 인증키(디코딩 값). 있으면 전유면적 기준
 *                      최근 실거래 평균을 estimatedMarketWon 으로 붙인다. 없어도 그대로 동작한다.
 *
 * 옵션
 *  --out <dir>        결과 폴더(기본 ./data)
 *  --detail-limit <n> 법원경매 물건 상세(물건명세서·기일내역·배당요구종기·대지권)까지
 *                     받아 올 물건 수(기본 0). 한 건마다 요청이 하나씩 늘어 느리다.
 *  --courts <codes>   쉼표로 구분한 법원 코드(기본: 서울 5개 법원)
 *  --months <list>    조회 월 YYYYMM(기본: 이번 달, 다음 달)
 *  --max-notices <n>  한 법원·달에서 상세까지 볼 공고 수(기본 12)
 *  --delay <ms>       요청 사이 최소 간격(기본 1200, 1000 미만은 강제로 1200)
 *  --onbid-pages <n>  온비드 페이지 수(기본 3, 페이지당 100건)
 *  --onbid-rows <n>   페이지당 건수(기본 100)
 *  --skip-court / --skip-onbid
 *  --dry-run          파일을 쓰지 않고 결과 요약만 출력
 *
 * 종료 코드
 *  0 정상, 3 법원경매정보 IP 차단(부분 결과는 남긴다), 1 그 밖의 실패
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyMolitEstimates } from './molit.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');

// ---- 인자 -----------------------------------------------------------------

function parseArgs(argv) {
  const args = {
    out: resolve(ROOT, 'data'),
    courts: 'B000210,B000211,B000215,B000212,B000213',
    months: '',
    maxNotices: 8,
    delay: 3000,
    onbidPages: 0,
    onbidRealtyPages: 4,
    onbidMovablePages: 1,
    onbidRows: 100,
    bidDays: 30,
    skipCourt: false,
    skipOnbid: false,
    dryRun: false,
    allCourts: false,
    debug: false,
    srchYmd: '',
    bidDvsCd: '000331',
    detailLimit: 0,
    detailPerNotice: 0,
  };
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    const next = () => argv[++i];
    switch (key) {
      case '--out': args.out = resolve(process.cwd(), next()); break;
      case '--courts': args.courts = next(); break;
      case '--months': args.months = next(); break;
      case '--max-notices': args.maxNotices = Number(next()); break;
      case '--delay': args.delay = Number(next()); break;
      case '--onbid-pages': args.onbidPages = Number(next()); break;
      case '--onbid-realty-pages': args.onbidRealtyPages = Number(next()); break;
      case '--onbid-movable-pages': args.onbidMovablePages = Number(next()); break;
      case '--bid-days': args.bidDays = Number(next()); break;
      case '--onbid-rows': args.onbidRows = Number(next()); break;
      case '--skip-court': args.skipCourt = true; break;
      case '--skip-onbid': args.skipOnbid = true; break;
      case '--dry-run': args.dryRun = true; break;
      case '--all-courts': args.allCourts = true; break;
      case '--debug': args.debug = true; break;
      case '--srch-ymd': args.srchYmd = next(); break;
      case '--bid-dvs': args.bidDvsCd = next(); break;
      case '--detail-limit': args.detailLimit = Math.max(0, Number(next()) || 0); break;
      case '--detail-per-notice': args.detailPerNotice = Math.max(0, Number(next()) || 0); break;
      default:
        if (key.startsWith('--')) throw new Error(`알 수 없는 옵션: ${key}`);
    }
  }
  args.delay = Math.max(1200, Number.isFinite(args.delay) ? args.delay : 3000);
  if (!args.months) {
    const now = new Date();
    const thisMonth = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}`;
    const nextDate = new Date(now.getFullYear(), now.getMonth() + 1, 1);
    const nextMonth = `${nextDate.getFullYear()}${String(nextDate.getMonth() + 1).padStart(2, '0')}`;
    args.months = `${thisMonth},${nextMonth}`;
  }
  return args;
}

const IS_MAIN = (() => {
  const entry = process.argv[1] ? resolve(process.argv[1]) : '';
  return entry === fileURLToPath(import.meta.url);
})();

// 테스트에서 이 파일을 import 하면 수집을 시작하지 않는다.
const args = IS_MAIN ? parseArgs(process.argv.slice(2)) : parseArgs([]);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** KST 기준 사람이 읽는 시각. */
function kstStamp(date = new Date()) {
  const parts = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Asia/Seoul',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(date).reduce((acc, p) => ({ ...acc, [p.type]: p.value }), {});
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}+09:00`;
}

function log(...parts) {
  console.log(`[${new Date().toISOString().slice(11, 19)}]`, ...parts);
}

// ---- 법원경매정보 ---------------------------------------------------------

const COURT_BASE = 'https://www.courtauction.go.kr';
const COURT_ENTRY = `${COURT_BASE}/pgj/index.on?w2xPath=/pgj/ui/pgj100/PGJ143M01.xml&pgjId=143M01`;
const UA = 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Mobile Safari/537.36';

class BlockedError extends Error {
  constructor(message) {
    super(message);
    this.name = 'BlockedError';
  }
}

/** 아주 작은 쿠키 항아리 — JSESSIONID·WMONID 만 있으면 된다. */
const cookieJar = new Map();

function cookieHeader() {
  return [...cookieJar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
}

function absorbCookies(response) {
  const raw = response.headers.getSetCookie?.() ?? [];
  for (const line of raw) {
    const [pair] = line.split(';');
    const index = pair.indexOf('=');
    if (index > 0) cookieJar.set(pair.slice(0, index).trim(), pair.slice(index + 1).trim());
  }
}

const courtStats = { requests: 0, blocked: false, notices: 0, details: 0, detailFailures: 0 };

async function courtRequest(path, body, { json = true } = {}) {
  if (courtStats.blocked) throw new BlockedError('이미 차단된 상태입니다');
  await sleep(args.delay);
  courtStats.requests++;
  const response = await fetch(`${COURT_BASE}${path}`, {
    method: 'POST',
    headers: {
      'Content-Type': json ? 'application/json; charset=UTF-8' : 'application/x-www-form-urlencoded; charset=UTF-8',
      'Accept': 'application/json, text/plain, */*',
      'Origin': COURT_BASE,
      'Referer': COURT_ENTRY,
      'User-Agent': UA,
      'Cookie': cookieHeader(),
    },
    body: json ? JSON.stringify(body) : new URLSearchParams(body).toString(),
  });
  absorbCookies(response);
  const text = await response.text();
  let payload = null;
  try {
    payload = JSON.parse(text);
  } catch {
    return { status: response.status, payload: null, text };
  }
  const data = payload?.data ?? {};
  if (data.ipcheck === false || String(payload?.message ?? '').includes('차단')) {
    courtStats.blocked = true;
    throw new BlockedError(payload?.message || 'IP 차단');
  }
  return { status: response.status, payload };
}

async function warmupCourt() {
  const response = await fetch(COURT_ENTRY, {
    headers: { 'User-Agent': UA, 'Accept': 'text/html' },
  });
  absorbCookies(response);
  await response.text();
  log('법원경매정보 세션 준비', response.status, [...cookieJar.keys()].join(','));
}

async function courtCodes() {
  const { payload } = await courtRequest('/pgj/pgjComm/selectCortOfcCdLst.on', {}, { json: false });
  const rows = payload?.data?.result ?? [];
  return rows.map((row) => ({ code: row.cortOfcCd, name: row.cortOfcNm }));
}

async function noticeList(code, month, bidType = '000331') {
  const { payload } = await courtRequest('/pgj/pgj143/selectRletDspslPbanc.on', {
    dma_srchDspslPbanc: {
      srchYmd: args.srchYmd || month,
      cortOfcCd: code,
      bidDvsCd: bidType,
      srchBtnYn: 'Y',
    },
  });
  if (args.debug) {
    const data = payload?.data ?? {};
    log('DEBUG 목록', code, month, 'status', payload?.status, 'message', payload?.message,
      'keys', Object.keys(data).join(','),
      'first', JSON.stringify((data.dlt_rletDspslPbancLst ?? [])[0] ?? null).slice(0, 400));
  }
  return payload?.data?.dlt_rletDspslPbancLst ?? [];
}

async function noticeDetail(notice) {
  const body = {
    dma_srchGnrlPbanc: {
      cortOfcCd: notice.cortOfcCd,
      dspslDxdyYmd: notice.dspslDxdyYmd,
      jdbnCd: notice.jdbnCd,
      bidDvsCd: notice.bidDvsCd,
      dspslRealId: notice.dspslRealId,
      realBidPerd: notice.realBidPerd,
      bidBgngYmd: notice.bidBgngYmd,
      bidEndYmd: notice.bidEndYmd,
      dspslPlcNm: notice.dspslPlcNm,
    },
  };
  const { payload, status } = await courtRequest('/pgj/pgj143/selectRletDspslPbancDtl.on', body);
  // 응답 모양: { data: { result: { dspslPbanc: { csCnt, pbancInfo: { lst: [ { csNo, usgNm, aeeEvlAmt, lwsDspslPrc, dspslRmk, st, dspslSeq } ] } } } }
  const list = payload?.data?.result?.dspslPbanc?.pbancInfo?.lst
    ?? payload?.data?.result?.pbancInfo?.lst
    ?? [];
  if (args.debug) {
    log('DEBUG 상세', notice.dspslRealId, 'http', status, '건', list.length,
      'first', JSON.stringify(list[0] ?? null).slice(0, 300));
  }
  return Array.isArray(list) ? list : [];
}

/** 응답에 섞인 HTML 을 걷어낸다 — 최저매각가는 `<img alt="첫번째"> 364,000,000<br>` 처럼 온다. */
export function stripHtml(text) {
  // <br />·</br> 같은 줄바꿈 태그와 남은 태그를 공백으로 바꾸고, HTML 엔티티를 풀어 준다.
  // `&amp;apos;` 처럼 두 번 이스케이프된 값도 풀리도록 몇 번 반복한다(v1.3.2).
  let value = String(text ?? '')
    .replace(/<\s*br\s*\/?\s*>/gi, ' ')
    .replace(/<\s*\/\s*br\s*>/gi, ' ')
    .replace(/<[^>]*>/g, ' ');
  for (let i = 0; i < 3; i++) {
    const next = value
      .replace(/&nbsp;/gi, ' ')
      .replace(/&lt;/gi, '<')
      .replace(/&gt;/gi, '>')
      .replace(/&quot;/gi, '"')
      .replace(/&#0*39;/g, "'")
      .replace(/&apos;/gi, "'")
      .replace(/&amp;/gi, '&');
    if (next === value) break;
    value = next;
  }
  return value.replace(/\s+/g, ' ').trim();
}

/** FNV-1a 32비트 해시(36진수) — 같은 물건이면 매번 같은 값이 나온다. */
export function shortHash(text) {
  let hash = 2166136261;
  const source = String(text ?? '');
  for (let i = 0; i < source.length; i++) {
    hash ^= source.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

/**
 * 법원경매 물건 id — 한 사건(caseNo)에 여러 필지·호실이 딸려 `dspslSeq` 가 겹친다.
 * 같은 사건의 다른 줄이 같은 id 를 받으면 목록 열쇠·선택이 덮어써지므로, 줄마다 다른
 * 내용(이름·주소·면적)의 해시와 순번을 붙여 겹치지 않는 id 를 만든다(v1.3.2).
 */
export function courtRowId(cortOfcCd, caseNo, dspslSeq, rowIndex, fingerprint) {
  const base = `court:${cortOfcCd}:${caseNo}:${dspslSeq ?? ''}`;
  return `${base}:${rowIndex}:${shortHash(fingerprint)}`.slice(0, 180);
}

/** "첫번째 364,000,000 입찰시간(10:00)" → 364000000. */
export function priceFromHtml(text) {
  const cleaned = stripHtml(text);
  const match = cleaned.match(/-?[0-9][0-9,]{2,}/);
  if (!match) return 0;
  const value = Number(match[0].replace(/,/g, ''));
  return Number.isFinite(value) ? value : 0;
}

/** 주소 한 줄에서 "[상세내역]" 앞부분(주소·호실)만 남긴다. */
export function addressHead(st) {
  const head = String(st ?? '').split(/\[상세내역\]/)[0];
  return stripHtml(head.replace(/<br\s*\/?>/gi, ' ')).replace(/\s+/g, ' ').trim();
}

const STRUCTURE_WORDS = [
  '철근콘크리트', '철골철근콘크리트', '철골', '스틸', '경량철골', '벽돌', '블록', '블럭', '조립식', '판넬', '패널',
  '목조', '기와', '스라브', '슬라브', '석조', '콘크리트', 'ALC', 'alc', '짜맞춤', '샌드위치',
];
const LAND_WORDS = [
  '대지', '임야', '답', '전', '잡종지', '공장용지', '과수원', '목장용지', '도로', '구거', '하천',
  '주차장', '수도용지', '양어장', '묘지', '주택부지', '토지', '분묘', '잡종', '전답',
];

/** 숫자에 천단위 쉼표 — 면적 표기용. */
export function formatNumber(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return '';
  const fixed = Math.round(number * 100) / 100;
  const [whole, frac] = String(fixed).split('.');
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return frac ? `${grouped}.${frac.replace(/0+$/, '').replace(/\.$/, '')}` : grouped;
}

/** `<br>` 를 줄바꿈으로 살린 뒤 [상세내역] 뒷부분을 줄 단위로 돌려준다. */
function detailLinesAfter(st) {
  const raw = String(st ?? '');
  const split = raw.split(/\[상세내역\]/i);
  const tail = split.length > 1 ? split.slice(1).join(' ') : '';
  return tail
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .split('\n')
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
}

/**
 * 법원경매 `st`(주소 + 상세내역)에서 **이 물건의 전유면적**과 구조·층별 내역을 뽑는다.
 *
 * 상세내역은 `철근콘크리트조 경사지붕 8층 지하1층 663.02㎡ 1층 330.46㎡ … 8층 191.82㎡` 처럼
 * **건물 전체의 층별 면적**을 먼저 늘어놓고, 마지막에 이 물건의 **전유면적**(`철근콘크리트조 144.09㎡`)을
 * 따로 적는다. 예전 `areaOf` 는 이 중 가장 큰 숫자(663.02 — 지하 1층 전체)를 목록에 썼기 때문에
 * 아파트 한 채가 단지 전체 면적처럼 보였다.
 *
 * @returns {{
 *   areaText: string, buildingAreaText: string, buildingAreaSqm: number|null,
 *   landAreaText: string, landAreaSqm: number|null,
 *   structure: string, detailText: string, areaLines: string[],
 *   floorAreas: Array<{label: string, areaSqm: number, note: string}>,
 * }}
 */
export function parseAreaDetail(st) {
  const empty = {
    areaText: '', buildingAreaText: '', buildingAreaSqm: null,
    landAreaText: '', landAreaSqm: null,
    structure: '', detailText: '', areaLines: [], floorAreas: [],
  };
  const lines = detailLinesAfter(st);
  if (lines.length === 0) return empty;
  const text = lines.join(' ').replace(/\s+/g, ' ').trim();

  // 제시외(대지 밖 별도 건물)는 이 물건 면적에서 뺀다.
  const extraAt = text.search(/제시외/);
  const extraPart = extraAt >= 0 ? text.slice(extraAt).trim() : '';
  const main = (extraAt >= 0 ? text.slice(0, extraAt) : text).trim();

  // 1) 층별 면적 — "지하1층 663.02㎡", "옥탑1층 11.76㎡(연면적제외)", "지6 1,242.75㎡", "1층 주차장 97.5㎡"
  const floorRe = /(지하\s*\d+\s*층?|지상\s*\d+\s*층|지\s*\d+\s*층?|지\s*층|지층|옥탑\s*\d*\s*층?|\d+\s*층)\s*[^\d㎡]{0,16}?([0-9][0-9,]*(?:\.[0-9]+)?)\s*㎡(?:\s*\(([^)]*)\))?/g;
  const floorAreas = [];
  const spans = [];
  let match;
  while ((match = floorRe.exec(main)) !== null) {
    const label = normalize(match[1]);
    const valueText = match[2];
    const note = match[3] ? normalize(match[3]) : '';
    const sqm = Number(valueText.replace(/,/g, ''));
    if (!Number.isFinite(sqm) || sqm <= 0) continue;
    floorAreas.push({ label, areaSqm: sqm, valueText, note });
    spans.push([match.index, match.index + match[0].length]);
  }

  // 층별 표기를 걷어 내면 구조·전유면적·토지면적만 남는다.
  let rest = main;
  if (spans.length > 0) {
    let out = '';
    let cursor = 0;
    for (const [start, end] of spans) {
      out += `${main.slice(cursor, start)} `;
      cursor = end;
    }
    rest = (out + main.slice(cursor)).replace(/\s+/g, ' ').trim();
  }

  // 건물 구조 — 층별 표기 앞의 머리말("철근콘크리트조 경사지붕 8층" → "철근콘크리트조 경사지붕")
  let structure = '';
  if (spans.length > 0) {
    const prefix = main.slice(0, spans[0][0]).split(/(?:지하|지상|지)?\s*\d+\s*층/)[0].replace(/[\s,]+$/, '').trim();
    if (prefix && prefix.length <= 60) structure = prefix;
  }

  // 2) 남은 "형태 N㎡" — 건물이면 전유면적, 땅이면 토지면적
  let buildingAreaSqm = null;
  let structureBuildingSqm = null; // "철근콘크리트조 144.09㎡" 처럼 구조 이름이 붙은 전유면적
  let plainBuildingSqm = null;
  let structureBefore = '';
  let isExclusive = false;
  let landAreaSqm = null;
  let landKindWord = '';
  let landShareNote = '';
  const standaloneRe = /([가-힣A-Za-z()\/·\s]{0,24}?)\s*([0-9][0-9,]*(?:\.[0-9]+)?)\s*㎡(?:\s*\(([^)]*)\))?/g;
  let single;
  while ((single = standaloneRe.exec(rest)) !== null) {
    const before = normalize(single[1]);
    const valueText = single[2];
    const noteText = single[3] ? normalize(single[3]) : '';
    const sqm = Number(valueText.replace(/,/g, ''));
    if (!Number.isFinite(sqm) || sqm <= 0) continue;
    const landWord = LAND_WORDS.find((word) => before === word || before.endsWith(` ${word}`) || before.endsWith(word));
    const isStructure = STRUCTURE_WORDS.some((word) => before.includes(word));
    const looksLand = landWord && !isStructure && !/[가-힣]*구조|[가-힣]*조$/.test(before);
    if (looksLand || (floorAreas.length === 0 && !isStructure && landWord)) {
      if (landAreaSqm === null) {
        landKindWord = landWord;
        // "지분 106909분의 661.16" 이면 이 물건의 지분 면적(분자)을 저장한다.
        const share = (noteText || '').match(/지분\s*[0-9,]+\s*분의\s*([0-9,.]+)/);
        if (share) {
          const shareValue = Number(share[1].replace(/,/g, ''));
          if (Number.isFinite(shareValue) && shareValue > 0) {
            landAreaSqm = shareValue;
            landShareNote = `지분 ${formatNumber(shareValue)}㎡`;
          }
        }
        if (landAreaSqm === null) landAreaSqm = sqm;
      }
    } else if (isStructure) {
      // 구조 이름이 붙은 면적을 전유면적으로 우선한다 — "부속건축물 12동 42358㎡ … 철골철근콘크리트구조 57㎡" 같은 줄에서
      // 앞의 큰 숫자를 전유로 잘못 잡지 않게.
      if (structureBuildingSqm === null) {
        structureBuildingSqm = sqm;
        structureBefore = before.trim();
      }
    } else if (plainBuildingSqm === null) {
      plainBuildingSqm = sqm;
    }
  }
  if (structureBuildingSqm !== null) {
    buildingAreaSqm = structureBuildingSqm;
    isExclusive = true;
    if (!structure && structureBefore) structure = structureBefore;
  } else if (plainBuildingSqm !== null) {
    buildingAreaSqm = plainBuildingSqm;
    isExclusive = floorAreas.length > 0;
  }

  // 전유면적 표기가 따로 없는 단독주택·통건물 — 층별 면적을 합쳐 건물 전체 면적으로 보여 준다.
  if (buildingAreaSqm === null && floorAreas.length > 0) {
    const counted = floorAreas.filter((f) => !/제외/.test(f.note));
    const sum = counted.reduce((acc, f) => acc + f.areaSqm, 0);
    if (sum > 0) buildingAreaSqm = Math.round(sum * 100) / 100;
  }

  let buildingAreaText = '';
  if (buildingAreaSqm !== null) {
    buildingAreaText = `${isExclusive ? '전유' : '건물'} ${formatNumber(buildingAreaSqm)}㎡`;
  }
  let landAreaText = '';
  if (landAreaSqm !== null) {
    const kind = landKindWord && landKindWord !== '대지' ? landKindWord : (landKindWord === '대지' ? '대지' : '토지');
    landAreaText = landShareNote ? `${kind} ${landShareNote}` : `${kind} ${formatNumber(landAreaSqm)}㎡`;
  }

  // 목록에 한 줄로 쓰는 면적 — 전유면적(건물)을 먼저 보여 준다.
  const parts = [];
  if (buildingAreaText) parts.push(buildingAreaText);
  if (landAreaText) parts.push(landAreaText);
  const areaText = parts.join(' · ');

  const areaLines = floorAreas.slice(0, 30).map(({ label, valueText, note }) =>
    `${label} ${valueText}㎡${note ? `(${note})` : ''}`);
  if (buildingAreaText) areaLines.push(buildingAreaText);
  if (landAreaText) areaLines.push(landAreaText);

  return {
    areaText,
    buildingAreaText,
    buildingAreaSqm,
    landAreaText,
    landAreaSqm,
    structure,
    detailText: normalize(text),
    areaLines: areaLines.slice(0, 34),
    floorAreas: floorAreas.slice(0, 30),
  };
}

/** 예전 이름 — 이제 전유면적을 돌려준다. */
export function areaOf(st) {
  return parseAreaDetail(st).areaText;
}

/** "2026.12.22" / "20261222" / "2026-12-22" → "2026-12-22". */
export function courtDate(raw) {
  const digits = String(raw ?? '').replace(/[^0-9]/g, '');
  if (digits.length < 8) return '';
  const y = digits.slice(0, 4);
  if (y === '2999') return '';
  return `${y}-${digits.slice(4, 6)}-${digits.slice(6, 8)}`;
}

/** "1000" → "10:00" — 시각 문자열을 사람이 읽는 모양으로. */
export function hmText(raw) {
  const digits = String(raw ?? '').replace(/[^0-9]/g, '');
  if (digits.length >= 3) return `${digits.slice(0, digits.length - 2).padStart(2, '0')}:${digits.slice(-2)}`;
  if (digits.length === 1) return `0${digits}:00`;
  return '';
}

/** 매각 시각(1~4차) 중 첫 번째 값 — "10:00". */
function courtTime(notice) {
  for (const key of ['fstDspslHm', 'scndDspslHm', 'thrdDspslHm', 'fothDspslHm']) {
    const value = hmText(notice?.[key]);
    if (value) return value;
  }
  return '';
}

export function bidDateOf(notice) {
  const day = courtDate(notice.dspslDxdyYmd);
  const time = courtTime(notice);
  if (day && time) return `${day} ${time}`;
  if (day) return day;
  const start = courtDate(notice.bidBgngYmd);
  const end = courtDate(notice.bidEndYmd);
  if (start && end) return `${start} ~ ${end}`;
  return day || start;
}

export function toWon(value) {
  if (value === null || value === undefined) return 0;
  const digits = String(value).replace(/[^0-9-]/g, '');
  if (!digits) return 0;
  const number = Number(digits);
  return Number.isFinite(number) ? number : 0;
}

// ---- 유찰 횟수 (v1.4.1) ---------------------------------------------------
// v1.4.0까지는 `dspslSeq - 1`(물건일련번호 - 1)을 유찰 횟수로 넣어, 1번 물건이 무조건
// '0회(신건)'로 보였습니다. 이제 (1) 물건 상세의 공식 값 `flbdNcnt`·기일내역의 유찰(002) 횟수를
// 먼저 쓰고, (2) 기일내역이 없는 물건은 최저가 비율로만 추정하며 `failCountSource`로 출처를 남깁니다.

/** 대법원 기일내역 결과코드 — '002'가 유찰. 혹시 글자로 와도 받는다. */
export function isFailedAuctionResult(result) {
  const text = String(result ?? '').trim();
  if (!text) return false;
  return text === '002' || text.includes('유찰');
}

/**
 * 물건 상세(매각물건명세서 요약·기일내역)에서 실제 유찰 횟수를 읽는다.
 *   - `gds.flbdNcnt` — 대법원이 내려주는 유찰 횟수(가장 정확)
 *   - 기일내역(`gdsDspslDxdyLst`) — 결과가 유찰(002)인 기일 수
 * 둘 다 없으면 null(모름 — 추정하지 않는다).
 */
export function parseFailCount(gds, schedule) {
  const raw = gds?.flbdNcnt;
  if (raw !== undefined && raw !== null) {
    const digits = String(raw).replace(/[^0-9]/g, '');
    if (digits !== '') {
      const n = Number(digits);
      if (Number.isFinite(n) && n >= 0) return n;
    }
  }
  if (Array.isArray(schedule) && schedule.length > 0) {
    return schedule.filter((row) => isFailedAuctionResult(row?.result)).length;
  }
  return null;
}

/**
 * 기일내역이 없는 물건의 유찰 횟수 추정 — 감정가 대비 최저가 비율(로그)로 계산한다.
 * 법원경매는 유찰마다 20%(일부 법원 30%), 온비드는 10%씩 내려간다.
 * 감정가·최저가가 없거나 최저가가 감정가보다 크면 null. 최저가가 감정가의 95% 이상이면 0(신건).
 */
export function estimateFailCount(appraisalWon, minimumBidWon, saleKind = 'COURT') {
  const appraisal = Number(appraisalWon) || 0;
  const minimum = Number(minimumBidWon) || 0;
  if (appraisal <= 0 || minimum <= 0 || minimum > appraisal) return null;
  if (minimum * 100 >= appraisal * 95) return 0;
  const rate = String(saleKind).toUpperCase() === 'ONBID' ? 0.9 : 0.8;
  const steps = Math.round(Math.log(minimum / appraisal) / Math.log(rate));
  return Math.max(1, steps);
}

/** 법원경매 물건의 기본(추정) 유찰 횟수 필드 — 상세를 받으면 parseFailCount 값으로 덮어쓴다. */
export function courtFailCount(appraisalWon, minimumBidWon) {
  const estimated = estimateFailCount(appraisalWon, minimumBidWon, 'COURT');
  return {
    failCount: estimated ?? 0,
    failCountSource: estimated === null ? 'unknown' : 'estimated',
  };
}

// ---- 온비드 ---------------------------------------------------------------

const ONBID_ENDPOINTS = {
  realty: 'https://apis.data.go.kr/B010003/OnbidRlstListSrvc2/getRlstCltrList2',
  movable: 'https://apis.data.go.kr/B010003/OnbidMvastListSrvc2/getMvastCltrList2',
};

const USAGE_SMALL = {
  아파트: 'APARTMENT',
  도시형생활주택: 'VILLA', 다세대주택: 'VILLA', 단독주택: 'VILLA', 연립주택: 'VILLA',
  다가구주택: 'VILLA', 기숙사: 'VILLA', 주상복합: 'VILLA', 빌라: 'VILLA',
  기타주거용건물: 'VILLA', 상가주택: 'VILLA',
  오피스텔: 'OFFICETEL', 기타용도복합건물: 'OFFICETEL', '주/상용건물': 'OFFICETEL',
  근린생활시설: 'COMMERCIAL', 기타근린생활시설: 'COMMERCIAL', 숙박시설: 'COMMERCIAL',
  업무시설: 'COMMERCIAL', 판매시설: 'COMMERCIAL', 콘도미니움: 'COMMERCIAL',
  의료시설: 'COMMERCIAL', 문화및집회시설: 'COMMERCIAL', 사무실: 'COMMERCIAL',
  상업용빌딩: 'COMMERCIAL', 기타상가용및업무용: 'COMMERCIAL', 위락시설: 'COMMERCIAL',
  교육연구시설: 'COMMERCIAL', 기타건물: 'COMMERCIAL', 운동시설: 'COMMERCIAL',
  수련시설: 'COMMERCIAL', 노유자시설: 'COMMERCIAL', 운수시설: 'COMMERCIAL',
  공공용시설: 'COMMERCIAL', 기타의료용건물: 'COMMERCIAL', 시장: 'COMMERCIAL',
  사옥: 'COMMERCIAL', 호텔: 'COMMERCIAL', 공장시설: 'COMMERCIAL', 창고시설: 'COMMERCIAL',
  자동차관련시설: 'COMMERCIAL', 동물및식물관련시설: 'COMMERCIAL', 기타제조공장: 'COMMERCIAL',
  대지: 'LAND', 임야: 'LAND', 전: 'LAND', 답: 'LAND', 도로: 'LAND', 잡종지: 'LAND',
  공장용지: 'LAND', 과수원: 'LAND', 기타토지: 'LAND', 주차장: 'LAND', 목장용지: 'LAND',
  묘지: 'LAND', 하천: 'LAND', 양어장: 'LAND', 수도용지: 'LAND', 주택부지: 'LAND', 토지: 'LAND',
};

const COMMERCIAL_WORDS = ['상가', '근린', '점포', '사무실', '업무용', '판매', '숙박', '창고', '공장', '호텔', '콘도', '시장'];

/** 앱(ItemCategory.guessOrNull)과 같은 규칙. 두 곳이 어긋나면 목록 분류가 달라진다. */
export function guessCategory(name = '', middle = '', small = '') {
  const itemName = String(name).trim();
  const mid = String(middle ?? '').trim();
  const sm = String(small ?? '').trim();
  if (mid.includes('토지')) return 'LAND';
  if (itemName.includes('상가주택')) return 'VILLA';
  if (itemName.includes('오피스텔')) return 'OFFICETEL';
  if (COMMERCIAL_WORDS.some((word) => itemName.includes(word))) return 'COMMERCIAL';
  if (USAGE_SMALL[sm]) return USAGE_SMALL[sm];
  if (USAGE_SMALL[mid]) return USAGE_SMALL[mid];
  if (itemName.includes('아파트') || itemName.includes('공동주택')) return 'APARTMENT';
  if (['빌라', '다세대', '연립', '다가구', '주택', '맨션', '도시형', '기숙사'].some((w) => itemName.includes(w))) return 'VILLA';
  if (['임야', '대지', '잡종지', '공장용지', '과수원', '목장', '하천', '양어장', '주차장', '구거'].some((w) => itemName.includes(w))) return 'LAND';
  if (['차량', '자동차', '승용', '화물', '승합', '이륜', '오토바이', '기계', '동산'].some((w) => itemName.includes(w))) return 'VEHICLE';
  if (mid.includes('주거')) return 'VILLA';
  if (mid.includes('상가') || mid.includes('업무') || mid.includes('산업')) return 'COMMERCIAL';
  if (mid.includes('용도복합')) return 'OFFICETEL';
  return 'COMMERCIAL';
}

function onbidBidDate(raw) {
  const digits = String(raw ?? '').replace(/[^0-9]/g, '');
  if (digits.length < 12 || digits.startsWith('2999')) return '';
  return `${digits.slice(0, 4)}-${digits.slice(4, 6)}-${digits.slice(6, 8)} ${digits.slice(8, 10)}:${digits.slice(10, 12)}`;
}

function onbidDetailUrl(row) {
  const need = ['onbidCltrno', 'onbidPbancNo', 'pbctNo', 'pbctCdtnNo'];
  if (need.some((key) => !String(row?.[key] ?? '').trim())) return null;
  return 'https://www.onbid.co.kr/op/cltrpbancinf/cltrdtl/CltrDtlController/mvmnCltrDtl.do'
    + `?onbidCltrno=${row.onbidCltrno}&onbidPbancNo=${row.onbidPbancNo}&pbctNo=${row.pbctNo}&pbctCdtnNo=${row.pbctCdtnNo}`;
}

export function onbidItem(row, movable) {
  const appraisal = Number(row.apslEvlAmt ?? 0) || 0;
  const minimum = toWon(row.lowstBidPrcIndctCont);
  if (appraisal <= 0 && minimum <= 0) return null;
  const sido = String(row.lctnSdnm ?? '');
  const sigungu = String(row.lctnSggnm ?? '');
  const dong = String(row.lctnEmdNm ?? '');
  const name = String(row.onbidCltrNm ?? '').trim() || [sido, sigungu, dong].filter(Boolean).join(' ');
  const small = String(row.cltrUsgSclsCtgrNm ?? '');
  const middle = String(row.cltrUsgMclsCtgrNm ?? '');
  const category = movable ? 'VEHICLE' : guessCategory(name, middle, small);
  const buildingSqm = Number(row.bldSqms) > 0 ? Number(row.bldSqms) : null;
  const landSqm = Number(row.landSqms) > 0 ? Number(row.landSqms) : null;
  const buildingAreaText = buildingSqm ? `건물 ${formatNumber(buildingSqm)}㎡` : '';
  const landAreaText = landSqm ? `토지 ${formatNumber(landSqm)}㎡` : '';
  const area = [buildingAreaText, landAreaText].filter(Boolean).join(' · ');
  const caseNo = String(row.cltrMngNo ?? '').trim() || String(row.onbidCltrno ?? '');
  const notes = ['온비드 공매'];
  if (row.prptDivNm) notes.push(String(row.prptDivNm));
  if (String(row.pvctTrgtYn ?? '') === 'Y') notes.push('수의계약 가능');
  if (minimum <= 0) notes.push('최저입찰가 비공개');
  const bidMethod = [row.bidDivNm, row.bidMthodNm, row.cptnMthodNm]
    .map((v) => String(v ?? '').trim()).filter(Boolean).join(' · ');
  const contactOrg = [row.rqstOrgNm, row.orgNm]
    .map((v) => String(v ?? '').trim()).filter(Boolean).join(' · ');
  return {
    id: [caseNo, row.pbctCdtnNo].filter(Boolean).join('#') || String(row.onbidCltrno ?? ''),
    category,
    name,
    caseNo,
    address: [sido, sigungu, dong].filter(Boolean).join(' ') || name,
    region: [sido, sigungu].filter(Boolean).join(' '),
    appraisalWon: appraisal,
    minimumBidWon: minimum,
    failCount: Number(row.usbdNft ?? 0) || 0,
    failCountSource: 'actual',
    bidDate: onbidBidDate(row.cltrBidEndDt),
    areaText: area,
    usageText: small || middle,
    detailUrl: onbidDetailUrl(row),
    note: notes.join(' · '),
    // ---- v1.2.1 상세 필드 (온비드 목록 응답에 이미 있는 것들) ----
    buildingAreaText,
    buildingAreaSqm: buildingSqm,
    landAreaText,
    landAreaSqm: landSqm,
    evictionResponsibility: String(row.evcRsbyTrgtCont ?? '').trim(),
    demandDeadline: String(row.dtbtRqrEdtmCont ?? '').trim(),
    bidMethod,
    contactOrg,
    statusText: String(row.pbctStatNm ?? '').trim(),
    bidStartDate: onbidBidDate(row.cltrBidBgngDt),
  };
}

async function onbidPage(kind, pageNo) {
  const key = process.env.ONBID_SERVICE_KEY ?? '';
  const today = new Date();
  const start = new Date(today.getTime() + 9 * 3600 * 1000).toISOString().slice(0, 10).replace(/-/g, '');
  const endDate = new Date(today.getTime() + (9 * 3600 + args.bidDays * 24 * 3600) * 1000);
  const end = endDate.toISOString().slice(0, 10).replace(/-/g, '');
  const url = `${ONBID_ENDPOINTS[kind]}?serviceKey=${encodeURIComponent(decodeKey(key))}`
    + `&pageNo=${pageNo}&numOfRows=${args.onbidRows}&resultType=json`
    + '&prptDivCd=0007,0005&pvctTrgtYn=N&dspsMthodCd=0001'
    + `&bidPrdYmdStart=${start}&bidPrdYmdEnd=${end}`;
  const response = await fetch(url, { headers: { Accept: 'application/json' } });
  const text = await response.text();
  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    throw new Error(`온비드 ${kind} 응답을 읽지 못했습니다 (HTTP ${response.status})`);
  }
  if (payload?.OpenAPI_ServiceResponse) {
    const header = payload.OpenAPI_ServiceResponse.cmmMsgHeader ?? {};
    throw new Error(`온비드 인증 오류: ${header.returnAuthMsg ?? header.errMsg ?? 'UNKNOWN'}`);
  }
  const body = payload?.body ?? payload?.response?.body ?? {};
  const items = body?.items?.item ?? [];
  const rows = Array.isArray(items) ? items : [items];
  return { rows, total: Number(body?.totalCount ?? rows.length) || rows.length };
}

function decodeKey(key) {
  const trimmed = String(key).trim();
  return trimmed.includes('%') ? decodeURIComponent(trimmed) : trimmed;
}

// ---- 묶기(앱과 같은 규칙) -------------------------------------------------

const JE = /제\s*(?=[A-Za-z]?\d)/g;
const UNIT = /(?:지하\s*)?(?:\d{1,3}\s*층\s*)?[A-Za-z]?\d{1,6}\s*호(?:실)?/g;
const FLOOR = /(?:지하\s*)?\d{1,3}\s*층/g;

function normalize(text) {
  return String(text ?? '').replace(/\u00A0/g, ' ').replace(/\s+/g, ' ').trim();
}

export function stripUnits(text) {
  let working = String(text ?? '')
    .replace(/제지하/g, '지하')
    .replace(/제비/g, 'B')
    .replace(/제에이/g, 'A');
  working = working.replace(JE, ' ').replace(UNIT, ' ').replace(FLOOR, ' ');
  return normalize(working).replace(/^[,·\-\s]+|[,·\-\s]+$/g, '');
}

export function addressCore(item) {
  return stripUnits(item.address || item.name || '');
}

/**
 * 같은 건물인지 판단하는 열쇠 — 앱(ItemGrouping.keyOf)과 같은 규칙.
 * 온비드 주소는 동까지만 오므로, 지번이 든 물건 이름을 먼저 쓴다.
 */
export function groupKey(item) {
  const name = stripUnits(item.name || '');
  const base = /\d/.test(name) ? name : addressCore(item);
  // 호실 번호나 지번이 있어야 "한 건물의 여러 호실"이다.
  // ("미상 반지 미상"처럼 이름만 같은 동산은 서로 다른 물건이라 묶지 않는다.)
  const groupable = base.length >= 4 && (/\d/.test(base) || /호/.test(String(item.name ?? '')));
  if (!groupable) return `${item.saleKind}|${item.category}|id:${item.id}`;
  return `${item.saleKind}|${item.category}|${base}`;
}

/** 묶음 제목 — 괄호 안 건물 이름을 살린다. */
export function buildingTitle(name) {
  const core = stripUnits(name);
  const paren = core.match(/\(([^)]{2,60})\)/);
  if (paren) {
    const last = paren[1].split(',').pop().trim();
    if (last.length >= 2) return last;
  }
  return core;
}

/** 같은 주소(호실 번호 제외)의 물건을 한 묶음으로 접는다. */
export function groupItems(items) {
  const buckets = new Map();
  for (const item of items) {
    const key = groupKey(item);
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(item);
  }
  return [...buckets.entries()].map(([key, units]) => ({
    key,
    count: units.length,
    minBidWon: Math.min(...units.map((u) => u.minimumBidWon)),
    maxBidWon: Math.max(...units.map((u) => u.minimumBidWon)),
    title: buildingTitle(units[0].name),
  }));
}

// ---- 수집 -----------------------------------------------------------------

function dedupe(items) {
  const seen = new Map();
  for (const item of items) {
    if (!item) continue;
    const key = `${item.id}|${item.name}|${item.minimumBidWon}`;
    if (!seen.has(key)) seen.set(key, item);
  }
  return [...seen.values()];
}

async function collectCourt() {
  const result = {
    items: [], courts: [], error: null, requests: 0, notices: 0, details: 0, detailFailures: 0,
    detailRich: 0, detailBudget: args.detailLimit,
  };
  if (args.skipCourt) {
    result.error = '법원경매 수집을 건너뛰었습니다(--skip-court).';
    return result;
  }
  try {
    await warmupCourt();
  } catch (error) {
    result.error = `법원경매정보에 연결하지 못했습니다: ${error.message}`;
    return result;
  }

  let codes = args.courts.split(',').map((c) => c.trim()).filter(Boolean);
  try {
    const all = await courtCodes();
    result.courts = args.allCourts ? all : all.filter((c) => codes.includes(c.code));
    if (result.courts.length === 0) result.courts = all.slice(0, 5);
  } catch (error) {
    if (error instanceof BlockedError) {
      result.error = '법원경매정보가 이 IP를 차단했습니다. 1시간 뒤 다시 시도합니다.';
      result.requests = courtStats.requests;
      return result;
    }
    result.error = `법원 코드를 받지 못했습니다: ${error.message}`;
    return result;
  }

  const months = args.months.split(',').map((m) => m.trim()).filter(Boolean);
  const bidTypes = args.bidDvsCd.split(',').map((t) => t.trim()).filter(Boolean);
  for (const court of result.courts) {
    for (const month of months) {
      for (const bidType of bidTypes) {
        await collectOneNoticeSet(result, court, month, bidType);
        if (courtStats.blocked) return result;
      }
    }
  }
  result.items = dedupe(result.items);
  result.requests = courtStats.requests;
  return result;
}

async function collectOneNoticeSet(result, court, month, bidType) {
  let notices = [];
  try {
    notices = await noticeList(court.code, month, bidType);
  } catch (error) {
    if (error instanceof BlockedError) {
      result.error = '법원경매정보가 이 IP를 차단했습니다(매각공고 목록). 1시간 뒤 다시 시도합니다.';
      return;
    }
    log(`공고 목록 실패 ${court.name} ${month}: ${error.message}`);
    return;
  }
  result.notices += notices.length;
  log(`${court.name} ${month}(${bidType}): 공고 ${notices.length}건`);

  for (const notice of notices.slice(0, args.maxNotices)) {
    let rows = [];
    try {
      rows = await noticeDetail(notice);
      result.details++;
    } catch (error) {
      if (error instanceof BlockedError) {
        result.error = '법원경매정보가 이 IP를 차단했습니다(공고 상세). 1시간 뒤 다시 시도합니다.';
        return;
      }
      result.detailFailures++;
      log(`상세 실패 ${notice.dspslRealId ?? ''}: ${error.message}`);
      continue;
    }
    const bidDate = bidDateOf(notice);
    const noticeInfo = {
      courtName: normalize(notice.cortOfcNm ?? ''),
      courtDept: normalize(notice.courtAuctnJdbnNm ?? ''),
      courtTel: normalize(notice.jdbnTelno ?? ''),
      salePlace: normalize(notice.dspslPlcNm ?? ''),
    };
    let enrichedHere = 0;
    let rowIndex = 0;
    for (const row of rows) {
      rowIndex++;
      const appraisal = toWon(row.aeeEvlAmt);
      const minimum = priceFromHtml(row.lwsDspslPrc) || toWon(row.lwsDspslPrc);
      const head = addressHead(row.st);
      const name = head || stripHtml(row.dspslRmk);
      const usage = stripHtml(row.usgNm);
      if (!name || (appraisal <= 0 && minimum <= 0)) continue;
      // v1.4.1 — dspslSeq(물건일련번호)가 아니라 최저가 비율로 추정하고, 상세를 받으면 실제 값으로 바꾼다.
      const failCountFields = courtFailCount(appraisal, minimum);
      // 중복 사건이면 `2025타경2270<br />2026타경101000<br />(중복)` 처럼 HTML 이 섞여 온다.
      // 따옴표로 감싸 오는 사건번호(`"2026타경62"`)도 벗긴다.
      const caseNo = stripHtml(String(row.csNo ?? '').replace(/<br\s*\/?>/gi, ' · '))
        .replace(/^["']+|["']+$/g, '')
        .trim();
      const area = parseAreaDetail(row.st);
      const remarks = normalize(stripHtml(row.dspslRmk));
      const item = {
        id: courtRowId(notice.cortOfcCd, caseNo, row.dspslSeq, rowIndex, `${name}|${head}|${area.areaText}`),
        category: guessCategory(`${name} ${usage}`, '', usage),
        name,
        caseNo,
        address: head,
        region: head.split(' ').slice(0, 2).join(' '),
        appraisalWon: appraisal,
        minimumBidWon: minimum,
        ...failCountFields,
        bidDate,
        areaText: area.areaText || unitFloorAreaFallback(area, head),
        usageText: usage,
        detailUrl: courtDetailUrl(caseNo),
        note: [notice.cortOfcNm, notice.courtAuctnJdbnNm, notice.dspslPlcNm].filter(Boolean).join(' · '),
        // ---- v1.2.1 물건 상세 ----
        courtName: noticeInfo.courtName,
        courtDept: noticeInfo.courtDept,
        courtTel: noticeInfo.courtTel,
        salePlace: noticeInfo.salePlace,
        structure: area.structure,
        buildingAreaText: area.buildingAreaText,
        buildingAreaSqm: area.buildingAreaSqm,
        landAreaText: area.landAreaText,
        landAreaSqm: area.landAreaSqm,
        areaLines: area.areaLines,
        detailText: area.detailText,
        remarks,
      };
      // 물건 상세(물건명세서·기일내역·배당요구종기·대지권) — 요청 예산이 남았을 때만.
      const perNoticeLeft = args.detailPerNotice === 0 || enrichedHere < args.detailPerNotice;
      if (result.detailBudget > 0 && perNoticeLeft) {
        try {
          const rich = await courtItemDetail(notice, row);
          if (rich) {
            Object.assign(item, rich);
            result.detailBudget--;
            result.detailRich++;
            enrichedHere++;
          }
        } catch (error) {
          if (error instanceof BlockedError) {
            result.error = '법원경매정보가 이 IP를 차단했습니다(물건 상세). 1시간 뒤 다시 시도합니다.';
            result.items.push(item);
            return;
          }
          log(`물건 상세 실패 ${caseNo} ${row.dspslSeq ?? ''}: ${error.message}`);
        }
      }
      result.items.push(item);
    }
    // 너무 커지면 한 번 돌 때 다 담지 않는다(다음 날 이어서 채워진다).
    if (result.items.length > 8000) return;
  }
}

/** 전유·토지 면적을 못 뽑았을 때 — 주소의 층("2층201호" → 2층)에 해당하는 층 면적을 쓴다. */
function unitFloorAreaFallback(area, head) {
  const floor = String(head ?? '').match(/(지하\s*\d+\s*층|지\s*\d+\s*층|\d+\s*층)\s*[A-Za-z]?\d+\s*호/);
  if (!floor) return '';
  const label = normalize(floor[1]);
  const hit = (area.floorAreas ?? []).find((f) => f.label === label && !/제외/.test(f.note));
  return hit ? `${hit.label} ${hit.valueText}㎡` : '';
}

/**
 * 법원경매 물건 한 건의 상세(매각물건명세서 요약) — 기일내역·배당요구종기·대지권·인수권리.
 * 응답: data.dma_result {{ csBaseInfo, dstrtDemnInfo, dspslGdsDxdyInfo, gdsDspslDxdyLst,
 *   gdsDspslObjctLst, rgltLandLstAll, bldSdtrDtlLstAll, gdsNotSugtBldLsstAll, aeeWevlMnpntLst }}
 */
async function courtItemDetail(notice, row) {
  const body = {
    dma_srchGdsDtlSrch: {
      csNo: row.csNo,
      cortOfcCd: notice.cortOfcCd,
      dspslGdsSeq: String(row.dspslSeq ?? '1'),
      pgmId: 'PGJ15BM01',
      srchInfo: '',
    },
  };
  const { payload } = await courtRequest('/pgj/pgj15B/selectAuctnCsSrchRslt.on', body);
  const res = payload?.data?.dma_result;
  if (!res) return null;
  const base = res.csBaseInfo ?? {};
  const gds = res.dspslGdsDxdyInfo ?? {};
  const deadline = Array.isArray(res.dstrtDemnInfo) ? res.dstrtDemnInfo[0] : null;
  const schedule = (res.gdsDspslDxdyLst ?? []).map((s) => ({
    dateTime: [courtDate(s.dxdyYmd), hmText(s.dxdyHm)].filter(Boolean).join(' '),
    place: normalize(s.dxdyPlcNm ?? ''),
    minimumBidWon: toWon(s.tsLwsDspslPrc ?? 0),
    result: normalize(s.auctnDxdyRsltCd ?? ''),
  }));
  // v1.4.1 — 공식 유찰 횟수(flbdNcnt) 또는 기일내역의 유찰(002) 기일 수. 모르면 아래 기본 추정값을 둔다.
  const actualFailCount = parseFailCount(gds, schedule);

  const objList = res.gdsDspslObjctLst ?? [];
  const obj = objList[0] ?? {};
  const firstInner = (value) => (Array.isArray(value?.[0]) ? value[0] : (Array.isArray(value) ? value : []));
  const landRows = firstInner(res.rgltLandLstAll);
  const land = landRows[0];
  let landAreaText = '';
  let landAreaSqm = null;
  if (land) {
    const landText = String(land.landArDts ?? '').trim().replace(/\s+/g, '');
    const landTotal = Number(landText.replace(/[^0-9.]/g, ''));
    const nm = Number(String(land.rgltRateNmrtVal ?? '').replace(/,/g, ''));
    const dn = Number(String(land.rgltRateDnmnVal ?? '').replace(/,/g, ''));
    if (Number.isFinite(nm) && nm > 0 && Number.isFinite(dn) && dn > 0 && landTotal > 0) {
      landAreaSqm = Math.round((nm / dn) * landTotal * 100) / 100;
      landAreaText = `대지권 ${formatNumber(landAreaSqm)}㎡ (${formatNumber(dn)}분의 ${formatNumber(nm)})`;
    } else if (landText) {
      landAreaSqm = Number.isFinite(landTotal) && landTotal > 0 ? landTotal : null;
      landAreaText = `토지 ${landText}`;
    }
  }

  const bldRows = firstInner(res.bldSdtrDtlLstAll);
  const bldDetailText = bldRows
    .map((b) => normalize(`${b.rletDvsDts ?? ''} ${b.bldSdtrDtlDts ?? ''}`))
    .filter(Boolean)
    .join(' / ');
  let buildingAreaText = '';
  const jeonyu = bldRows.find((b) => String(b.rletDvsDts ?? '').includes('전유'));
  if (jeonyu) {
    const m = String(jeonyu.bldSdtrDtlDts ?? '').match(/([0-9][0-9,]*(?:\.[0-9]+)?)\s*㎡/);
    if (m) buildingAreaText = `전유 ${m[1]}㎡`;
  }
  const extraBuildings = firstInner(res.gdsNotSugtBldLsstAll)
    .map((b) => normalize(Object.values(b).filter((v) => typeof v === 'string' && /[가-힣]/.test(v)).join(' ')))
    .filter(Boolean);
  const appraisalNote = (res.aeeWevlMnpntLst ?? [])
    .map((a) => normalize(String(a.aeeWevlMnpntCtt ?? '').replace(/&amp;quot;/g, '"')))
    .filter(Boolean)
    .join(' ')
    .slice(0, 900);

  return {
    demandDeadline: courtDate(deadline?.dstrtDemnLstprdYmd),
    decisionDate: courtDate(gds.dspslDcsnDxdyYmd),
    caseName: normalize(base.csNm ?? ''),
    claimAmountWon: toWon(base.clmAmt ?? 0),
    receiptDate: courtDate(base.csRcptYmd),
    depositRate: Number(gds.prchDposRate ?? 0) || 0,
    tenantNotes: normalize(gds.ndstrcRghCtt ?? ''),
    priorRightNote: normalize(gds.tprtyRnkHypthcStngDts ?? ''),
    gdsSpecificNote: normalize(gds.gdsSpcfcRmk ?? gds.dspslGdsRmk ?? ''),
    schedule,
    ...(actualFailCount !== null ? { failCount: actualFailCount, failCountSource: 'actual' } : {}),
    ...(landAreaText ? { landAreaText, landAreaSqm } : {}),
    ...(buildingAreaText ? { buildingAreaText } : {}),
    ...(bldDetailText ? { buildingDetailText: bldDetailText } : {}),
    ...(extraBuildings.length ? { extraBuildings } : {}),
    ...(appraisalNote ? { appraisalNote } : {}),
    photoCount: Array.isArray(res.csPicLst) ? res.csPicLst.length : 0,
  };
}

function courtDetailUrl(caseNo) {
  const match = String(caseNo ?? '').match(/\d{4}\s*[가-힣]{2}\s*\d+/);
  if (!match) return null;
  const first = match[0].replace(/\s+/g, '');
  // "2026타경62" 처럼 일련번호가 한 자리인 사건도 있다 — 연도(4)+일련번호(1) 이상이면 링크를 만든다.
  if (first.replace(/[^0-9]/g, '').length < 5) return null;
  return `https://www.courtauction.go.kr/pgj/index.on?w2xPath=/pgj/ui/pgj100/PGJ151F00.xml&pgjId=151F00&csNo=${encodeURIComponent(first)}`;
}

async function collectOnbid() {
  const result = { items: [], error: null, total: 0, pages: 0 };
  if (args.skipOnbid) {
    result.error = '온비드 수집을 건너뛰었습니다(--skip-onbid).';
    return result;
  }
  if (!process.env.ONBID_SERVICE_KEY) {
    result.error = 'ONBID_SERVICE_KEY 가 없어 온비드 수집을 건너뛰었습니다.';
    return result;
  }
  for (const kind of ['realty', 'movable']) {
    const movable = kind === 'movable';
    const pages = args.onbidPages > 0
      ? args.onbidPages
      : (movable ? args.onbidMovablePages : args.onbidRealtyPages);
    for (let page = 1; page <= pages; page++) {
      try {
        const { rows, total } = await onbidPage(kind, page);
        if (page === 1) result.total += total;
        const mapped = rows.map((row) => onbidItem(row, movable)).filter(Boolean);
        for (const item of mapped) {
          result.items.push({
            saleKind: 'ONBID',
            ...item,
          });
        }
        result.pages++;
        log(`온비드 ${kind} ${page}쪽: ${mapped.length}건 (전체 ${total})`);
        if (rows.length < args.onbidRows) break;
      } catch (error) {
        result.error = error.message;
        log(`온비드 ${kind} ${page}쪽 실패: ${error.message}`);
        break;
      }
      await sleep(300);
    }
  }
  result.items = dedupe(result.items);
  return result;
}

// ---- 저장 -----------------------------------------------------------------

/**
 * 파일에 쓰는 모양으로 다듬는다.
 * 앱의 SnapshotCodec 은 파일 단위 `kind` 로 법원경매/공매를 구분하므로 줄마다 saleKind 를 넣지 않는다.
 */
function finish(items) {
  return items.map(({ saleKind, ...rest }) => ({ ...rest, region: rest.region || '' }));
}

async function writeJson(name, data) {
  const path = resolve(args.out, name);
  await mkdir(args.out, { recursive: true });
  await writeFile(path, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  log('저장', path, `${data.items?.length ?? 0}건`);
}

async function main() {
  const startedAt = kstStamp();
  log('수집 시작', startedAt, '법원', args.courts, '달', args.months, '간격', `${args.delay}ms`);

  const court = await collectCourt();
  const onbid = await collectOnbid();

  // 국토교통부 실거래가 — MOLIT_SERVICE_KEY 가 있을 때만. 없으면 기존 흐름 그대로.
  const molit = await applyMolitEstimates([...court.items, ...onbid.items], { log });
  log('실거래 시세', JSON.stringify({
    applied: molit.applied, requests: molit.requests, skipped: molit.skipped, errors: molit.errors.length,
  }));

  const courtItems = finish(court.items);
  const onbidItems = finish(onbid.items);
  const courtGroups = groupItems(courtItems.map((i) => ({ ...i, saleKind: 'COURT' })));
  const onbidGroups = groupItems(onbidItems.map((i) => ({ ...i, saleKind: 'ONBID' })));

  const courtFile = {
    schema: 1,
    kind: 'court',
    generatedAt: kstStamp(),
    source: '법원경매정보 매각공고',
    count: courtItems.length,
    note: court.error ?? '법원경매정보 매각공고를 저속으로 수집했습니다.',
    items: courtItems,
  };
  const onbidFile = {
    schema: 1,
    kind: 'onbid',
    generatedAt: kstStamp(),
    source: '온비드 공매',
    count: onbidItems.length,
    note: onbid.error ?? '온비드 물건목록 Open API에서 수집했습니다.',
    items: onbidItems,
  };
  const indexFile = {
    schema: 1,
    generatedAt: kstStamp(),
    court: {
      count: courtItems.length,
      groups: courtGroups.length,
      source: courtFile.source,
      error: court.error,
      requests: court.requests,
      notices: court.notices,
      details: court.details,
      detailFailures: court.detailFailures,
      detailRich: court.detailRich,
      detailRequested: args.detailLimit,
    },
    onbid: {
      count: onbidItems.length,
      groups: onbidGroups.length,
      source: onbidFile.source,
      error: onbid.error,
      pages: onbid.pages,
      total: onbid.total,
    },
    molit: {
      applied: molit.applied,
      requests: molit.requests,
      skipped: molit.skipped,
      errors: molit.errors.length,
    },
    files: {
      court: 'court-auctions.json',
      onbid: 'onbid-auctions.json',
    },
  };

  if (!args.dryRun) {
    await writeJson('court-auctions.json', courtFile);
    await writeJson('onbid-auctions.json', onbidFile);
    await writeJson('index.json', indexFile);
  }

  log('요약', JSON.stringify({
    court: { items: courtItems.length, groups: courtGroups.length, error: court.error },
    onbid: { items: onbidItems.length, groups: onbidGroups.length, error: onbid.error },
  }, null, 0));

  if (courtStats.blocked) {
    log('법원경매정보 IP 차단 — 부분 결과만 남기고 종료합니다.');
    process.exit(3);
  }
  if (courtItems.length === 0 && onbidItems.length === 0) {
    log('수집된 물건이 없습니다.');
    process.exit(1);
  }
}

if (IS_MAIN) {
  main().catch((error) => {
    console.error('수집 실패:', error);
    process.exit(1);
  });
}

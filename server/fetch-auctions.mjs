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
 *
 * 옵션
 *  --out <dir>        결과 폴더(기본 ./data)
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
  return String(text ?? '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();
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

/**
 * 상세내역의 면적 중 가장 큰 값 — 계단실·옥탑 같은 작은 면적이 먼저 나오므로
 * 목록에는 주된 면적 하나만 보여 준다.
 */
export function areaOf(st) {
  const text = stripHtml(String(st ?? '').replace(/<br\s*\/?>/gi, ' '));
  const matches = text.match(/[0-9]+(?:\.[0-9]+)?\s*㎡/g) ?? [];
  if (matches.length === 0) return '';
  const values = matches.map((m) => ({ text: m.replace(/\s+/g, ''), value: parseFloat(m) }));
  values.sort((a, b) => b.value - a.value);
  return values[0].text;
}

/** "2026.12.22" / "20261222" / "2026-12-22" → "2026-12-22". */
export function courtDate(raw) {
  const digits = String(raw ?? '').replace(/[^0-9]/g, '');
  if (digits.length < 8) return '';
  const y = digits.slice(0, 4);
  if (y === '2999') return '';
  return `${y}-${digits.slice(4, 6)}-${digits.slice(6, 8)}`;
}

/** 매각 시각(1~4차) 중 첫 번째 값 — "10:00". */
function courtTime(notice) {
  for (const key of ['fstDspslHm', 'scndDspslHm', 'thrdDspslHm', 'fothDspslHm']) {
    const raw = String(notice?.[key] ?? '').replace(/[^0-9]/g, '');
    if (raw.length >= 3) return `${raw.slice(0, raw.length - 2).padStart(2, '0')}:${raw.slice(-2)}`;
    if (raw.length === 1) return `0${raw}:00`;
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
  const area = [
    row.bldSqms ? `건물 ${row.bldSqms}㎡` : '',
    row.landSqms ? `토지 ${row.landSqms}㎡` : '',
  ].filter(Boolean).join(' · ');
  const caseNo = String(row.cltrMngNo ?? '').trim() || String(row.onbidCltrno ?? '');
  const notes = ['온비드 공매'];
  if (row.prptDivNm) notes.push(String(row.prptDivNm));
  if (String(row.pvctTrgtYn ?? '') === 'Y') notes.push('수의계약 가능');
  if (minimum <= 0) notes.push('최저입찰가 비공개');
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
    bidDate: onbidBidDate(row.cltrBidEndDt),
    areaText: area,
    usageText: small || middle,
    detailUrl: onbidDetailUrl(row),
    note: notes.join(' · '),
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
  const result = { items: [], courts: [], error: null, requests: 0, notices: 0, details: 0, detailFailures: 0 };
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
    for (const row of rows) {
      const appraisal = toWon(row.aeeEvlAmt);
      const minimum = priceFromHtml(row.lwsDspslPrc) || toWon(row.lwsDspslPrc);
      const head = addressHead(row.st);
      const name = head || stripHtml(row.dspslRmk);
      const usage = stripHtml(row.usgNm);
      if (!name || (appraisal <= 0 && minimum <= 0)) continue;
      const seq = Number(String(row.dspslSeq ?? '1').replace(/[^0-9]/g, '')) || 1;
      const caseNo = String(row.csNo ?? '').trim();
      result.items.push({
        id: `court:${notice.cortOfcCd}:${caseNo}:${row.dspslSeq ?? ''}`.slice(0, 180),
        category: guessCategory(`${name} ${usage}`, '', usage),
        name,
        caseNo,
        address: head,
        region: head.split(' ').slice(0, 2).join(' '),
        appraisalWon: appraisal,
        minimumBidWon: minimum,
        failCount: Math.max(0, seq - 1),
        bidDate,
        areaText: areaOf(row.st),
        usageText: usage,
        detailUrl: courtDetailUrl(caseNo),
        note: [notice.cortOfcNm, notice.courtAuctnJdbnNm, notice.dspslPlcNm].filter(Boolean).join(' · '),
      });
    }
    // 너무 커지면 한 번 돌 때 다 담지 않는다(다음 날 이어서 채워진다).
    if (result.items.length > 8000) return;
  }
}

function courtDetailUrl(caseNo) {
  const digits = String(caseNo ?? '').replace(/[^0-9]/g, '');
  if (digits.length < 10) return null;
  return `https://www.courtauction.go.kr/pgj/index.on?w2xPath=/pgj/ui/pgj100/PGJ151F00.xml&pgjId=151F00&csNo=${encodeURIComponent(caseNo)}`;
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
    },
    onbid: {
      count: onbidItems.length,
      groups: onbidGroups.length,
      source: onbidFile.source,
      error: onbid.error,
      pages: onbid.pages,
      total: onbid.total,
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
